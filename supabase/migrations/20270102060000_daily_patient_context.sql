-- Daily pull of patient history (Magfur, Jan 2: "We need to make sure that the
-- results come up on the daily pull. We don't need live pull everytime").
-- Each morning, after the 6 AM call sheet is saved, a small job saves the
-- history, visits and treatment steps of the people on that day's call lists
-- only (Magfur, Jan 2: "Only add the day's outgoing call list information,
-- not all the patients"): the 250 the Outgoing Calls page shows, plus the
-- day's Offers & Check-ins list. About 370 people, in batches of 120 every
-- 2 minutes (about 5 s each), so it never competes with the call center.
-- Call screens then read one saved row per patient.

-- The nightly job runs as the database owner, with no signed-in user. Let it
-- through the staff checks of the two read-only lookups; app users still need
-- to be active staff (their connections never run as postgres).
do $m$
declare
  v_def text;
begin
  v_def := pg_get_functiondef('public.get_patient_context(integer, text, integer)'::regprocedure);
  if position('session_user = ''postgres''' in v_def) = 0 then
    v_def := replace(v_def,
      'if not coalesce(public.is_active_staff(), false) then',
      'if not (coalesce(public.is_active_staff(), false) or session_user = ''postgres'') then');
    execute v_def;
  end if;
  v_def := pg_get_functiondef('public.get_patient_visits(integer, integer)'::regprocedure);
  if position('session_user = ''postgres''' in v_def) = 0 then
    v_def := replace(v_def,
      'if not coalesce(public.is_active_staff(), false) then',
      'if not (coalesce(public.is_active_staff(), false) or session_user = ''postgres'') then');
    execute v_def;
  end if;
end
$m$;

create table if not exists mis_internal.patient_daily_context (
  context_date date    not null,
  patient_id   integer not null,
  context      jsonb   not null,
  visits       jsonb   not null,
  built_at     timestamptz not null default now(),
  primary key (context_date, patient_id)
);
alter table mis_internal.patient_daily_context enable row level security;
revoke all on mis_internal.patient_daily_context from public, anon, authenticated;

-- The day's outgoing call sheet, as the Outgoing Calls page picks it from the
-- saved sheet: website bookings pinned first, then the day's score-first
-- calls, then each band's quota, then the backlog, 250 in all
-- (app/outgoing-calls/page.tsx selectBalancedQueue and orderWithScorePriority).
create or replace function mis_internal.day_call_sheet_patients(p_date date, p_limit integer default 250)
returns table (patient_id integer, phone text)
language sql
stable
security definer
set search_path = ''
as $$
  with rows as (
    select s.queue_id, s.patient_id, s.phone, s.category_rank::int category_rank,
           row_number() over (order by s.pinned_to_top desc, s.confidence_score desc nulls last,
             s.category_rank, s.followup_number, s.relevant_date, s.queue_created_at, s.attempt_id) ord
    from mis_internal.outgoing_saved_sheet s
    where s.relevant_date <= p_date and s.attempt_status = 'pending'
    order by ord limit 1000
  ), tagged as (
    select r.*, (r.category_rank = 0) is_pin, (pr.queue_id is not null) is_scored
    from rows r
    left join mis_internal.outgoing_score_priority pr on pr.sheet_date = p_date and pr.queue_id = r.queue_id
  ), counts as (
    select greatest(0, p_limit - count(*) filter (where is_pin)
                              - count(*) filter (where is_scored and not is_pin)) rest_limit
    from tagged
  ), quotas(rank, quota, band_order) as (
    values (1,12,1),(2,12,2),(3,10,3),(5,10,4),(8,15,5),(12,25,6),(19,16,7)
  ), rest as (
    select t.*, q.quota, q.band_order,
           row_number() over (partition by t.category_rank order by t.ord) rn_in_rank
    from tagged t left join quotas q on q.rank = t.category_rank
    where not t.is_pin and not t.is_scored
  ), band as (
    select b.queue_id from (
      select r.queue_id, row_number() over (order by r.band_order, r.ord) cum
      from rest r where r.quota is not null and r.rn_in_rank <= r.quota
    ) b, counts c where b.cum <= c.rest_limit
  ), fill as (
    select f.queue_id from (
      select r.queue_id, row_number() over (order by r.ord) n
      from rest r where r.queue_id not in (select queue_id from band)
    ) f, counts c where f.n <= c.rest_limit - (select count(*) from band)
  )
  select distinct t.patient_id, t.phone
  from tagged t
  where t.patient_id is not null
    and (t.is_pin or t.is_scored
         or t.queue_id in (select queue_id from band)
         or t.queue_id in (select queue_id from fill));
$$;
revoke all on function mis_internal.day_call_sheet_patients(date, integer) from public, anon, authenticated;

-- Who is in the day's pull, fixed at the first run of the morning so that
-- calls made later in the morning don't change the list.
create table if not exists mis_internal.patient_daily_targets (
  context_date date    not null,
  patient_id   integer not null,
  phone        text,
  source       text    not null,
  primary key (context_date, patient_id)
);
alter table mis_internal.patient_daily_targets enable row level security;
revoke all on mis_internal.patient_daily_targets from public, anon, authenticated;

-- One batch: the next p_batch people on the day's lists without a saved row.
create or replace function mis_internal.build_daily_patient_context(
  p_date date default ((now() at time zone 'Asia/Dhaka')::date),
  p_batch integer default 120
) returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2s'
set statement_timeout = '50s'
as $$
declare
  r record;
  v_done int := 0;
  v_left int;
begin
  if not pg_try_advisory_xact_lock(806731, 7064) then
    return jsonb_build_object('status', 'busy');
  end if;
  if not exists (select 1 from mis_internal.patient_daily_targets where context_date = p_date) then
    -- Make sure today's check-in list exists, so its people are in the pull.
    if not exists (select 1 from mis_internal.checkin_list_items where list_date = p_date) then
      perform mis_internal.build_checkin_list(p_date);
    end if;
    insert into mis_internal.patient_daily_targets (context_date, patient_id, phone, source)
    select p_date, d.patient_id, d.phone, 'outgoing_sheet'
    from mis_internal.day_call_sheet_patients(p_date) d
    on conflict do nothing;
    insert into mis_internal.patient_daily_targets (context_date, patient_id, phone, source)
    select distinct on (c.patient_id) p_date, c.patient_id, c.phone, 'checkins'
    from mis_internal.checkin_list_items c
    where c.list_date = p_date and c.patient_id is not null
    on conflict do nothing;
  end if;

  for r in
    select t.patient_id, t.phone
    from mis_internal.patient_daily_targets t
    where t.context_date = p_date
      and not exists (select 1 from mis_internal.patient_daily_context d
                      where d.context_date = p_date and d.patient_id = t.patient_id)
    order by t.source desc, t.patient_id
    limit greatest(1, least(coalesce(p_batch, 120), 200))
  loop
    insert into mis_internal.patient_daily_context (context_date, patient_id, context, visits)
    values (p_date, r.patient_id,
            public.get_patient_context(r.patient_id, r.phone, 250),
            coalesce(public.get_patient_visits(r.patient_id, 60) -> 'visits', '[]'::jsonb))
    on conflict do nothing;
    v_done := v_done + 1;
  end loop;

  delete from mis_internal.patient_daily_context where context_date < p_date - 2;
  delete from mis_internal.patient_daily_targets where context_date < p_date - 2;

  select count(*) into v_left
  from mis_internal.patient_daily_targets t
  where t.context_date = p_date
    and not exists (select 1 from mis_internal.patient_daily_context d
                    where d.context_date = p_date and d.patient_id = t.patient_id);
  return jsonb_build_object('status', 'ok', 'date', p_date, 'built', v_done, 'left', v_left);
end;
$$;
revoke all on function mis_internal.build_daily_patient_context(date, integer) from public, anon, authenticated;

-- What the call screens read: today's saved copy, else yesterday's.
create or replace function public.get_daily_patient_context(p_patient_id integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set statement_timeout = '3s'
as $$
declare
  d record;
begin
  if not coalesce(public.is_active_staff(), false) then
    return jsonb_build_object('allowed', false);
  end if;
  select x.context_date, x.context, x.visits, x.built_at into d
  from mis_internal.patient_daily_context x
  where x.patient_id = p_patient_id
    and x.context_date >= (now() at time zone 'Asia/Dhaka')::date - 1
  order by x.context_date desc limit 1;
  if d.context is null then
    return jsonb_build_object('allowed', true, 'found', false);
  end if;
  return jsonb_build_object('allowed', true, 'found', true, 'date', d.context_date, 'built_at', d.built_at,
                            'context', d.context, 'visits', d.visits);
end;
$$;
revoke all on function public.get_daily_patient_context(integer) from public, anon;
grant execute on function public.get_daily_patient_context(integer) to authenticated, service_role;

-- 6:04 to 6:30 AM Dhaka, every 2 minutes, after the 6 AM sheet is saved.
-- A run with nothing left to do is one small count.
select cron.unschedule(jobid) from cron.job where jobname = 'daily-patient-context';
select cron.schedule('daily-patient-context', '4-30/2 0 * * *',
  $c$select mis_internal.build_daily_patient_context()$c$);
