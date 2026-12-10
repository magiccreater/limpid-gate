-- evidence ledger schema (T-005)
--
-- Writes are server-only: no table grants insert/update/delete to anon or
-- authenticated. Server code writes as service_role (SigV4, bypasses RLS).
-- Reads: a signed-in user sees the rows of installations they are a member of.
-- The ledger is append-only: gate_decisions and signoffs refuse update/delete
-- for every role, and an evidence attempt is frozen once it has a final status.
--
-- Every ledger table carries installation_id, kept equal to its parent's by a
-- composite foreign key, so each read policy is one indexed membership check.

-- ---------- installations and membership ----------

create table public.installations (
  id                     bigint generated always as identity primary key,
  github_installation_id bigint not null unique check (github_installation_id > 0),
  account_login          text   not null check (account_login <> ''),
  plan                   text   not null default 'free' check (plan in ('free', 'team', 'business')),
  monthly_budget_usd     numeric(10, 2) not null default 0 check (monthly_budget_usd >= 0),
  created_at             timestamptz not null default now()
);

create table public.installation_members (
  installation_id bigint not null references public.installations (id) on delete restrict,
  user_id         text   not null references auth."user" (id) on delete cascade,
  role            text   not null default 'member' check (role in ('owner', 'member')),
  created_at      timestamptz not null default now(),
  primary key (installation_id, user_id)
);
create index installation_members_user_idx on public.installation_members (user_id);

-- ---------- repos, pull requests, revisions ----------

create table public.repos (
  id              bigint generated always as identity primary key,
  installation_id bigint not null references public.installations (id) on delete restrict,
  github_repo_id  bigint not null unique check (github_repo_id > 0),
  full_name       text   not null check (full_name ~ '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'),
  policy_yaml     text,
  -- Hash of the policy read from the protected base branch (or of the default policy).
  policy_version  text   not null check (policy_version ~ '^sha256:[0-9a-f]{64}$'),
  created_at      timestamptz not null default now(),
  unique (id, installation_id)
);
create index repos_installation_idx on public.repos (installation_id);

create table public.pull_requests (
  id                   bigint generated always as identity primary key,
  installation_id      bigint not null,
  repo_id              bigint not null,
  number               integer not null check (number > 0),
  current_head_sha     text   not null check (current_head_sha ~ '^[0-9a-f]{40}$'),
  author_family        text,
  -- 'hint' for trailers, bot names and labels; 'trusted' only from a trusted author record.
  author_family_source text   not null default 'unknown' check (author_family_source in ('trusted', 'hint', 'unknown')),
  state                text   not null default 'open' check (state in ('open', 'closed', 'merged')),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (repo_id, number),
  unique (id, installation_id),
  foreign key (repo_id, installation_id) references public.repos (id, installation_id) on delete restrict
);
create index pull_requests_installation_idx on public.pull_requests (installation_id);

create table public.revisions (
  id              bigint generated always as identity primary key,
  installation_id bigint not null,
  pr_id           bigint not null,
  head_sha        text   not null check (head_sha ~ '^[0-9a-f]{40}$'),
  base_sha        text   not null check (base_sha ~ '^[0-9a-f]{40}$'),
  policy_version  text   not null check (policy_version ~ '^sha256:[0-9a-f]{64}$'),
  created_at      timestamptz not null default now(),
  unique (pr_id, head_sha, base_sha, policy_version),
  unique (id, installation_id),
  foreign key (pr_id, installation_id) references public.pull_requests (id, installation_id) on delete restrict
);
create index revisions_installation_idx on public.revisions (installation_id);

-- ---------- evidence, decisions, sign-offs (the ledger) ----------

create table public.evidence (
  id              bigint generated always as identity primary key,
  installation_id bigint not null,
  revision_id     bigint not null,
  kind            text   not null check (kind in ('ci_check', 'secret_scan', 'pattern_scan', 'model_review', 'external_reviewer')),
  -- Check name for CI, model family for model reviews; never trusted from client input.
  source          text   not null check (source <> ''),
  model_id        text,
  producer_app_id bigint check (producer_app_id > 0),
  -- Assigned by the server (T-007); only the latest attempt counts.
  attempt_num     integer not null check (attempt_num >= 1),
  status          text   not null default 'pending' check (status in ('pending', 'running', 'pass', 'fail', 'error')),
  blocking_count  integer not null default 0 check (blocking_count >= 0),
  findings        jsonb  not null default '[]'::jsonb check (jsonb_typeof(findings) = 'array'),
  cost_usd        numeric(12, 6) not null default 0 check (cost_usd >= 0),
  created_at      timestamptz not null default now(),
  completed_at    timestamptz,
  check ((status in ('pass', 'fail', 'error')) = (completed_at is not null)),
  unique (revision_id, kind, source, attempt_num),
  foreign key (revision_id, installation_id) references public.revisions (id, installation_id) on delete restrict
);
create index evidence_installation_idx on public.evidence (installation_id);

create table public.gate_decisions (
  id              bigint generated always as identity primary key,
  installation_id bigint not null,
  revision_id     bigint not null,
  decision        text   not null check (decision in ('pending', 'pass', 'fail')),
  reasons         jsonb  not null default '[]'::jsonb check (jsonb_typeof(reasons) = 'array'),
  evaluated_at    timestamptz not null default now(),
  foreign key (revision_id, installation_id) references public.revisions (id, installation_id) on delete restrict
);
create index gate_decisions_installation_idx on public.gate_decisions (installation_id);
create index gate_decisions_revision_idx on public.gate_decisions (revision_id, evaluated_at desc);

create table public.signoffs (
  id              bigint generated always as identity primary key,
  installation_id bigint not null,
  revision_id     bigint not null,
  -- No foreign key to auth."user": the audit record outlives the account.
  user_id         text   not null check (user_id <> ''),
  signed_at       timestamptz not null default now(),
  foreign key (revision_id, installation_id) references public.revisions (id, installation_id) on delete restrict
);
create index signoffs_installation_idx on public.signoffs (installation_id);
create index signoffs_revision_idx on public.signoffs (revision_id);

-- ---------- webhook idempotency and usage ----------

create table public.webhook_deliveries (
  delivery_id text primary key check (delivery_id <> ''),   -- GitHub's X-GitHub-Delivery
  event       text not null check (event <> ''),
  received_at timestamptz not null default now()
);

create table public.usage (
  installation_id bigint  not null references public.installations (id) on delete restrict,
  month           date    not null check (extract(day from month) = 1),
  reviews         integer not null default 0 check (reviews >= 0),
  cost_usd        numeric(12, 6) not null default 0 check (cost_usd >= 0),
  primary key (installation_id, month)
);

-- ---------- append-only rules (apply to every role, service_role included) ----------

create function public.limpid_refuse_change() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  raise exception 'limpid: % is append-only; % refused', tg_table_name, lower(tg_op)
    using errcode = 'P0001';
end
$$;

create function public.limpid_evidence_guard() returns trigger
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
  if (new.installation_id, new.revision_id, new.kind, new.source, new.attempt_num, new.created_at)
     is distinct from
     (old.installation_id, old.revision_id, old.kind, old.source, old.attempt_num, old.created_at) then
    raise exception 'limpid: an evidence attempt''s identity can''t change'
      using errcode = 'P0001';
  end if;
  return new;
end
$$;

revoke all on function public.limpid_refuse_change() from public;
revoke all on function public.limpid_evidence_guard() from public;

create trigger gate_decisions_append_only before update or delete on public.gate_decisions
  for each row execute function public.limpid_refuse_change();
create trigger gate_decisions_no_truncate before truncate on public.gate_decisions
  for each statement execute function public.limpid_refuse_change();
create trigger signoffs_append_only before update or delete on public.signoffs
  for each row execute function public.limpid_refuse_change();
create trigger signoffs_no_truncate before truncate on public.signoffs
  for each statement execute function public.limpid_refuse_change();
create trigger evidence_guard before update or delete on public.evidence
  for each row execute function public.limpid_evidence_guard();
create trigger evidence_no_truncate before truncate on public.evidence
  for each statement execute function public.limpid_refuse_change();

-- ---------- row level security: members read their installations, nobody writes ----------

alter table public.installations        enable row level security;
alter table public.installation_members enable row level security;
alter table public.repos                enable row level security;
alter table public.pull_requests        enable row level security;
alter table public.revisions            enable row level security;
alter table public.evidence             enable row level security;
alter table public.gate_decisions       enable row level security;
alter table public.signoffs             enable row level security;
alter table public.webhook_deliveries   enable row level security;
alter table public.usage                enable row level security;

create policy installation_members_select_own on public.installation_members for select
  to authenticated using (user_id = (select auth.uid()));

create policy installations_select_member on public.installations for select
  to authenticated using (id in (select m.installation_id from public.installation_members m where m.user_id = (select auth.uid())));

create policy repos_select_member on public.repos for select
  to authenticated using (installation_id in (select m.installation_id from public.installation_members m where m.user_id = (select auth.uid())));

create policy pull_requests_select_member on public.pull_requests for select
  to authenticated using (installation_id in (select m.installation_id from public.installation_members m where m.user_id = (select auth.uid())));

create policy revisions_select_member on public.revisions for select
  to authenticated using (installation_id in (select m.installation_id from public.installation_members m where m.user_id = (select auth.uid())));

create policy evidence_select_member on public.evidence for select
  to authenticated using (installation_id in (select m.installation_id from public.installation_members m where m.user_id = (select auth.uid())));

create policy gate_decisions_select_member on public.gate_decisions for select
  to authenticated using (installation_id in (select m.installation_id from public.installation_members m where m.user_id = (select auth.uid())));

create policy signoffs_select_member on public.signoffs for select
  to authenticated using (installation_id in (select m.installation_id from public.installation_members m where m.user_id = (select auth.uid())));

create policy usage_select_member on public.usage for select
  to authenticated using (installation_id in (select m.installation_id from public.installation_members m where m.user_id = (select auth.uid())));

-- webhook_deliveries: no policy and no grant; only service_role touches it.

-- Read-only for signed-in users; anon gets nothing.
grant select on public.installations, public.installation_members, public.repos, public.pull_requests,
  public.revisions, public.evidence, public.gate_decisions, public.signoffs, public.usage
  to authenticated;
