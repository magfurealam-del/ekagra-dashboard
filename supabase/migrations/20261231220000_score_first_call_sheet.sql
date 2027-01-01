-- Score-first outbound call sheet (Magfur, Dec 31: "100 a day first").
-- Each morning at 5:55 AM Dhaka, before the 6:00 sheet build, the top 100
-- patients from the appointment work's callback score
-- (mis_internal.vw_shadow_callback_list) are made sure to have an open
-- queue item, and are recorded as that day's score-first calls. The sheet
-- page shows them right after website bookings, highest score first.
-- Read-only use of the shadow view; it is not changed here.

-- Allow one new category for cancelled bookings called back to rebook.
alter table public.outgoing_call_queue drop constraint if exists outgoing_call_queue_category_check;
alter table public.outgoing_call_queue add constraint outgoing_call_queue_category_check
  check (category = any (array['website_appointment_made','no_show_7','no_show_14','no_show_28',
    'missed_followup_7','missed_followup_14','missed_followup_28','surgery_no_show',
    'healing_overdue_4w','healing_overdue_8w','healing_overdue_old',
    'wound_no_appt_7','wound_no_appt_14','wound_no_appt_28','wound_no_appt_old',
    'screening_no_appt_7','screening_no_appt_14','screening_no_appt_28','screening_no_appt_old',
    'general_no_appt','cancelled_callback']::text[])) not valid;

create table if not exists mis_internal.outgoing_score_priority (
  sheet_date      date    not null,
  queue_id        bigint  not null,
  patient_id      integer not null,
  priority_rank   integer not null,
  callback_score  integer not null,
  callback_kind   text    not null,
  patient_stage   text,
  last_visit_date date,
  appointment_date date,
  score_reasons   text,
  added_to_queue  boolean not null default false,
  created_at      timestamptz not null default now(),
  primary key (sheet_date, queue_id)
);
create index if not exists outgoing_score_priority_patient on mis_internal.outgoing_score_priority (patient_id);
alter table mis_internal.outgoing_score_priority enable row level security;
revoke all on mis_internal.outgoing_score_priority from public, anon, authenticated;

create or replace function mis_internal.apply_outgoing_score_priority(
  p_date date default ((now() at time zone 'Asia/Dhaka')::date),
  p_limit integer default 100
) returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2s'
set statement_timeout = '30s'
as $$
declare
  v_added int := 0;
  v_reused int := 0;
  v_total int := 0;
  r record;
  v_queue_id bigint;
  v_category text;
  v_rank smallint;
  v_new boolean;
begin
  if not pg_try_advisory_xact_lock(806731, 7061) then
    return jsonb_build_object('status', 'busy');
  end if;

  delete from mis_internal.outgoing_score_priority where sheet_date = p_date;

  for r in
    select * from (
      select distinct on (s.patient_id)
             s.patient_id, s.outcome_key, s.callback_score, s.callback_kind, s.patient_stage,
             s.last_visit_date, s.appointment_date, s.days_since, s.doctor, s.score_reasons,
             p.full_name, p.phone_e164, p.area
      from mis_internal.vw_shadow_callback_list s
      join public.patients p on p.id = s.patient_id
      where s.shadow_action in ('would call', 'held: already on the call list')
        and coalesce(s.has_later_visit_or_booking, false) = false
      order by s.patient_id, s.callback_score desc, s.appointment_date desc
    ) best
    order by best.callback_score desc, best.appointment_date desc, best.patient_id
    limit greatest(1, least(coalesce(p_limit, 100), 300))
  loop
    v_total := v_total + 1;
    v_new := false;

    select q.id into v_queue_id
    from public.outgoing_call_queue q
    where q.patient_id = r.patient_id and q.status = 'open'
    order by q.category_rank, q.created_at
    limit 1;

    if v_queue_id is null then
      if r.callback_kind = 'no_show' and r.patient_stage = 'first_visit_pending' then
        v_category := case when r.days_since <= 7 then 'no_show_7' when r.days_since <= 14 then 'no_show_14' else 'no_show_28' end;
        v_rank := case when r.days_since <= 7 then 3 when r.days_since <= 14 then 1 else 2 end;
      elsif r.callback_kind = 'no_show' then
        v_category := case when r.days_since <= 7 then 'missed_followup_7' when r.days_since <= 14 then 'missed_followup_14' else 'missed_followup_28' end;
        v_rank := case when r.days_since <= 7 then 7 when r.days_since <= 14 then 5 else 6 end;
      else
        v_category := 'cancelled_callback';
        v_rank := 6;
      end if;

      insert into public.outgoing_call_queue
        (patient_id, patient_name, phone, category, category_rank, reason, relevant_date,
         source_table, source_id, final_location, lead_type)
      select r.patient_id, r.full_name, r.phone_e164, v_category, v_rank,
             case when r.callback_kind = 'no_show' then 'No-show on ' else 'Cancelled booking on ' end
               || r.appointment_date::text || coalesce(' with ' || r.doctor, '')
               || case r.patient_stage when 'first_visit_pending' then ' — first visit not done yet'
                                       when 'mid_treatment' then ' — mid-treatment patient'
                                       else ' — returning patient' end,
             r.appointment_date, 'appointment_outcomes_shadow', r.outcome_key, r.area,
             case when r.callback_kind = 'no_show' then 'Follow-up (No-show)' else 'Follow-up (Cancelled)' end
      where not exists (
        select 1 from public.outgoing_call_queue q
        where q.source_table = 'appointment_outcomes_shadow' and q.source_id = r.outcome_key)
      returning id into v_queue_id;

      -- The insert trigger may suppress the item (recently visited / duplicate).
      if v_queue_id is not null and not exists (
           select 1 from public.outgoing_call_queue q where q.id = v_queue_id and q.status = 'open') then
        v_queue_id := null;
      end if;
      if v_queue_id is not null then v_added := v_added + 1; v_new := true; end if;
    else
      v_reused := v_reused + 1;
    end if;

    if v_queue_id is not null then
      insert into mis_internal.outgoing_score_priority
        (sheet_date, queue_id, patient_id, priority_rank, callback_score, callback_kind, patient_stage,
         last_visit_date, appointment_date, score_reasons, added_to_queue)
      values (p_date, v_queue_id, r.patient_id, v_total, r.callback_score, r.callback_kind, r.patient_stage,
              r.last_visit_date, r.appointment_date, r.score_reasons, v_new)
      on conflict do nothing;
    end if;
    v_queue_id := null;
  end loop;

  return jsonb_build_object('status', 'ok', 'date', p_date, 'considered', v_total,
                            'added_to_queue', v_added, 'already_on_queue', v_reused,
                            'score_first', (select count(*) from mis_internal.outgoing_score_priority where sheet_date = p_date));
end;
$$;

revoke all on function mis_internal.apply_outgoing_score_priority(date, integer) from public, anon, authenticated;

-- Read for the sheet page: today's score-first calls.
create or replace function public.get_outbound_score_priority(p_date date default ((now() at time zone 'Asia/Dhaka')::date))
returns table (queue_id bigint, priority_rank integer, callback_score integer, callback_kind text,
               patient_stage text, last_visit_date date, appointment_date date, score_reasons text)
language sql
stable
security definer
set search_path = ''
as $$
  select s.queue_id, s.priority_rank, s.callback_score, s.callback_kind, s.patient_stage,
         s.last_visit_date, s.appointment_date, s.score_reasons
  from mis_internal.outgoing_score_priority s
  where s.sheet_date = p_date and coalesce(public.is_active_staff(), false)
  order by s.priority_rank;
$$;
revoke all on function public.get_outbound_score_priority(date) from public, anon;
grant execute on function public.get_outbound_score_priority(date) to authenticated, service_role;

-- 5:55 AM Dhaka, before the 6:00 AM sheet build (which creates the first call attempts).
do $$
begin
  perform cron.unschedule(jobid) from cron.job where jobname = 'outgoing-score-priority';
  perform cron.schedule('outgoing-score-priority', '55 23 * * *',
    $cmd$SET statement_timeout = '30s'; SELECT mis_internal.apply_outgoing_score_priority(((now() at time zone 'Asia/Dhaka') + interval '5 minutes')::date, 100);$cmd$);
end $$;
