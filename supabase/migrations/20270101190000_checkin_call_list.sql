-- Offers & Check-ins list for the new outbound caller (Magfur, Jan 1-2).
-- A separate daily list of past patients and older leads in five groups,
-- warmest first inside each group. It never writes to the main outbound
-- queue, so the main call sheet is not affected. Built on first open each
-- day (about a second), read-only joins with capped sizes.

create table if not exists mis_internal.checkin_groups (
  group_key    text primary key,
  label        text not null,
  target       integer not null,
  sort_order   integer not null,
  opening_line text not null,
  offer        text
);
alter table mis_internal.checkin_groups enable row level security;
revoke all on mis_internal.checkin_groups from public, anon, authenticated;

insert into mis_internal.checkin_groups (group_key, label, target, sort_order, opening_line) values
  ('in_treatment', 'In-treatment check-ins', 15, 1,
   'Assalamu alaikum, this is Ekagra Health. We''re calling to see how your wound is doing since your last visit, and to help you book your next visit.'),
  ('missed_next',  'Missed their next visit', 15, 2,
   'Assalamu alaikum, this is Ekagra Health. It has been a few weeks since your last visit, and the doctor would like to check your progress. Can we book your follow-up?'),
  ('reminder',     'Reminder offers', 10, 3,
   'Assalamu alaikum, this is Ekagra Health. We''re checking in on patients we haven''t seen for a while. How are your feet and wound now?'),
  ('one_visit',    'Came once, didn''t return', 10, 4,
   'Assalamu alaikum, this is Ekagra Health. You visited us some months ago, and we''d like to know how you are doing now.'),
  ('old_leads',    'Older leads that never booked', 10, 5,
   'Assalamu alaikum, this is Ekagra Health. You contacted us a while ago about foot or wound care. Are you still looking for help?')
on conflict (group_key) do nothing;

-- Offers Magfur chose on Jan 2 ("Add it with these offers"). Editable later.
update mis_internal.checkin_groups set offer = case group_key
  when 'in_treatment' then 'No discount: book the next visit now and tell them we will send a reminder the day before.'
  when 'missed_next'  then 'Free follow-up consultation if they come within 7 days.'
  when 'reminder'     then 'Free foot check with any visit this month.'
  when 'one_visit'    then 'Free diabetic foot screening.'
  when 'old_leads'    then 'Discounted first consultation.'
  end
where offer is null;

create table if not exists mis_internal.checkin_list_items (
  item_id         bigserial primary key,
  list_date       date    not null,
  group_key       text    not null references mis_internal.checkin_groups(group_key),
  position        integer not null,
  patient_id      integer,
  lead_id         bigint,
  name            text,
  phone           text,
  area            text,
  last_visit_date date,
  visits          integer,
  lead_date       date,
  topic           text,
  reason          text,
  warmth_score    integer not null,
  warmth_reasons  text[]  not null default '{}',
  created_at      timestamptz not null default now()
);
create index if not exists checkin_list_items_date on mis_internal.checkin_list_items (list_date, group_key, position);
create index if not exists checkin_list_items_patient on mis_internal.checkin_list_items (patient_id);
alter table mis_internal.checkin_list_items enable row level security;
revoke all on mis_internal.checkin_list_items from public, anon, authenticated;

create table if not exists mis_internal.checkin_calls (
  id          bigserial primary key,
  item_id     bigint not null references mis_internal.checkin_list_items(item_id),
  list_date   date   not null,
  group_key   text   not null,
  patient_id  integer,
  lead_id     bigint,
  phone       text,
  outcome     text   not null check (outcome in ('reached','not_reached','busy','booked_appointment','not_interested','call_back','wrong_number')),
  notes       text,
  callback_at timestamptz,
  agent_id    uuid,
  agent_name  text,
  called_at   timestamptz not null default now()
);
create index if not exists checkin_calls_patient on mis_internal.checkin_calls (patient_id, called_at desc);
create index if not exists checkin_calls_lead on mis_internal.checkin_calls (lead_id, called_at desc);
create index if not exists checkin_calls_phone on mis_internal.checkin_calls (phone, called_at desc);
create index if not exists checkin_calls_item on mis_internal.checkin_calls (item_id, called_at desc);
alter table mis_internal.checkin_calls enable row level security;
revoke all on mis_internal.checkin_calls from public, anon, authenticated;

-- Warmth score (0-100), higher = more likely to come in now.
-- Patients: recency of last paid visit, number of visits, spend, a recent
-- call or message from them, a warm Messenger chat, and past call outcomes.
-- Leads: lead age, urgency, chat warmth, source, and past call outcomes.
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
      and i.invoice_type in ('daycare', 'ipd') and i.patient_id is not null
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
      and not exists (select 1 from public.outgoing_call_queue q where q.patient_id = pl.patient_id and q.status = 'open')
      and not exists (select 1 from mis_internal.checkin_calls c where c.patient_id = pl.patient_id
                      and (c.called_at >= p_date - 14 or c.outcome = 'wrong_number'
                           or (c.outcome = 'not_interested' and c.called_at >= p_date - 90)
                           or (c.outcome = 'booked_appointment' and c.called_at >= p_date - 30)))
      and (select count(*) from mis_internal.checkin_calls c where c.patient_id = pl.patient_id
           and c.group_key = pl.group_key and c.called_at >= p_date - 120 and c.outcome in ('not_reached', 'busy')) < 2
  ), signals as (
    select e.*,
      (select max(l.created_at)::date from public.crm_leads l where l.patient_id = e.patient_id and l.created_at >= p_date - 60) recent_contact,
      (select count(*) from public.outgoing_call_attempts a join public.outgoing_call_queue q on q.id = a.queue_id
        where q.patient_id = e.patient_id and a.called_at >= p_date - 90 and a.outcome_code = 'reached') reached_90,
      (select count(*) from public.outgoing_call_attempts a join public.outgoing_call_queue q on q.id = a.queue_id
        where q.patient_id = e.patient_id and a.called_at >= p_date - 90 and a.outcome_code = 'not_interested') refused_90,
      (select count(*) from public.outgoing_call_attempts a join public.outgoing_call_queue q on q.id = a.queue_id
        where q.patient_id = e.patient_id and a.called_at >= p_date - 30 and a.outcome_code in ('not_reached', 'busy')) unanswered_30
    from eligible e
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
        + 20)) warmth,
      array_remove(array[
        case s.group_key when 'in_treatment' then 'visited in the last 30 days' when 'missed_next' then 'visited 1-2 months ago'
                         when 'reminder' then 'visited 2-4 months ago' else 'one visit, 4-12 months ago' end,
        case when s.visits >= 3 then s.visits || ' visits' end,
        case when s.spend >= 20000 then 'high spend' when s.spend >= 5000 then 'regular spend' end,
        case when s.recent_contact is not null then 'contacted us on ' || to_char(s.recent_contact, 'DD Mon') end,
        case when s.messenger_grade in ('hot', 'warm') then s.messenger_grade || ' Messenger chat' end,
        case when s.reached_90 > 0 then 'answered a recent call' end,
        case when s.refused_90 > 0 then 'said not interested recently' end,
        case when s.unanswered_30 > 0 then s.unanswered_30 || ' unanswered calls this month' end
      ], null) reasons
    from signals s
  ), ranked as (
    select sc.*, row_number() over (partition by sc.group_key order by sc.warmth desc, sc.last_visit desc, sc.patient_id) rn
    from scored sc
  )
  insert into mis_internal.checkin_list_items
    (list_date, group_key, position, patient_id, name, phone, area, last_visit_date, visits, reason, warmth_score, warmth_reasons)
  select p_date, r.group_key, r.rn, r.patient_id, r.full_name, r.phone, r.area, r.last_visit, r.visits,
         'Last paid visit ' || to_char(r.last_visit, 'DD Mon YYYY') || ', ' || r.visits || case when r.visits = 1 then ' visit' else ' visits' end,
         r.warmth, r.reasons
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
    (list_date, group_key, position, patient_id, lead_id, name, phone, lead_date, topic, reason, warmth_score, warmth_reasons)
  select p_date, 'old_leads', r.rn, r.patient_id, r.lead_id, r.name, r.phone, r.lead_date, r.topic,
         'Lead from ' || to_char(r.lead_date, 'DD Mon YYYY') || coalesce(' · ' || r.source, '') || ', no booking yet',
         r.warmth, r.reasons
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
      'available', (select count(*) from mis_internal.checkin_list_items i where i.list_date = p_date and i.group_key = g.group_key),
      'items', coalesce((
        select jsonb_agg(jsonb_build_object(
          'item_id', i.item_id, 'patient_id', i.patient_id, 'lead_id', i.lead_id, 'name', i.name, 'phone', i.phone,
          'area', i.area, 'last_visit_date', i.last_visit_date, 'visits', i.visits, 'lead_date', i.lead_date,
          'topic', i.topic, 'reason', i.reason, 'warmth_score', i.warmth_score, 'warmth_reasons', to_jsonb(i.warmth_reasons),
          'tries', (select count(*) from mis_internal.checkin_calls c
                    where (c.patient_id = i.patient_id or (i.patient_id is null and c.lead_id = i.lead_id)) and c.called_at >= p_date - 120),
          'last_call_at', lc.called_at, 'last_outcome', lc.outcome,
          'done_today', tc.outcome is not null, 'today_outcome', tc.outcome
        ) order by i.position)
        from mis_internal.checkin_list_items i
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

create or replace function public.record_checkin_call(
  p_item_id bigint, p_outcome text, p_notes text default null, p_callback_at timestamptz default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
set statement_timeout = '5s'
as $$
declare
  i record;
begin
  if not coalesce(public.is_active_staff(), false) then
    return jsonb_build_object('ok', false, 'error', 'not_allowed');
  end if;
  if p_outcome not in ('reached','not_reached','busy','booked_appointment','not_interested','call_back','wrong_number') then
    return jsonb_build_object('ok', false, 'error', 'unknown_outcome');
  end if;
  select * into i from mis_internal.checkin_list_items where item_id = p_item_id;
  if i.item_id is null then
    return jsonb_build_object('ok', false, 'error', 'unknown_item');
  end if;
  insert into mis_internal.checkin_calls
    (item_id, list_date, group_key, patient_id, lead_id, phone, outcome, notes, callback_at, agent_id, agent_name)
  values (i.item_id, i.list_date, i.group_key, i.patient_id, i.lead_id, i.phone, p_outcome,
          nullif(trim(coalesce(p_notes, '')), ''), case when p_outcome = 'call_back' then p_callback_at end,
          auth.uid(), (select u.full_name from public.user_profiles u where u.id = auth.uid()));
  return jsonb_build_object('ok', true);
end;
$$;
revoke all on function public.record_checkin_call(bigint, text, text, timestamptz) from public, anon;
grant execute on function public.record_checkin_call(bigint, text, text, timestamptz) to authenticated, service_role;
