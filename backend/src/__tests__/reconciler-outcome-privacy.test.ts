/**
 * The gap severity is written by the model and stored as plain text. These
 * tests follow it, and a failed notification, from the caller to the log.
 */
import type { Request, Response } from 'express';

const mockPublish = jest.fn();
jest.mock('ably', () => {
  const Rest = jest.fn(() => ({
    channels: { get: () => ({ publish: mockPublish, presence: { get: jest.fn().mockResolvedValue({ items: [] }) } }) },
  }));
  return { __esModule: true, default: { Rest }, Rest };
});
jest.mock('../lib/prisma');
jest.mock('../lib/bedrock', () => ({
  getHaikuJson: jest.fn().mockResolvedValue({ themes: [] }),
  getSonnetResponse: jest.fn(),
  getModelCompletion: jest.fn(),
  getEmbedding: jest.fn().mockResolvedValue(null),
  BrainActivityCallType: {},
}));
jest.mock('../services/push', () => ({ sendPushNotification: jest.fn().mockResolvedValue(true) }));
jest.mock('../services/embedding', () => ({ embedSessionContent: jest.fn().mockResolvedValue(true) }));
jest.mock('../services/conversation-summarizer', () => ({ updateSessionSummary: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/empathy-status', () => ({
  buildEmpathyExchangeStatus: jest.fn().mockResolvedValue({}),
  buildEmpathyExchangeStatusForBothUsers: jest.fn().mockResolvedValue({}),
}));

import { consentToShare, resubmitEmpathy } from '../controllers/stage2';
import { getSonnetResponse } from '../lib/bedrock';
import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import * as breaker from '../services/reconciler/circuit-breaker';
import { runReconcilerForDirection } from '../services/reconciler';
import { publishSessionEvent, resetAblyClient } from '../services/realtime';
import { captureLogs } from '../testing/log-capture';

const MARKER = 'zqx-private-words';
const db = prisma as unknown as Record<string, Record<string, jest.Mock>>;
const sonnet = getSonnetResponse as jest.Mock;

let logs: ReturnType<typeof captureLogs>;
let ablyKey: string | undefined;

beforeEach(() => {
  ablyKey = process.env.ABLY_API_KEY;
  process.env.ABLY_API_KEY = 'test-api-key';
  resetAblyClient();
  mockPublish.mockReset().mockResolvedValue(undefined);
  logs = captureLogs();

  jest.spyOn(breaker, 'checkAttempts').mockResolvedValue({ shouldSkipReconciler: false, attempts: 0 } as never);
  jest.spyOn(breaker, 'incrementAttempts').mockResolvedValue(undefined as never);
  jest.spyOn(breaker, 'hasContextAlreadyBeenShared').mockResolvedValue(false);
  (prisma as unknown as { $transaction: unknown }).$transaction = jest.fn((run) => run(prisma));

  const session = {
    id: 's', status: 'ACTIVE',
    relationship: { members: ['a', 'b'].map((id) => ({ userId: id, user: { id, name: id, firstName: id } })) },
  };
  db.session.findFirst.mockResolvedValue(session);
  db.session.findUnique.mockResolvedValue(session);
  db.user.findUnique.mockImplementation(({ where }) => Promise.resolve({ id: where.id, name: where.id, firstName: where.id }));
  db.stageProgress.findFirst.mockResolvedValue({ stage: 2, status: 'IN_PROGRESS' });
  db.empathyDraft.findUnique.mockResolvedValue({ id: 'd', content: 'x', readyToShare: true });
  db.message.findMany.mockResolvedValue([{ role: 'USER', content: 'x', stage: 1, extractedEmotions: [] }]);
  db.empathyAttempt.create.mockResolvedValue({ id: 'e', status: 'HELD', content: 'x', sharedAt: new Date() });
});

afterEach(() => {
  logs.restore();
  jest.restoreAllMocks();
  if (ablyKey === undefined) delete process.env.ABLY_API_KEY;
  else process.env.ABLY_API_KEY = ablyKey;
});

function analysis(source: 'fresh' | 'cached', action = 'PROCEED') {
  db.reconcilerResult.findFirst.mockResolvedValue(source === 'fresh' ? null : {
    id: 'r', alignmentScore: 80, alignmentSummary: '', correctlyIdentified: [], gapSeverity: MARKER, gapSummary: '',
    missedFeelings: [], misattributions: [], mostImportantGap: null, recommendedAction: action, rationale: '',
    sharingWouldHelp: false, suggestedShareFocus: null,
  });
  sonnet.mockResolvedValue(JSON.stringify({
    alignment: { score: 80, summary: '', correctlyIdentified: [] },
    gaps: { severity: MARKER, summary: '', missedFeelings: [], misattributions: [], mostImportantGap: null },
    recommendation: { action, rationale: '', sharingWouldHelp: false, suggestedShareFocus: null },
    suggestedContent: 'x', reason: 'x',
  }));
}

async function call(controller: typeof consentToShare, body: object, lastLine: string): Promise<string> {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() } as unknown as Response;
  await controller({ params: { id: 's' }, body, user: { id: 'a', name: 'a' } } as unknown as Request, res);
  for (let i = 0; i < 100 && !(await logs.text()).includes(lastLine); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return logs.text();
}

describe.each(['fresh', 'cached'] as const)('a severity that is free text, %s result', (source) => {
  it('consent: neither direction logs it', async () => {
    analysis(source);
    db.empathyAttempt.findFirst.mockImplementation(({ where }) =>
      Promise.resolve(where.status ? null : { id: where.sourceUserId, status: 'ANALYZING', content: 'x', sharedAt: new Date() }));
    const text = await call(consentToShare, { consent: true }, "Updated User B's attempt");
    expect(text).toMatch(/Updated User A's attempt to READY \(alignment: 80%, gaps: unrecognized\)/);
    expect(text).toMatch(/Updated User B's attempt to READY \(alignment: 80%, gaps: unrecognized\)/);
    expect(text).not.toContain(MARKER);
  });

  it('resubmit: the single direction does not log it', async () => {
    analysis(source);
    db.empathyAttempt.findFirst.mockResolvedValue({ id: 'e', status: 'REFINING', content: 'old', revisionCount: 0, sharedAt: new Date() });
    const text = await call(resubmitEmpathy, { content: 'new' }, 'Reconciler complete');
    expect(text).toContain('alignment=80%, gaps=unrecognized');
    expect(text).not.toContain(MARKER);
  });
});

describe('a fresh reply that leaves out mostImportantGap', () => {
  beforeEach(() => {
    db.reconcilerResult.findFirst.mockResolvedValue(null);
    db.reconcilerResult.create.mockClear();
    sonnet.mockResolvedValue(JSON.stringify({
      alignment: { score: 80, summary: MARKER, correctlyIdentified: [] },
      gaps: { severity: 'none', summary: MARKER, missedFeelings: [], misattributions: [] },
      recommendation: { action: 'PROCEED', rationale: MARKER, sharingWouldHelp: false, suggestedShareFocus: null },
    }));
  });

  it('consent: both directions complete', async () => {
    db.empathyAttempt.findFirst.mockImplementation(({ where }) =>
      Promise.resolve(where.status ? null : { id: where.sourceUserId, status: 'ANALYZING', content: 'x', sharedAt: new Date() }));
    const text = await call(consentToShare, { consent: true }, "Updated User B's attempt");
    expect(text).toMatch(/Updated User A's attempt to READY \(alignment: 80%, gaps: none\)/);
    expect(text).toMatch(/Updated User B's attempt to READY \(alignment: 80%, gaps: none\)/);
    expect(db.reconcilerResult.create).toHaveBeenCalledTimes(2);
    expect(text).not.toContain(MARKER);
  });

  it('resubmit: completes', async () => {
    db.empathyAttempt.findFirst.mockResolvedValue({ id: 'e', status: 'REFINING', content: 'old', revisionCount: 0, sharedAt: new Date() });
    const text = await call(resubmitEmpathy, { content: 'new' }, 'Reconciler complete');
    expect(text).toContain('alignment=80%, gaps=none, empathyStatus=READY');
    expect(db.reconcilerResult.create).toHaveBeenCalledTimes(1);
    expect(text).not.toContain(MARKER);
  });
});

it('a failed notification is logged by class only, where it fails and where it is caught', async () => {
  analysis('cached', 'OFFER_SHARING');
  db.empathyAttempt.findFirst.mockImplementation(({ where }) =>
    Promise.resolve({ id: where.sourceUserId, status: 'ANALYZING', content: 'x', sharedAt: new Date() }));
  mockPublish.mockRejectedValue(new TypeError(`rejected payload ${MARKER}`));
  const outcome = await runReconcilerForDirection('s', 'a', 'b');
  expect(outcome.empathyStatus).toBe('AWAITING_SHARING');
  const text = await logs.text();
  expect(text).toMatch(/Failed to publish empathy\.status_updated.*TypeError/);
  expect(text).toMatch(/Failed to notify guesser of AWAITING_SHARING status.*TypeError/);
  expect(text).not.toContain(MARKER);
});

it('a failed update of the session members is logged by class only', async () => {
  // notifySessionMembers handles its own failures, so only its first line, outside its try, can reject.
  const info = logger.info;
  const spy = jest.spyOn(logger, 'info').mockImplementation(((message: string, ...rest: unknown[]) => {
    if (message.startsWith('[notifySessionMembers] Called')) throw new TypeError(MARKER);
    return (info as (...args: unknown[]) => unknown)(message, ...rest);
  }) as never);
  await publishSessionEvent('s', 'partner.stage_completed', { stage: 2 });
  const text = await logs.text();
  spy.mockRestore();
  expect(text).toMatch(/Failed to notify session members:.*TypeError/);
  expect(text).not.toContain(MARKER);
});
