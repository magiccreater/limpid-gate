-- T-007 fix (review of #15): returning to an earlier (head, base, policy) must not
-- bring back that revision's old evidence and sign-offs.
--
-- Each time a tuple becomes the PR's current revision again after another one,
-- it gets a new revision row (the next generation). Evidence, sign-offs, review
-- jobs and decisions all bind to the revision id, so the new generation starts
-- empty, and because an earlier revision exists on the head, only CI runs
-- started after it was created count. Syncing the tuple that is already current
-- reuses its row, so repeated observations stay idempotent.

alter table public.revisions
  add column generation integer not null default 1 check (generation >= 1);

alter table public.revisions
  drop constraint revisions_pr_id_head_sha_base_sha_policy_version_key;
alter table public.revisions
  add constraint revisions_tuple_generation_key unique (pr_id, head_sha, base_sha, policy_version, generation);

create or replace function public.limpid_sync_revision(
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
  current_id bigint;
  rev public.revisions;
  next_gen integer;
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

  -- The upsert locks the PR row until the transaction ends, so generations are assigned one at a time.
  insert into public.pull_requests as p (installation_id, repo_id, number, current_head_sha)
  values (inst_id, r_id, p_pr, p_head)
  on conflict (repo_id, number)
    do update set current_head_sha = excluded.current_head_sha, state = 'open', updated_at = now()
  returning p.id, p.current_revision_id into p_id, current_id;

  select * into rev from public.revisions v
   where v.id = current_id and v.head_sha = p_head and v.base_sha = p_base and v.policy_version = p_policy_version;
  if not found then
    -- New tuple, or one that was current before and is again: a fresh generation.
    select coalesce(max(v.generation), 0) + 1 into next_gen from public.revisions v
     where v.pr_id = p_id and v.head_sha = p_head and v.base_sha = p_base and v.policy_version = p_policy_version;
    insert into public.revisions (installation_id, pr_id, head_sha, base_sha, policy_version, generation)
    values (inst_id, p_id, p_head, p_base, p_policy_version, next_gen)
    returning * into rev;
    update public.pull_requests p set current_revision_id = rev.id where p.id = p_id;
  end if;

  select exists (select 1 from public.revisions o where o.pr_id = p_id and o.head_sha = p_head and o.id < rev.id) into earlier;
  return query select rev.id, p_id, inst_id, case when earlier then rev.created_at end;
end
$$;

revoke all on function public.limpid_sync_revision(bigint, text, bigint, text, integer, text, text, text) from public, anon, authenticated;
grant execute on function public.limpid_sync_revision(bigint, text, bigint, text, integer, text, text, text) to service_role;
