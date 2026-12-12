-- reconcile job leases are separate from retry scheduling (T-006, Codex review of PR #10)
--
-- next_attempt_at used to hold both "when the job is due" and "until when a
-- runner holds it". Enqueueing pulled next_attempt_at forward to now(), which
-- also ended a live lease, so a second runner could claim the job while the
-- first was still inside reconcile, and both could write to GitHub.
--
-- Now:
-- - lease_until / lease_token say who holds the job. Only a runner whose token
--   matches can record an outcome, and nobody can take a job with a live lease.
-- - next_attempt_at is only the schedule. Enqueueing never touches the lease.
-- - rerun is set when an event arrives while the job is leased. The run in
--   progress may have read GitHub before that event, so when it finishes the
--   job stays pending and is due at once. "done" therefore always means a run
--   that started after every enqueue of that job.
-- All three steps are SQL functions, so each is one atomic statement.

alter table public.reconcile_jobs
  add column lease_until timestamptz,
  add column lease_token uuid,
  add column rerun       boolean not null default false,
  add constraint reconcile_jobs_lease_pair check ((lease_until is null) = (lease_token is null)),
  add constraint reconcile_jobs_lease_only_pending check (status = 'pending' or lease_token is null);

-- reconcile_jobs has never been deployed (local stacks only), so no job is
-- leased under the old scheme.

-- Queue "reconcile this PR": reuse the PR's pending job or create one. A job
-- waiting on backoff becomes due now. A leased job keeps its lease and is
-- marked to run again once the holder finishes.
create or replace function public.limpid_enqueue_reconcile(p_installation bigint, p_owner text, p_repo text, p_pr integer)
  returns bigint
  language plpgsql
  set search_path = ''
as $$
declare
  job_id bigint;
begin
  insert into public.reconcile_jobs as j (github_installation_id, owner, repo, pr_number)
  values (p_installation, p_owner, p_repo, p_pr)
  on conflict (github_installation_id, owner, repo, pr_number) where status = 'pending'
    do update set next_attempt_at = least(j.next_attempt_at, now()),
                  rerun = j.rerun or j.lease_token is not null
  returning j.id into job_id;
  return job_id;
end
$$;

-- Lease up to p_limit due, unleased (or lease-expired) pending jobs, only
-- p_ids when given. Taking a job clears rerun: this run starts after every
-- event so far. Rows another transaction is leasing are skipped.
create function public.limpid_take_jobs(p_now timestamptz, p_lease_until timestamptz, p_limit integer, p_ids bigint[] default null)
  returns table (id bigint, github_installation_id bigint, owner text, repo text, pr_number integer, attempts integer, lease_token uuid)
  language sql
  set search_path = ''
as $$
  with due as (
    select j.id from public.reconcile_jobs j
    where j.status = 'pending'
      and j.next_attempt_at <= p_now
      and (j.lease_until is null or j.lease_until <= p_now)
      and (p_ids is null or j.id = any (p_ids))
    order by j.id
    limit p_limit
    for update skip locked
  )
  update public.reconcile_jobs j
     set lease_until = p_lease_until, lease_token = pg_catalog.gen_random_uuid(), rerun = false
    from due
   where j.id = due.id
  returning j.id, j.github_installation_id, j.owner, j.repo, j.pr_number, j.attempts, j.lease_token
$$;

-- Record a run's outcome if p_token still holds the job. Returns:
--   lost  - another runner holds it now (or it is finished); nothing changed
--   done  - finished
--   rerun - the run succeeded but an event arrived during it: pending, due now
--   retry - failed, due again at p_retry_at
--   dead  - failed for the last time
create function public.limpid_finish_job(p_id bigint, p_token uuid, p_attempts integer, p_outcome text, p_retry_at timestamptz default null, p_error text default null)
  returns text
  language plpgsql
  set search_path = ''
as $$
declare
  j public.reconcile_jobs;
begin
  if p_outcome not in ('done', 'retry', 'dead') then
    raise exception 'limpid: unknown job outcome %', p_outcome using errcode = '22023';
  end if;
  select * into j from public.reconcile_jobs r where r.id = p_id and r.status = 'pending' and r.lease_token = p_token for update;
  if not found then
    return 'lost';
  end if;
  if p_outcome = 'done' and j.rerun then
    update public.reconcile_jobs r
       set attempts = 0, next_attempt_at = now(), lease_until = null, lease_token = null, rerun = false, last_error = null
     where r.id = p_id;
    return 'rerun';
  elsif p_outcome = 'done' then
    update public.reconcile_jobs r
       set status = 'done', attempts = p_attempts, finished_at = now(), lease_until = null, lease_token = null, last_error = null
     where r.id = p_id;
    return 'done';
  elsif p_outcome = 'dead' then
    update public.reconcile_jobs r
       set status = 'dead', attempts = p_attempts, finished_at = now(), lease_until = null, lease_token = null, last_error = p_error
     where r.id = p_id;
    return 'dead';
  else
    if p_retry_at is null then
      raise exception 'limpid: a retry needs p_retry_at' using errcode = '22023';
    end if;
    update public.reconcile_jobs r
       set attempts = p_attempts, next_attempt_at = p_retry_at, lease_until = null, lease_token = null, rerun = false, last_error = p_error
     where r.id = p_id;
    return 'retry';
  end if;
end
$$;

revoke all on function public.limpid_enqueue_reconcile(bigint, text, text, integer) from public, anon, authenticated;
revoke all on function public.limpid_take_jobs(timestamptz, timestamptz, integer, bigint[]) from public, anon, authenticated;
revoke all on function public.limpid_finish_job(bigint, uuid, integer, text, timestamptz, text) from public, anon, authenticated;
grant execute on function public.limpid_enqueue_reconcile(bigint, text, text, integer) to service_role;
grant execute on function public.limpid_take_jobs(timestamptz, timestamptz, integer, bigint[]) to service_role;
grant execute on function public.limpid_finish_job(bigint, uuid, integer, text, timestamptz, text) to service_role;
