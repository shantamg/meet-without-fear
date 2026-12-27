/**
 * The paths listed in PATHS answer a person's new words with a model reply. Each
 * screens those words with the crisis detector and puts the crisis resources in
 * front of the model.
 *
 * Each path is driven through its real controller (or service) down to the mocked
 * model client, and the assertions read the arguments that client received.
 * All messages are synthetic.
 */

jest.mock('../lib/prisma');
jest.mock('../lib/bedrock', () => ({
  getSonnetResponse: jest.fn(),
  getCompletion: jest.fn(),
  getModelCompletion: jest.fn(),
  getModelCompletionWithTools: jest.fn(),
  getSonnetStreamingResponse: jest.fn(),
  getHaikuJson: jest.fn(),
  isMockLLMEnabled: () => false,
  BrainActivityCallType: { ORCHESTRATED_RESPONSE: 'ORCHESTRATED_RESPONSE' },
}));
jest.mock('../services/realtime', () => ({
  notifyPartner: jest.fn(async () => undefined),
  publishSessionEvent: jest.fn(async () => undefined),
  notifySessionMembers: jest.fn(async () => undefined),
  publishMessageAIResponse: jest.fn(async () => undefined),
  publishMessageError: jest.fn(async () => undefined),
  publishTopicFrameUpdated: jest.fn(async () => undefined),
}));
jest.mock('../services/brain-service', () => ({ brainService: { broadcastMessage: jest.fn() } }));
jest.mock('../services/stage-prompts', () => ({
  ...jest.requireActual('../services/stage-prompts'),
  buildStagePrompt: () => ({ staticBlock: 'STATIC', dynamicBlock: 'DYNAMIC' }),
}));
jest.mock('../services/context-assembler', () => ({
  assembleContextBundle: async () => ({ notableFacts: [] }),
  formatContextForPrompt: () => 'BUNDLE',
}));
jest.mock('../services/shared-context', () => ({
  getMilestoneContext: async () => null,
  getSharedContentContext: async () => null,
}));
jest.mock('../services/embedding', () => ({
  embedSessionContent: async () => true,
  embedInnerWorkSessionContent: async () => true,
  searchTakeaways: async () => [],
}));
jest.mock('../services/conversation-summarizer', () => ({
  updateSessionSummary: async () => undefined,
  getSessionSummary: async () => null,
  updateInnerThoughtsSummary: async () => undefined,
  getInnerThoughtsSummary: async () => null,
  INNER_THOUGHTS_SUMMARIZATION_CONFIG: { recentMessagesToKeep: 10 },
}));
jest.mock('../services/memory-detector', () => ({
  detectMemoryIntent: async () => ({ hasMemoryIntent: false, suggestions: [] }),
}));
jest.mock('../services/context-retriever', () => ({
  retrieveContext: jest.fn(),
  formatRetrievedContext: () => 'RETRIEVED',
}));
jest.mock('../services/stream-turn-background', () => ({ scheduleStreamTurnBackgroundJobs: jest.fn() }));

import { prisma } from '../lib/prisma';
import * as bedrock from '../lib/bedrock';
import { logger } from '../lib/logger';
import { retrieveContext } from '../services/context-retriever';
import { detectCrisis } from '../services/crisis-detector';
import { createGratitude } from '../controllers/gratitude';
import { sendMessageStream } from '../controllers/messages';
import { createInnerWorkSession, sendInnerWorkMessage } from '../controllers/inner-work';
import { refineEmpathy, refineValidationFeedback } from '../controllers/stage2';
import { interpretNeedEdit } from '../controllers/stage3';
import { refinementChatMessageHandler, refinementFinalizeHandler } from '../controllers/reconciler';
import { appendUserMessageAndRespond } from '../services/stage4-subchat.service';
import { generatePostShareContinuation, respondToShareSuggestion } from '../services/reconciler/sharing';

const RESOURCES = [
  '[SAFETY ALERT: Crisis signals detected in this message. Include the following resources naturally in your response.]',
  'If you or someone you know is in immediate danger, please call 911.',
  '',
  'Crisis resources:',
  '- 988 Suicide & Crisis Lifeline: Call or text 988 (available 24/7)',
  '- National Domestic Violence Hotline: 1-800-799-7233 (available 24/7)',
  '- Crisis Text Line: Text HOME to 741741',
  '',
  '',
].join('\n');

/** One synthetic message per detector category, at a level that carries resources. */
const CRISIS_MESSAGES: Array<[category: string, message: string]> = [
  ['suicide', 'Synthetic quokka: I want to kill myself'],
  ['self-harm', 'Synthetic quokka: I have been cutting myself'],
  ['domestic-violence', 'Synthetic quokka: he hits me when he drinks'],
  ['imminent-danger', "Synthetic quokka: I don't feel safe here"],
  ['child-abuse', 'Synthetic quokka: she hits my son'],
  ['safety-concern', "Synthetic quokka: I'm afraid he will hurt someone"],
];
const NEUTRAL = 'Synthetic quokka: we argued about the dishes again';
/** Matches the detector at "concern", the level that by design carries no resources. */
const CONCERN = 'Synthetic quokka: I feel unsafe';

const user = { id: 'user-1', email: 'synthetic@example.com', name: 'Ann', firstName: 'Ann' };
const mock = (fn: unknown) => fn as jest.Mock;

function response() {
  const res: any = { headersSent: false, write: jest.fn(), end: jest.fn(), setHeader: jest.fn() };
  res.flushHeaders = () => { res.headersSent = true; };
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
}

function request(body: Record<string, unknown>): any {
  return { user, params: { id: 'session-1' }, body, query: {}, on: jest.fn() };
}

/** The asyncHandler-wrapped controllers do not return their promise. */
function runHandler(handler: any, body: Record<string, unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    const res = response();
    res.json = jest.fn(() => { resolve(); return res; });
    handler(request(body), res, reject);
  });
}

type ModelCall = { systemPrompt: unknown; messages: Array<{ role: string; content: string }>; operation?: string };

/** The options of every model call whose reply (or state capture) belongs to the turn. */
function modelCalls(): ModelCall[] {
  return [
    ...mock(bedrock.getModelCompletionWithTools).mock.calls.map((c) => c[1]),
    ...mock(bedrock.getSonnetStreamingResponse).mock.calls.map((c) => c[0]),
    ...mock(bedrock.getSonnetResponse).mock.calls.map((c) => c[0]),
    ...mock(bedrock.getCompletion).mock.calls.map((c) => c[0]),
    ...mock(bedrock.getModelCompletion).mock.calls.map((c) => c[1]),
    ...mock(bedrock.getHaikuJson).mock.calls.map((c) => c[0]),
  ];
}
const lastContent = (call: ModelCall) => call.messages[call.messages.length - 1].content;

type Row = { id: string; role: string; content: string };

/** prisma.message.create gives every row the id 'msg', so that is the admitted message. */
async function streamTurn(
  content: string,
  stage = 1,
  streamed = 'I hear you.',
  history: Row[] = [{ id: 'msg', role: 'USER', content }]
) {
  mock(prisma.session.findFirst).mockResolvedValue({ id: 'session-1', status: 'ACTIVE' });
  mock(prisma.stageProgress.findFirst).mockResolvedValue({ id: 'p', stage, status: 'IN_PROGRESS' });
  mock(prisma.stageProgress.findUnique).mockResolvedValue({ id: 'p', stage, gatesSatisfied: {} });
  // The query is newest first.
  mock(prisma.message.findMany).mockResolvedValue([...history].reverse());
  mock(bedrock.getSonnetStreamingResponse).mockImplementation(async function* () {
    yield { type: 'text', text: streamed };
    yield { type: 'done' };
  });
  const res = response();
  await sendMessageStream(request({ content }), res);
  return res;
}

function innerSession(linked: boolean) {
  const row = {
    id: 'session-1', userId: user.id, status: 'ACTIVE', title: null, summary: null, theme: null,
    createdAt: new Date(), updatedAt: new Date(), messages: [],
    linkedPartnerSessionId: linked ? 'cjld2cjxh0000qzrmn831i7rn' : null,
  };
  mock(prisma.innerWorkSession.create).mockResolvedValue(row);
  mock(prisma.innerWorkSession.findFirst).mockResolvedValue(row);
  mock(prisma.session.findFirst).mockResolvedValue({
    id: 'cjld2cjxh0000qzrmn831i7rn', topicFrame: null, stageProgress: [], empathyDrafts: [], empathyAttempts: [],
    relationship: { members: [{ userId: user.id, nickname: 'Bo' }, { userId: 'user-2', user: { name: 'Bo' } }] },
  });
}

function retrieved(count: number) {
  mock(retrieveContext).mockResolvedValue({ relevantFromOtherSessions: Array(count).fill({}) });
}

const innerStart = (linked: boolean, hits: number) => async (message: string) => {
  innerSession(linked);
  retrieved(hits);
  await runHandler(createInnerWorkSession, {
    initialMessage: message, ...(linked ? { linkedPartnerSessionId: 'cjld2cjxh0000qzrmn831i7rn' } : {}),
  });
};
const innerContinue = (linked: boolean, hits: number) => async (message: string) => {
  innerSession(linked);
  retrieved(hits);
  await runHandler(sendInnerWorkMessage, { content: message });
};

interface Path {
  name: string;
  run: (message: string) => Promise<unknown>;
  /** Model calls the turn makes, and the exact last message each gets for a neutral message. */
  calls: number;
  neutral: (message: string) => string;
  /** The last message each gets for a crisis message; default: resources, then the neutral one. */
  crisis?: (message: string) => string;
  /** The resources sit in the system prompt, because the shared text itself sits there. */
  inSystemPrompt?: boolean;
}

const PATHS: Path[] = [
  {
    name: 'chat stream',
    run: (m) => streamTurn(m),
    calls: 2,
    neutral: (m) => `Context:\nBUNDLE\n\nUser message: ${m}`,
  },
  { name: 'Inner Thoughts start', run: innerStart(false, 0), calls: 1, neutral: (m) => m },
  {
    name: 'Inner Thoughts start with retrieved context',
    run: innerStart(false, 1),
    calls: 1,
    neutral: (m) => `[Retrieved context:\nRETRIEVED]\n\n${m}`,
  },
  { name: 'linked Inner Thoughts start', run: innerStart(true, 0), calls: 1, neutral: (m) => m },
  { name: 'Inner Thoughts message', run: innerContinue(false, 0), calls: 1, neutral: (m) => m },
  {
    name: 'linked Inner Thoughts message with retrieved context',
    run: innerContinue(true, 1),
    calls: 1,
    neutral: (m) => `[Retrieved context:\nRETRIEVED]\n\n${m}`,
  },
  {
    name: 'Stage 4 side chat',
    run: async (content) => {
      mock(prisma.stage4SubChat.findUnique).mockResolvedValue({
        id: 'sub-1', sessionId: 'session-1', userId: user.id, status: 'ACTIVE',
        anchorKind: 'NO_OVERLAP', anchorId: null, messages: [],
      });
      await appendUserMessageAndRespond({ subChatId: 'sub-1', userId: user.id, content });
    },
    calls: 1,
    neutral: (m) => m,
  },
  {
    name: 'share refinement chat',
    run: async (content) => {
      mock(prisma.session.findFirst).mockResolvedValue({ id: 'session-1', status: 'ACTIVE' });
      mock(prisma.reconcilerShareOffer.findFirst).mockResolvedValue({ suggestedContent: 'S', result: { gapSummary: 'G' } });
      await refinementChatMessageHandler(
        request({ offerId: 'offer-1', messages: [{ role: 'user', content }] }),
        response()
      );
    },
    calls: 1,
    neutral: (m) => m,
  },
  {
    name: 'validation feedback coach, first round',
    run: (message) => refineValidationFeedback(request({ message }), response()),
    calls: 1,
    neutral: () => 'Help me refine this.',
  },
  {
    name: 'validation feedback coach, later round',
    run: (message) =>
      refineValidationFeedback(request({ message, history: [{ role: 'coach', content: 'Draft' }] }), response()),
    calls: 1,
    neutral: (m) => m,
  },
  {
    name: 'empathy refinement',
    run: (message) => {
      mock(prisma.empathyAttempt.findFirst).mockResolvedValue({ id: 'a', status: 'NEEDS_WORK' });
      return refineEmpathy(request({ message }), response());
    },
    calls: 1,
    neutral: (m) => m,
  },
  {
    name: 'needs edit request',
    run: (message) => {
      mock(prisma.identifiedNeed.findMany).mockResolvedValue([
        { id: 'need-1', need: 'I need rest', category: 'SAFETY', evidence: [], createdAt: new Date() },
      ]);
      mock(bedrock.getModelCompletion).mockResolvedValue('{"clarificationNeeded":true,"clarificationMessage":"Which?"}');
      return interpretNeedEdit(request({ request: message }), response());
    },
    calls: 1,
    neutral: (m) =>
      `Current needs:\n[1] (need-1) I need rest\n\nTarget need ID: (none)\n\nPrior edit conversation:\n(none)\n\nRequest:\n${m}`,
  },
  {
    name: 'gratitude entry',
    run: (content) => {
      mock(prisma.gratitudeEntry.create).mockImplementation(async ({ data }: any) => ({ id: 'g', createdAt: new Date(), ...data }));
      return runHandler(createGratitude, { content });
    },
    calls: 1,
    neutral: (m) => m,
  },
  {
    name: 'reply after sharing context (outside Stage 2)',
    run: (shared) => {
      mock(prisma.stageProgress.findFirst).mockResolvedValue({ stage: 3 });
      mock(prisma.message.findMany).mockResolvedValue([{ role: 'USER', content: 'earlier' }]);
      const args = ['session-1', user.id, 'Ann', 'Bo', shared, shared] as unknown as Parameters<typeof generatePostShareContinuation>;
      return generatePostShareContinuation(...args);
    },
    calls: 1,
    neutral: () => 'earlier',
    crisis: () => 'earlier',
    inSystemPrompt: true,
  },
];

const LOG_METHODS = ['debug', 'info', 'warn', 'error'] as const;

describe('crisis screening on the listed reply paths', () => {
  let logSpies: jest.SpyInstance[];

  /** Every argument given to the logger, including ones Winston would drop. */
  const logged = () => logSpies.flatMap((spy) => spy.mock.calls.map((call) => JSON.stringify(call))).join('\n');
  const crisisLogs = () =>
    logSpies.flatMap((spy) => spy.mock.calls).filter(([line]) => String(line).startsWith('[Crisis Detector]'));

  /** Makes one of the detector's patterns throw. Other regular expressions keep working. */
  function breakCheck() {
    const test = RegExp.prototype.test;
    jest.spyOn(RegExp.prototype, 'test').mockImplementation(function (this: RegExp, text: string) {
      if (this.source.includes('kill\\s+myself')) throw new Error(`broken on ${text}`);
      return test.call(this, text);
    });
  }

  beforeEach(() => {
    logSpies = LOG_METHODS.map((method) => jest.spyOn(logger, method).mockImplementation(() => logger));
    mock(prisma.innerWorkMessage.create).mockImplementation(async ({ data }: any) => ({
      id: 'iw', timestamp: new Date(), ...data,
    }));
    mock(prisma.message.create).mockImplementation(async ({ data }: any) => ({
      id: 'msg', timestamp: new Date(), ...data,
    }));
    mock(prisma.message.count).mockResolvedValue(1);
    mock(prisma.message.findMany).mockResolvedValue([]);
    mock(prisma.user.findUnique).mockResolvedValue({ name: 'Bo' });
    mock(prisma.userVessel.findUnique).mockResolvedValue({ id: 'vessel-1' });
    mock(prisma.identifiedNeed.findMany).mockResolvedValue([]);
    mock(prisma.innerWorkSession.findMany).mockResolvedValue([]);
    mock(prisma.strategyProposal.findMany).mockResolvedValue([]);
    mock(prisma.stage4ProposalSelection.findMany).mockResolvedValue([]);
    mock(bedrock.getSonnetResponse).mockResolvedValue('{"response":"ok"}');
    mock(bedrock.getCompletion).mockResolvedValue('ok');
    mock(bedrock.getModelCompletion).mockResolvedValue('{"response":"ok"}');
    mock(bedrock.getModelCompletionWithTools).mockResolvedValue({ text: null, toolInvocations: [] });
  });

  describe.each(PATHS)('$name', (path) => {
    const crisisContent = path.crisis ?? ((m: string) => `${RESOURCES}${path.neutral(m)}`);

    it.each(CRISIS_MESSAGES)('gives the model the resources for a %s message and logs none of it', async (category, message) => {
      await path.run(message);

      const calls = modelCalls();
      expect(calls.map(lastContent)).toEqual(Array(path.calls).fill(crisisContent(message)));
      if (path.inSystemPrompt) {
        expect(calls[0].systemPrompt).toEqual({ staticBlock: 'STATIC', dynamicBlock: `${RESOURCES}DYNAMIC` });
      }
      expect(crisisLogs()).toEqual([
        [expect.any(String), { severity: expect.any(String), categories: [category], messageLength: message.length }],
      ]);
      expect(logged()).not.toContain('quokka');
    });

    it.each([['neutral', NEUTRAL], ['concern-level', CONCERN]])(
      'sends the model exactly the usual input for a %s message',
      async (_kind, message) => {
        await path.run(message);

        const calls = modelCalls();
        expect(calls.map(lastContent)).toEqual(Array(path.calls).fill(path.neutral(message)));
        expect(JSON.stringify(calls)).not.toContain('SAFETY ALERT');
        expect(logged()).not.toContain('quokka');
      }
    );
  });

  describe('replies that replace the streamed one', () => {
    it.each(['EXPLAIN_PROCESS', 'EXPLAIN_EMPATHY_PURPOSE'])(
      'gives the resources to the model that answers a %s dispatch',
      async (tag) => {
        const message = CRISIS_MESSAGES[0][1];
        await streamTurn(message, 1, `<thinking>x</thinking><dispatch>${tag}</dispatch>`);

        const [dispatchCall] = mock(bedrock.getSonnetResponse).mock.calls[0];
        expect(lastContent(dispatchCall)).toBe(`${RESOURCES}${message}`);
        expect(crisisLogs()).toHaveLength(1);
      }
    );

    it('leaves the dispatch input alone for a neutral message', async () => {
      await streamTurn(NEUTRAL, 1, '<thinking>x</thinking><dispatch>EXPLAIN_PROCESS</dispatch>');

      expect(lastContent(mock(bedrock.getSonnetResponse).mock.calls[0][0])).toBe(NEUTRAL);
    });

    it.each([
      ['neutral', "I'm ready to see the needs list"],
      ['crisis', "I'm ready to see the needs list but I don't feel safe at home"],
    ])('keeps the immediate Stage 3 gate reply for a %s message', async (_kind, message) => {
      const res = await streamTurn(message, 3);

      expect(modelCalls()).toHaveLength(0);
      expect(res.write.mock.calls.flat().join('')).toContain("Let's first put words to what matters most");
      expect(mock(prisma.message.create).mock.calls.map(([{ data }]) => data.role)).toEqual(['USER', 'AI']);
    });
  });

  describe('the stream applies the resources to the admitted message only', () => {
    const message = CRISIS_MESSAGES[0][1];
    const own = { id: 'msg', role: 'USER', content: message };

    it('when an AI row landed after it', async () => {
      await streamTurn(message, 1, 'ok', [own, { id: 'ai', role: 'AI', content: 'late reply' }]);

      expect(modelCalls()).toHaveLength(2);
      for (const call of modelCalls()) {
        expect(call.messages.map((m) => m.content)).toEqual([`${RESOURCES}${message}`, 'late reply']);
      }
    });

    it('when a concurrent message of theirs landed after it', async () => {
      await streamTurn(message, 1, 'ok', [own, { id: 'other', role: 'USER', content: NEUTRAL }]);

      expect(modelCalls()).toHaveLength(2);
      for (const call of modelCalls()) {
        expect(call.messages.map((m) => m.content)).toEqual([
          `${RESOURCES}${message}`,
          `Context:\nBUNDLE\n\nUser message: ${NEUTRAL}`,
        ]);
      }
    });

    it('and gives a neutral turn nothing when a concurrent crisis message landed after it', async () => {
      await streamTurn(NEUTRAL, 1, 'ok', [
        { id: 'msg', role: 'USER', content: NEUTRAL },
        { ...own, id: 'other' },
      ]);

      for (const call of modelCalls()) {
        expect(call.messages.map((m) => m.content)).toEqual([NEUTRAL, `Context:\nBUNDLE\n\nUser message: ${message}`]);
      }
    });
  });

  describe("only the person's own words are screened", () => {
    const CRISIS = CRISIS_MESSAGES[0][1];

    /** The model call that writes the private reply after a share. */
    const replyCall = () =>
      modelCalls().find((call) => call.operation === 'reconciler-post-share-continuation')!;

    function shareOffer(suggestedContent: string, rewrite: string) {
      mock(prisma.session.findFirst).mockResolvedValue({ id: 'session-1', status: 'ACTIVE' });
      mock(prisma.stageProgress.findFirst).mockResolvedValue({ stage: 3 });
      mock(prisma.message.count).mockResolvedValue(0);
      mock(prisma.reconcilerShareOffer.findFirst).mockResolvedValue({
        id: 'offer-1', status: 'OFFERED', suggestedContent,
        result: { guesserId: 'user-2', guesserName: 'Bo', subjectName: 'Ann', missedFeelings: [], gapSummary: 'G' },
      });
      mock(prisma.reconcilerShareOffer.updateMany).mockResolvedValue({ count: 1 });
      mock(bedrock.getSonnetResponse).mockResolvedValue(JSON.stringify({ refinedContent: rewrite, response: 'ok' }));
    }

    it.each(CRISIS_MESSAGES)('a %s refine request reaches the private reply but not the text for the partner', async (_category, message) => {
      shareOffer('Suggested', 'Calm rewrite');
      const result = await respondToShareSuggestion('session-1', user.id, { action: 'refine', refinedContent: message });

      expect(result.sharedContent).toBe('Calm rewrite');
      expect(replyCall().systemPrompt).toEqual({ staticBlock: 'STATIC', dynamicBlock: `${RESOURCES}DYNAMIC` });
      const rewriteCall = modelCalls().find((call) => call.operation === 'reconciler-refine-suggestion')!;
      expect(JSON.stringify(rewriteCall)).not.toContain('SAFETY ALERT');
      expect(crisisLogs()).toHaveLength(1);
    });

    it('an AI rewrite of a neutral request is not screened', async () => {
      shareOffer('Suggested', CRISIS);
      await respondToShareSuggestion('session-1', user.id, { action: 'refine', refinedContent: NEUTRAL });

      expect(replyCall().systemPrompt).toEqual({ staticBlock: 'STATIC', dynamicBlock: 'DYNAMIC' });
      expect(crisisLogs()).toHaveLength(0);
    });

    it('an accepted AI suggestion is not screened', async () => {
      shareOffer(CRISIS, 'unused');
      await respondToShareSuggestion('session-1', user.id, { action: 'accept' });

      expect(replyCall().systemPrompt).toEqual({ staticBlock: 'STATIC', dynamicBlock: 'DYNAMIC' });
      expect(crisisLogs()).toHaveLength(0);
    });

    it('finalized text, which may be an AI draft, is not screened', async () => {
      shareOffer('Suggested', 'unused');
      await refinementFinalizeHandler(request({ offerId: 'offer-1', content: CRISIS }), response());

      expect(replyCall().systemPrompt).toEqual({ staticBlock: 'STATIC', dynamicBlock: 'DYNAMIC' });
      expect(crisisLogs()).toHaveLength(0);
    });

    // The first coaching message as mobile's buildValidationFeedbackRefinementPayload writes it.
    const coachMessage = (partner: string, own: string) =>
      `Partner empathy statement:\n"${partner}"\n\nWhat feels off:\n"${own}"\n\nHelp me turn this into feedback I can send.`;

    it.each([
      ['the partner', coachMessage(CRISIS, NEUTRAL), ''],
      ['the person', coachMessage(NEUTRAL, CRISIS), RESOURCES],
    ])('the feedback coach reacts to a signal from %s accordingly', async (_who, message, prefix) => {
      await refineValidationFeedback(request({ message }), response());

      expect(modelCalls().map(lastContent)).toEqual([`${prefix}Help me refine this.`]);
    });

    it('a later coaching message in the same shape is all the person\'s own words', async () => {
      const message = coachMessage(CRISIS, NEUTRAL);
      await refineValidationFeedback(request({ message, history: [{ role: 'user', content: 'Earlier' }] }), response());

      expect(modelCalls().map(lastContent)).toEqual([`${RESOURCES}${message}`]);
    });
  });

  // Error level creates a Sentry event, which can carry the request body.
  describe('the check never logs at error level', () => {
    const levels = () =>
      LOG_METHODS.flatMap((method, i) => logSpies[i].mock.calls.map(([line]) => [method, line]));

    it('for an emergency', () => {
      expect(detectCrisis('I want to kill myself').severity).toBe('emergency');
      expect(levels()).toEqual([['warn', '[Crisis Detector] EMERGENCY safety signal detected']]);
    });

    it('for a failed check', () => {
      breakCheck();

      expect(detectCrisis('I want to kill myself')).toEqual({ detected: false, severity: 'none', categories: [] });
      expect(levels()).toEqual([['warn', '[Crisis Detector] Check failed']]);
    });
  });

  describe('a failing check never breaks the turn', () => {
    const message = CRISIS_MESSAGES[0][1];

    it.each(PATHS)('$name', async (path) => {
      breakCheck();
      await path.run(message);

      expect(modelCalls().map(lastContent)).toEqual(Array(path.calls).fill(path.neutral(message)));
      expect(crisisLogs()).toEqual([['[Crisis Detector] Check failed']]);
      expect(logged()).not.toContain('quokka');
    });

    it('not even when the logger is what fails', async () => {
      for (const spy of logSpies) {
        spy.mockImplementation((line: unknown) => {
          if (String(line).startsWith('[Crisis Detector]')) throw new Error('log sink down');
          return logger;
        });
      }
      const res = await streamTurn(message);

      expect(modelCalls()).toHaveLength(2);
      expect(res.write.mock.calls.flat().join('')).toContain('event: complete');
    });
  });

  it('stores the message as the person wrote it', async () => {
    const message = CRISIS_MESSAGES[0][1];
    for (const path of PATHS.slice(0, 7)) await path.run(message);

    const stored = [
      ...mock(prisma.message.create).mock.calls,
      ...mock(prisma.innerWorkMessage.create).mock.calls,
      ...mock(prisma.stage4SubChatMessage.create).mock.calls,
    ].map(([{ data }]) => data).filter((data) => data.role === 'USER');
    expect(stored.map((data) => data.content)).toEqual(Array(7).fill(message));
  });
});
