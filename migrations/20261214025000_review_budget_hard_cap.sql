-- T-008b fix (review of #21): the daily review cap is a hard cap.
--
-- 1. A review reserves an upper bound, not an estimate: the runner bounds input
--    tokens by the prompt's UTF-8 bytes plus a per-call margin (a tokenizer never
--    makes more tokens than bytes) and output by the provider-enforced maxTokens.
--    So the actual cost never exceeds the reservation, and reservations never
--    exceed the cap.
-- 2. The reservation is recorded on the job it belongs to, with its own id.
--    Settling is keyed by that id, so it happens at most once. A run that dies
--    after reserving leaves the reservation on the job; the next run of the job
--    counts it as spent (its calls may have been billed) before reserving again.
--
-- The installation-level reserve and settle helpers from 20261214020000 stay as
-- primitives; the runner uses these job-bound ones.

alter table public.review_jobs
  add column reservation_id uuid,
  add column reserved_usd numeric(12, 6) not null default 0 check (reserved_usd >= 0),
  add column reserved_day date,
  add constraint review_jobs_reservation_shape
    check ((reservation_id is null) = (reserved_day is null) and (reservation_id is not null or reserved_usd = 0));

-- Reserve p_amount for the leased job under the installation's cap for p_day.
-- Returns the reservation id, or null when the cap would be exceeded.
create function public.limpid_reserve_review_job(p_job bigint, p_token uuid, p_day date, p_amount numeric, p_cap numeric)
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
  if s.cost_usd + s.reserved_usd + p_amount > p_cap then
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
create function public.limpid_settle_review_job(p_job bigint, p_reservation uuid, p_actual numeric)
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
  if not found or j.reservation_id is distinct from p_reservation then
    return false;
  end if;
  select v.installation_id into inst from public.revisions v where v.id = j.revision_id;
  update public.review_spend x
     set reserved_usd = greatest(x.reserved_usd - j.reserved_usd, 0),
         cost_usd = x.cost_usd + p_actual,
         reviews = x.reviews + 1
   where x.installation_id = inst and x.day = j.reserved_day;
  update public.review_jobs r set reservation_id = null, reserved_usd = 0, reserved_day = null where r.id = p_job;
  return true;
end
$$;

revoke all on function public.limpid_reserve_review_job(bigint, uuid, date, numeric, numeric) from public, anon, authenticated;
revoke all on function public.limpid_settle_review_job(bigint, uuid, numeric) from public, anon, authenticated;
grant execute on function public.limpid_reserve_review_job(bigint, uuid, date, numeric, numeric) to service_role;
grant execute on function public.limpid_settle_review_job(bigint, uuid, numeric) to service_role;
