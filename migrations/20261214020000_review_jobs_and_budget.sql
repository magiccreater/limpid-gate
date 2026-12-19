-- review jobs and the daily review budget (T-008b)
--
-- Reviews run inside the app in bounded steps (Gen 3 has no functions and a
-- request is capped at 60 s). A review job says "scan and review revision R".
-- A revision never changes, so it gets at most one job; the job is leased like
-- a reconcile job (T-006) and retried with backoff.
--
-- review_spend keeps each installation's model spend per day. A review first
-- reserves its estimated cost under the cap, then settles the actual cost, so
-- concurrent reviews can't overrun the cap between check and spend.
--
-- Both tables are server-only: RLS on, no grants to anon or authenticated.

create table public.review_jobs (
  id              bigint generated always as identity primary key,
  revision_id     bigint  not null unique references public.revisions (id) on delete restrict,
  status          text    not null default 'pending' check (status in ('pending', 'done', 'dead')),
  attempts        integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null default now(),
  lease_until     timestamptz,
  lease_token     uuid,
  last_error      text,
  created_at      timestamptz not null default now(),
  finished_at     timestamptz,
  check ((status = 'pending') = (finished_at is null)),
  check ((lease_until is null) = (lease_token is null)),
  check (status = 'pending' or lease_token is null)
);
create index review_jobs_due_idx on public.review_jobs (next_attempt_at) where status = 'pending';

create table public.review_spend (
  installation_id bigint not null references public.installations (id) on delete restrict,
  day             date   not null,
  cost_usd        numeric(12, 6) not null default 0 check (cost_usd >= 0),
  reserved_usd    numeric(12, 6) not null default 0 check (reserved_usd >= 0),
  reviews         integer not null default 0 check (reviews >= 0),
  primary key (installation_id, day)
);

alter table public.review_jobs  enable row level security;
alter table public.review_spend enable row level security;
revoke all on public.review_jobs, public.review_spend from anon, authenticated;
revoke truncate on public.review_jobs, public.review_spend from service_role;

-- Queue a review of the revision; returns the job id (existing or new).
create function public.limpid_enqueue_review(p_revision bigint)
  returns bigint
  language plpgsql
  set search_path = ''
as $$
declare
  job_id bigint;
begin
  insert into public.review_jobs (revision_id) values (p_revision)
  on conflict (revision_id) do nothing;
  select j.id into job_id from public.review_jobs j where j.revision_id = p_revision;
  return job_id;
end
$$;

-- Lease up to p_limit due review jobs, with what a runner needs to fetch the diff.
create function public.limpid_take_review_jobs(p_now timestamptz, p_lease_until timestamptz, p_limit integer)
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
    order by j.id
    limit p_limit
    for update skip locked
  ), leased as (
    update public.review_jobs j
       set lease_until = p_lease_until, lease_token = pg_catalog.gen_random_uuid()
      from due
     where j.id = due.id
    returning j.id, j.revision_id, j.attempts, j.lease_token
  )
  select l.id, l.revision_id, l.attempts, l.lease_token,
         i.id, i.github_installation_id, r.full_name, p.number, v.head_sha, v.base_sha
    from leased l
    join public.revisions v on v.id = l.revision_id
    join public.pull_requests p on p.id = v.pr_id
    join public.repos r on r.id = p.repo_id
    join public.installations i on i.id = v.installation_id
$$;

-- Record a review job's outcome if p_token still holds it: lost | done | retry | dead.
create function public.limpid_finish_review_job(p_id bigint, p_token uuid, p_attempts integer, p_outcome text, p_retry_at timestamptz default null, p_error text default null)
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
  select * into j from public.review_jobs r where r.id = p_id and r.status = 'pending' and r.lease_token = p_token for update;
  if not found then
    return 'lost';
  end if;
  if p_outcome = 'done' then
    update public.review_jobs r
       set status = 'done', attempts = p_attempts, finished_at = now(), lease_until = null, lease_token = null, last_error = null
     where r.id = p_id;
  elsif p_outcome = 'dead' then
    update public.review_jobs r
       set status = 'dead', attempts = p_attempts, finished_at = now(), lease_until = null, lease_token = null, last_error = p_error
     where r.id = p_id;
  else
    if p_retry_at is null then
      raise exception 'limpid: a retry needs p_retry_at' using errcode = '22023';
    end if;
    update public.review_jobs r
       set attempts = p_attempts, next_attempt_at = p_retry_at, lease_until = null, lease_token = null, last_error = p_error
     where r.id = p_id;
  end if;
  return p_outcome;
end
$$;

-- Reserve p_amount of the installation's spend for p_day if it stays within p_cap.
create function public.limpid_reserve_review_budget(p_installation bigint, p_day date, p_amount numeric, p_cap numeric)
  returns boolean
  language plpgsql
  set search_path = ''
as $$
declare
  s public.review_spend;
begin
  if p_amount < 0 or p_cap < 0 then
    raise exception 'limpid: budget amounts must not be negative' using errcode = '22023';
  end if;
  insert into public.review_spend (installation_id, day) values (p_installation, p_day)
  on conflict (installation_id, day) do nothing;
  select * into s from public.review_spend x where x.installation_id = p_installation and x.day = p_day for update;
  if s.cost_usd + s.reserved_usd + p_amount > p_cap then
    return false;
  end if;
  update public.review_spend x set reserved_usd = x.reserved_usd + p_amount
   where x.installation_id = p_installation and x.day = p_day;
  return true;
end
$$;

-- Release a reservation and record what the review actually cost.
create function public.limpid_settle_review_spend(p_installation bigint, p_day date, p_reserved numeric, p_actual numeric)
  returns void
  language plpgsql
  set search_path = ''
as $$
begin
  if p_reserved < 0 or p_actual < 0 then
    raise exception 'limpid: budget amounts must not be negative' using errcode = '22023';
  end if;
  update public.review_spend x
     set reserved_usd = greatest(x.reserved_usd - p_reserved, 0),
         cost_usd = x.cost_usd + p_actual,
         reviews = x.reviews + 1
   where x.installation_id = p_installation and x.day = p_day;
end
$$;

revoke all on function public.limpid_enqueue_review(bigint) from public, anon, authenticated;
revoke all on function public.limpid_take_review_jobs(timestamptz, timestamptz, integer) from public, anon, authenticated;
revoke all on function public.limpid_finish_review_job(bigint, uuid, integer, text, timestamptz, text) from public, anon, authenticated;
revoke all on function public.limpid_reserve_review_budget(bigint, date, numeric, numeric) from public, anon, authenticated;
revoke all on function public.limpid_settle_review_spend(bigint, date, numeric, numeric) from public, anon, authenticated;
grant execute on function public.limpid_enqueue_review(bigint) to service_role;
grant execute on function public.limpid_take_review_jobs(timestamptz, timestamptz, integer) to service_role;
grant execute on function public.limpid_finish_review_job(bigint, uuid, integer, text, timestamptz, text) to service_role;
grant execute on function public.limpid_reserve_review_budget(bigint, date, numeric, numeric) to service_role;
grant execute on function public.limpid_settle_review_spend(bigint, date, numeric, numeric) to service_role;
