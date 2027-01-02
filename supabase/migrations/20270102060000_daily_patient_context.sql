-- Daily pull of patient history (Magfur, Jan 2: "We need to make sure that the
-- results come up on the daily pull. We don't need live pull everytime").
-- Each morning, after the 6 AM call sheet is saved, a small job saves every
-- sheet patient's history, visits and treatment steps into one table, in
-- batches of 120 every 2 minutes (about 5 s each) so it never competes with
-- the call center.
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

-- One batch: the next p_batch patients on today's sheets without a saved row.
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
  -- Make sure today's check-in list exists, so its people are in the pull.
  if not exists (select 1 from mis_internal.checkin_list_items where list_date = p_date) then
    perform mis_internal.build_checkin_list(p_date);
  end if;

  for r in
    with todo as (
      select distinct on (s.patient_id) s.patient_id, s.phone, 1 pri
      from mis_internal.outgoing_saved_sheet s where s.patient_id is not null
      union all
      select distinct on (c.patient_id) c.patient_id, c.phone, 2
      from mis_internal.checkin_list_items c where c.list_date = p_date and c.patient_id is not null
    )
    select distinct on (t.patient_id) t.patient_id, t.phone
    from todo t
    where not exists (select 1 from mis_internal.patient_daily_context d
                      where d.context_date = p_date and d.patient_id = t.patient_id)
    order by t.patient_id, t.pri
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

  select count(*) into v_left from (
    select s.patient_id from mis_internal.outgoing_saved_sheet s where s.patient_id is not null
    union
    select c.patient_id from mis_internal.checkin_list_items c where c.list_date = p_date and c.patient_id is not null
  ) x where not exists (select 1 from mis_internal.patient_daily_context d where d.context_date = p_date and d.patient_id = x.patient_id);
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

-- 6:04 to 7:58 AM Dhaka, every 2 minutes, after the 6 AM sheet is saved.
-- A run with nothing left to do is one small count.
select cron.unschedule(jobid) from cron.job where jobname = 'daily-patient-context';
select cron.schedule('daily-patient-context', '4-58/2 0-1 * * *',
  $c$select mis_internal.build_daily_patient_context()$c$);
