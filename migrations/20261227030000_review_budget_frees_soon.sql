-- Tell "in-flight reviews hold the budget" apart from "the day's budget is spent"
-- (T-025, review of #23). Asked only after a reservation was refused; it reserves nothing.
--
-- True when p_amount fits once the running reviews release their reservations: spend, plus
-- whatever is reserved without a live lease, leaves room for it. A reservation whose run
-- died counts as taken: nothing will release it soon, so waiting minutes for it would loop
-- all day. Zero live reservations and enough room means a review settled since the refusal.
-- One statement, so the spend row and the leases come from the same snapshot.
create function public.limpid_review_budget_frees_soon(p_installation bigint, p_day date, p_amount numeric, p_cap numeric, p_now timestamptz)
  returns boolean
  language plpgsql
  stable
  set search_path = ''
as $$
begin
  if p_amount < 0 or p_cap < 0 then
    raise exception 'limpid: budget amounts must not be negative' using errcode = '22023';
  end if;
  return coalesce((
    select not s.overage
       and s.cost_usd + p_amount + greatest(s.reserved_usd - (
             select coalesce(sum(j.reserved_usd), 0)
               from public.review_jobs j
               join public.revisions v on v.id = j.revision_id
              where v.installation_id = p_installation
                and j.reserved_day = p_day
                and j.lease_until > p_now), 0) <= p_cap
      from public.review_spend s
     where s.installation_id = p_installation and s.day = p_day
  ), false);
end
$$;

revoke all on function public.limpid_review_budget_frees_soon(bigint, date, numeric, numeric, timestamptz) from public, anon, authenticated;
grant execute on function public.limpid_review_budget_frees_soon(bigint, date, numeric, numeric, timestamptz) to service_role;
