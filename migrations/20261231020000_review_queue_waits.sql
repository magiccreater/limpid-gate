-- T-029, from the review of #58: jobs that wait for AI keys must not hold up other reviews, and a review must not be
-- lost for good once the right keys are saved.
--
-- waits_for_keys:  the last run ended because the repository has no usable AI keys, or a key was saved since. Such a
--                  job is taken only after every other due job: the saved key may be one of two, or be refused.
--                  Saving a key makes the job due now, so the hourly look is just a fallback.
-- rerun:           a key was saved while a run held the job. The lease stays; the job runs again after it.
-- requeue_on_open: the PR was closed, or GitHub showed another commit, when the job ended. If this revision is seen
--                  open again and has no final answer, limpid_enqueue_review queues the job once more.
--
-- None of this touches a reservation: one that a dead run left is still counted as spent by the next reserve.

alter table public.review_jobs
  add column waits_for_keys  boolean not null default false,
  add column rerun           boolean not null default false,
  add column requeue_on_open boolean not null default false;

-- Whether running the revision's job again could still change something. A "fail" or an invalid reply from any
-- attempt is final. A job that is done has nothing left if every reviewer's latest attempt passed.
create function public.limpid_review_unanswered(p_revision bigint, p_status text)
  returns boolean
  language sql
  stable
  set search_path = ''
as $$
  select not exists (
      select 1 from public.evidence e
       where e.revision_id = p_revision and e.kind = 'model_review' and e.counts
         and (e.status = 'fail' or (e.status = 'error' and e.findings @> '[{"invalidReply": true}]'::jsonb))
    )
    and (p_status <> 'done' or not coalesce((
      select bool_and(l.status = 'pass')
        from (select distinct on (e.source) e.status
                from public.evidence e
               where e.revision_id = p_revision and e.kind = 'model_review' and e.counts
               order by e.source, e.attempt_num desc) l
    ), false))
$$;

-- As in 20261214020000, but the job due first goes first, and those waiting for keys go last. A run that starts
-- now sees every key saved so far, so taking a job clears rerun.
create or replace function public.limpid_take_review_jobs(p_now timestamptz, p_lease_until timestamptz, p_limit integer)
  returns table (id bigint, revision_id bigint, attempts integer, lease_token uuid,
                 installation_id bigint, github_installation_id bigint, full_name text, pr_number integer,
                 head_sha text, base_sha text)
  language sql
  set search_path = ''
as $$
  with due as (
    select j.id from public.review_jobs j
    where j.status = 'pending'
      and j.next_attempt_at <= p_now
      and (j.lease_until is null or j.lease_until <= p_now)
    order by j.waits_for_keys, j.next_attempt_at, j.id
    limit p_limit
    for update skip locked
  ), leased as (
    update public.review_jobs j
       set lease_until = p_lease_until, lease_token = pg_catalog.gen_random_uuid(), rerun = false
      from due
     where j.id = due.id
    returning j.id, j.revision_id, j.attempts, j.lease_token, j.waits_for_keys, j.next_attempt_at
  )
  select l.id, l.revision_id, l.attempts, l.lease_token,
         i.id, i.github_installation_id, r.full_name, p.number, v.head_sha, v.base_sha
    from leased l
    join public.revisions v on v.id = l.revision_id
    join public.pull_requests p on p.id = v.pr_id
    join public.repos r on r.id = p.repo_id
    join public.installations i on i.id = v.installation_id
   order by l.waits_for_keys, l.next_attempt_at, l.id
$$;

-- Queue a review of the revision; returns the job id (existing or new). The caller has just seen the revision open.
create or replace function public.limpid_enqueue_review(p_revision bigint)
  returns bigint
  language plpgsql
  set search_path = ''
as $$
declare
  j public.review_jobs;
begin
  insert into public.review_jobs (revision_id) values (p_revision)
  on conflict (revision_id) do nothing;
  select * into j from public.review_jobs r where r.revision_id = p_revision;
  if j.requeue_on_open then
    select * into j from public.review_jobs r where r.id = j.id for update;
    if j.requeue_on_open and j.status <> 'pending' and public.limpid_review_unanswered(p_revision, j.status) then
      update public.review_jobs r
         set status = 'pending', attempts = 0, next_attempt_at = now(), finished_at = null, last_error = null,
             waits_for_keys = false, requeue_on_open = false
       where r.id = j.id;
    else
      update public.review_jobs r set requeue_on_open = false where r.id = j.id;
    end if;
  end if;
  return j.id;
end
$$;

-- Record a review job's outcome if p_token still holds it: lost | done | retry | dead.
-- p_note: 'no_ai_key' if the job waits for keys, 'pr_moved' if GitHub no longer shows its revision open.
-- Replaces the version without p_note; calls that leave it out work as before.
drop function public.limpid_finish_review_job(bigint, uuid, integer, text, timestamptz, text);
create function public.limpid_finish_review_job(p_id bigint, p_token uuid, p_attempts integer, p_outcome text, p_retry_at timestamptz default null, p_error text default null, p_note text default null)
  returns text
  language plpgsql
  set search_path = ''
as $$
declare
  j public.review_jobs;
begin
  if p_outcome not in ('done', 'retry', 'dead') then
    raise exception 'limpid: unknown job outcome %', p_outcome using errcode = '22023';
  end if;
  if p_outcome = 'retry' and p_retry_at is null then
    raise exception 'limpid: a retry needs p_retry_at' using errcode = '22023';
  end if;
  select * into j from public.review_jobs r where r.id = p_id and r.status = 'pending' and r.lease_token = p_token for update;
  if not found then
    return 'lost';
  end if;
  if j.rerun and p_note is distinct from 'pr_moved' and public.limpid_review_unanswered(j.revision_id, p_outcome) then
    -- A key was saved during this run, which may have used the old one: the new one gets a fresh start.
    update public.review_jobs r
       set attempts = 0, next_attempt_at = now(), lease_until = null, lease_token = null, last_error = p_error,
           waits_for_keys = true, rerun = false
     where r.id = p_id;
    return 'retry';
  end if;
  if p_outcome = 'done' then
    update public.review_jobs r
       set status = 'done', attempts = p_attempts, finished_at = now(), lease_until = null, lease_token = null, last_error = null,
           waits_for_keys = false, rerun = false, requeue_on_open = r.requeue_on_open or p_note is not distinct from 'pr_moved'
     where r.id = p_id;
  elsif p_outcome = 'dead' then
    update public.review_jobs r
       set status = 'dead', attempts = p_attempts, finished_at = now(), lease_until = null, lease_token = null, last_error = p_error,
           waits_for_keys = false, rerun = false
     where r.id = p_id;
  else
    update public.review_jobs r
       set attempts = p_attempts, next_attempt_at = p_retry_at, lease_until = null, lease_token = null, last_error = p_error,
           waits_for_keys = p_note is not distinct from 'no_ai_key', rerun = false
     where r.id = p_id;
  end if;
  return p_outcome;
end
$$;

-- Save or replace one key, and in the same transaction queue what it may unblock: the jobs of the repository's open
-- pull requests, at their current revision, that have no final answer. A job that is running keeps its lease.
create or replace function public.limpid_save_ai_key(p_installation bigint, p_github_repo bigint, p_service text, p_sealed text)
  returns void
  language sql
  set search_path = ''
as $$
  insert into public.repo_ai_keys (github_installation_id, github_repo_id, service, sealed_key)
  values (p_installation, p_github_repo, p_service, p_sealed)
  on conflict (github_installation_id, github_repo_id, service)
  do update set sealed_key = excluded.sealed_key, saved_at = now();

  with blocked as (
    select j.id
      from public.review_jobs j
      join public.pull_requests p on p.current_revision_id = j.revision_id
      join public.repos r on r.id = p.repo_id
      join public.installations i on i.id = r.installation_id
     where i.github_installation_id = p_installation and r.github_repo_id = p_github_repo and p.state = 'open'
       and public.limpid_review_unanswered(j.revision_id, j.status)
     order by j.id -- two saves at once lock the jobs in the same order
     for update of j
  )
  update public.review_jobs j
     set status = 'pending', attempts = 0, finished_at = null, waits_for_keys = true, requeue_on_open = false,
         rerun = j.lease_token is not null,
         next_attempt_at = case when j.lease_token is null then now() else j.next_attempt_at end
    from blocked b
   where j.id = b.id
$$;

-- The PR was closed: when its current revision is next seen open, its job may be queued again.
create function public.limpid_requeue_on_open(p_installation bigint, p_github_repo bigint, p_pr integer)
  returns void
  language sql
  set search_path = ''
as $$
  update public.review_jobs j
     set requeue_on_open = true
    from public.pull_requests p
    join public.repos r on r.id = p.repo_id
    join public.installations i on i.id = r.installation_id
   where j.revision_id = p.current_revision_id and p.number = p_pr
     and i.github_installation_id = p_installation and r.github_repo_id = p_github_repo
$$;

-- As in 20261228100000, plus a call to the function above.
create or replace function public.limpid_close_pr(p_installation bigint, p_github_repo bigint, p_pr integer)
  returns void
  language sql
  set search_path = ''
as $$
  update public.pull_requests p
     set state = 'closed', updated_at = now()
    from public.repos r
    join public.installations i on i.id = r.installation_id
   where p.repo_id = r.id and p.number = p_pr and p.state = 'open'
     and i.github_installation_id = p_installation and r.github_repo_id = p_github_repo;

  select public.limpid_requeue_on_open(p_installation, p_github_repo, p_pr)
$$;

revoke all on function public.limpid_review_unanswered(bigint, text) from public, anon, authenticated;
revoke all on function public.limpid_requeue_on_open(bigint, bigint, integer) from public, anon, authenticated;
revoke all on function public.limpid_finish_review_job(bigint, uuid, integer, text, timestamptz, text, text) from public, anon, authenticated;
grant execute on function public.limpid_review_unanswered(bigint, text) to service_role;
grant execute on function public.limpid_requeue_on_open(bigint, bigint, integer) to service_role;
grant execute on function public.limpid_finish_review_job(bigint, uuid, integer, text, timestamptz, text, text) to service_role;
