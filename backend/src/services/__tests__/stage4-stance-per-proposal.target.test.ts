/**
 * Decision 10 (interim): Stage 4 stance visibility is per proposal. After both have shared once, a partner's stance
 * on a proposal shared later shows only once the viewer has shared their own stance on that proposal.
 *
 * Fixture STAGE4_REDESIGN_SHARED_SELECTIONS: both shared; both WILLING on "checkin", both NOT_WILLING on "pause".
 *
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_SHARED_SELECTIONS
 */
import { isTargetShape } from '../../testing/golden/shape';
import { adaAndBob, httpAs, openTargetRun, type TargetRun, versionOf } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget('Stage 4 stance visibility per proposal (decision 10)', () => {
  let run: TargetRun;
  let http: Awaited<ReturnType<typeof httpAs>>;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  const ada = { id: '', email: 'ada@e2e.test' };
  const bob = { id: '', email: 'bob@e2e.test' };
  let checkin = '';

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_SHARED_SELECTIONS', 'stance_pp_' + process.pid);
    ids = await adaAndBob(run);
    ada.id = ids.adaUser;
    bob.id = ids.bobUser;
    http = await httpAs();
    for (const r of await run.sql<{ id: string; description: string }>(
      'SELECT id::text, description FROM proposal WHERE session_id = $1',
      [ids.session],
    )) {
      if (r.description.startsWith('Try a Sunday')) checkin = r.id;
    }
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  const stateOf = async (user: typeof ada) => {
    const res = await http(user, 'get', '/sessions/' + ids.session + '/stage4');
    expect(res.status).toBe(200);
    return res.body.data;
  };
  const cardOf = (state: any, proposalId: string) =>
    [...state.inventory.sharedProposals, ...state.inventory.individualCommitments].find(
      (p: { id: string }) => p.id === proposalId,
    );
  const listed = (state: any, proposalId: string) =>
    state.partnerSelections.some((s: { proposalId: string }) => s.proposalId === proposalId);
  const declineOpenNeeds = async (user: typeof ada) => {
    for (const need of (await stateOf(user)).coverageAudit.open as Array<{ id: string }>) {
      expect(
        (await http(user, 'post', '/sessions/' + ids.session + '/stage4/needs/' + need.id + '/decline')).status,
      ).toBe(200);
    }
  };

  it('hides the partner stance on a later proposal until the viewer shares their own stance on it', async () => {
    // Both shared on the fixture proposals: each sees the other's stance there.
    expect(cardOf(await stateOf(ada), checkin).partnerDecisionVisible).toBe('WILLING');

    const ctx = await import('../../lib/request-context');
    const capture = await import('../stage4-capture.service');
    const result = await ctx.runWithContext(
      { turnId: 't', requestId: 'r', startTime: Date.now(), userId: ada.id },
      () =>
        capture.captureStage4Turn({
          sessionId: ids.session,
          userId: ada.id,
          messageId: '019a0000-0000-7000-8000-0000000000ee',
          userMessage: 'ok',
          aiResponse: 'Noted.',
          structuredProposals: [
            {
              action: 'ADD',
              classification: 'PROPOSAL',
              description: 'Swap one evening chore each week for a month',
              kind: 'SHARED_PROPOSAL',
              needsAddressed: ['Partnership'],
            },
          ] as never,
        }),
    );
    expect(result.appliedOperationCount).toBe(1);
    const [{ id: fresh }] = await run.sql<{ id: string }>(
      "SELECT id::text FROM proposal WHERE session_id = $1 AND created_by_user_id = $2 AND source = 'AI_CAPTURED'",
      [ids.session, ada.id],
    );
    expect(
      (await http(ada, 'post', '/sessions/' + ids.session + '/stage4/proposals/' + fresh + '/share', {})).status,
    ).toBe(200);

    const select = (user: typeof bob, decision: string) =>
      versionOf(run, fresh).then(expectedVersion =>
        http(user, 'post', '/sessions/' + ids.session + '/stage4/proposals/' + fresh + '/selection', {
          decision,
          expectedVersion,
        }),
      );
    expect((await select(bob, 'NOT_WILLING')).status).toBe(200);
    await declineOpenNeeds(bob);
    expect((await http(bob, 'post', '/sessions/' + ids.session + '/stage4/share-selections', {})).status).toBe(200);

    // The database enforces the same rule: Ada reads none of Bob's rows on the new proposal, and still reads his
    // row on the proposal she shared on.
    const dbRows = async (user: string, proposalId: string, owner: string) =>
      (
        await run.as<{ decision: string }>(
          'mwf_app',
          user,
          'SELECT decision::text AS decision FROM proposal_choice WHERE proposal_id = $1 AND user_id = $2',
          [proposalId, owner],
        )
      ).map(r => r.decision);
    expect(await dbRows(ada.id, fresh, bob.id)).toEqual([]);
    expect(await dbRows(ada.id, checkin, bob.id)).toEqual(['WILLING']);
    expect(await dbRows(bob.id, fresh, bob.id)).toEqual(['NOT_WILLING']);
    const facts = await run.as<Record<string, unknown>>(
      'mwf_app',
      ada.id,
      'SELECT * FROM app.partner_choice_facts($1)',
      [ids.session],
    );
    expect(facts.some(f => f.proposal_id === fresh)).toBe(true);
    expect(Object.keys(facts[0]).sort()).toEqual(['proposal_id', 'replaced_at', 'shared_at', 'user_id']);

    // Ada has shared before, but not on the new proposal: Bob's stance on it stays hidden …
    const before = await stateOf(ada);
    // Bob has shared on every proposal: his overall status is unchanged by the hidden stance.
    expect(before.partnerSelectionStatus).toBe('SUBMITTED');
    expect(cardOf(before, fresh).partnerDecisionVisible).toBeUndefined();
    expect(listed(before, fresh)).toBe(false);
    // … while his stance on a proposal she did share on stays visible.
    expect(cardOf(before, checkin).partnerDecisionVisible).toBe('WILLING');
    expect(listed(before, checkin)).toBe(true);

    // Bob has shared on it, so he sees nothing new of Ada there until she shares.
    expect(cardOf(await stateOf(bob), fresh).partnerDecisionVisible).toBeUndefined();

    expect((await select(ada, 'WILLING')).status).toBe(200);
    // A private choice is not a share, in the database either.
    expect(await dbRows(ada.id, fresh, bob.id)).toEqual([]);
    expect(cardOf(await stateOf(ada), fresh).partnerDecisionVisible).toBeUndefined();
    await declineOpenNeeds(ada);
    expect((await http(ada, 'post', '/sessions/' + ids.session + '/stage4/share-selections', {})).status).toBe(200);

    const after = await stateOf(ada);
    expect(await dbRows(ada.id, fresh, bob.id)).toEqual(['NOT_WILLING']);
    expect(await dbRows(bob.id, fresh, ada.id)).toEqual(['WILLING']);
    expect(cardOf(after, fresh).partnerDecisionVisible).toBe('NOT_WILLING');
    expect(listed(after, fresh)).toBe(true);
    expect(cardOf(await stateOf(bob), fresh).partnerDecisionVisible).toBe('WILLING');
  });
});
