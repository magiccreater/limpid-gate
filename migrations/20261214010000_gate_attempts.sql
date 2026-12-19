-- gate evaluator over the ledger: revisions, server-assigned attempts, decisions (T-007)
--
-- 1. evidence gains external_id (GitHub's check-run id for CI) and counts.
--    counts = false marks a late result stored for audit only: a CI run older
--    (lower GitHub id) than one already recorded for the same check from the
--    same producer. Both are part of an attempt's identity, so neither can
--    change after insert. A CI check is identified by (producer app, name):
--    two apps reporting a check with the same name are separate evidence.
-- 2. pull_requests gains current_revision_id (the revision the PR is judged
--    by now) and ledger_version, bumped by every evidence or sign-off change
--    on any of its revisions. A decision is appended only for the current
--    revision and only if nothing changed since the evaluation read its
--    snapshot, so a delayed evaluation can never record an outdated verdict.
-- 3. Server-only helpers (service_role only, like T-006's):
--    limpid_sync_revision     upsert installation, repo, PR and revision
--    limpid_record_ci_run     one evidence attempt per GitHub check run
--    limpid_start_attempt     next attempt for a scan or model review
--    limpid_finish_attempt    record an attempt's result (old attempts too)
--    limpid_revision_snapshot evidence, sign-off and version, read at once
--    limpid_record_decision   append a decision when it changed and is current
--    Attempt numbers are taken while the pull request's row is locked, so two
--    concurrent callers never get the same number (plan rule 2).

-- ---------- 1. evidence: external id and counts ----------

alter table public.evidence
  add column external_id text check (external_id is null or external_id <> ''),
  add column counts boolean not null default true;

create unique index evidence_external_idx on public.evidence (revision_id, kind, source, producer_app_id, external_id)
  where external_id is not null;

-- Attempt numbers are per stream: (kind, source) plus the producer for CI. NULLS NOT DISTINCT keeps
-- scans and model reviews (no producer) unique per (kind, source) as before.
alter table public.evidence add constraint evidence_ci_has_producer check (kind <> 'ci_check' or producer_app_id is not null);
alter table public.evidence drop constraint evidence_revision_id_kind_source_attempt_num_key;
alter table public.evidence add constraint evidence_stream_attempt_key
  unique nulls not distinct (revision_id, kind, source, producer_app_id, attempt_num);

create or replace function public.limpid_evidence_guard() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  if old.status in ('pass', 'fail', 'error') then
    raise exception 'limpid: evidence % is final (%); % refused', old.id, old.status, lower(tg_op)
      using errcode = 'P0001';
  end if;
  if tg_op = 'DELETE' then
    raise exception 'limpid: evidence is never deleted; mark it error instead'
      using errcode = 'P0001';
  end if;
  if (new.installation_id, new.revision_id, new.kind, new.source, new.attempt_num, new.created_at, new.model_id, new.producer_app_id, new.external_id, new.counts)
     is distinct from
     (old.installation_id, old.revision_id, old.kind, old.source, old.attempt_num, old.created_at, old.model_id, old.producer_app_id, old.external_id, old.counts) then
    raise exception 'limpid: an evidence attempt''s identity can''t change'
      using errcode = 'P0001';
  end if;
  if old.status = 'running' and new.status = 'pending' then
    raise exception 'limpid: evidence % can''t go back from running to pending', old.id
      using errcode = 'P0001';
  end if;
  new.completed_at := case when new.status in ('pass', 'fail', 'error') then now() end;
  return new;
end
$$;

-- ---------- 2. current revision and ledger version ----------

alter table public.pull_requests
  add column current_revision_id bigint,
  add column ledger_version bigint not null default 0;

-- Any evidence or sign-off change on a revision bumps its PR's ledger_version.
create function public.limpid_bump_ledger_version() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  update public.pull_requests p
     set ledger_version = p.ledger_version + 1
   where p.id = (select v.pr_id from public.revisions v where v.id = new.revision_id);
  return null;
end
$$;
revoke all on function public.limpid_bump_ledger_version() from public;

create trigger evidence_bump_version after insert or update on public.evidence
  for each row execute function public.limpid_bump_ledger_version();
create trigger signoffs_bump_version after insert on public.signoffs
  for each row execute function public.limpid_bump_ledger_version();

-- ---------- 3. helpers ----------

-- Upsert the installation, repo and pull request, make the revision (pr, head,
-- base, policy version) the PR's current one, creating it if new, and return
-- it. eligible_since is null when this is the PR's first revision for this
-- head: every CI run on the head can count. Otherwise (the base or the policy
-- changed on the same head) only runs started at or after that time can count.
create function public.limpid_sync_revision(
  p_installation bigint, p_account text, p_github_repo_id bigint, p_full_name text,
  p_pr integer, p_head text, p_base text, p_policy_version text)
  returns table (revision_id bigint, pr_id bigint, installation_id bigint, eligible_since timestamptz)
  language plpgsql
  set search_path = ''
as $$
#variable_conflict use_column
declare
  inst_id bigint;
  r_id bigint;
  p_id bigint;
  rev public.revisions;
  earlier boolean;
begin
  insert into public.installations (github_installation_id, account_login)
  values (p_installation, p_account)
  on conflict (github_installation_id) do nothing;
  select i.id into inst_id from public.installations i where i.github_installation_id = p_installation;

  insert into public.repos as r (installation_id, github_repo_id, full_name, policy_version)
  values (inst_id, p_github_repo_id, p_full_name, p_policy_version)
  on conflict (installation_id, github_repo_id)
    do update set full_name = excluded.full_name, policy_version = excluded.policy_version
  returning r.id into r_id;

  -- The upsert locks the PR row until the transaction ends.
  insert into public.pull_requests as p (installation_id, repo_id, number, current_head_sha)
  values (inst_id, r_id, p_pr, p_head)
  on conflict (repo_id, number)
    do update set current_head_sha = excluded.current_head_sha, state = 'open', updated_at = now()
  returning p.id into p_id;

  insert into public.revisions (installation_id, pr_id, head_sha, base_sha, policy_version)
  values (inst_id, p_id, p_head, p_base, p_policy_version)
  on conflict (pr_id, head_sha, base_sha, policy_version) do nothing;
  select * into rev from public.revisions v
   where v.pr_id = p_id and v.head_sha = p_head and v.base_sha = p_base and v.policy_version = p_policy_version;

  update public.pull_requests p set current_revision_id = rev.id where p.id = p_id;

  select exists (select 1 from public.revisions o where o.pr_id = p_id and o.head_sha = p_head and o.id < rev.id) into earlier;
  return query select rev.id, p_id, inst_id, case when earlier then rev.created_at end;
end
$$;

-- Lock the revision's pull request row (serializes attempt numbering per PR).
create function public.limpid_lock_revision(p_revision bigint) returns public.revisions
  language plpgsql
  set search_path = ''
as $$
declare
  rev public.revisions;
begin
  select * into rev from public.revisions v where v.id = p_revision;
  if not found then
    raise exception 'limpid: no revision %', p_revision using errcode = '22023';
  end if;
  perform 1 from public.pull_requests p where p.id = rev.pr_id for update;
  return rev;
end
$$;

-- One evidence attempt per GitHub check run of the check (p_producer, p_source).
-- A new run gets the next attempt number; a run older than one already recorded
-- for that check is stored with counts = false. A known run's status only moves forward.
create function public.limpid_record_ci_run(
  p_revision bigint, p_source text, p_producer bigint, p_check_run_id bigint, p_status text)
  returns table (evidence_id bigint, attempt_num integer, counts boolean)
  language plpgsql
  set search_path = ''
as $$
#variable_conflict use_column
declare
  rev public.revisions;
  e public.evidence;
  newest bigint;
  last_attempt integer;
begin
  if p_status not in ('pending', 'running', 'pass', 'fail', 'error') then
    raise exception 'limpid: unknown evidence status %', p_status using errcode = '22023';
  end if;
  if p_producer is null then
    raise exception 'limpid: a CI run needs its producer app id' using errcode = '22023';
  end if;
  rev := public.limpid_lock_revision(p_revision);

  select * into e from public.evidence x
   where x.revision_id = p_revision and x.kind = 'ci_check' and x.source = p_source
     and x.producer_app_id = p_producer and x.external_id = p_check_run_id::text;
  if found then
    if e.status not in ('pass', 'fail', 'error') and e.status <> p_status
       and not (e.status = 'running' and p_status = 'pending') then
      update public.evidence x set status = p_status where x.id = e.id;
    end if;
    return query select e.id, e.attempt_num, e.counts;
    return;
  end if;

  select max(x.external_id::bigint), coalesce(max(x.attempt_num), 0) into newest, last_attempt
    from public.evidence x
   where x.revision_id = p_revision and x.kind = 'ci_check' and x.source = p_source and x.producer_app_id = p_producer;

  return query
  insert into public.evidence as x (installation_id, revision_id, kind, source, producer_app_id, attempt_num, status, external_id, counts)
  values (rev.installation_id, p_revision, 'ci_check', p_source, p_producer, last_attempt + 1, p_status, p_check_run_id::text,
          newest is null or p_check_run_id > newest)
  returning x.id, x.attempt_num, x.counts;
end
$$;

-- Start the next attempt of a scan or model review (kind, source) on a revision.
create function public.limpid_start_attempt(p_revision bigint, p_kind text, p_source text, p_model_id text default null)
  returns table (evidence_id bigint, attempt_num integer)
  language plpgsql
  set search_path = ''
as $$
#variable_conflict use_column
declare
  rev public.revisions;
begin
  if p_kind = 'ci_check' then
    raise exception 'limpid: CI evidence is recorded per check run (limpid_record_ci_run)' using errcode = '22023';
  end if;
  rev := public.limpid_lock_revision(p_revision);
  return query
  insert into public.evidence as x (installation_id, revision_id, kind, source, model_id, attempt_num, status)
  select rev.installation_id, p_revision, p_kind, p_source, p_model_id,
         coalesce((select max(y.attempt_num) from public.evidence y
                    where y.revision_id = p_revision and y.kind = p_kind and y.source = p_source), 0) + 1,
         'running'
  returning x.id, x.attempt_num;
end
$$;

-- Record an attempt's result. An older attempt's result is stored too (it
-- never counts: only the latest attempt is read). Returns 'recorded', or
-- 'final' if the attempt already had a result (nothing changes).
create function public.limpid_finish_attempt(
  p_evidence bigint, p_status text, p_blocking integer default 0, p_findings jsonb default '[]'::jsonb, p_cost numeric default 0)
  returns text
  language plpgsql
  set search_path = ''
as $$
declare
  e public.evidence;
begin
  if p_status not in ('pass', 'fail', 'error') then
    raise exception 'limpid: a result must be pass, fail or error, not %', p_status using errcode = '22023';
  end if;
  select * into e from public.evidence x where x.id = p_evidence for update;
  if not found then
    raise exception 'limpid: no evidence %', p_evidence using errcode = '22023';
  end if;
  if e.status in ('pass', 'fail', 'error') then
    return 'final';
  end if;
  update public.evidence x
     set status = p_status, blocking_count = p_blocking, findings = p_findings, cost_usd = p_cost
   where x.id = p_evidence;
  return 'recorded';
end
$$;

-- Everything an evaluation needs, read in one statement (one consistent
-- snapshot): the PR's ledger version, whether the revision is current, its
-- sign-off, and every evidence attempt.
create function public.limpid_revision_snapshot(p_revision bigint)
  returns jsonb
  language sql
  stable
  set search_path = ''
as $$
  select jsonb_build_object(
    'version', p.ledger_version,
    'current', p.current_revision_id = v.id,
    'signed_off', exists (select 1 from public.signoffs s where s.revision_id = v.id),
    'evidence', coalesce((
      select jsonb_agg(jsonb_build_object(
               'kind', e.kind, 'source', e.source, 'producer_app_id', e.producer_app_id, 'model_id', e.model_id,
               'attempt_num', e.attempt_num, 'status', e.status, 'blocking_count', e.blocking_count, 'counts', e.counts)
             order by e.id)
        from public.evidence e where e.revision_id = v.id), '[]'::jsonb))
  from public.revisions v
  join public.pull_requests p on p.id = v.pr_id
  where v.id = p_revision
$$;

-- Append a decision evaluated from the snapshot at p_version. Returns:
--   stale     - the revision isn't the PR's current one, or the ledger changed
--               since the snapshot: nothing appended; evaluate again
--   unchanged - equals the revision's latest decision: nothing appended
--   appended
create function public.limpid_record_decision(p_revision bigint, p_version bigint, p_decision text, p_reasons jsonb)
  returns text
  language plpgsql
  set search_path = ''
as $$
declare
  rev public.revisions;
  pr public.pull_requests;
  last public.gate_decisions;
begin
  rev := public.limpid_lock_revision(p_revision);
  select * into pr from public.pull_requests p where p.id = rev.pr_id;
  if pr.current_revision_id is distinct from rev.id or pr.ledger_version <> p_version then
    return 'stale';
  end if;
  select * into last from public.gate_decisions d where d.revision_id = p_revision order by d.id desc limit 1;
  if found and last.decision = p_decision and last.reasons = p_reasons then
    return 'unchanged';
  end if;
  insert into public.gate_decisions (installation_id, revision_id, decision, reasons)
  values (rev.installation_id, p_revision, p_decision, p_reasons);
  return 'appended';
end
$$;

revoke all on function public.limpid_sync_revision(bigint, text, bigint, text, integer, text, text, text) from public, anon, authenticated;
revoke all on function public.limpid_lock_revision(bigint) from public, anon, authenticated;
revoke all on function public.limpid_record_ci_run(bigint, text, bigint, bigint, text) from public, anon, authenticated;
revoke all on function public.limpid_start_attempt(bigint, text, text, text) from public, anon, authenticated;
revoke all on function public.limpid_finish_attempt(bigint, text, integer, jsonb, numeric) from public, anon, authenticated;
revoke all on function public.limpid_revision_snapshot(bigint) from public, anon, authenticated;
revoke all on function public.limpid_record_decision(bigint, bigint, text, jsonb) from public, anon, authenticated;
grant execute on function public.limpid_sync_revision(bigint, text, bigint, text, integer, text, text, text) to service_role;
grant execute on function public.limpid_lock_revision(bigint) to service_role;
grant execute on function public.limpid_record_ci_run(bigint, text, bigint, bigint, text) to service_role;
grant execute on function public.limpid_start_attempt(bigint, text, text, text) to service_role;
grant execute on function public.limpid_finish_attempt(bigint, text, integer, jsonb, numeric) to service_role;
grant execute on function public.limpid_revision_snapshot(bigint) to service_role;
grant execute on function public.limpid_record_decision(bigint, bigint, text, jsonb) to service_role;
