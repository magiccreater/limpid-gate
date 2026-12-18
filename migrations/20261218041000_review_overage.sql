-- Keep real spend even if a provider exceeds a reservation. Block new
-- reservations on that installation/day, including when the cap is raised.
-- CREATE OR REPLACE preserves the service-only grants and job-first lock order.
alter table public.review_spend add column overage boolean not null default false;

-- Reserve p_amount of the installation's spend for p_day if it stays within p_cap.
create or replace function public.limpid_reserve_review_budget(p_installation bigint, p_day date, p_amount numeric, p_cap numeric)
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
  if s.overage or s.cost_usd + s.reserved_usd + p_amount > p_cap then
    return false;
  end if;
  update public.review_spend x set reserved_usd = x.reserved_usd + p_amount
   where x.installation_id = p_installation and x.day = p_day;
  return true;
end
$$;

-- Release a reservation and record what the review actually cost.
create or replace function public.limpid_settle_review_spend(p_installation bigint, p_day date, p_reserved numeric, p_actual numeric)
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
         overage = x.overage or round(p_actual, 6) > p_reserved,
         reviews = x.reviews + 1
   where x.installation_id = p_installation and x.day = p_day;
end
$$;

-- Reserve p_amount for the leased job under the installation's cap for p_day.
-- Returns the reservation id, or null when the cap would be exceeded.
create or replace function public.limpid_reserve_review_job(p_job bigint, p_token uuid, p_day date, p_amount numeric, p_cap numeric)
  returns uuid
  language plpgsql
  set search_path = ''
as $$
declare
  j public.review_jobs;
  inst bigint;
  s public.review_spend;
  rid uuid;
begin
  if p_amount < 0 or p_cap < 0 then
    raise exception 'limpid: budget amounts must not be negative' using errcode = '22023';
  end if;
  -- Lock order everywhere: the job, then the spend row.
  select * into j from public.review_jobs r where r.id = p_job and r.status = 'pending' and r.lease_token = p_token for update;
  if not found then
    raise exception 'limpid: review job % is not leased by this runner', p_job using errcode = '55000';
  end if;
  select v.installation_id into inst from public.revisions v where v.id = j.revision_id;
  if j.reservation_id is not null then
    -- A run died after reserving: its calls may have been billed, so count the reservation as spent.
    update public.review_spend x
       set reserved_usd = greatest(x.reserved_usd - j.reserved_usd, 0),
           cost_usd = x.cost_usd + j.reserved_usd,
           reviews = x.reviews + 1
     where x.installation_id = inst and x.day = j.reserved_day;
    update public.review_jobs r set reservation_id = null, reserved_usd = 0, reserved_day = null where r.id = p_job;
  end if;

  insert into public.review_spend (installation_id, day) values (inst, p_day)
  on conflict (installation_id, day) do nothing;
  select * into s from public.review_spend x where x.installation_id = inst and x.day = p_day for update;
  if s.overage or s.cost_usd + s.reserved_usd + p_amount > p_cap then
    return null;
  end if;
  update public.review_spend x set reserved_usd = x.reserved_usd + p_amount
   where x.installation_id = inst and x.day = p_day;
  rid := gen_random_uuid();
  update public.review_jobs r set reservation_id = rid, reserved_usd = p_amount, reserved_day = p_day where r.id = p_job;
  return rid;
end
$$;

-- Release the reservation and record what the review cost. True if it settled now;
-- false if that reservation was already settled or counted as spent.
create or replace function public.limpid_meter_review_job(p_job bigint, p_reservation uuid, p_actual numeric, p_overage boolean)
  returns boolean
  language plpgsql
  set search_path = ''
as $$
declare
  j public.review_jobs;
  inst bigint;
begin
  if p_actual < 0 then
    raise exception 'limpid: budget amounts must not be negative' using errcode = '22023';
  end if;
  select * into j from public.review_jobs r where r.id = p_job for update;
  if not found or p_reservation is null or j.reservation_id is distinct from p_reservation then
    return false;
  end if;
  select v.installation_id into inst from public.revisions v where v.id = j.revision_id;
  update public.review_spend x
     set reserved_usd = greatest(x.reserved_usd - j.reserved_usd, 0),
         cost_usd = x.cost_usd + p_actual,
         overage = x.overage or p_overage or round(p_actual, 6) > j.reserved_usd,
         reviews = x.reviews + 1
   where x.installation_id = inst and x.day = j.reserved_day;
  update public.review_jobs r set reservation_id = null, reserved_usd = 0, reserved_day = null where r.id = p_job;
  return true;
end
$$;

revoke all on function public.limpid_meter_review_job(bigint, uuid, numeric, boolean) from public, anon, authenticated;
grant execute on function public.limpid_meter_review_job(bigint, uuid, numeric, boolean) to service_role;

-- Retain the old entry point for workers in flight during rollout.
create or replace function public.limpid_settle_review_job(p_job bigint, p_reservation uuid, p_actual numeric)
  returns boolean
  language sql
  set search_path = ''
as $$
  select public.limpid_meter_review_job(p_job, p_reservation, p_actual, false)
$$;
