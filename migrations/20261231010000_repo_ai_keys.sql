-- T-029: a repository's own AI keys.
--
-- Encrypted by the app before they get here (src/lib/ai-keys/vault.ts); the key that opens them is never in the
-- database. A key belongs to one repository under one installation, so a transferred repository starts without any.
-- No foreign key: keys can be saved before the ledger has seen the repository.
--
-- Server-only: RLS on, no grants to anon or authenticated.

create table public.repo_ai_keys (
  github_installation_id bigint not null check (github_installation_id > 0),
  github_repo_id         bigint not null check (github_repo_id > 0),
  service                text   not null check (service in ('OpenRouter', 'Groq')),
  sealed_key             text   not null check (sealed_key like 'v1:%'),
  saved_at               timestamptz not null default now(),
  primary key (github_installation_id, github_repo_id, service)
);

alter table public.repo_ai_keys enable row level security;
revoke all on public.repo_ai_keys from public, anon, authenticated;
revoke truncate on public.repo_ai_keys from service_role;

-- Save or replace one key. The database stamps the time.
create function public.limpid_save_ai_key(p_installation bigint, p_github_repo bigint, p_service text, p_sealed text)
  returns void
  language sql
  set search_path = ''
as $$
  insert into public.repo_ai_keys (github_installation_id, github_repo_id, service, sealed_key)
  values (p_installation, p_github_repo, p_service, p_sealed)
  on conflict (github_installation_id, github_repo_id, service)
  do update set sealed_key = excluded.sealed_key, saved_at = now()
$$;

revoke all on function public.limpid_save_ai_key(bigint, bigint, text, text) from public, anon, authenticated;
grant execute on function public.limpid_save_ai_key(bigint, bigint, text, text) to service_role;
