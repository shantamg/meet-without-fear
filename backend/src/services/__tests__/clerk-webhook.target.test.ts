/**
 * Clerk session-end deliveries over HTTP against real Postgres, clearing tokens as mwf_worker.
 * Requires: npx tsx src/testing/golden/cli.ts build INNER_WORK_LINKED_A
 */
import { randomBytes } from 'crypto';
import request from 'supertest';
import { Webhook } from 'svix';
import { isTargetShape } from '../../testing/golden/shape';
import { adaAndBob, openTargetRun, type TargetRun } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

const A = 'ExponentPushToken[webhook-ada-phone]';
const B = 'ExponentPushToken[webhook-ada-tablet]';
const C = 'ExponentPushToken[webhook-bob-phone]';
const D = 'ExponentPushToken[webhook-bob-tablet]';

describeTarget('Clerk webhook on the target database', () => {
  let run: TargetRun;
  let app: Parameters<typeof request>[0];
  let ada: string;
  let bob: string;
  let webhook: Webhook;
  let counter = 0;
  const originalSecret = process.env.CLERK_WEBHOOK_SIGNING_SECRET;
  const originalBypass = process.env.E2E_AUTH_BYPASS;

  beforeAll(async () => {
    run = await openTargetRun('INNER_WORK_LINKED_A', 'clerk_webhook_' + process.pid);
    const ids = await adaAndBob(run);
    ada = ids.adaUser;
    bob = ids.bobUser;
    const secret = 'whsec_' + randomBytes(32).toString('base64');
    process.env.CLERK_WEBHOOK_SIGNING_SECRET = secret;
    process.env.E2E_AUTH_BYPASS = 'false';
    webhook = new Webhook(secret);
    const mod = await import('../../app');
    app = ((mod as { default?: unknown }).default ?? mod) as typeof app;
  });

  beforeEach(async () => {
    await run.sql('DELETE FROM user_device WHERE user_id IN ($1, $2)', [ada, bob]);
    await run.sql(
      'INSERT INTO user_device (user_id, push_token, push_provider, auth_session_id, last_seen_at, biometric_enabled) ' +
        "VALUES ($1, $3, 'expo', 'sess_webhook_target', now(), true), " +
        "($1, $4, 'expo', 'sess_webhook_other', now(), false), " +
        "($2, $5, 'expo', 'sess_webhook_bob', now(), false), " +
        "($2, $6, 'expo', NULL, now(), false)",
      [ada, bob, A, B, C, D],
    );
  });

  afterAll(async () => {
    if (originalSecret === undefined) delete process.env.CLERK_WEBHOOK_SIGNING_SECRET;
    else process.env.CLERK_WEBHOOK_SIGNING_SECRET = originalSecret;
    if (originalBypass === undefined) delete process.env.E2E_AUTH_BYPASS;
    else process.env.E2E_AUTH_BYPASS = originalBypass;
    if (run) await run.drop();
  });

  function delivery(type: string, session = 'sess_webhook_target') {
    return {
      body: JSON.stringify({ object: 'event', type, data: { id: session, object: 'session' } }),
      id: 'msg_db_' + ++counter,
    };
  }

  function send(d: { body: string; id: string }, valid = true) {
    const now = new Date();
    return request(app)
      .post('/webhooks/clerk')
      .set('Content-Type', 'application/json')
      .set('svix-id', d.id)
      .set('svix-timestamp', String(Math.floor(now.getTime() / 1000)))
      .set('svix-signature', valid ? webhook.sign(d.id, now, d.body) : 'v1,invalid')
      .send(d.body);
  }

  const devices = () =>
    run.sql<Record<string, unknown>>(
      'SELECT user_id::text AS user_id, push_token, push_provider::text AS push_provider, auth_session_id, ' +
        'biometric_enabled FROM user_device WHERE user_id IN ($1, $2) ORDER BY push_token NULLS FIRST',
      [ada, bob],
    );
  const tokens = async () => (await devices()).map(d => d.push_token).filter(t => t !== null);

  it.each(['session.ended', 'session.removed', 'session.revoked'])(
    '%s clears only the token bound to that session and keeps the device',
    async type => {
      const d = delivery(type);
      expect((await send(d)).status).toBe(200);
      expect(await devices()).toEqual([
        { user_id: ada, push_token: null, push_provider: null, auth_session_id: null, biometric_enabled: true },
        {
          user_id: ada,
          push_token: B,
          push_provider: 'expo',
          auth_session_id: 'sess_webhook_other',
          biometric_enabled: false,
        },
        {
          user_id: bob,
          push_token: C,
          push_provider: 'expo',
          auth_session_id: 'sess_webhook_bob',
          biometric_enabled: false,
        },
        { user_id: bob, push_token: D, push_provider: 'expo', auth_session_id: null, biometric_enabled: false },
      ]);
      expect((await send(d)).status).toBe(200);
      expect(await tokens()).toEqual([B, C, D]);
    },
  );

  it('a late event and a replay after a restart keep a token registered again under a new session', async () => {
    const ctx = await import('../../lib/request-context');
    const settings = await import('../user-settings');
    const route = await import('../../routes/clerk-webhook');
    const register = (userId: string, authSessionId: string) =>
      ctx.runWithContext({ turnId: 't', requestId: 'r', startTime: Date.now(), userId, authSessionId }, () =>
        settings.registerPushToken(A, 'ios'),
      );

    const first = delivery('session.ended');
    expect((await send(first)).status).toBe(200);
    expect(await tokens()).toEqual([B, C, D]);

    await register(ada, 'sess_webhook_new');
    route.resetClerkWebhookDeliveries();
    expect((await send(first)).status).toBe(200);
    expect((await send(delivery('session.removed'))).status).toBe(200);
    const holder = () =>
      run.sql<Record<string, unknown>>(
        'SELECT user_id::text AS user_id, auth_session_id FROM user_device WHERE push_token = $1',
        [A],
      );
    expect(await holder()).toEqual([{ user_id: ada, auth_session_id: 'sess_webhook_new' }]);

    // Another account then takes the same phone.
    await register(bob, 'sess_webhook_bob_new');
    expect((await send(delivery('session.revoked', 'sess_webhook_new'))).status).toBe(200);
    expect(await holder()).toEqual([{ user_id: bob, auth_session_id: 'sess_webhook_bob_new' }]);
  });

  it('an invalid signature clears nothing, and other events are ignored', async () => {
    expect((await send(delivery('session.ended'), false)).status).toBe(400);
    expect((await send(delivery('session.created'))).status).toBe(200);
    expect((await send(delivery('session.ended', 'sess_unknown'))).status).toBe(200);
    expect(await tokens()).toEqual([A, B, C, D]);
  });
});
