/**
 * After Stage 4 closes, the closed outcome and the re-entry summary show both partners' committed items.
 * Decision 10 hides a partner's stance on a proposal until the viewer shares their own stance on it; the share gate
 * never asks a stance on an individual commitment, so the closed outcome must not depend on that stance being readable.
 *
 * Fixture STAGE4_REDESIGN_SHARED_SELECTIONS: both shared; both WILLING on "checkin"; Ada's own commitment, shared stance.
 *
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_SHARED_SELECTIONS
 */
import { isTargetShape } from '../../testing/golden/shape';
import { adaAndBob, httpAs, openTargetRun, type TargetRun, versionOf } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

const BOB_COMMITMENT = 'I will put my phone away during dinner';
const ADA_COMMITMENT = 'I will name when I am overloaded before I disappear';

describeTarget('closed outcome keeps committed items of both partners (decision 10)', () => {
  let run: TargetRun;
  let http: Awaited<ReturnType<typeof httpAs>>;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  const ada = { id: '', email: 'ada@e2e.test' };
  const bob = { id: '', email: 'bob@e2e.test' };

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_SHARED_SELECTIONS', 'closed_items_' + process.pid);
    ids = await adaAndBob(run);
    ada.id = ids.adaUser;
    bob.id = ids.bobUser;
    http = await httpAs();
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  const declineOpenNeeds = async (user: typeof ada) => {
    const res = await http(user, 'get', '/sessions/' + ids.session + '/stage4');
    expect(res.status).toBe(200);
    for (const need of res.body.data.coverageAudit.open as Array<{ id: string }>) {
      expect(
        (await http(user, 'post', '/sessions/' + ids.session + '/stage4/needs/' + need.id + '/decline')).status,
      ).toBe(200);
    }
  };

  const outcomeOf = async (user: typeof ada) => {
    const res = await http(user, 'get', '/sessions/' + ids.session + '/stage4');
    expect(res.status).toBe(200);
    return res.body.data.outcome as {
      agreements: Array<{ description: string }>;
      individualCommitments: Array<{ id: string; description: string }>;
    } | null;
  };

  it('shows each partner the other partner commitment after close', async () => {
    const [{ id: commitment }] = await run.sql<{ id: string }>(
      "INSERT INTO proposal (session_id, created_by_user_id, kind, description) VALUES ($1, $2, 'INDIVIDUAL_COMMITMENT', $3) RETURNING id::text",
      [ids.session, bob.id, BOB_COMMITMENT],
    );
    expect(
      (await http(bob, 'post', '/sessions/' + ids.session + '/stage4/proposals/' + commitment + '/share', {})).status,
    ).toBe(200);
    expect(
      (
        await http(bob, 'post', '/sessions/' + ids.session + '/stage4/proposals/' + commitment + '/selection', {
          decision: 'WILLING',
          expectedVersion: await versionOf(run, commitment),
        })
      ).status,
    ).toBe(200);
    await declineOpenNeeds(bob);
    expect((await http(bob, 'post', '/sessions/' + ids.session + '/stage4/share-selections', {})).status).toBe(200);

    const [{ id: adaCommitment }] = await run.sql<{ id: string }>(
      "SELECT id::text FROM proposal WHERE session_id = $1 AND kind = 'INDIVIDUAL_COMMITMENT' AND created_by_user_id = $2",
      [ids.session, ada.id],
    );
    expect(
      (await http(ada, 'post', '/sessions/' + ids.session + '/stage4/commitments/' + adaCommitment + '/share', {}))
        .status,
    ).toBe(200);

    const closed = await http(ada, 'post', '/sessions/' + ids.session + '/stage4/close', {});
    expect(closed.status).toBe(200);

    const adaOutcome = await outcomeOf(ada);
    const bobOutcome = await outcomeOf(bob);
    expect(adaOutcome).not.toBeNull();
    expect(bobOutcome).not.toBeNull();
    const adaItems = adaOutcome!.individualCommitments.map(c => c.description);
    const bobItems = bobOutcome!.individualCommitments.map(c => c.description);

    const adaReentry = await http(ada, 'post', '/sessions/' + ids.session + '/tending/reentry', { intent: 'revisit' });
    const bobReentry = await http(bob, 'post', '/sessions/' + ids.session + '/tending/reentry', { intent: 'revisit' });
    expect([adaReentry.status, bobReentry.status]).toEqual([201, 201]);

    expect(bobItems).toEqual(expect.arrayContaining([ADA_COMMITMENT, BOB_COMMITMENT]));
    expect(adaItems).toEqual(expect.arrayContaining([ADA_COMMITMENT, BOB_COMMITMENT]));
    expect(adaReentry.body.data.entry.summary).toContain(BOB_COMMITMENT);
    expect(bobReentry.body.data.entry.summary).toContain(ADA_COMMITMENT);
  });
});
