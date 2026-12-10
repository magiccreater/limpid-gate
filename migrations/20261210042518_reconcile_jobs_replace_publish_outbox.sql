-- reconcile jobs replace publish outbox (T-006, code-reviewer findings)
--
-- The outbox stored verdicts, so a delayed retry could replay an older verdict
-- for the same head over a newer one. A job now says only "reconcile this PR":
-- running it reads GitHub's current state and decides then, so there is no
-- stored verdict to go stale, and running a job twice is harmless.
-- publish_outbox was never deployed and holds only local test rows.

drop table public.publish_outbox;

create table public.reconcile_jobs (
  id                     bigint generated always as identity primary key,
  github_installation_id bigint  not null check (github_installation_id > 0),
  owner                  text    not null check (owner ~ '^[A-Za-z0-9_.-]+$'),
  repo                   text    not null check (repo ~ '^[A-Za-z0-9_.-]+$'),
  pr_number              integer not null check (pr_number > 0),
  status                 text    not null default 'pending' check (status in ('pending', 'done', 'dead')),
  attempts               integer not null default 0 check (attempts >= 0),
  next_attempt_at        timestamptz not null default now(),
  last_error             text,
  created_at             timestamptz not null default now(),
  finished_at            timestamptz,
  check ((status = 'pending') = (finished_at is null))
);
-- At most one pending job per PR: enqueueing again just makes it due now.
create unique index reconcile_jobs_one_pending on public.reconcile_jobs (github_installation_id, owner, repo, pr_number) where status = 'pending';
create index reconcile_jobs_due_idx on public.reconcile_jobs (next_attempt_at) where status = 'pending';

alter table public.reconcile_jobs enable row level security;
revoke all on public.reconcile_jobs from anon, authenticated;
revoke truncate on public.reconcile_jobs from service_role;

-- ---------- atomic helpers, callable by service_role only ----------

-- Claim a webhook delivery. new: first sight. retry: seen but not processed
-- (attempts incremented atomically). duplicate: already processed.
create function public.limpid_claim_delivery(p_delivery_id text, p_event text)
  returns table (kind text, attempts integer)
  language plpgsql
  set search_path = ''
as $$
declare
  r record;
begin
  insert into public.webhook_deliveries as d (delivery_id, event)
  values (p_delivery_id, p_event)
  on conflict (delivery_id) do update
    set attempts = d.attempts + 1, status = 'received', last_error = null
    where d.status <> 'processed'
  returning d.attempts, (xmax = 0) as inserted into r;
  if found then
    return query select case when r.inserted then 'new' else 'retry' end, r.attempts;
  else
    return query select 'duplicate'::text, d.attempts from public.webhook_deliveries d where d.delivery_id = p_delivery_id;
  end if;
end
$$;

-- Queue "reconcile this PR": reuse the PR's pending job (made due now) or create one.
create function public.limpid_enqueue_reconcile(p_installation bigint, p_owner text, p_repo text, p_pr integer)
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
    do update set next_attempt_at = least(j.next_attempt_at, now())
  returning j.id into job_id;
  return job_id;
end
$$;

revoke all on function public.limpid_claim_delivery(text, text) from public, anon, authenticated;
revoke all on function public.limpid_enqueue_reconcile(bigint, text, text, integer) from public, anon, authenticated;
grant execute on function public.limpid_claim_delivery(text, text) to service_role;
grant execute on function public.limpid_enqueue_reconcile(bigint, text, text, integer) to service_role;
