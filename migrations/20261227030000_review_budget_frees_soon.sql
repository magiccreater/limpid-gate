-- Tell "in-flight reviews hold the budget" apart from "the day's budget is spent"
-- (T-025, review of #23). Asked only after a reservation was refused; it reserves nothing.
--
-- True when p_amount could fit once running reviews settle: spend alone leaves room, and
-- either it fits already (a review settled since the refusal) or a review with a live lease
-- holds a reservation for that day. A reservation whose run died doesn't count: nothing
-- will release it soon, so waiting minutes for it would loop all day.
-- One statement, so the spend row and the leases come from the same snapshot.
create function public.limpid_review_budget_frees_soon(p_installation bigint, p_day date, p_amount numeric, p_cap numeric, p_now timestamptz)
  returns boolean
  language sql
  stable
  set search_path = ''
as $$
  select coalesce((
    select not s.overage
       and s.cost_usd + p_amount <= p_cap
       and (s.cost_usd + s.reserved_usd + p_amount <= p_cap
            or exists (select 1
                         from public.review_jobs j
                         join public.revisions v on v.id = j.revision_id
                        where v.installation_id = p_installation
                          and j.reserved_day = p_day
                          and j.lease_until > p_now))
      from public.review_spend s
     where s.installation_id = p_installation and s.day = p_day
  ), false)
$$;

revoke all on function public.limpid_review_budget_frees_soon(bigint, date, numeric, numeric, timestamptz) from public, anon, authenticated;
grant execute on function public.limpid_review_budget_frees_soon(bigint, date, numeric, numeric, timestamptz) to service_role;
