/**
 * Finding M9 (PR #701 security check): rows derived from a leaver's private content survive account deletion.
 * The walk (app.anonymize_user_in_session, step 3) deletes the leaver's OWN unrevealed attempts with what hangs
 * off them. The reconciler's result about the leaver and the share offer made to the leaver hang off the PARTNER's
 * attempt, so they stay. Both hold model text drawn from the leaver's private chat (missed_feelings,
 * suggested_share_content, the offer's suggested_content).
 *
 * UNRUN. Written by reading only; never executed. The second test is expected to FAIL on head f3ba52a9 and to PASS
 * once the walk also deletes reconciler_result rows whose subject is the leaver (their offers cascade).
 *
 * RECONCILER_SHOWN_B clone, app as `mwf_app` (identity binding on): the reconciler analysed Ada's unrevealed
 * attempt about Bob and offered Bob a share. Bob deletes his account (DELETE /auth/me).
 *
 * Asserts the safe behaviour: after the deletion no reconciler result and no share offer about Bob is left in the
 * session. It does not assert what happens to Ada's own attempt, which is her content.
 *
 * Fails today on: `expect(await derived()).toEqual({ results: 0, offers: 0 })` (received: 1 and 1).
 *
 * Run only this file (from backend/):
 *   npm run test:db -- deletion-derived-rows.target
 * Requires: Postgres 18 with the cluster roles; npx tsx src/testing/golden/cli.ts build RECONCILER_SHOWN_B
 *
 * Not certain by reading (a first run settles each; the test names which one failed):
 *   - that the fixture holds exactly one result and one offer about Bob (the first test reports it;
 *     reconciler-result-columns.target.test.ts asserts the one result on the same fixture; the scenario seeds the offer as OFFERED);
 *   - that DELETE /auth/me answers 200 on this fixture: the existing account-deletion test
 *     (deletion-retention.target.test.ts, "account deletion: the walk as the job") runs on TOMBSTONE_READY, not on a
 *     Stage 2 session. The setup is the same (CLERK_SECRET_KEY empty, E2E auth bypass),
 *     plus ABLY_API_KEY removed so that the partner notification of a live session publishes nothing.
 *
 * Not covered here: the other leftovers the finding lists (the leaver's unshared proposals and their revisions,
 * needs whose only share is revoked, invitation.invitee_name, empathy_review drafts). Each needs one more count of
 * the same shape on a fixture that has such rows.
 */

import { isTargetShape } from '../../testing/golden/shape';
import { adaAndBob, httpAs, openTargetRun, type TargetRun } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(240_000);

describeTarget("account deletion removes the analysis and offers derived from the leaver's private chat (M9)", () => {
  let run: TargetRun;
  let http: Awaited<ReturnType<typeof httpAs>>;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  let bob: { id: string; email: string };

  /** The rows about Bob that hang off Ada's attempt. Counts only: their text columns are app-encrypted. */
  const derived = async () =>
    (
      await run.sql<{ results: number; offers: number }>(
        `SELECT (SELECT count(*)::int FROM reconciler_result WHERE session_id = $1 AND subject_user_id = $2) AS results,
                (SELECT count(*)::int FROM context_share_offer WHERE session_id = $1 AND subject_user_id = $2) AS offers`,
        [ids.session, ids.bobUser],
      )
    )[0];
  const count = async (sql: string, params: unknown[] = []) => (await run.sql<{ n: number }>(sql, params))[0].n;

  beforeAll(async () => {
    process.env.CLERK_SECRET_KEY = '';
    // The session is live, so the deletion notifies the partner: with no key, under the E2E bypass, realtime
    // publishes nothing (services/realtime.ts shouldSkipAblyInE2E), whatever the shell exports.
    delete process.env.ABLY_API_KEY;
    run = await openTargetRun('RECONCILER_SHOWN_B', `m9_derived_rows_${process.pid}`);
    ids = await adaAndBob(run);
    bob = { id: ids.bobUser, email: 'bob@e2e.test' };
    http = await httpAs();
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  it("the fixture: one result and one offer about Bob, both on Ada's unrevealed attempt", async () => {
    expect(await derived()).toEqual({ results: 1, offers: 1 });
    expect(
      await run.sql(
        `SELECT a.author_user_id::text AS author, a.revealed_at IS NULL AS unrevealed
         FROM reconciler_result r JOIN empathy_attempt a ON a.id = r.attempt_id
         WHERE r.session_id = $1 AND r.subject_user_id = $2`,
        [ids.session, ids.bobUser],
      ),
    ).toEqual([{ author: ids.adaUser, unrevealed: true }]);
  });

  it('after Bob deletes his account, no result or offer about him is left', async () => {
    const res = await http(bob, 'delete', '/auth/me');
    expect(res.status).toBe(200);

    // The walk ran: Bob is a tombstone and his private chat is gone (the designed deletes).
    expect(
      await run.sql(`SELECT email, deleted_at IS NOT NULL AS deleted FROM "user" WHERE id = $1`, [bob.id]),
    ).toEqual([{ email: `deleted+${bob.id}@invalid`, deleted: true }]);
    expect(
      await count(`SELECT count(*)::int AS n FROM conversation WHERE session_id = $1 AND user_id = $2`, [
        ids.session,
        ids.bobUser,
      ]),
    ).toBe(0);

    // The safe behaviour: nothing derived from his private chat is left either.
    expect(await derived()).toEqual({ results: 0, offers: 0 });
  });
});
