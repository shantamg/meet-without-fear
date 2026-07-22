/**
 * CHARACTERIZATION of KNOWN PRE-EXISTING DEFECTS in the streaming turn.
 *
 * DO NOT "fix" these tests. Each one composes the real services in the same
 * order the controller does (model -> resolution -> persistence) because both
 * defects only exist ACROSS the seams: no single service is wrong on its own,
 * so a single-service test cannot demonstrate either one.
 *
 * When a defect is genuinely fixed, the matching test here should fail. That
 * failure is the signal to delete the test, not to loosen it.
 */

import { runStreamTurnModel } from '../stream-turn-model';
import { resolveStreamTurn } from '../stream-turn-resolution';
import { saveAiTurnMessage } from '../stream-turn-persistence';
import { prisma } from '../../lib/prisma';
import { getModelCompletionWithTools, getSonnetStreamingResponse } from '../../lib/bedrock';
import { SESSION_STATE_TOOL_NAME } from '../stage-tools';

jest.mock('../../lib/prisma');

jest.mock('../../lib/bedrock', () => ({
  getModelCompletionWithTools: jest.fn().mockResolvedValue({ text: null, toolInvocations: [] }),
  getSonnetStreamingResponse: jest.fn(),
  BrainActivityCallType: { ORCHESTRATED_RESPONSE: 'ORCHESTRATED_RESPONSE' },
}));

jest.mock('../brain-service', () => ({
  brainService: { broadcastMessage: jest.fn() },
}));

jest.mock('../dispatch-handler', () => ({
  handleDispatch: jest.fn().mockResolvedValue(null),
}));

function streamOf(...events: any[]) {
  return (async function* () {
    for (const event of events) yield event;
  })();
}

const t = (text: string) => ({ type: 'text', text });

function modelParams(overrides: Record<string, unknown> = {}) {
  return {
    requestId: 'req-1',
    sessionId: 'session-1',
    turnId: 'turn-1',
    currentStage: 1,
    isInvitationPhase: false,
    userTurnCount: 1,
    prompt: { staticBlock: 's', dynamicBlock: 'd' },
    messagesWithContext: [{ role: 'user' as const, content: 'hi' }],
    emitVisibleChunk: jest.fn(),
    isClientDisconnected: () => false,
    ...overrides,
  } as any;
}

function resolutionParams(modelResult: any, overrides: Record<string, unknown> = {}) {
  return {
    requestId: 'req-1',
    sessionId: 'session-1',
    turnId: 'turn-1',
    currentStage: 1,
    isInvitationPhase: false,
    content: 'the user said this',
    history: [],
    userName: 'Ann',
    partnerName: 'Bo',
    session: { status: 'ACTIVE' },
    accumulatedText: modelResult.accumulatedText,
    metadata: modelResult.metadata,
    captured: modelResult.captured,
    emitVisibleChunk: jest.fn(),
    ...overrides,
  } as any;
}

describe('streaming turn — known pre-existing defects', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (getModelCompletionWithTools as jest.Mock).mockResolvedValue({ text: null, toolInvocations: [] });
    (prisma.message.create as jest.Mock).mockResolvedValue({ id: 'ai-1', content: 'x' });
  });

  /**
   * DEFECT 1 — a client disconnect mid-stream truncates the AI message that
   * gets persisted, and nothing records that it was cut short.
   *
   * The model service stops accumulating visible text once the client is gone
   * (the disconnect check short-circuits before accumulation), and the caller
   * then persists whatever partial text it received as a normal, complete AI
   * message. A later reader cannot tell a truncated turn from a short one.
   */
  it('CHARACTERIZATION (known defect): a mid-stream disconnect persists a truncated AI message with no marker', async () => {
    // Sanitizer timing: the first delta bails out of the thinking trap and is
    // buffered without evaluation; the second releases both; the third streams
    // normally. So the third delta is the one lost to the disconnect.
    const FIRST = 'I hear that you felt dismissed when the plans changed again. ';
    const SECOND = 'That sounds lonely. ';
    const LOST = 'It kept happening all week and nobody checked in.';
    (getSonnetStreamingResponse as jest.Mock).mockReturnValue(
      streamOf(t(FIRST), t(SECOND), t(LOST))
    );

    let disconnected = false;
    const modelResult = await runStreamTurnModel(
      modelParams({
        emitVisibleChunk: jest.fn(() => {
          disconnected = true;
        }),
        isClientDisconnected: () => disconnected,
      })
    );

    const resolution = await resolveStreamTurn(resolutionParams(modelResult));
    await saveAiTurnMessage({
      requestId: 'req-1',
      sessionId: 'session-1',
      userId: 'user-1',
      accumulatedText: resolution.accumulatedText,
      effectiveStage: 1,
      refiningNeedContext: null,
    });

    const persisted = (prisma.message.create as jest.Mock).mock.calls[0][0].data;

    // The tail of the response the model actually produced never reaches the DB.
    expect(persisted.content).not.toContain('nobody checked in');
    expect(persisted.content).toContain('I hear that you felt dismissed');
    // And it is stored as an ordinary, apparently-complete AI message.
    expect(persisted.role).toBe('AI');
    expect(persisted).not.toHaveProperty('truncated');
    expect(persisted).not.toHaveProperty('incomplete');
  });

  /**
   * DEFECT 2 — malformed boolean tool input becomes a definite `false`.
   *
   * The tool parser correctly refuses to trust a non-boolean and leaves the
   * field `undefined`. But "the model sent garbage" is then indistinguishable
   * from "the model said nothing", so resolution backfills it from the legacy
   * micro-tag parser, whose absent-tag default is `false`. The turn therefore
   * asserts a definite negative that the model never expressed.
   */
  it('CHARACTERIZATION (known quirk): malformed boolean tool input is backfilled to a definite false', async () => {
    (getModelCompletionWithTools as jest.Mock).mockResolvedValue({
      text: null,
      toolInvocations: [
        { name: SESSION_STATE_TOOL_NAME, input: { offerFeelHeardCheck: 'yes please' } },
      ],
    });
    (getSonnetStreamingResponse as jest.Mock).mockReturnValue(
      streamOf(t('Thanks for telling me that. It sounds like it landed hard for you.'))
    );

    const modelResult = await runStreamTurnModel(modelParams());
    // The parser refused the malformed value, as it should.
    expect(modelResult.metadata.offerFeelHeardCheck).toBeUndefined();

    const resolution = await resolveStreamTurn(resolutionParams(modelResult));

    // But by the time the turn is resolved it has become a definite `false`,
    // not "unknown" — the malformed-input signal is gone.
    expect(resolution.metadata.offerFeelHeardCheck).toBe(false);
  });

  it('CHARACTERIZATION (known quirk): the same definite false is emitted on the wire metadata', async () => {
    (getModelCompletionWithTools as jest.Mock).mockResolvedValue({
      text: null,
      toolInvocations: [
        { name: SESSION_STATE_TOOL_NAME, input: { offerReadyToShare: { nested: 'object' } } },
      ],
    });
    (getSonnetStreamingResponse as jest.Mock).mockReturnValue(
      streamOf(t('That makes sense, and I want to stay with it a moment longer.'))
    );

    const modelResult = await runStreamTurnModel(modelParams());
    const resolution = await resolveStreamTurn(resolutionParams(modelResult));

    // This is the object the controller serializes into the metadata /
    // text_complete / complete SSE frames.
    expect(resolution.metadata.offerReadyToShare).toBe(false);
  });
});
