-- Patient care type (surgery, therapy, wound care, screening) for call agents
-- (Magfur, Jan 2: "add information about if the patient has surgery or is a
-- therapy patient or screening patient so the call center agents can figure
-- out how to talk to them"). Worked out from MIS bill lines, refreshed once a
-- night into a small table so call screens only do primary-key lookups.
-- Also fits the Offers & Check-ins openings to each care type and skips people
-- who already have a Mysoft booking.

create table if not exists mis_internal.patient_care_profile (
  patient_id         integer primary key,
  care_type          text not null,   -- surgery | therapy | wound_care | screening | consult | other
  care_summary       text,
  last_visit_date    date,
  last_surgery_date  date,
  surgery_days       integer not null default 0,
  last_therapy_date  date,
  therapy_sessions   integer not null default 0,
  therapy_names      text[] not null default '{}',
  last_dressing_date date,
  dressing_visits    integer not null default 0,
  last_screening_date date,
  screening_names    text[] not null default '{}',
  was_admitted       boolean not null default false,
  refreshed_at       timestamptz not null default now()
);
alter table mis_internal.patient_care_profile enable row level security;
revoke all on mis_internal.patient_care_profile from public, anon, authenticated;

create table if not exists mis_internal.care_type_playbook (
  care_type  text primary key,
  label      text not null,
  sort_order integer not null,
  talk_tips  text[] not null
);
alter table mis_internal.care_type_playbook enable row level security;
revoke all on mis_internal.care_type_playbook from public, anon, authenticated;

insert into mis_internal.care_type_playbook (care_type, label, sort_order, talk_tips) values
  ('surgery', 'Surgery patient', 1, array[
    'Ask how the surgery wound is healing: pain, swelling, smell or discharge.',
    'Fever, a bad smell, bleeding or skin turning dark means they should come in today. Tell the duty doctor.',
    'Remind them that follow-up dressings and stitch removal are part of the recovery.',
    'Offer an early appointment rather than a discount.']),
  ('therapy', 'Therapy patient', 2, array[
    'Name the therapy they had and how many sessions, as shown on the card.',
    'Ask how they felt after the sessions and whether the wound has improved.',
    'Explain that the course works best when it is finished without long gaps.',
    'If cost is the reason they stopped, note it so the doctor can suggest a plan.']),
  ('wound_care', 'Wound care (dressings)', 3, array[
    'Ask how the wound looks now and who is dressing it at home.',
    'More pain, a smell, spreading redness or fever means they should come in soon.',
    'Dressing at the clinic heals faster and lowers the chance of infection.']),
  ('screening', 'Screening patient', 4, array[
    'They came for a check-up, not a wound, so don''t open by asking about a wound.',
    'Ask whether they have seen their report and whether a doctor explained it.',
    'Ask about numbness, burning, cold feet, or any new cut or wound.',
    'People with diabetes should have their feet checked every year, sooner with symptoms.']),
  ('consult', 'Doctor visit only', 5, array[
    'They saw the doctor only. Ask whether the problem they came for is better.',
    'If it isn''t, offer a follow-up with the same doctor.']),
  ('other', 'Tests or medicines only', 6, array[
    'They only had tests or bought medicines. Ask what it was for before offering anything.']),
  ('lead', 'Never visited', 7, array[
    'They never came in. Ask what problem they contacted us about and whether it is still there.'])
on conflict (care_type) do update set label = excluded.label, sort_order = excluded.sort_order, talk_tips = excluded.talk_tips;

-- Opening lines per check-in group and care type. A missing row falls back to
-- the group's own opening line; a null offer falls back to the group's offer.
create table if not exists mis_internal.checkin_scripts (
  group_key    text not null references mis_internal.checkin_groups(group_key),
  care_type    text not null references mis_internal.care_type_playbook(care_type),
  opening_line text not null,
  offer        text,
  primary key (group_key, care_type)
);
alter table mis_internal.checkin_scripts enable row level security;
revoke all on mis_internal.checkin_scripts from public, anon, authenticated;

insert into mis_internal.checkin_scripts (group_key, care_type, opening_line) values
  ('in_treatment', 'surgery',
   'Assalamu alaikum, this is Ekagra Health. We''re calling to check how your surgery wound is healing, and to book your next dressing and review.'),
  ('in_treatment', 'therapy',
   'Assalamu alaikum, this is Ekagra Health. We''re calling to see how you are feeling after your therapy sessions, and to book the next session so your course stays on track.'),
  ('in_treatment', 'wound_care',
   'Assalamu alaikum, this is Ekagra Health. We''re calling to see how your wound is doing since the last dressing, and to book your next dressing.'),
  ('in_treatment', 'screening',
   'Assalamu alaikum, this is Ekagra Health. We''re calling about your recent foot check. Have you seen your report? The doctor can go through the results with you.'),
  ('missed_next', 'surgery',
   'Assalamu alaikum, this is Ekagra Health. It has been a few weeks since your surgery follow-up, and the doctor wants to make sure it is healing well. Can we book a review?'),
  ('missed_next', 'therapy',
   'Assalamu alaikum, this is Ekagra Health. Your therapy sessions stopped a few weeks ago, and finishing the course gives the best result. Can we book your next session?'),
  ('missed_next', 'wound_care',
   'Assalamu alaikum, this is Ekagra Health. It has been a few weeks since your last dressing. How does the wound look now? Regular dressing helps it heal faster.'),
  ('missed_next', 'screening',
   'Assalamu alaikum, this is Ekagra Health. You had a foot check with us a month or two ago. Has a doctor gone through the report with you?'),
  ('reminder', 'surgery',
   'Assalamu alaikum, this is Ekagra Health. We''re checking in on patients who had surgery with us. How is the area now? Any pain, swelling or a new wound?'),
  ('reminder', 'therapy',
   'Assalamu alaikum, this is Ekagra Health. We''re checking in on patients who had therapy with us. How is the wound now, and would you like the doctor to review it?'),
  ('reminder', 'screening',
   'Assalamu alaikum, this is Ekagra Health. It has been a few months since your foot check. With diabetes, feet should be checked regularly. How are your feet now?'),
  ('one_visit', 'screening',
   'Assalamu alaikum, this is Ekagra Health. You had a foot check with us some months ago. Have you had any numbness, burning or new wounds since then?'),
  ('one_visit', 'surgery',
   'Assalamu alaikum, this is Ekagra Health. You had a procedure with us some months ago. How has it healed, and is there anything new the doctor should see?')
on conflict (group_key, care_type) do update set opening_line = excluded.opening_line;

alter table mis_internal.checkin_list_items add column if not exists care_type text;
alter table mis_internal.checkin_list_items add column if not exists care_summary text;

-- Nightly refresh: 18 months of MIS bill lines, grouped per patient.
-- The most involved care wins: surgery, then therapy, wound care, screening.
create or replace function mis_internal.refresh_patient_care_profile()
returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2s'
set statement_timeout = '60s'
as $$
declare
  v_count int;
begin
  if not pg_try_advisory_xact_lock(806731, 7063) then
    return jsonb_build_object('status', 'busy');
  end if;

  create temp table tmp_care on commit drop as
  with l as materialized (
    select li.patient_id, i.invoice_date d, li.particulars p,
      case
        when coalesce(si.clinical_kind, c.clinical_kind) = 'surgery'
          or li.particulars ~* '(OT Team|OT Theater|Outpatient Procedure|Post-Operative|amputation|debridement)' then 'surgery'
        when li.particulars ~* '(HBOT|VACUARC|VAC Therapy|Electric Rebuilder|Arterial Compression|Four Layer|Actigraft|ACTIPATCH|Compression Bandage|Laser|Ozone|Physiotherap)' then 'therapy'
        when li.particulars ~* 'Dressing' then 'wound_care'
        when li.particulars ~* '(Neurotouch|DPN|TM Flow|Mimosa|ABI|Sudomotor|Doppler|Screening|Check-Up|HEALTH CHECK|Duplex|Vascular Ass)' then 'screening'
        when coalesce(si.clinical_kind, c.clinical_kind) = 'accommodation' then 'admitted'
        when coalesce(si.clinical_kind, c.clinical_kind) = 'consultation' then 'consult'
      end t
    from public.invoice_line_items li
    join public.invoices i on i.id = li.invoice_id
    left join public.service_items si on si.id = li.service_item_id
    left join public.invoice_item_catalog c on c.id = li.catalog_item_id
    where i.invoice_date >= current_date - 540 and li.patient_id is not null
      and coalesce(i.net_bill, 0) >= 0 and coalesce(i.invoice_status, 'final') <> 'cancelled'
      and (coalesce(si.clinical_kind, c.clinical_kind, '') not in ('pharmacy', 'diagnostic')
           or li.particulars ~* 'Extra Dressing Materials')   -- pharmacy-billed dressings count (Magfur, Dec 31)
  ), named as (
    select patient_id, d, t,
      case when t = 'therapy' then
        case when p ~* 'HBOT' then 'HBOT'
             when p ~* 'VAC' then 'VAC therapy'
             when p ~* '(Arterial Compression|Four Layer|Compression Bandage)' then 'Compression therapy'
             when p ~* 'Electric Rebuilder' then 'Electric Rebuilder'
             when p ~* 'Actigraft' then 'Actigraft'
             when p ~* 'ACTIPATCH' then 'ActiPatch'
             when p ~* 'Laser' then 'Laser therapy'
             when p ~* 'Ozone' then 'Ozone therapy'
             else 'Physiotherapy' end
           when t = 'screening' then
        case when p ~* '(package|Check-Up|HEALTH CHECK|SCREENING)' then 'screening package'
             when p ~* 'Duplex' then 'Duplex scan'
             when p ~* 'Vascular' then 'vascular assessment'
             when p ~* 'TM Flow' then 'TM Flow'
             when p ~* 'Neurotouch' then 'Neurotouch'
             when p ~* 'DPN' then 'DPN check'
             when p ~* 'Mimosa' then 'Mimosa'
             when p ~* 'ABI' then 'ABI/TBI'
             when p ~* 'Sudomotor' then 'Sudomotor'
             else 'Doppler' end
      end nm
    from l where t is not null
  ), th as (
    select patient_id, array_agg(nm || ' (' || n || case when n = 1 then ' day)' else ' days)' end order by n desc, nm) names
    from (select patient_id, nm, count(distinct d) n from named where t = 'therapy' group by 1, 2) x group by 1
  ), sc as (
    select patient_id, array_agg(nm order by nm) names
    from (select distinct patient_id, nm from named where t = 'screening') x group by 1
  ), agg as (
    select patient_id, max(d) last_visit,
      max(d) filter (where t = 'surgery') last_surgery, count(distinct d) filter (where t = 'surgery') surgery_days,
      max(d) filter (where t = 'therapy') last_therapy, count(distinct d) filter (where t = 'therapy') therapy_lines,
      max(d) filter (where t = 'wound_care') last_dressing, count(distinct d) filter (where t = 'wound_care') dressing_days,
      max(d) filter (where t = 'screening') last_screening,
      bool_or(t = 'admitted') admitted, bool_or(t = 'consult') consulted
    from named group by patient_id
  )
  select
    case when a.last_surgery is not null then 'surgery'
         when a.last_therapy is not null then 'therapy'
         when a.last_dressing is not null then 'wound_care'
         when a.last_screening is not null then 'screening'
         when a.consulted then 'consult'
         else 'other' end care_type,
    a.*, coalesce(th.names, '{}') therapy_names, coalesce(sc.names, '{}') screening_names
  from agg a
  left join th on th.patient_id = a.patient_id
  left join sc on sc.patient_id = a.patient_id;

  delete from mis_internal.patient_care_profile;
  insert into mis_internal.patient_care_profile
    (patient_id, care_type, care_summary, last_visit_date, last_surgery_date, surgery_days, last_therapy_date, therapy_sessions,
     therapy_names, last_dressing_date, dressing_visits, last_screening_date, screening_names, was_admitted, refreshed_at)
  select t.patient_id, t.care_type,
    nullif(concat_ws(' · ',
      case when t.last_surgery is not null then 'Surgery ' || to_char(t.last_surgery, 'DD Mon YYYY')
           || case when t.surgery_days > 1 then ' (' || t.surgery_days || ' surgery days)' else '' end end,
      case when t.admitted then 'was admitted' end,
      case when t.last_therapy is not null then array_to_string(t.therapy_names[1:2], ', ') || ', last ' || to_char(t.last_therapy, 'DD Mon YYYY') end,
      case when t.dressing_days > 0 then t.dressing_days || case when t.dressing_days = 1 then ' dressing' else ' dressings' end
           || ', last ' || to_char(t.last_dressing, 'DD Mon YYYY') end,
      case when t.last_screening is not null then 'Foot check ' || to_char(t.last_screening, 'DD Mon YYYY')
           || coalesce(': ' || nullif(array_to_string(t.screening_names[1:4], ', '), ''), '') end
    ), ''),
    t.last_visit, t.last_surgery, t.surgery_days, t.last_therapy, t.therapy_lines, t.therapy_names,
    t.last_dressing, t.dressing_days, t.last_screening, t.screening_names, coalesce(t.admitted, false), now()
  from tmp_care t;
  get diagnostics v_count = row_count;
  return jsonb_build_object('status', 'refreshed', 'patients', v_count);
end;
$$;
revoke all on function mis_internal.refresh_patient_care_profile() from public, anon, authenticated;

-- Care type for a batch of patients (call sheet rows, one patient page).
create or replace function public.get_patient_care_types(p_patient_ids integer[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set statement_timeout = '5s'
as $$
begin
  if not coalesce(public.is_active_staff(), false) then
    return jsonb_build_object('allowed', false);
  end if;
  return jsonb_build_object('allowed', true, 'patients', coalesce((
    select jsonb_object_agg(cp.patient_id::text, jsonb_build_object(
      'care_type', cp.care_type, 'label', pb.label, 'summary', cp.care_summary, 'talk_tips', to_jsonb(pb.talk_tips),
      'last_surgery_date', cp.last_surgery_date, 'last_therapy_date', cp.last_therapy_date,
      'therapy_sessions', cp.therapy_sessions, 'last_screening_date', cp.last_screening_date, 'was_admitted', cp.was_admitted))
    from mis_internal.patient_care_profile cp
    left join mis_internal.care_type_playbook pb on pb.care_type = cp.care_type
    where cp.patient_id = any (p_patient_ids[1:400])), '{}'::jsonb));
end;
$$;
revoke all on function public.get_patient_care_types(integer[]) from public, anon;
grant execute on function public.get_patient_care_types(integer[]) to authenticated, service_role;

create or replace function mis_internal.build_checkin_list(p_date date default ((now() at time zone 'Asia/Dhaka')::date))
returns jsonb
language plpgsql
security definer
set search_path = ''
set lock_timeout = '2s'
set statement_timeout = '20s'
as $$
declare
  v_count int;
begin
  if not pg_try_advisory_xact_lock(806731, 7062) then
    return jsonb_build_object('status', 'busy');
  end if;
  if exists (select 1 from mis_internal.checkin_list_items where list_date = p_date) then
    return jsonb_build_object('status', 'already_built');
  end if;

  with lv as (
    select i.patient_id, max(i.invoice_date) last_visit, count(distinct i.invoice_date) visits, sum(i.net_bill) spend
    from public.invoices i
    where i.source_system = 'mis_report' and i.net_bill > 0 and i.invoice_status = 'final'
      and i.invoice_type in ('daycare', 'ipd', 'pathology') and i.patient_id is not null   -- foot screenings are billed as pathology
      and i.invoice_date >= p_date - 365
    group by i.patient_id
  ), pool as (
    select lv.*, p.full_name, coalesce(p.phone_e164, public.normalize_bd_phone(p.phone)) phone, p.area,
           p.messenger_score, p.messenger_grade,
           (p_date - lv.last_visit) days_since,
           case when p_date - lv.last_visit <= 30 then 'in_treatment'
                when p_date - lv.last_visit <= 60 then 'missed_next'
                when p_date - lv.last_visit <= 120 then 'reminder'
                when lv.visits = 1 then 'one_visit' end group_key
    from lv join public.patients p on p.id = lv.patient_id
  ), eligible as (
    select pl.* from pool pl
    where pl.group_key is not null and pl.phone is not null
      and not exists (select 1 from public.crm_appointments a where a.patient_id = pl.patient_id
                      and a.appointment_date >= p_date and coalesce(a.appointment_status, '') not in ('Cancelled', 'No-show'))
      and not exists (select 1 from mis_internal.appointment_outcomes_shadow o where o.patient_id = pl.patient_id
                      and o.appointment_date >= p_date and o.effective_status in ('Booked', 'Awaiting MIS', 'Rescheduled'))
      and not exists (select 1 from public.outgoing_call_queue q where q.patient_id = pl.patient_id and q.status = 'open')
      and not exists (select 1 from mis_internal.checkin_calls c where c.patient_id = pl.patient_id
                      and (c.called_at >= p_date - 14 or c.outcome = 'wrong_number'
                           or (c.outcome = 'not_interested' and c.called_at >= p_date - 90)
                           or (c.outcome = 'booked_appointment' and c.called_at >= p_date - 30)))
      and (select count(*) from mis_internal.checkin_calls c where c.patient_id = pl.patient_id
           and c.group_key = pl.group_key and c.called_at >= p_date - 120 and c.outcome in ('not_reached', 'busy')) < 2
  ), signals as (
    select e.*, cp.care_type, cp.care_summary, cp.last_surgery_date, cp.last_therapy_date, cp.therapy_sessions,
      (select max(l.created_at)::date from public.crm_leads l where l.patient_id = e.patient_id and l.created_at >= p_date - 60) recent_contact,
      (select count(*) from public.outgoing_call_attempts a join public.outgoing_call_queue q on q.id = a.queue_id
        where q.patient_id = e.patient_id and a.called_at >= p_date - 90 and a.outcome_code = 'reached') reached_90,
      (select count(*) from public.outgoing_call_attempts a join public.outgoing_call_queue q on q.id = a.queue_id
        where q.patient_id = e.patient_id and a.called_at >= p_date - 90 and a.outcome_code = 'not_interested') refused_90,
      (select count(*) from public.outgoing_call_attempts a join public.outgoing_call_queue q on q.id = a.queue_id
        where q.patient_id = e.patient_id and a.called_at >= p_date - 30 and a.outcome_code in ('not_reached', 'busy')) unanswered_30
    from eligible e
    left join mis_internal.patient_care_profile cp on cp.patient_id = e.patient_id
  ), scored as (
    select s.*,
      least(100, greatest(0,
        (case s.group_key when 'in_treatment' then 30 when 'missed_next' then 25 when 'reminder' then 15 else 8 end)
        + (case when s.visits >= 6 then 15 when s.visits >= 3 then 10 when s.visits = 2 then 5 else 0 end)
        + (case when s.spend >= 20000 then 10 when s.spend >= 5000 then 6 else 0 end)
        + (case when s.recent_contact is not null then 15 else 0 end)
        + (case when s.messenger_grade = 'hot' then 15 when s.messenger_grade = 'warm' then 8 else 0 end)
        + (case when s.reached_90 > 0 then 5 else 0 end)
        - (case when s.refused_90 > 0 then 25 else 0 end)
        - least(9, 3 * s.unanswered_30)
        -- Care type: surgery and therapy patients have the strongest reason to come back.
        + (case when s.care_type = 'surgery' and s.last_surgery_date >= p_date - 90 then 8
                when s.care_type = 'surgery' then 3
                when s.care_type = 'therapy' then 6
                when s.care_type = 'wound_care' then 4
                when s.care_type = 'screening' then 0
                else -3 end)
        + 20)) warmth,
      array_remove(array[
        case s.group_key when 'in_treatment' then 'visited in the last 30 days' when 'missed_next' then 'visited 1-2 months ago'
                         when 'reminder' then 'visited 2-4 months ago' else 'one visit, 4-12 months ago' end,
        case when s.care_type = 'surgery' and s.last_surgery_date >= p_date - 90 then 'surgery on ' || to_char(s.last_surgery_date, 'DD Mon')
             when s.care_type = 'surgery' then 'had surgery here'
             when s.care_type = 'therapy' then 'therapy patient'
             when s.care_type = 'wound_care' then 'regular dressing patient' end,
        case when s.visits >= 3 then s.visits || ' visits' end,
        case when s.spend >= 20000 then 'high spend' when s.spend >= 5000 then 'regular spend' end,
        case when s.recent_contact is not null then 'contacted us on ' || to_char(s.recent_contact, 'DD Mon') end,
        case when s.messenger_grade in ('hot', 'warm') then s.messenger_grade || ' Messenger chat' end,
        case when s.reached_90 > 0 then 'answered a recent call' end,
        case when s.refused_90 > 0 then 'said not interested recently' end,
        case when s.unanswered_30 > 0 then s.unanswered_30 || ' unanswered calls this month' end
      ], null) reasons
    from signals s
  ), by_type as (
    -- A good mix: one care type can take at most half of a group's places.
    select sc.*, row_number() over (partition by sc.group_key, coalesce(sc.care_type, 'other')
                                    order by sc.warmth desc, sc.last_visit desc, sc.patient_id) rn_type
    from scored sc
  ), ranked as (
    select bt.*, row_number() over (partition by bt.group_key order by bt.warmth desc, bt.last_visit desc, bt.patient_id) rn
    from by_type bt join mis_internal.checkin_groups g on g.group_key = bt.group_key
    where bt.rn_type <= g.target
  )
  insert into mis_internal.checkin_list_items
    (list_date, group_key, position, patient_id, name, phone, area, last_visit_date, visits, reason, warmth_score, warmth_reasons,
     care_type, care_summary)
  select p_date, r.group_key, r.rn, r.patient_id, r.full_name, r.phone, r.area, r.last_visit, r.visits,
         'Last paid visit ' || to_char(r.last_visit, 'DD Mon YYYY') || ', ' || r.visits || case when r.visits = 1 then ' visit' else ' visits' end,
         r.warmth, r.reasons, coalesce(r.care_type, 'other'), r.care_summary
  from ranked r join mis_internal.checkin_groups g on g.group_key = r.group_key
  where r.rn <= g.target * 2;   -- double the target so the caller can keep going

  -- Older leads that never booked: 31-90 days old, never called on the main sheet.
  with leads as (
    select distinct on (coalesce(l.phone_normalized, q.phone))
           l.id lead_id, l.patient_id, coalesce(l.lead_name, q.patient_name) name, coalesce(l.phone_normalized, q.phone) phone,
           l.created_at::date lead_date, coalesce(l.main_problem, l.campaign_name) topic, l.source, l.urgency, l.chat_grade
    from public.outgoing_call_queue q
    join public.crm_leads l on l.id = q.lead_id
    where q.status = 'open' and q.category = 'general_no_appt'
      and q.relevant_date between p_date - 90 and p_date - 31
      and coalesce(q.followups_done, 0) = 0
      and not exists (select 1 from public.outgoing_call_attempts a where a.queue_id = q.id and a.called_at is not null)
    order by coalesce(l.phone_normalized, q.phone), l.created_at desc
  ), eligible as (
    select ld.* from leads ld
    where ld.phone is not null
      and not exists (select 1 from mis_internal.appointment_outcomes_shadow o where o.patient_id = ld.patient_id
                      and o.appointment_date >= p_date and o.effective_status in ('Booked', 'Awaiting MIS', 'Rescheduled'))
      and (ld.patient_id is null or not exists (select 1 from mis_internal.checkin_list_items x
                                                where x.list_date = p_date and x.patient_id = ld.patient_id))
      and not exists (select 1 from public.crm_appointments a where a.patient_id = ld.patient_id
                      and a.appointment_date >= p_date and coalesce(a.appointment_status, '') not in ('Cancelled', 'No-show'))
      and not exists (select 1 from mis_internal.checkin_calls c where (c.lead_id = ld.lead_id or c.phone = ld.phone)
                      and (c.called_at >= p_date - 14 or c.outcome in ('wrong_number', 'not_interested', 'booked_appointment')))
      and (select count(*) from mis_internal.checkin_calls c where c.lead_id = ld.lead_id and c.outcome in ('not_reached', 'busy')) < 2
  ), scored as (
    select e.*,
      least(100, greatest(0,
        (case when p_date - e.lead_date <= 45 then 20 when p_date - e.lead_date <= 60 then 15 else 10 end)
        + (case when e.urgency ilike 'high%' or e.urgency ilike 'urgent%' then 10 else 0 end)
        + (case when e.chat_grade = 'hot' then 20 when e.chat_grade = 'warm' then 10 else 0 end)
        + (case when e.source ilike '%website%' or e.source ilike '%appointment form%' or e.source ilike '%messenger%' then 5 else 0 end)
        + 20)) warmth,
      array_remove(array[
        'asked ' || (p_date - e.lead_date) || ' days ago',
        case when e.urgency ilike 'high%' or e.urgency ilike 'urgent%' then 'marked urgent' end,
        case when e.chat_grade in ('hot', 'warm') then e.chat_grade || ' Messenger chat' end,
        case when e.source is not null then 'came from ' || e.source end
      ], null) reasons
    from eligible e
  ), ranked as (
    select s.*, row_number() over (order by s.warmth desc, s.lead_date desc, s.lead_id) rn from scored s
  )
  insert into mis_internal.checkin_list_items
    (list_date, group_key, position, patient_id, lead_id, name, phone, lead_date, topic, reason, warmth_score, warmth_reasons, care_type)
  select p_date, 'old_leads', r.rn, r.patient_id, r.lead_id, r.name, r.phone, r.lead_date, r.topic,
         'Lead from ' || to_char(r.lead_date, 'DD Mon YYYY') || coalesce(' · ' || r.source, '') || ', no booking yet',
         r.warmth, r.reasons, 'lead'
  from ranked r
  where r.rn <= (select target * 2 from mis_internal.checkin_groups where group_key = 'old_leads');

  select count(*) into v_count from mis_internal.checkin_list_items where list_date = p_date;
  return jsonb_build_object('status', 'built', 'date', p_date, 'items', v_count);
end;
$$;
revoke all on function mis_internal.build_checkin_list(date) from public, anon, authenticated;

create or replace function public.get_checkin_list(p_date date default ((now() at time zone 'Asia/Dhaka')::date))
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
set statement_timeout = '20s'
as $$
declare
  v jsonb;
begin
  if not coalesce(public.is_active_staff(), false) then
    return jsonb_build_object('allowed', false);
  end if;
  if not exists (select 1 from mis_internal.checkin_list_items where list_date = p_date) then
    perform mis_internal.build_checkin_list(p_date);
  end if;

  select jsonb_build_object('allowed', true, 'date', p_date, 'groups', coalesce(jsonb_agg(gr order by g_sort), '[]'::jsonb))
    into v
  from (
    select g.sort_order g_sort, jsonb_build_object(
      'key', g.group_key, 'label', g.label, 'target', g.target, 'opening_line', g.opening_line, 'offer', g.offer,
      'care_mix', (select jsonb_object_agg(x.care_type, x.n) from (select i.care_type, count(*) n from mis_internal.checkin_list_items i
                    where i.list_date = p_date and i.group_key = g.group_key group by i.care_type) x),
      'available', (select count(*) from mis_internal.checkin_list_items i where i.list_date = p_date and i.group_key = g.group_key),
      'items', coalesce((
        select jsonb_agg(jsonb_build_object(
          'item_id', i.item_id, 'patient_id', i.patient_id, 'lead_id', i.lead_id, 'name', i.name, 'phone', i.phone,
          'area', i.area, 'last_visit_date', i.last_visit_date, 'visits', i.visits, 'lead_date', i.lead_date,
          'topic', i.topic, 'reason', i.reason, 'warmth_score', i.warmth_score, 'warmth_reasons', to_jsonb(i.warmth_reasons),
          'care_type', i.care_type, 'care_label', pb.label, 'care_summary', i.care_summary,
          'talk_tips', to_jsonb(pb.talk_tips),
          'opening_line', coalesce(sc.opening_line, g.opening_line),
          'offer', coalesce(sc.offer, g.offer),
          'tries', (select count(*) from mis_internal.checkin_calls c
                    where (c.patient_id = i.patient_id or (i.patient_id is null and c.lead_id = i.lead_id)) and c.called_at >= p_date - 120),
          'last_call_at', lc.called_at, 'last_outcome', lc.outcome,
          'done_today', tc.outcome is not null, 'today_outcome', tc.outcome
        ) order by i.position)
        from mis_internal.checkin_list_items i
        left join mis_internal.care_type_playbook pb on pb.care_type = i.care_type
        left join mis_internal.checkin_scripts sc on sc.group_key = i.group_key and sc.care_type = i.care_type
        left join lateral (select c.called_at, c.outcome from mis_internal.checkin_calls c
                           where (c.patient_id = i.patient_id or (i.patient_id is null and c.lead_id = i.lead_id))
                           order by c.called_at desc limit 1) lc on true
        left join lateral (select c.outcome from mis_internal.checkin_calls c
                           where c.item_id = i.item_id order by c.called_at desc limit 1) tc on true
        where i.list_date = p_date and i.group_key = g.group_key), '[]'::jsonb)
    ) gr
    from mis_internal.checkin_groups g
  ) s;
  return v;
end;
$$;
revoke all on function public.get_checkin_list(date) from public, anon;
grant execute on function public.get_checkin_list(date) to authenticated, service_role;

select mis_internal.refresh_patient_care_profile();

-- Today's list was built before care types existed. Rebuild it only if no
-- calls have been logged against it yet.
delete from mis_internal.checkin_list_items i
where i.list_date = (now() at time zone 'Asia/Dhaka')::date
  and not exists (select 1 from mis_internal.checkin_calls c where c.list_date = i.list_date);

-- 5:35 AM Dhaka, before the score-first step (5:55) and the 6 AM sheet.
select cron.unschedule(jobid) from cron.job where jobname = 'patient-care-profile';
select cron.schedule('patient-care-profile', '35 23 * * *', $c$select mis_internal.refresh_patient_care_profile()$c$);
