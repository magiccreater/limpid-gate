-- harden evidence ledger (T-005, code-reviewer findings)
--
-- 1. Parents can't be rewritten: a revision is immutable, and a pull request,
--    repo or installation can't change its identity, so ledger rows can never
--    be moved onto another commit, PR or repo.
-- 2. The database stamps the time: created_at, evaluated_at, signed_at and
--    completed_at come from now(), never from the caller, so a backdated or
--    future-dated row can't change which decision is the latest.
-- 3. Evidence only moves forward (pending -> running -> final), and its
--    provenance (model_id, producer_app_id) is part of its identity.
-- 4. One sign-off per person per revision.
-- 5. Privileges are explicit: revoke everything first, then grant select to
--    authenticated; service_role loses TRUNCATE, which it never needs.

-- ---------- 1. immutable parents ----------

create trigger revisions_immutable before update on public.revisions
  for each row execute function public.limpid_refuse_change();
create trigger revisions_no_truncate before truncate on public.revisions
  for each statement execute function public.limpid_refuse_change();

create function public.limpid_identity_guard() returns trigger
  language plpgsql
  set search_path = ''
as $$
declare
  cols text[] := tg_argv;   -- the columns that identify the row
  c text;
begin
  foreach c in array cols loop
    if to_jsonb(new) -> c is distinct from to_jsonb(old) -> c then
      raise exception 'limpid: %.% is immutable', tg_table_name, c
        using errcode = 'P0001';
    end if;
  end loop;
  return new;
end
$$;
revoke all on function public.limpid_identity_guard() from public;

create trigger pull_requests_identity before update on public.pull_requests
  for each row execute function public.limpid_identity_guard('id', 'installation_id', 'repo_id', 'number', 'created_at');
create trigger repos_identity before update on public.repos
  for each row execute function public.limpid_identity_guard('id', 'installation_id', 'github_repo_id', 'created_at');
create trigger installations_identity before update on public.installations
  for each row execute function public.limpid_identity_guard('id', 'github_installation_id', 'created_at');

-- ---------- 2. the database stamps the time ----------

create function public.limpid_stamp_insert() returns trigger
  language plpgsql
  set search_path = ''
as $$
begin
  case tg_table_name
    when 'gate_decisions' then new.evaluated_at := now();
    when 'signoffs'       then new.signed_at := now();
    when 'evidence'       then
      new.created_at := now();
      new.completed_at := case when new.status in ('pass', 'fail', 'error') then now() end;
    else new.created_at := now();
  end case;
  return new;
end
$$;
revoke all on function public.limpid_stamp_insert() from public;

create trigger gate_decisions_stamp before insert on public.gate_decisions
  for each row execute function public.limpid_stamp_insert();
create trigger signoffs_stamp before insert on public.signoffs
  for each row execute function public.limpid_stamp_insert();
create trigger evidence_stamp before insert on public.evidence
  for each row execute function public.limpid_stamp_insert();
create trigger revisions_stamp before insert on public.revisions
  for each row execute function public.limpid_stamp_insert();

-- ---------- 3. evidence only moves forward; provenance is identity ----------

create or replace function public.limpid_evidence_guard() returns trigger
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
  if (new.installation_id, new.revision_id, new.kind, new.source, new.attempt_num, new.created_at, new.model_id, new.producer_app_id)
     is distinct from
     (old.installation_id, old.revision_id, old.kind, old.source, old.attempt_num, old.created_at, old.model_id, old.producer_app_id) then
    raise exception 'limpid: an evidence attempt''s identity can''t change'
      using errcode = 'P0001';
  end if;
  if old.status = 'running' and new.status = 'pending' then
    raise exception 'limpid: evidence % can''t go back from running to pending', old.id
      using errcode = 'P0001';
  end if;
  new.completed_at := case when new.status in ('pass', 'fail', 'error') then now() end;
  return new;
end
$$;

-- ---------- 4. one sign-off per person per revision ----------

alter table public.signoffs add constraint signoffs_one_per_user unique (revision_id, user_id);

-- ---------- 5. explicit privileges ----------

revoke all on public.installations, public.installation_members, public.repos, public.pull_requests,
  public.revisions, public.evidence, public.gate_decisions, public.signoffs, public.webhook_deliveries, public.usage
  from anon, authenticated;
revoke truncate on public.installations, public.installation_members, public.repos, public.pull_requests,
  public.revisions, public.evidence, public.gate_decisions, public.signoffs, public.webhook_deliveries, public.usage
  from service_role;
grant select on public.installations, public.installation_members, public.repos, public.pull_requests,
  public.revisions, public.evidence, public.gate_decisions, public.signoffs, public.usage
  to authenticated;
