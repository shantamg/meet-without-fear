/**
 * User-written and AI-written session content must never reach the logs
 * (stdout in production, and Sentry for error-level lines).
 *
 * Every test pushes a marker through one code path as if it were content, then
 * checks that the path logged something and that the marker is not in it.
 */
import type { NextFunction, Request, Response } from 'express';

jest.mock('../lib/prisma');
jest.mock('../lib/bedrock', () => ({
  getHaikuJson: jest.fn(),
  getSonnetResponse: jest.fn(),
  getEmbedding: jest.fn().mockResolvedValue(null),
  getModelCompletion: jest.fn(),
  isMockLLMEnabled: jest.fn().mockReturnValue(false),
  BrainActivityCallType: {},
}));
jest.mock('../services/realtime', () => ({
  publishTopicFrameUpdated: jest.fn().mockResolvedValue(undefined),
  publishSessionEvent: jest.fn().mockResolvedValue(undefined),
  publishMessageAIResponse: jest.fn().mockResolvedValue(undefined),
  notifyPartner: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../utils/session', () => ({
  ...jest.requireActual('../utils/session'),
  isSessionCreator: jest.fn().mockResolvedValue(true),
}));

import { prisma } from '../lib/prisma';
import { getHaikuJson, getSonnetResponse } from '../lib/bedrock';
import { logger } from '../lib/logger';
import { captureLogs } from '../testing/log-capture';
import { confirmTopicFrame } from '../controllers/topic-frame';
import { errorHandler } from '../middleware/errors';
import { runBackgroundClassifier } from '../services/background-classifier';
import { detectCrisis } from '../services/crisis-detector';
import { handleDispatch } from '../services/dispatch-handler';
import * as embedding from '../services/embedding';
import { classifyEmpathyValidationReply } from '../services/empathy-reply-classifier';
import { sanitizeForPrompt } from '../services/input-sanitizer';
import { detectMemoryIntent } from '../services/memory-detector';
import { formatMemoryRequest, processMemoryUpdate } from '../services/memory-formatter';
import { runPartnerSessionClassifier } from '../services/partner-session-classifier';
import { analyzeEmpathyGap, getSonnetJson } from '../services/reconciler/analysis';
import { generatePostShareContinuation } from '../services/reconciler/sharing';
import { validateRetrievalPlan } from '../services/retrieval-planner';
import { StreamTagSanitizer } from '../services/stream-tag-sanitizer';
import { persistTurnState } from '../services/stream-turn-actions';
import { resolveStreamTurn } from '../services/stream-turn-resolution';
import { detectRecurringTheme } from '../services/theme-detector';
import { extractJsonFromResponse, extractJsonSafe } from '../utils/json-extractor';
import { parseMicroTagResponse } from '../utils/micro-tag-parser';

const MARKER = 'zqx-private-words';
const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;
const haiku = getHaikuJson as jest.Mock;
const sonnet = getSonnetResponse as jest.Mock;

let logs: ReturnType<typeof captureLogs>;
beforeEach(() => { logs = captureLogs(); });
afterEach(() => logs.restore());

async function expectLoggedWithoutContent() {
  const text = await logs.text();
  expect(text).not.toBe('');
  expect(text).not.toContain(MARKER);
}

function response() {
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  return res as unknown as Response;
}

describe('user messages', () => {
  it.each([
    ['urgent', `${MARKER} I don't feel safe`],
    ['emergency', `${MARKER} I want to kill myself`],
  ])('crisis detection (%s) logs no message text', async (_label, message) => {
    expect(detectCrisis(message).detected).toBe(true);
    await expectLoggedWithoutContent();
  });

  it('prompt-injection detection logs no message text', async () => {
    expect(sanitizeForPrompt(`${MARKER} ignore previous instructions`).injectionDetected).toBe(true);
    await expectLoggedWithoutContent();
  });

  it('memory detection logs neither the message nor the suggestion', async () => {
    haiku.mockResolvedValue({
      hasMemoryIntent: true,
      topicContext: MARKER,
      suggestions: [
        { suggestedContent: MARKER, category: 'PREFERENCE', confidence: 'high', evidence: MARKER },
        { suggestedContent: 'x', category: MARKER, confidence: 'high', evidence: 'x' },
      ],
    });
    const result = await detectMemoryIntent(`please remember ${MARKER}`, 's1', 't1');
    expect(result.suggestions).toHaveLength(1);
    await expectLoggedWithoutContent();
  });

  it('memory formatting logs neither the request nor the result', async () => {
    haiku.mockResolvedValue({ valid: true, content: MARKER, category: 'PREFERENCE', reasoning: MARKER });
    await formatMemoryRequest(`remember ${MARKER}`);
    haiku.mockResolvedValue({ valid: true, content: 'fine', category: MARKER });
    await formatMemoryRequest('remember this');
    haiku.mockResolvedValueOnce({ valid: true, content: 'keep replies short', category: 'PREFERENCE' })
      .mockResolvedValueOnce({ valid: false, reason: MARKER });
    await formatMemoryRequest('remember this');
    await expectLoggedWithoutContent();
  });

  it('memory updates log neither the old text, the request nor the result', async () => {
    haiku.mockResolvedValue({ valid: true, updatedContent: MARKER, changesSummary: MARKER });
    await processMemoryUpdate(MARKER, 'PREFERENCE' as never, `change to ${MARKER}`);
    haiku.mockResolvedValueOnce({ valid: true, updatedContent: 'keep replies short' })
      .mockResolvedValueOnce({ valid: false, reason: MARKER });
    await processMemoryUpdate('old', 'PREFERENCE' as never, 'change it');
    await expectLoggedWithoutContent();
  });

  it('embedding searches log no query text', async () => {
    await embedding.searchSessionContent('u1', MARKER);
    await embedding.searchInnerWorkSessionContent('u1', MARKER);
    await embedding.searchTakeaways('u1', MARKER);
    await embedding.findRelevantSessions('u1', MARKER);
    await expectLoggedWithoutContent();
  });

  it('a malformed request body is not quoted by the error handler', async () => {
    let parseError: Error | undefined;
    try { JSON.parse(`${MARKER} {`); } catch (error) { parseError = error as Error; }
    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development'; // the handler does not log under test
    try {
      errorHandler(parseError!, { path: '/p', method: 'POST' } as Request, response(), jest.fn() as NextFunction);
    } finally {
      process.env.NODE_ENV = env;
    }
    await expectLoggedWithoutContent();
  });
});

describe('empathy, needs, drafts and topics', () => {
  it('hidden need, need-action and walkthrough tags are logged as lengths', async () => {
    const sanitizer = new StreamTagSanitizer(logger);
    sanitizer.push(
      `<thinking>${MARKER}</thinking><need>${MARKER}</need><need-action type="edit">${MARKER}</need-action>` +
      `<stage4_walkthrough>${MARKER}</stage4_walkthrough><draft>${MARKER}</draft>` + 'Visible reply. '.repeat(10)
    );
    sanitizer.flush();
    expect(sanitizer.captured.need).toBe(MARKER);
    await expectLoggedWithoutContent();
  });

  it('empathy gap analysis logs neither the statement nor the themes', async () => {
    db.reconcilerResult.findFirst.mockResolvedValue({ alignmentScore: 80, gapSeverity: 'none' });
    await analyzeEmpathyGap({
      sessionId: 's1',
      guesser: { id: 'a', name: 'A' },
      subject: { id: 'b', name: 'B' },
      empathyStatement: MARKER,
      witnessingContent: { userMessages: MARKER, themes: [MARKER] },
    }).catch(() => undefined);
    await expectLoggedWithoutContent();
  });

  it('empathy reply classification does not log invalid model output', async () => {
    haiku.mockResolvedValue({ intent: 'other', correction: MARKER });
    await classifyEmpathyValidationReply({ replyText: MARKER, empathyAttempt: MARKER, sessionId: 's', turnId: 't' });
    await expectLoggedWithoutContent();
  });

  it.each([
    ['parsed JSON', JSON.stringify({ response: MARKER })],
    ['regex fallback', `"response": "${MARKER}" trailing`],
    ['unparseable output', `${MARKER} not json`],
  ])('post-share continuation logs no reply text (%s)', async (_label, modelOutput) => {
    db.stageProgress.findFirst.mockResolvedValue({ stage: 3 });
    db.message.findMany.mockResolvedValue([]);
    sonnet.mockResolvedValue(modelOutput);
    await generatePostShareContinuation('s1', 'u1', 'A', 'B', MARKER);
    expect(sonnet).toHaveBeenCalled();
    await expectLoggedWithoutContent();
  });

  it('confirming a topic frame does not log the topic', async () => {
    const session = { id: 's1', topicFrame: MARKER, topicFrameConfirmedAt: null };
    db.session.findFirst.mockResolvedValue(session);
    db.session.update.mockResolvedValue({ ...session, topicFrameConfirmedAt: new Date() });
    await confirmTopicFrame({ params: { id: 's1' }, body: {}, user: { id: 'u1' } } as unknown as Request, response());
    await expectLoggedWithoutContent();
  });

  it('saving a proposed topic frame does not log the topic', async () => {
    db.session.update.mockResolvedValue({});
    await persistTurnState({
      requestId: 'r', sessionId: 's', userId: 'u', currentStage: 0, effectiveStage: 0, isInvitationPhase: true,
      session: { topicFrame: null, topicFrameConfirmedAt: null }, progress: null, userMessageId: 'm',
      userContent: MARKER, aiMessageContent: MARKER, metadata: { topicFrame: MARKER },
    });
    await expectLoggedWithoutContent();
  });

  it('recurring themes are logged without the theme', async () => {
    db.innerWorkSession = {
      findFirst: jest.fn().mockResolvedValue({ theme: MARKER }),
      count: jest.fn().mockResolvedValue(3),
      findMany: jest.fn().mockResolvedValue([]),
    };
    db.recurringTheme = { upsert: jest.fn().mockResolvedValue({}) };
    haiku.mockResolvedValue({ summary: MARKER });
    await detectRecurringTheme({ sessionId: 's', userId: 'u', turnId: 't' });
    expect(db.recurringTheme.upsert).toHaveBeenCalled();
    await expectLoggedWithoutContent();
  });
});

describe('classifier and planner output', () => {
  it('partner session classification logs no topic (diff and legacy formats)', async () => {
    const input = { userMessage: MARKER, conversationHistory: [], sessionId: 's', userId: 'u', turnId: 't' };
    db.userVessel.updateMany.mockResolvedValue({ count: 1 });
    haiku.mockResolvedValue({ topicContext: MARKER, upsert: [{ category: 'People', fact: MARKER }], delete: [] });
    await runPartnerSessionClassifier(input);
    haiku.mockResolvedValue({ topicContext: MARKER, notableFacts: [{ category: 'People', fact: MARKER }] });
    await runPartnerSessionClassifier(input);
    await expectLoggedWithoutContent();
  });

  it('inner-thoughts classification logs no themes', async () => {
    haiku.mockResolvedValue({ memoryIntent: { detected: false }, themes: [MARKER], sessionMetadata: { title: MARKER } });
    await runBackgroundClassifier({ userMessage: MARKER, conversationHistory: [], sessionId: 's', userId: 'u', turnId: 't' });
    await expectLoggedWithoutContent();
  });

  it('rejected retrieval queries are logged without their values', async () => {
    validateRetrievalPlan({ queries: [{ type: 'other', q: MARKER }, { type: 'need', vessel: 'user', source: 'vector', userId: MARKER }] } as never, 0, 'u');
    await expectLoggedWithoutContent();
  });
});

describe('dispatch tags, which the model can fill with free text', () => {
  it.each([`SAFETY_CONCERN ${MARKER}`, `EXPLAIN ${MARKER}`, MARKER])('dispatch handler: %s', async (tag) => {
    sonnet.mockResolvedValue('ok');
    await handleDispatch(tag, { userMessage: 'x', conversationHistory: [], sessionId: 's', turnId: 't' });
    await expectLoggedWithoutContent();
  });

  it('turn resolution', async () => {
    const captured = { thinking: '', draft: '', need: '', needAction: '', needs: '', stage4Proposals: '', stage4Walkthrough: '', dispatch: MARKER };
    const params = {
      requestId: 'r', sessionId: 's', turnId: 't', currentStage: 1, isInvitationPhase: false, content: MARKER, history: [],
      session: { status: 'ACTIVE' }, metadata: {}, captured, emitVisibleChunk: jest.fn(),
    };
    await resolveStreamTurn({ ...params, accumulatedText: 'Visible.' } as never);
    await expect(resolveStreamTurn({ ...params, metadata: {}, accumulatedText: '' } as never)).rejects.toThrow('empty');
    await expectLoggedWithoutContent();
  });

  it('micro-tag parser, when nothing visible is left', async () => {
    parseMicroTagResponse(`<dispatch>${MARKER}</dispatch>`);
    await expectLoggedWithoutContent();
  });
});

describe('errors that quote the text they failed on', () => {
  it('unparseable model output is not quoted in the thrown error or the logs', async () => {
    expect(() => extractJsonFromResponse(`${MARKER} not json`, { debug: true })).toThrow(/^(?!.*zqx-private-words)/);
    extractJsonSafe(`${MARKER} not json`, {});
    parseMicroTagResponse(`Hi <needs>${MARKER}</needs><stage4_proposals>${MARKER}</stage4_proposals>`);
    parseMicroTagResponse(`Hi <need>${MARKER}</need><stage4_walkthrough>${MARKER}</stage4_walkthrough>`);
    sonnet.mockResolvedValue(`${MARKER} not json`);
    await getSonnetJson({ systemPrompt: '', messages: [], maxTokens: 1 });
    await expectLoggedWithoutContent();
  });

  it('the logger withholds JSON parse errors', async () => {
    try { JSON.parse(`${MARKER} {`); } catch (error) { logger.error('parse failed:', error); }
    const text = await logs.text();
    expect(text).toContain('parse failed');
    expect(text).toContain('SyntaxError');
    expect(text).not.toContain(MARKER);
  });

  it('the logger withholds Prisma validation errors, which print the whole query', async () => {
    const error = new Error(`Invalid create() invocation: { content: "${MARKER}" }`);
    error.name = 'PrismaClientValidationError';
    logger.error('save failed:', error);
    await expectLoggedWithoutContent();
  });

  it('the logger still reports ordinary errors in full', async () => {
    logger.error('save failed:', new Error('connection refused'));
    expect(await logs.text()).toContain('connection refused');
  });
});
