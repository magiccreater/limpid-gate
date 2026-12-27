-- T-013b: a human signs off on one revision.
--
-- The app checks the signer (a live session, a linked GitHub account, write
-- access to the repository now) and that only the sign-off is missing. This
-- function makes that check and the write one step: it takes the ledger
-- version the app evaluated, and writes nothing if anything changed since.

-- Who signed, as GitHub knew them then. The audit record outlives the account.
alter table public.signoffs
  add column github_user_id bigint check (github_user_id > 0),
  add column github_login   text   check (github_login <> '');

-- The PR's current revision, or null. Read-only.
create function public.limpid_current_revision(p_github_installation bigint, p_github_repo bigint, p_pr integer)
  returns jsonb
  language sql
  stable
  set search_path = ''
as $$
  select jsonb_build_object(
    'revision_id', v.id, 'full_name', r.full_name, 'head_sha', v.head_sha, 'base_sha', v.base_sha, 'policy_version', v.policy_version,
    'signoffs', coalesce((
      select jsonb_agg(jsonb_build_object('github_login', s.github_login, 'signed_at', s.signed_at) order by s.id)
        from public.signoffs s where s.revision_id = v.id), '[]'::jsonb))
  from public.installations i
  join public.repos r on r.installation_id = i.id and r.github_repo_id = p_github_repo
  join public.pull_requests p on p.repo_id = r.id and p.number = p_pr
  join public.revisions v on v.id = p.current_revision_id
  where i.github_installation_id = p_github_installation
$$;

-- Record a sign-off evaluated from the snapshot at p_version. Returns:
--   stale   - the revision isn't the PR's current one, or the ledger changed
--             since the snapshot: nothing written; look again
--   already - this user already signed this revision
--   signed
create function public.limpid_sign_off(p_revision bigint, p_version bigint, p_user text, p_github_user bigint, p_github_login text)
  returns text
  language plpgsql
  set search_path = ''
as $$
declare
  rev public.revisions;
  pr public.pull_requests;
begin
  if p_version is null or p_user is null or p_github_user is null or p_github_login is null then
    raise exception 'limpid: a sign-off needs a version, a user and a GitHub account' using errcode = '22023';
  end if;
  rev := public.limpid_lock_revision(p_revision);
  select * into pr from public.pull_requests p where p.id = rev.pr_id;
  if pr.current_revision_id is distinct from rev.id then
    return 'stale';
  end if;
  if exists (select 1 from public.signoffs s where s.revision_id = p_revision and s.user_id = p_user) then
    return 'already';
  end if;
  if pr.ledger_version <> p_version then
    return 'stale';
  end if;
  insert into public.signoffs (installation_id, revision_id, user_id, github_user_id, github_login)
  values (rev.installation_id, p_revision, p_user, p_github_user, p_github_login);
  return 'signed';
end
$$;

revoke all on function public.limpid_current_revision(bigint, bigint, integer) from public, anon, authenticated;
revoke all on function public.limpid_sign_off(bigint, bigint, text, bigint, text) from public, anon, authenticated;
grant execute on function public.limpid_current_revision(bigint, bigint, integer) to service_role;
grant execute on function public.limpid_sign_off(bigint, bigint, text, bigint, text) to service_role;
