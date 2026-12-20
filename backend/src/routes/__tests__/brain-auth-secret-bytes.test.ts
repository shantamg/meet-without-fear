/**
 * Finding M1 (PR #701 security check): a wrong X-Dashboard-Secret with the configured secret's character length and
 * a different UTF-8 byte length makes requireDashboardAuth throw (crypto.timingSafeEqual refuses buffers of unequal
 * length) inside an async middleware that nothing catches.
 *
 * UNRUN. Written by reading only; never executed. It is expected to FAIL on head f3ba52a9 and to PASS once the
 * middleware compares byte lengths before timingSafeEqual (or compares digests) and answers 401.
 *
 * Asserts the safe behaviour: such a header is answered 401 like any other wrong secret, and the same server still
 * answers the next request.
 *
 * Fails today on the first request of the first test: no response is sent. Not known by reading which of the two
 * jest reports: the 2 s `.timeout()` error from the client, or the middleware's unhandled rejection
 * (RangeError, ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH). Either is the finding. The two control tests pass today.
 *
 * Run only this file (from the repository root):
 *   npm test --workspace=backend -- src/routes/__tests__/brain-auth-secret-bytes.test.ts
 * Requires: Node only (jest project `fast`, no database).
 *
 * Not certain by reading:
 *   - that the test client sends U+00E9 as the single byte 0xE9 and the server reads it back as one character (Node
 *     accepts \x80-\xff in a header value and encodes headers as latin1; not run). If it does not, the first test
 *     fails or passes for another reason: its first assertion checks what the server received. That assertion is
 *     reached only when the request is answered, so on the unfixed head (no answer) it does not run: there, a
 *     failure does not by itself prove the header arrived as intended.
 *   - This check does not say whether production hangs the request or ends the process; that needs the real server.
 *
 * The app, the Clerk mock and the env block are those of brain-auth.test.ts in this folder.
 */

import express from 'express';
import type { Server } from 'http';
import request from 'supertest';
import brainRoutes from '../brain';

jest.mock('@clerk/express', () => ({
  verifyToken: jest.fn(),
}));

const SECRET = 'abcdefgh';
/** Eight characters, sixteen UTF-8 bytes. */
const E_ACUTE = '\u00e9';
const SAME_CHARS_MORE_BYTES = E_ACUTE.repeat(SECRET.length);

describe('brain dashboard auth: a wrong secret of another byte length (M1)', () => {
  const originalEnv = process.env;
  let server: Server;
  let received: string[];

  beforeEach(done => {
    process.env = {
      ...originalEnv,
      NODE_ENV: 'production',
      CLERK_SECRET_KEY: 'sk_test_mock',
      DASHBOARD_API_SECRET: SECRET,
      DASHBOARD_ALLOWED_EMAILS: '',
      DASHBOARD_ALLOWED_USER_IDS: '',
      ABLY_API_KEY: '',
    };
    received = [];
    const app = express();
    // Records the header as the server read it, before the middleware under test.
    app.use((req, _res, next) => {
      received.push(String(req.headers['x-dashboard-secret'] ?? ''));
      next();
    });
    app.use('/brain', brainRoutes);
    server = app.listen(0, done);
  });

  afterEach(done => {
    server.closeAllConnections();
    server.close(() => done());
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('answers 401, and the server still serves the next request', async () => {
    const res = await request(server)
      .get('/brain/ably-token')
      .set('X-Dashboard-Secret', SAME_CHARS_MORE_BYTES)
      .timeout(2000);

    // The case was reached: the server read eight characters whose bytes outnumber the secret's.
    expect(received).toHaveLength(1);
    expect(received[0]).toHaveLength(SECRET.length);
    expect(Buffer.byteLength(received[0])).toBeGreaterThan(Buffer.byteLength(SECRET));

    expect(res.status).toBe(401);
    expect(res.body.error).toMatchObject({ code: 'UNAUTHORIZED' });

    // The correct secret passes auth; 503 is the route saying Ably is not configured (as brain-auth.test.ts).
    const next = await request(server).get('/brain/ably-token').set('X-Dashboard-Secret', SECRET).timeout(2000);
    expect(next.status).toBe(503);
  });

  it('control: a wrong secret of the same byte length is answered 401', async () => {
    const res = await request(server).get('/brain/ably-token').set('X-Dashboard-Secret', 'abcdefgX').timeout(2000);
    expect(res.status).toBe(401);
  });

  it.each([SECRET.length - 1, SECRET.length + 1])(
    'control: %i non-ASCII characters (another character length) are answered 401',
    async n => {
      const res = await request(server)
        .get('/brain/ably-token')
        .set('X-Dashboard-Secret', E_ACUTE.repeat(n))
        .timeout(2000);
      expect(res.status).toBe(401);
    },
  );
});
