/**
 * A partner who hides their activity shows no stage start and finish times,
 * in the session state, the progress route and the session list.
 * Requires: npx tsx src/testing/golden/cli.ts build FEEL_HEARD_B
 */
import { isTargetShape } from '../../testing/golden/shape';
import { adaAndBob, httpAs, openTargetRun, type TargetRun } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget('partner stage times and hidden activity', () => {
  let run: TargetRun;
  let http: Awaited<ReturnType<typeof httpAs>>;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;

  beforeAll(async () => {
    run = await openTargetRun('FEEL_HEARD_B', 'partner_progress_' + process.pid);
    ids = await adaAndBob(run);
    http = await httpAs();
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  it('returns null for the hidden partner stage times in all three routes, and keeps the caller own times', async () => {
    const ada = { id: ids.adaUser, email: 'ada@e2e.test' };
    const bob = { id: ids.bobUser, email: 'bob@e2e.test' };
    const read = async (viewer: typeof ada) => {
      const state = await http(viewer, 'get', '/sessions/' + ids.session + '/state');
      const progress = await http(viewer, 'get', '/sessions/' + ids.session + '/progress');
      const list = await http(viewer, 'get', '/sessions');
      expect([state.status, progress.status, list.status]).toEqual([200, 200, 200]);
      const item = list.body.data.items.find((s: { id: string }) => s.id === ids.session);
      return [state.body.data.progress, progress.body.data, item];
    };
    const setBob = async (showActivityStatus: boolean) => {
      const res = await http(bob, 'patch', '/auth/me/privacy-preferences', { showActivityStatus });
      expect(res.status).toBe(200);
    };

    await setBob(true);
    const visible = await read(ada);
    const bobBefore = await read(bob);
    for (const p of visible) {
      expect(typeof p.partnerProgress.startedAt).toBe('string');
    }
    await setBob(false);
    const hidden = await read(ada);
    hidden.forEach((p, i) => {
      expect(p.partnerProgress.startedAt).toBeNull();
      expect(p.partnerProgress.completedAt).toBeNull();
      const before = visible[i].partnerProgress.milestones as Record<string, unknown> | undefined;
      if (before === undefined) {
        expect(p.partnerProgress.milestones).toBeUndefined();
      } else {
        expect(p.partnerProgress.milestones).toEqual(
          Object.fromEntries(Object.entries(before).map(([key, value]) => [key, value === true ? true : null])),
        );
      }
      expect(p.partnerProgress.stage).toBe(visible[i].partnerProgress.stage);
      expect(p.partnerProgress.status).toBe(visible[i].partnerProgress.status);
      expect(p.myProgress).toEqual(visible[i].myProgress);
    });

    // Bob still sees his own times, and Ada's: hiding is not reciprocal.
    const bobAfter = await read(bob);
    bobAfter.forEach((p, i) => {
      expect(p.myProgress).toEqual(bobBefore[i].myProgress);
      expect(typeof p.partnerProgress.startedAt).toBe('string');
    });

    await setBob(true);
    const shownAgain = await read(ada);
    shownAgain.forEach((p, i) => {
      expect(p.partnerProgress).toEqual(visible[i].partnerProgress);
    });
  });

  it('tells the session state reader whether the partner shows activity', async () => {
    const ada = { id: ids.adaUser, email: 'ada@e2e.test' };
    const bob = { id: ids.bobUser, email: 'bob@e2e.test' };
    const activity = async (viewer: typeof ada) =>
      (await http(viewer, 'get', '/sessions/' + ids.session + '/state')).body.data.session.partnerShowsActivity;
    expect((await http(bob, 'patch', '/auth/me/privacy-preferences', { showActivityStatus: false })).status).toBe(200);
    expect(await activity(ada)).toBe(false);
    expect(await activity(bob)).toBe(true);
    expect((await http(bob, 'patch', '/auth/me/privacy-preferences', { showActivityStatus: true })).status).toBe(200);
    expect(await activity(ada)).toBe(true);
  });
  it('nulls the partner milestone timestamps in the progress response when the partner hides activity', async () => {
    const ada = { id: ids.adaUser, email: 'ada@e2e.test' };
    const bob = { id: ids.bobUser, email: 'bob@e2e.test' };
    for (const key of ['empathy_validated', 'needs_confirmed']) {
      await run.sql(
        'INSERT INTO participant_milestone (session_id, user_id, milestone_key) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [ids.session, bob.id, key],
      );
    }
    const setBob = async (showActivityStatus: boolean) => {
      expect((await http(bob, 'patch', '/auth/me/privacy-preferences', { showActivityStatus })).status).toBe(200);
    };
    const progress = async (user: typeof ada) => {
      const res = await http(user, 'get', '/sessions/' + ids.session + '/progress');
      expect(res.status).toBe(200);
      return res.body.data;
    };
    try {
      await setBob(true);
      const visible = await progress(ada);
      expect(visible.partnerProgress.stage).toBe(3);
      expect(typeof visible.partnerProgress.milestones.needs_confirmed).toBe('string');

      await setBob(false);
      const hidden = await progress(ada);
      expect(hidden.partnerProgress.milestones).toEqual({ needs_confirmed: null });
      expect(hidden.partnerProgress.stage).toBe(3);
      expect(typeof (await progress(bob)).myProgress.milestones.needs_confirmed).toBe('string');
    } finally {
      await setBob(true);
    }
  });
});
