import { createHmac, randomBytes } from 'crypto';
import { gzipSync } from 'zlib';

const mockQuery = jest.fn();
const mockExecute = jest.fn();
const mockAppQuery = jest.fn();
jest.mock('../../lib/prisma', () => {
  const appClient = {
    $queryRaw: (...args: unknown[]) => mockAppQuery(...args),
    $executeRaw: (...args: unknown[]) => mockAppQuery(...args),
  };
  return {
    __esModule: true,
    prisma: appClient,
    default: appClient,
    getAiPrisma: () => appClient,
    getAuthPrisma: () => appClient,
    getOpsPrisma: () => appClient,
    getWorkerPrisma: () => ({
      $queryRaw: (...args: unknown[]) => mockQuery(...args),
      $executeRaw: (...args: unknown[]) => mockExecute(...args),
    }),
  };
});

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../lib/logger', () => ({ logger: mockLogger }));

import request from 'supertest';
import app from '../../app';
import { resetClerkWebhookDeliveries, warnIfClerkWebhookUnavailable } from '../clerk-webhook';

const key = randomBytes(32);
const secret = 'whsec_' + key.toString('base64');
const USER = '01900000-0000-7000-8000-000000000002';
const TOKEN = 'ExponentPushToken[private-token]';
const SESSION = 'sess_private_session';
const originalSecret = process.env.CLERK_WEBHOOK_SIGNING_SECRET;

function event(type = 'session.ended', id = SESSION): string {
  // Non-canonical whitespace: the signature must cover the bytes as sent.
  return JSON.stringify({ object: 'event', type, data: { id, object: 'session' } }, null, 2) + '\n';
}

function signed(body: string, opts: { id?: string; offset?: number; signingKey?: Buffer } = {}) {
  const id = opts.id ?? 'msg_' + randomBytes(8).toString('hex');
  const timestamp = String(Math.floor(Date.now() / 1000) + (opts.offset ?? 0));
  const signature = createHmac('sha256', opts.signingKey ?? key)
    .update(`${id}.${timestamp}.${body}`)
    .digest('base64');
  return { 'svix-id': id, 'svix-timestamp': timestamp, 'svix-signature': 'v1,' + signature };
}

function deliver(body: string, headers: Record<string, string> = signed(body), path = '/webhooks/clerk') {
  return request(app).post(path).set('Content-Type', 'application/json').set(headers).send(body);
}

beforeEach(() => {
  process.env.CLERK_WEBHOOK_SIGNING_SECRET = secret;
  resetClerkWebhookDeliveries();
  mockQuery.mockReset().mockResolvedValue([{ user_id: USER, push_token: TOKEN }]);
  mockExecute.mockReset().mockResolvedValue(1);
  mockAppQuery.mockReset();
});
afterAll(() => {
  if (originalSecret === undefined) delete process.env.CLERK_WEBHOOK_SIGNING_SECRET;
  else process.env.CLERK_WEBHOOK_SIGNING_SECRET = originalSecret;
});

describe('POST /webhooks/clerk', () => {
  it.each(['session.ended', 'session.removed', 'session.revoked'])(
    'accepts a signed %s without user authentication and clears that session as the worker',
    async type => {
      const res = await deliver(event(type));
      expect(res.status).toBe(200);
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(mockQuery.mock.calls[0][1]).toBe(SESSION);
      expect(mockExecute).toHaveBeenCalledTimes(1);
      expect(mockExecute.mock.calls[0].slice(1)).toEqual([USER, TOKEN, SESSION]);
      expect(mockAppQuery).not.toHaveBeenCalled();
    },
  );

  it('is mounted at the root only', async () => {
    for (const path of ['/api/webhooks/clerk', '/api/v1/webhooks/clerk']) {
      expect((await deliver(event(), signed(event()), path)).status).not.toBe(200);
    }
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects a bad signature and a changed body', async () => {
    const body = event();
    expect((await deliver(body, signed(body, { signingKey: randomBytes(32) }))).status).toBe(400);
    expect((await deliver(event('session.ended', 'sess_other'), signed(body))).status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects an unsigned delivery', async () => {
    expect((await deliver(event(), {})).status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it.each(['svix-id', 'svix-timestamp', 'svix-signature'])('rejects a delivery missing %s', async name => {
    const body = event();
    const headers: Record<string, string> = { ...signed(body) };
    delete headers[name];
    expect((await deliver(body, headers)).status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it.each([
    ['stale', -6 * 60],
    ['future', 6 * 60],
  ])('rejects a correctly signed delivery with a %s timestamp', async (_label, offset) => {
    const body = event();
    expect((await deliver(body, signed(body, { offset }))).status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('acknowledges and ignores other signed event types', async () => {
    expect((await deliver(event('session.created'))).status).toBe(200);
    expect((await deliver(JSON.stringify({ type: 'user.deleted', data: {} }))).status).toBe(200);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it.each([
    ['signed invalid JSON', '{"private":'],
    ['signed null', 'null'],
    ['missing session id', JSON.stringify({ type: 'session.ended', data: {} })],
    ['invalid session id', event('session.revoked', 'not a session')],
  ])('rejects %s', async (_label, body) => {
    expect((await deliver(body)).status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('processes a repeated delivery once, and verifies every repeated delivery', async () => {
    const body = event();
    const headers = signed(body);
    const results = await Promise.all([deliver(body, headers), deliver(body, headers)]);
    expect(results.map(r => r.status)).toEqual([200, 200]);
    expect((await deliver(body, headers)).status).toBe(200);
    expect(mockQuery).toHaveBeenCalledTimes(1);

    expect((await deliver(body, { ...headers, 'svix-signature': 'v1,invalid' })).status).toBe(400);
  });

  it('returns 500 on a database failure and lets the same delivery retry, without logging private data', async () => {
    const body = event();
    const headers = signed(body);
    mockExecute.mockRejectedValueOnce(new Error(`failed ${TOKEN} ${SESSION}`));
    const failed = await deliver(body, headers);
    expect(failed.status).toBe(500);
    expect((await deliver(body, headers)).status).toBe(200);
    expect(mockExecute).toHaveBeenCalledTimes(2);

    const output = JSON.stringify(Object.values(mockLogger).flatMap(fn => fn.mock.calls)) + JSON.stringify(failed.body);
    for (const value of [TOKEN, SESSION, USER, secret, headers['svix-id'], headers['svix-signature']]) {
      expect(output).not.toContain(value);
    }
  });

  it.each([undefined, ''])('refuses every delivery when the secret is %p and warns at startup', async value => {
    if (value === undefined) delete process.env.CLERK_WEBHOOK_SIGNING_SECRET;
    else process.env.CLERK_WEBHOOK_SIGNING_SECRET = value;
    expect((await deliver(event())).status).toBe(503);
    expect(mockQuery).not.toHaveBeenCalled();
    expect(() => warnIfClerkWebhookUnavailable()).not.toThrow();
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('CLERK_WEBHOOK_SIGNING_SECRET'));
    expect((await request(app).get('/health')).status).toBe(200);
  });

  it('refuses a malformed secret without logging it', async () => {
    process.env.CLERK_WEBHOOK_SIGNING_SECRET = 'private-malformed-secret';
    warnIfClerkWebhookUnavailable();
    expect((await deliver(event())).status).toBe(503);
    expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain('private-malformed-secret');
  });

  it('refuses compressed and oversized bodies', async () => {
    const body = event();
    const compressed = await request(app)
      .post('/webhooks/clerk')
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'gzip')
      .set(signed(body))
      .send(gzipSync(Buffer.from(body)));
    expect(compressed.status).toBe(415);

    const large = JSON.stringify({ type: 'user.updated', data: { text: 'x'.repeat(257 * 1024) } });
    expect((await deliver(large)).status).toBe(413);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});
