-- Decision 10. Upgrade the applied target baseline without changing any user data.
-- Prisma submits the file as one transaction. Use psql -1 for a manual rehearsal.
SET LOCAL search_path = public, pg_catalog;
SET LOCAL lock_timeout = '10s';

-- mwf_definer: app.closed_individual_commitment_ids reads whether the session is closed.
GRANT SELECT (session_id) ON session_closure TO mwf_definer;
DROP POLICY IF EXISTS definer_all ON session_closure;
CREATE POLICY definer_all ON session_closure TO mwf_definer USING (true) WITH CHECK (true);

-- The migrator does not inherit the helper owner's privileges. Limit CREATE to this transaction.
GRANT CREATE ON SCHEMA app TO mwf_definer;
SET LOCAL ROLE mwf_definer;

-- APIB-3 (H3, work-3q76; decision 10, interim): whether the caller has shared a Stage 4 stance on this proposal in the
-- session — a proposal_choice row of theirs on it with shared_at set (never cleared). The proposal_choice app_select
-- policy reads a co-participant's shared stances on a proposal only for a caller of whom this holds: nobody reads the
-- partner's stance on a proposal before sharing their own on that proposal. Keyed on the rows, not on the choices_shared
-- milestone, which mwf_app may reach for itself.
-- SECURITY DEFINER (owned by mwf_definer): it answers about the caller's own rows only, and runs inside a policy on
-- the very table it reads, which a definer reads under definer_all, not the policy again.
CREATE OR REPLACE FUNCTION app.has_shared_choice_on(session uuid, proposal uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT EXISTS (SELECT 1 FROM public.proposal_choice c
                   WHERE c.session_id = has_shared_choice_on.session
                     AND c.proposal_id = has_shared_choice_on.proposal
                     AND c.user_id = app.current_user_id()
                     AND c.shared_at IS NOT NULL)
  $$;
COMMENT ON FUNCTION app.has_shared_choice_on(uuid, uuid) IS 'Whether the caller (app.current_user_id) has shared a Stage 4 stance on the proposal in the session (a proposal_choice row of theirs with shared_at): the proposal_choice app_select policy shows a co-participant''s shared stances on that proposal only to a caller who has (APIB-3; H3 work-3q76; decision 10). The caller''s own rows only; never another''s. Definer, owned by mwf_definer.';
-- mwf_app (app_access): the proposal_choice app_select policy.
REVOKE EXECUTE ON FUNCTION app.has_shared_choice_on(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.has_shared_choice_on(uuid, uuid) TO app_access;

-- Decision 10: the facts the partner's overall stance status is computed from, for every shared proposal, without the
-- decision or the note. Only to a member who has shared a stance of their own in the session, as the policy did before.
CREATE OR REPLACE FUNCTION app.partner_choice_facts(session uuid)
  RETURNS TABLE (proposal_id uuid, user_id uuid, shared_at timestamptz, replaced_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT c.proposal_id::uuid, c.user_id::uuid, c.shared_at::timestamptz, c.replaced_at::timestamptz
      FROM public.proposal_choice c
      JOIN public.proposal p ON p.id = c.proposal_id
     WHERE c.session_id = partner_choice_facts.session
       AND c.user_id <> app.current_user_id()
       AND c.shared_at IS NOT NULL
       AND app.is_member(partner_choice_facts.session)
       AND (p.shared_at IS NOT NULL OR p.created_by_user_id = app.current_user_id())
       AND EXISTS (SELECT 1 FROM public.proposal_choice mine
                    WHERE mine.session_id = partner_choice_facts.session
                      AND mine.user_id = app.current_user_id()
                      AND mine.shared_at IS NOT NULL)
  $$;
COMMENT ON FUNCTION app.partner_choice_facts(uuid) IS 'Content-free facts of co-participants'' shared Stage 4 choices on proposals the caller may see: which proposal, when shared, when replaced — never the decision or the note. For the partner''s overall stance status (decision 10). Only to a member who has shared a stance in the session. Definer, owned by mwf_definer.';
-- mwf_app (app_access): stage4-state loadStage4View.
REVOKE EXECUTE ON FUNCTION app.partner_choice_facts(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.partner_choice_facts(uuid) TO app_access;

-- After Stage 4 closes, both partners committed individual commitments are part of the closed outcome (and the
-- re-entry summary), whatever stance the viewer shared: decision 10 hides a partner stance on a proposal until the
-- viewer shares their own on it, and nobody is asked for a stance on the partner commitment. Same rule as
-- v_session_closure_items (an INDIVIDUAL_COMMITMENT, not removed, whose creator current choice is WILLING), read as
-- the definer. Ids only, and only once the session is closed and only to a member.
CREATE OR REPLACE FUNCTION app.closed_individual_commitment_ids(session uuid) RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
  AS $$
    SELECT coalesce(array_agg(pr.id ORDER BY pr.id)::uuid[], '{}')
      FROM public.proposal pr
     WHERE pr.session_id = closed_individual_commitment_ids.session
       AND pr.kind = 'INDIVIDUAL_COMMITMENT'
       AND pr.status <> 'REMOVED'
       AND app.is_member(closed_individual_commitment_ids.session)
       AND EXISTS (SELECT 1 FROM public.session_closure sc
                    WHERE sc.session_id = closed_individual_commitment_ids.session)
       AND EXISTS (SELECT 1 FROM public.proposal_choice c
                    WHERE c.proposal_id = pr.id AND c.user_id = pr.created_by_user_id
                      AND c.decision = 'WILLING' AND c.replaced_at IS NULL)
  $$;
COMMENT ON FUNCTION app.closed_individual_commitment_ids(uuid) IS 'After the session is closed: the ids of its individual commitments (not removed, creator currently WILLING), the rule of v_session_closure_items, for a member. The closed outcome and the re-entry summary show both partners commitments even where decision 10 hides the partner stance on one. Empty before the close. Ids only. Definer, owned by mwf_definer.';
-- mwf_app (app_access): stage4-store loadClosureItems.
REVOKE EXECUTE ON FUNCTION app.closed_individual_commitment_ids(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.closed_individual_commitment_ids(uuid) TO app_access;

RESET ROLE;
REVOKE CREATE ON SCHEMA app FROM mwf_definer;

-- Switch the policy before retiring the session-wide helper it used to depend on.
DROP POLICY app_select ON proposal_choice;
CREATE POLICY app_select ON proposal_choice FOR SELECT TO app_access
  USING (user_id = (SELECT app.current_user_id())
         OR (shared_at IS NOT NULL AND app.is_member(session_id) AND app.has_shared_choice_on(session_id, proposal_choice.proposal_id)
             AND EXISTS (SELECT 1 FROM proposal p WHERE p.id = proposal_choice.proposal_id)));
COMMENT ON POLICY app_select ON proposal_choice IS 'The caller''s own choices, current and replaced; a co-participant''s only the rows they shared (shared_at, per row: current, or replaced and so an earlier stance — never a row they did not share; work-k5fk.39), only once the caller has shared a stance of their own on that same proposal (app.has_shared_choice_on: APIB-3, decision 10, H3 work-3q76 — nobody reads the partner''s stances before sharing theirs; keyed on the rows, not on the self-assertable choices_shared milestone), and only on a proposal the caller may see (proposal app_select under the caller''s RLS: never a choice, or its note, on a proposal its creator has not shared; work-k5fk.32 S1) (design note §6; work-k5fk.10.7).';

SET LOCAL ROLE mwf_definer;
DROP FUNCTION IF EXISTS app.has_shared_choices(uuid);
RESET ROLE;
