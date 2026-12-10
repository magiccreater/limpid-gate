-- webhook delivery status and publish outbox (T-006)
--
-- GitHub's redelivery reuses the delivery id, so "seen" is not enough: only a
-- delivery that finished processing counts as a duplicate.
-- publish_outbox holds every limpid/gate check run to send. The publisher
-- re-checks the PR's head before sending, so an older verdict never overwrites
-- a newer one, and retries failed sends with backoff. Both tables are
-- server-only: RLS on, no grants to anon or authenticated.

alter table public.webhook_deliveries
  add column status       text        not null default 'received' check (status in ('received', 'processed', 'failed')),
  add column attempts     integer     not null default 1 check (attempts >= 1),
  add column last_error   text,
  add column processed_at timestamptz,
  add constraint webhook_deliveries_processed_at check ((status = 'processed') = (processed_at is not null));

create table public.publish_outbox (
  id                     bigint generated always as identity primary key,
  github_installation_id bigint  not null check (github_installation_id > 0),
  owner                  text    not null check (owner ~ '^[A-Za-z0-9_.-]+$'),
  repo                   text    not null check (repo ~ '^[A-Za-z0-9_.-]+$'),
  pr_number              integer not null check (pr_number > 0),
  head_sha               text    not null check (head_sha ~ '^[0-9a-f]{40}$'),
  verdict                text    not null check (verdict in ('pending', 'pass', 'fail')),
  title                  text    not null check (title <> ''),
  summary                text    not null,
  status                 text    not null default 'pending' check (status in ('pending', 'sent', 'superseded', 'dead')),
  attempts               integer not null default 0 check (attempts >= 0),
  next_attempt_at        timestamptz not null default now(),
  last_error             text,
  created_at             timestamptz not null default now(),
  finished_at            timestamptz,
  check ((status = 'pending') = (finished_at is null))
);
create index publish_outbox_due_idx on public.publish_outbox (next_attempt_at) where status = 'pending';

alter table public.publish_outbox enable row level security;

revoke all on public.webhook_deliveries, public.publish_outbox from anon, authenticated;
revoke truncate on public.publish_outbox from service_role;
