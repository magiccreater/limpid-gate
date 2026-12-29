-- T-023, from the review of the re-check: a repository's name isn't unique in the ledger. After a rename, a new
-- repository can take the old name before the renamed one sends an event. So a PR is closed by repository id,
-- and re-checks count a name once.

drop function public.limpid_close_pr(bigint, text, text, integer);
create function public.limpid_close_pr(p_installation bigint, p_github_repo bigint, p_pr integer)
  returns void
  language sql
  set search_path = ''
as $$
  update public.pull_requests p
     set state = 'closed', updated_at = now()
    from public.repos r
    join public.installations i on i.id = r.installation_id
   where p.repo_id = r.id and p.number = p_pr and p.state = 'open'
     and i.github_installation_id = p_installation and r.github_repo_id = p_github_repo
$$;

create or replace function public.limpid_enqueue_rechecks(p_before timestamptz, p_limit integer)
  returns integer
  language sql
  set search_path = ''
as $$
  with due as (
    select i.github_installation_id, split_part(r.full_name, '/', 1) as owner, split_part(r.full_name, '/', 2) as repo, p.number
      from public.pull_requests p
      join public.repos r on r.id = p.repo_id
      join public.installations i on i.id = p.installation_id
      left join lateral (
        select bool_or(j.status = 'pending') as pending, max(j.finished_at) as finished_at
          from public.reconcile_jobs j
         where j.github_installation_id = i.github_installation_id and j.pr_number = p.number
           and j.owner = split_part(r.full_name, '/', 1) and j.repo = split_part(r.full_name, '/', 2)
      ) j on true
     where p.state = 'open' and not coalesce(j.pending, false) and coalesce(j.finished_at, p.created_at) < p_before
     group by i.github_installation_id, r.full_name, p.number
     order by min(coalesce(j.finished_at, p.created_at)), min(p.id)
     limit greatest(p_limit, 0)
  )
  select count(public.limpid_enqueue_reconcile(d.github_installation_id, d.owner, d.repo, d.number))::integer from due d
$$;

revoke all on function public.limpid_close_pr(bigint, bigint, integer) from public, anon, authenticated;
grant execute on function public.limpid_close_pr(bigint, bigint, integer) to service_role;
