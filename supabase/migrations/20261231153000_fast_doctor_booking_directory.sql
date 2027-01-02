-- Dec 31: Lead intake timed out loading the doctor list. get_doctor_booking_directory called
-- resolve_booking_doctor thousands of times (every doctor against every doctor and schedule),
-- about 3.5 s a call and over the 8 s limit when several pages loaded at once. Same result,
-- now resolving each name once (checked equal on live data: 3.4 s -> 0.04 s).
create or replace function public.get_doctor_booking_directory()
returns jsonb
language plpgsql
stable security definer
set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null or not coalesce(public.is_active_staff(), false) then
    raise exception 'Active staff access required.' using errcode = '42501';
  end if;
  return (
    with r as (
      select n.name, public.resolve_booking_doctor(n.name) canon
      from (select name from public.doctors union select doctor_name from public.doctor_schedules) n
    )
    select coalesce(jsonb_agg(to_jsonb(x) order by name), '[]') from (
      select d.name, array_agg(distinct a.name) aliases,
        exists(select 1 from public.doctor_schedules s join r on r.name = s.doctor_name where r.canon = d.name and s.is_active) has_schedule,
        exists(select 1 from public.doctor_schedules s join r on r.name = s.doctor_name where r.canon = d.name) has_configured_schedule
      from public.doctors d
      join r rd on rd.name = d.name and rd.canon = d.name
      join r ra on ra.canon = d.name
      join public.doctors a on a.name = ra.name
      where d.is_active
      group by d.id, d.name) x);
end $$;
