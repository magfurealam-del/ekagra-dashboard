-- Shadow mode: Mysoft + MIS appointment outcomes. Reads production data, writes only to new shadow tables.
create table if not exists mis_internal.mysoft_shadow_imports (
  id bigserial primary key,
  report_label text not null,
  filename text not null,
  sha256 text not null unique,
  source_date_from date,
  source_date_to date,
  expected_rows integer not null,
  loaded_rows integer not null default 0,
  created_at timestamptz not null default now()
);
create table if not exists mis_internal.mysoft_shadow_rows (
  import_id bigint not null references mis_internal.mysoft_shadow_imports(id),
  source_row_number integer not null,
  appointment_id text not null,
  appointment_date date not null,
  hospital_number text,
  patient_name text,
  phone text,
  doctor text,
  appointment_type text,
  time_slot text,
  external_status text,
  mpo text,
  description text,
  primary key (import_id, source_row_number)
);
create index if not exists mysoft_shadow_rows_appt on mis_internal.mysoft_shadow_rows(appointment_id, import_id desc, source_row_number desc);

create table if not exists mis_internal.appointment_outcomes_shadow (
  outcome_key text primary key,
  source text not null,
  external_appointment_id text,
  crm_appointment_id bigint,
  patient_id integer,
  identity_method text,
  appointment_date date not null,
  previous_date date,
  doctor_id integer,
  service_key text,
  start_time time,
  source_status text,
  crm_status text,
  effective_status text not null,
  reason text,
  link_method text,
  evidence jsonb not null default '{}',
  latest_import_id bigint,
  latest_row integer,
  rule_version text not null,
  computed_at timestamptz not null default now()
);
create index if not exists appt_outcomes_shadow_patient on mis_internal.appointment_outcomes_shadow(patient_id, appointment_date);
create index if not exists appt_outcomes_shadow_status on mis_internal.appointment_outcomes_shadow(effective_status, appointment_date);

create table if not exists mis_internal.appointment_outcome_events_shadow (
  id bigserial primary key,
  outcome_key text not null,
  changed_at timestamptz not null default now(),
  old_value jsonb,
  new_value jsonb,
  rule_version text not null
);
create index if not exists appt_outcome_events_shadow_key on mis_internal.appointment_outcome_events_shadow(outcome_key, changed_at);

alter table mis_internal.mysoft_shadow_imports enable row level security;
alter table mis_internal.mysoft_shadow_rows enable row level security;
alter table mis_internal.appointment_outcomes_shadow enable row level security;
alter table mis_internal.appointment_outcome_events_shadow enable row level security;
revoke all on mis_internal.mysoft_shadow_imports, mis_internal.mysoft_shadow_rows,
  mis_internal.appointment_outcomes_shadow, mis_internal.appointment_outcome_events_shadow from public, anon, authenticated;

-- Stage one batch of report rows (service role only). Idempotent: same file and row numbers are ignored.
create or replace function public.mysoft_shadow_stage(p_label text, p_filename text, p_sha256 text,
  p_date_from date, p_date_to date, p_expected integer, p_rows jsonb)
returns jsonb language plpgsql security definer set search_path to '' as $$
declare imp bigint; n integer;
begin
  if p_sha256 !~ '^[0-9a-f]{64}$' or jsonb_typeof(p_rows)<>'array' or jsonb_array_length(p_rows)>2000 then
    raise invalid_parameter_value;
  end if;
  insert into mis_internal.mysoft_shadow_imports(report_label,filename,sha256,source_date_from,source_date_to,expected_rows)
  values (p_label,p_filename,p_sha256,p_date_from,p_date_to,p_expected)
  on conflict (sha256) do update set report_label=excluded.report_label
  returning id into imp;
  insert into mis_internal.mysoft_shadow_rows(import_id,source_row_number,appointment_id,appointment_date,hospital_number,
    patient_name,phone,doctor,appointment_type,time_slot,external_status,mpo,description)
  select imp, x.n, btrim(x.id), x.d, nullif(btrim(x.hn),''), nullif(btrim(x.name),''), nullif(btrim(x.phone),''),
    nullif(btrim(x.doctor),''), nullif(btrim(x.type),''), nullif(btrim(x.slot),''), nullif(btrim(x.status),''),
    nullif(btrim(x.mpo),''), nullif(btrim(x.descr),'')
  from jsonb_to_recordset(p_rows) x(n integer, id text, d date, hn text, name text, phone text, doctor text,
    type text, slot text, status text, mpo text, descr text)
  on conflict do nothing;
  get diagnostics n = row_count;
  update mis_internal.mysoft_shadow_imports i set loaded_rows=(select count(*) from mis_internal.mysoft_shadow_rows r where r.import_id=i.id)
  where i.id=imp;
  return jsonb_build_object('import_id',imp,'inserted',n);
end $$;
revoke all on function public.mysoft_shadow_stage(text,text,text,date,date,integer,jsonb) from public, anon, authenticated;
grant execute on function public.mysoft_shadow_stage(text,text,text,date,date,integer,jsonb) to service_role;

-- Dates MIS really covers: published range, and at least one MIS invoice that day.
create or replace function mis_internal.mis_covered_dates()
returns table(covered_date date) language sql stable set search_path to '' as $$
  select distinct i.invoice_date from public.invoices i
  where i.source_system='mis_report'
    and i.invoice_date <= (select max(b.data_through) from mis_internal.mis_reconciliation_batches b where b.phase='published')
$$;

create or replace function mis_internal.compute_appointment_outcomes_shadow()
returns jsonb language plpgsql set search_path to '' set statement_timeout to '280s' as $$
declare
  rv text := 'shadow-2026-12-31.1';
  today date := (now() at time zone 'Asia/Dhaka')::date;
  changed integer; added integer; removed integer;
begin
  create temp table s_cov on commit drop as select covered_date from mis_internal.mis_covered_dates();
  -- 1. Newest version of every Mysoft appointment, with the previous date if a newer report moved it.
  create temp table s_latest on commit drop as
  select distinct on (r.appointment_id) r.*,
    (select p.appointment_date from mis_internal.mysoft_shadow_rows p
      where p.appointment_id=r.appointment_id and (p.import_id, p.source_row_number) < (r.import_id, r.source_row_number)
        and p.appointment_date<>r.appointment_date
      order by p.import_id desc, p.source_row_number desc limit 1) previous_date
  from mis_internal.mysoft_shadow_rows r
  order by r.appointment_id, r.import_id desc, r.source_row_number desc;

  -- 2. Patient identity, using the production matching rules.
  create temp table s_id on commit drop as
  select l.*, mis_internal.mysoft_identity(jsonb_build_object('hospital_number',l.hospital_number,
      'patient_name',l.patient_name,'phone',l.phone),'appointment') ident,
    mis_internal.mysoft_doctor(l.doctor) doctor_id,
    mis_internal.mysoft_service_key(l.appointment_type) service_key,
    mis_internal.mysoft_start_time(l.time_slot) start_time
  from s_latest l;
  alter table s_id add column patient_id integer;
  update s_id set patient_id=(ident->>'patient_id')::integer where ident ? 'method';

  -- 3. Link to a CRM appointment: same patient and date, doctor must not conflict; best detail match wins.
  create temp table s_cand on commit drop as
  select s.appointment_id, a.id crm_id,
    (case when coalesce(a.doctor_id,mis_internal.mysoft_doctor(a.doctor_service))=s.doctor_id then 4 else 0 end
     + case when mis_internal.mysoft_service_key(a.appointment_type)=s.service_key then 2 else 0 end
     + case when mis_internal.mysoft_start_time(a.appointment_time)=s.start_time then 1 else 0 end) score
  from s_id s join public.crm_appointments a on a.patient_id=s.patient_id and a.appointment_date=s.appointment_date
  where a.rescheduled_to_appointment_id is null
    and not (s.doctor_id is not null and coalesce(a.doctor_id,mis_internal.mysoft_doctor(a.doctor_service)) is not null
             and coalesce(a.doctor_id,mis_internal.mysoft_doctor(a.doctor_service))<>s.doctor_id);
  create temp table s_pick on commit drop as
  select appointment_id, crm_id, score, top_n from (
    select c.*, rank() over (partition by appointment_id order by score desc) rk,
      count(*) over (partition by appointment_id, score) top_n
    from s_cand c) z where rk=1;
  -- one CRM appointment goes to one Mysoft appointment only
  create temp table s_link on commit drop as
  select p.appointment_id, case when p.top_n=1 and p.taken=1 then p.crm_id end crm_id,
    case when p.top_n>1 then 'several_crm_appointments_fit' when p.taken>1 then 'crm_appointment_claimed_twice'
         when p.score>=7 then 'same_day_exact' when p.score>=4 then 'same_day_same_doctor' else 'same_day_other_details' end link_method
  from (select p.*, count(*) over (partition by p.crm_id) taken from s_pick p) p;

  -- 4. Evidence per Mysoft appointment.
  create temp table s_out on commit drop as
  select s.*, k.crm_id, coalesce(k.link_method, case when s.patient_id is null then 'no_patient' else 'no_crm_appointment' end) link_method,
    a.appointment_status crm_status, a.confirmation_status,
    exists(select 1 from public.invoices i where i.patient_id=s.patient_id and i.invoice_date=s.appointment_date
      and i.source_system='mis_report' and i.net_bill>0 and i.invoice_status='final'
      and i.invoice_type in ('daycare','ipd')) visit_invoice,
    exists(select 1 from public.invoices i where i.patient_id=s.patient_id and i.invoice_date=s.appointment_date
      and i.source_system='mis_report' and i.net_bill>0 and i.invoice_status='final'
      and i.invoice_type in ('pharmacy','pathology')) other_invoice,
    exists(select 1 from public.invoices i where i.patient_id=s.patient_id and i.invoice_date=s.appointment_date
      and i.source_system='mis_report' and i.net_bill>0 and i.invoice_status='final'
      and i.invoice_type='pharmacy') pharmacy_invoice,
    exists(select 1 from s_cov c where c.covered_date=s.appointment_date) covered,
    exists(select 1 from s_latest o where o.appointment_id<>s.appointment_id and o.appointment_date=s.appointment_date
      and coalesce(o.external_status,'')<>'Cancelled' and s.patient_id is not null
      and o.appointment_id in (select appointment_id from s_id x where x.patient_id=s.patient_id)) same_day_other_booking
  from s_id s left join s_link k on k.appointment_id=s.appointment_id
  left join public.crm_appointments a on a.id=k.crm_id;

  create temp table s_final on commit drop as
  select 'mysoft:'||appointment_id outcome_key, 'mysoft' source, appointment_id external_appointment_id, crm_id crm_appointment_id,
    patient_id, coalesce(ident->>'method','') identity_method, appointment_date, previous_date, doctor_id, service_key, start_time,
    external_status source_status, crm_status,
    case
      when patient_id is null then 'Needs review'
      when external_status='Cancelled' and same_day_other_booking then 'Cancelled'
      when visit_invoice then 'Completed'
      when appointment_type='Dressing Change' and external_status in ('Completed','Present') and pharmacy_invoice then 'Completed'
      when appointment_date>=today and external_status='Cancelled' then 'Cancelled'
      when appointment_date>=today then 'Booked'
      when external_status='Cancelled' then 'Cancelled'
      when not covered then 'Awaiting MIS'
      when external_status in ('Completed','Present') then 'Needs review'
      else 'No-show' end effective_status,
    case
      when patient_id is null then 'patient match: '||coalesce(ident->>'reason','unknown')
      when external_status='Cancelled' and same_day_other_booking then 'cancelled and rebooked the same day'
      when visit_invoice then 'MIS visit invoice on the appointment date'
      when appointment_type='Dressing Change' and external_status in ('Completed','Present') and pharmacy_invoice then 'dressing change billed through pharmacy'
      when appointment_date>=today and external_status='Cancelled' then 'cancelled in Mysoft'
      when appointment_date>=today then 'appointment is today or later'
      when external_status='Cancelled' then 'cancelled in Mysoft, no MIS visit'
      when not covered then 'MIS has no invoices for this date yet'
      when external_status in ('Completed','Present') and other_invoice then 'Mysoft says visited; MIS has only a pharmacy or pathology invoice'
      when external_status in ('Completed','Present') then 'Mysoft says visited; no MIS invoice'
      else 'past, MIS covers the date, no visit, not cancelled' end reason,
    link_method,
    jsonb_strip_nulls(jsonb_build_object('visit_invoice',visit_invoice,'other_invoice',other_invoice,'pharmacy_invoice',pharmacy_invoice,'mis_covered',covered,
      'identity_reason',ident->>'reason','moved_from',previous_date,'confirmation',confirmation_status,'mpo',mpo,
      'appointment_type',appointment_type,'doctor',doctor)) evidence,
    import_id latest_import_id, source_row_number latest_row
  from s_out;

  -- 5. CRM appointments since Jun 3 that no Mysoft appointment claimed.
  insert into s_final
  select 'crm:'||a.id, 'crm', null, a.id, a.patient_id, '', a.appointment_date, null, a.doctor_id,
    mis_internal.mysoft_service_key(a.appointment_type), mis_internal.mysoft_start_time(a.appointment_time),
    a.appointment_status, a.appointment_status,
    case
      when a.appointment_status='Rescheduled' then 'Rescheduled'
      when ev.visit then 'Completed'
      when a.appointment_status='Cancelled' then 'Cancelled'
      when a.appointment_date>=today then 'Booked'
      when ev.nearby_mysoft then 'Needs review'
      when not ev.covered then 'Awaiting MIS'
      when a.appointment_status='Completed' then 'Needs review'
      else 'No-show' end,
    case
      when a.appointment_status='Rescheduled' then 'rescheduled in the CRM'
      when ev.visit then 'MIS visit invoice on the appointment date'
      when a.appointment_status='Cancelled' then 'cancelled in the CRM, no MIS visit'
      when a.appointment_date>=today then 'appointment is today or later'
      when ev.nearby_mysoft then 'a Mysoft booking within 2 days may be the same visit'
      when not ev.covered then 'MIS has no invoices for this date yet'
      when a.appointment_status='Completed' then 'CRM says completed; no MIS visit invoice'
      else 'past, MIS covers the date, no visit, not cancelled' end,
    'crm_only',
    jsonb_strip_nulls(jsonb_build_object('visit_invoice',ev.visit,'mis_covered',ev.covered,'confirmation',a.confirmation_status,
      'appointment_type',a.appointment_type,'doctor',a.doctor_service,'nearby_mysoft',ev.nearby_mysoft)),
    null, null
  from public.crm_appointments a
  cross join lateral (select
    exists(select 1 from public.invoices i where i.patient_id=a.patient_id and i.invoice_date=a.appointment_date
      and i.source_system='mis_report' and i.net_bill>0 and i.invoice_status='final' and i.invoice_type in ('daycare','ipd')) visit,
    exists(select 1 from s_cov c where c.covered_date=a.appointment_date) covered,
    exists(select 1 from s_id x where x.patient_id=a.patient_id and x.appointment_date between a.appointment_date-2 and a.appointment_date+2) nearby_mysoft
  ) ev
  where a.appointment_date>=date '2026-06-03'
    and not exists(select 1 from s_link k where k.crm_id=a.id);

  -- 6. Save, keeping a history of every change.
  insert into mis_internal.appointment_outcome_events_shadow(outcome_key,old_value,new_value,rule_version)
  select f.outcome_key, to_jsonb(o)-'computed_at', to_jsonb(f), rv
  from s_final f left join mis_internal.appointment_outcomes_shadow o on o.outcome_key=f.outcome_key
  where o.outcome_key is null or (o.effective_status,o.appointment_date,o.crm_appointment_id,o.patient_id,o.reason)
     is distinct from (f.effective_status,f.appointment_date,f.crm_appointment_id,f.patient_id,f.reason);
  get diagnostics changed = row_count;

  insert into mis_internal.appointment_outcomes_shadow as o (outcome_key,source,external_appointment_id,crm_appointment_id,patient_id,
    identity_method,appointment_date,previous_date,doctor_id,service_key,start_time,source_status,crm_status,effective_status,reason,
    link_method,evidence,latest_import_id,latest_row,rule_version,computed_at)
  select f.*, rv, now() from s_final f
  on conflict (outcome_key) do update set source=excluded.source, external_appointment_id=excluded.external_appointment_id,
    crm_appointment_id=excluded.crm_appointment_id, patient_id=excluded.patient_id, identity_method=excluded.identity_method,
    appointment_date=excluded.appointment_date, previous_date=excluded.previous_date, doctor_id=excluded.doctor_id,
    service_key=excluded.service_key, start_time=excluded.start_time, source_status=excluded.source_status,
    crm_status=excluded.crm_status, effective_status=excluded.effective_status, reason=excluded.reason,
    link_method=excluded.link_method, evidence=excluded.evidence, latest_import_id=excluded.latest_import_id,
    latest_row=excluded.latest_row, rule_version=excluded.rule_version, computed_at=excluded.computed_at;
  get diagnostics added = row_count;

  insert into mis_internal.appointment_outcome_events_shadow(outcome_key,old_value,new_value,rule_version)
  select o.outcome_key, to_jsonb(o)-'computed_at', null, rv from mis_internal.appointment_outcomes_shadow o
  where not exists(select 1 from s_final f where f.outcome_key=o.outcome_key);
  delete from mis_internal.appointment_outcomes_shadow o where not exists(select 1 from s_final f where f.outcome_key=o.outcome_key);
  get diagnostics removed = row_count;

  return jsonb_build_object('rule_version',rv,'saved',added,'changed',changed,'removed',removed,
    'by_status',(select jsonb_object_agg(effective_status,n) from (select effective_status,count(*) n from s_final group by 1) z));
end $$;
revoke all on function mis_internal.compute_appointment_outcomes_shadow() from public, anon, authenticated;

-- Shadow call list: one row per patient, their most urgent recent missed or cancelled visit. Scores kept separate.
-- No-show priority: existing rule (60/50/35/20/10 by days since, +20 confirmed, +10 wanted to reschedule).
-- Cancellation warmth (0-100): recency 30/25/18/10, in treatment (MIS visit in the 60 days before) +25,
-- follow-up type (dressing, follow up, therapy, surgery) +15 or first consultation +10, confirmed +10,
-- Messenger chat hot +15 / warm +8, cancelled 2+ times in 30 days -10.
create or replace view mis_internal.vw_shadow_callback_list as
with today as (select (now() at time zone 'Asia/Dhaka')::date d),
base as (
  select o.*, t.d - o.appointment_date days_since,
    case when o.effective_status='No-show' then 'no_show' else 'cancelled' end callback_kind
  from mis_internal.appointment_outcomes_shadow o cross join today t
  where o.patient_id is not null and o.appointment_date < t.d and o.appointment_date >= t.d - 30
    and (o.effective_status='No-show' or (o.effective_status='Cancelled' and o.reason not like 'cancelled and rebooked%'))
), f as (
  select b.*,
    lower(coalesce(b.evidence->>'confirmation',''))='confirmed'
      or exists(select 1 from public.appointment_confirmation_calls c where c.appointment_id=b.crm_appointment_id and c.outcome='confirmed') confirmed,
    exists(select 1 from public.appointment_confirmation_calls c where c.appointment_id=b.crm_appointment_id and c.outcome='wants_reschedule') wants_reschedule,
    exists(select 1 from public.invoices i where i.patient_id=b.patient_id and i.source_system='mis_report' and i.net_bill>0
      and i.invoice_status='final' and i.invoice_type in ('daycare','ipd')
      and i.invoice_date between b.appointment_date-60 and b.appointment_date-1) in_treatment,
    (select count(*) from mis_internal.appointment_outcomes_shadow x where x.patient_id=b.patient_id and x.effective_status='Cancelled'
      and x.appointment_date between b.appointment_date-30 and b.appointment_date) cancels_30d,
    coalesce(b.evidence->>'appointment_type','') atype,
    p.messenger_score chat_score, p.messenger_grade chat_grade
  from base b left join public.patients p on p.id=b.patient_id
), scored as (
  select f.*,
    case when callback_kind='no_show' then
      (case when days_since<=3 then 60 when days_since<=7 then 50 when days_since<=14 then 35 when days_since<=30 then 20 else 10 end
       + case when confirmed then 20 else 0 end + case when wants_reschedule then 10 else 0 end)
    else least(100, greatest(0,
       (case when days_since<=3 then 30 when days_since<=7 then 25 when days_since<=14 then 18 else 10 end)
       + case when in_treatment then 25 else 0 end
       + case when atype ~* '(dressing|follow|therapy|surgery|vacuarc)' then 15 when atype ~* 'consult' then 10 else 0 end
       + case when confirmed then 10 else 0 end
       + case when chat_score>=60 then 15 when chat_score>=30 then 8 else 0 end
       - case when cancels_30d>=2 then 10 else 0 end)) end callback_score,
    concat_ws('; ', days_since||' days ago',
      case when in_treatment then 'in treatment' end, case when confirmed then 'had confirmed' end,
      case when wants_reschedule then 'asked to reschedule' end,
      case when chat_score is not null then 'chat '||chat_score end,
      case when callback_kind='cancelled' and cancels_30d>=2 then 'cancelled '||cancels_30d||' times in 30 days' end) score_reasons,
    exists(select 1 from mis_internal.appointment_outcomes_shadow l where l.patient_id=f.patient_id and l.appointment_date>f.appointment_date
      and l.effective_status in ('Completed','Booked','Awaiting MIS')) has_later_visit_or_booking,
    exists(select 1 from public.outgoing_call_queue q where q.patient_id=f.patient_id and q.status='open') already_on_call_list
  from f
)
select distinct on (patient_id) outcome_key, source, external_appointment_id, crm_appointment_id, patient_id, appointment_date,
  days_since, callback_kind, atype appointment_type, evidence->>'doctor' doctor, callback_score, score_reasons, chat_score, chat_grade,
  has_later_visit_or_booking, already_on_call_list,
  case when has_later_visit_or_booking then 'closed: later visit or booking'
       when already_on_call_list then 'held: already on the call list'
       else 'would call' end shadow_action
from scored
order by patient_id, callback_score desc, appointment_date desc;
revoke all on mis_internal.vw_shadow_callback_list from public, anon, authenticated;

-- Upcoming clinic bookings the CRM doesn't have, for confirmation calls.
create or replace view mis_internal.vw_shadow_confirmation_list as
select o.outcome_key, o.external_appointment_id, o.patient_id, o.appointment_date, o.start_time,
  o.evidence->>'appointment_type' appointment_type, o.evidence->>'doctor' doctor, o.evidence->>'mpo' mpo,
  p.messenger_score chat_score
from mis_internal.appointment_outcomes_shadow o left join public.patients p on p.id=o.patient_id
where o.source='mysoft' and o.effective_status='Booked' and o.crm_appointment_id is null and o.patient_id is not null;
revoke all on mis_internal.vw_shadow_confirmation_list from public, anon, authenticated;

-- Summary for the review tab (active admins only).
create or replace function public.appointment_outcome_shadow_summary()
returns jsonb language plpgsql stable security definer set search_path to '' as $$
begin
  if auth.uid() is not null and not exists(select 1 from public.user_profiles where id=auth.uid() and is_active and role='admin') then
    raise exception 'Admin access required' using errcode='42501';
  end if;
  return jsonb_build_object(
    'computed_at',(select max(computed_at) from mis_internal.appointment_outcomes_shadow),
    'rule_version',(select max(rule_version) from mis_internal.appointment_outcomes_shadow),
    'imports',(select jsonb_agg(jsonb_build_object('label',report_label,'file',filename,'from',source_date_from,'to',source_date_to,
        'expected',expected_rows,'loaded',loaded_rows) order by id) from mis_internal.mysoft_shadow_imports),
    'by_status',(select jsonb_agg(jsonb_build_object('source',source,'status',effective_status,'n',n) order by source,n desc)
        from (select source,effective_status,count(*) n from mis_internal.appointment_outcomes_shadow group by 1,2) z),
    'by_reason',(select jsonb_agg(jsonb_build_object('source',source,'status',effective_status,'reason',reason,'n',n) order by n desc)
        from (select source,effective_status,reason,count(*) n from mis_internal.appointment_outcomes_shadow group by 1,2,3) z),
    'links',(select jsonb_agg(jsonb_build_object('method',link_method,'n',n) order by n desc)
        from (select link_method,count(*) n from mis_internal.appointment_outcomes_shadow where source='mysoft' group by 1) z),
    'moved',(select count(*) from mis_internal.appointment_outcomes_shadow where previous_date is not null),
    'month',(select jsonb_agg(jsonb_build_object('month',m,'status',effective_status,'n',n) order by m,effective_status)
        from (select to_char(appointment_date,'YYYY-MM') m,effective_status,count(*) n from mis_internal.appointment_outcomes_shadow group by 1,2) z),
    'callbacks',(select jsonb_agg(jsonb_build_object('kind',callback_kind,'action',shadow_action,'n',n)) from (select callback_kind,shadow_action,count(*) n from mis_internal.vw_shadow_callback_list group by 1,2) z),
    'confirmations',(select count(*) from mis_internal.vw_shadow_confirmation_list),
    'callback_rows',(select jsonb_agg(jsonb_build_object('appointment',coalesce(external_appointment_id,'CRM '||crm_appointment_id),
        'patient_id',patient_id,'date',appointment_date,'days',days_since,'type',appointment_type,'doctor',doctor,
        'kind',callback_kind,'score',callback_score,'why',score_reasons,'chat',chat_score,'action',shadow_action)
        order by (shadow_action='would call') desc, callback_score desc, chat_score desc nulls last, appointment_date desc)
        from mis_internal.vw_shadow_callback_list)
  );
end $$;
revoke all on function public.appointment_outcome_shadow_summary() from public, anon;
grant execute on function public.appointment_outcome_shadow_summary() to authenticated, service_role;
