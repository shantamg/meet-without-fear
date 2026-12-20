/**
 * Finding H1 (PR #701 security check): the share-offer fallback returns the reconciler's gap analysis to its
 * subject as the offer's "reason".
 *
 * UNRUN. Written by reading only; never executed. It is expected to FAIL on head f3ba52a9 and to PASS once
 * `offer.gapDescription ||` is removed from the fallback in controllers/reconciler.ts (getShareOfferHandler).
 *
 * RECONCILER_SHOWN_B clone, app as `mwf_app` (identity binding on): the reconciler analysed Ada's unrevealed attempt
 * about Bob. Bob's stored offer is deleted (superuser, setup only), so GET /reconciler/share-offer takes the
 * generateShareOffer fallback; the model is mocked to answer with an empty `reason`.
 *
 * Asserts the safe behaviour: the whole response to Bob (every string in it) holds neither `most_important_gap` nor `gap_summary` of the
 * result about him (the request login is refused both columns: reconciler-result-columns.target.test.ts), and
 * `reason` is still a non-empty text.
 *
 * Fails today on: `expect(shown).not.toContain(gap.mostImportantGap)` (`reason` is that text).
 *
 * Run only this file (from backend/):
 *   npm run test:db -- reconciler-offer-fallback.target
 * Requires: Postgres 18 with the cluster roles; npx tsx src/testing/golden/cli.ts build RECONCILER_SHOWN_B
 *
 * Not certain by reading (a first run settles each; the test names which one failed):
 *   - that the superuser DELETE of the offer is accepted (no DELETE trigger on context_share_offer was found; its
 *     dependants cascade);
 *   - that the spy on analysis.getSonnetJson reaches sharing.ts when the call comes through the HTTP app (the same spy
 *     is relied on for a direct call in encryption-at-rest-empathy.target.test.ts, "context_share_offer
 *     offer_message / suggested_*");
 *   - that the request's AI connection may insert the new offer (session scope from the seated request).
 */

import { isTargetShape } from '../../testing/golden/shape';
import { adaAndBob, httpAs, openTargetRun, type TargetRun } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget("the share-offer fallback never returns the reconciler's analysis to its subject (H1)", () => {
  let run: TargetRun;
  let http: Awaited<ReturnType<typeof httpAs>>;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  let bob: { id: string; email: string };
  let ctx: typeof import('../../lib/request-context');

  /** The AI's reads, scoped to the run's session and acting for Bob (as encryption-at-rest-empathy's asAi). */
  const asAi = <T>(fn: () => Promise<T>): Promise<T> =>
    ctx.runWithContext({ turnId: 't', requestId: 'r', startTime: Date.now(), userId: ids.bobUser }, () =>
      ctx.withSessionScope(ids.session, async () => await fn()),
    );
  const count = async (sql: string, params: unknown[] = []) => (await run.sql<{ n: number }>(sql, params))[0].n;
  /** Every string anywhere in a response body, unescaped (JSON.stringify would escape a quote inside the gap text). */
  const stringsIn = (value: unknown): string[] =>
    typeof value === 'string'
      ? [value]
      : value && typeof value === 'object'
        ? Object.values(value as Record<string, unknown>).flatMap(stringsIn)
        : [];

  beforeAll(async () => {
    delete process.env.ABLY_API_KEY; // no realtime publication from this run, whatever the shell exports
    run = await openTargetRun('RECONCILER_SHOWN_B', `h1_offer_fallback_${process.pid}`);
    ids = await adaAndBob(run);
    bob = { id: ids.bobUser, email: 'bob@e2e.test' };
    ctx = await import('../../lib/request-context');
    http = await httpAs();
    // Setup only: the result about Bob keeps no offer, so the route takes the fallback.
    await run.sql(`DELETE FROM context_share_offer WHERE session_id = $1 AND subject_user_id = $2`, [
      ids.session,
      ids.bobUser,
    ]);
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  it('the fixture: one current result about Bob, and no offer left', async () => {
    expect(
      await count(
        `SELECT count(*)::int AS n FROM reconciler_result WHERE session_id = $1 AND subject_user_id = $2 AND superseded_at IS NULL`,
        [ids.session, ids.bobUser],
      ),
    ).toBe(1);
    expect(
      await count(`SELECT count(*)::int AS n FROM context_share_offer WHERE session_id = $1 AND subject_user_id = $2`, [
        ids.session,
        ids.bobUser,
      ]),
    ).toBe(0);
  });

  it('an empty model reason gives Bob a reason that is not the gap analysis', async () => {
    const analysis = await import('../reconciler/analysis');
    const [{ attempt }] = await run.sql<{ attempt: string }>(
      `SELECT attempt_id::text AS attempt FROM reconciler_result
       WHERE session_id = $1 AND subject_user_id = $2 AND superseded_at IS NULL`,
      [ids.session, ids.bobUser],
    );
    // The analysis as the AI reads it (decrypted): what must not reach Bob.
    const gap = await asAi(() => analysis.currentResultFor(attempt));
    expect(gap?.mostImportantGap).toEqual(expect.stringMatching(/\S/));
    expect(gap?.gapSummary).toEqual(expect.stringMatching(/\S/));

    const sonnet = jest
      .spyOn(analysis, 'getSonnetJson')
      .mockImplementation((async (o: { operation: string }) =>
        o.operation === 'reconciler-share-offer'
          ? { message: 'PROBE_H1_OFFER_MESSAGE' }
          : { suggestedContent: 'PROBE_H1_SUGGESTED', reason: '' }) as never);
    const res = await http(bob, 'get', `/sessions/${ids.session}/reconciler/share-offer`);
    const operations = sonnet.mock.calls.map(([o]) => (o as { operation?: string }).operation);
    sonnet.mockRestore();

    // The fallback ran: both model calls were made and the crafted suggestion came back.
    expect(operations.sort()).toEqual(['reconciler-share-offer', 'reconciler-share-suggestion-craft']);
    expect(res.status).toBe(200);
    expect(res.body.data.hasSuggestion).toBe(true);
    expect(res.body.data.suggestion.suggestedContent).toBe('PROBE_H1_SUGGESTED');

    // The safe behaviour: none of the analysis in what Bob receives.
    const shown = stringsIn(res.body).join('\n');
    expect(shown).not.toContain(gap!.mostImportantGap as string);
    expect(shown).not.toContain(gap!.gapSummary);
    expect(res.body.data.suggestion.reason).toEqual(expect.stringMatching(/\S/));
  });
});
