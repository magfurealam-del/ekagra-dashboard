-- Shadow nightly plan: what the automatic overnight flow would do for every Mysoft booking, and what it would add to each patient.
-- Reads the shadow outcomes and identity matches; writes only to these two shadow tables.
create table if not exists mis_internal.nightly_plan_shadow (
  external_appointment_id text primary key,
  appointment_date date not null,
  mysoft_status text,
  patient_id integer,
  patient_key text,
  patient_action text not null,
  crm_appointment_id bigint,
  crm_date date,
  crm_status text,
  calendar_action text not null,
  bill_invoice_id bigint,
  bill_date date,
  bill_how text,
  status_action text not null,
  new_status text,
  lead_id bigint,
  booking jsonb not null,
  rule_version text not null,
  computed_at timestamptz not null default now()
);
create table if not exists mis_internal.patient_enrichment_shadow (
  patient_key text primary key,
  patient_id integer,
  is_new boolean not null,
  add_hn text,
  add_phone text,
  first_referral jsonb,
  latest_referral jsonb,
  usual_doctor text,
  last_visit date,
  next_booking date,
  visits integer not null default 0,
  no_shows integer not null default 0,
  cancellations integer not null default 0,
  fill_acquisition_source text,
  current jsonb,
  computed_at timestamptz not null default now()
);
alter table mis_internal.nightly_plan_shadow enable row level security;
alter table mis_internal.patient_enrichment_shadow enable row level security;
revoke all on mis_internal.nightly_plan_shadow, mis_internal.patient_enrichment_shadow from public, anon, authenticated;

-- MPO type from its code and name: D codes are clinic doctors, FB codes Facebook, names starting Dr or Prof are outside doctors,
-- names with care, hospital or clinic are partner hospitals, anything else is a field officer. Blank and 00000001 mean no referral.
create or replace function mis_internal.mysoft_mpo_parse(p_value text)
returns jsonb language sql immutable set search_path to '' as $$
  with x as (select nullif(btrim(substring(coalesce(p_value,'') from '^\(([^)]*)\)')),'') code,
                    nullif(btrim(regexp_replace(coalesce(p_value,''),'^\([^)]*\)-?','')),'') label)
  select case when code is null or code in ('00000001') or label is null or label ~* '^(n/?a|none|-)$' then null
    else jsonb_build_object('code',code,'name',regexp_replace(label,'\s+',' ','g'),'type',
      case when code ~* '^D\d+$' then 'Clinic doctor'
           when code ~* '^FB' or label ~* 'facebook' then 'Facebook'
           when label ~* '^(dr|prof)\M' then 'Outside doctor'
           when label ~* '(care|hospital|clinic)' then 'Partner hospital'
           else 'Field officer' end) end
  from x
$$;

create or replace function mis_internal.compute_nightly_plan_shadow()
returns jsonb language plpgsql set search_path to '' set statement_timeout to '150s' as $$
declare rv text := 'nightly-2027-01-02.1'; today date := (now() at time zone 'Asia/Dhaka')::date;
  mis_max date := (select max(invoice_date) from public.invoices where source_system='mis_report' and invoice_status='final');
  row_n integer;
begin
  create temp table _r on commit drop as
  select distinct on (appointment_id) appointment_id aid, appointment_date d, mis_internal.mysoft_hospital_key(hospital_number) hn,
    nullif(btrim(patient_name),'') name_raw, nullif(btrim(phone),'') phone_raw, public.normalize_bd_phone(phone) ph,
    doctor, appointment_type atype, time_slot, external_status st, mis_internal.mysoft_mpo_parse(mpo) mpo
  from mis_internal.mysoft_shadow_rows order by appointment_id, import_id desc, source_row_number desc;

  -- Best and second-best score per booking and match kind, for the auto rule on unsure matches.
  create temp table _best on commit drop as
  select m.match_kind, m.external_appointment_id aid, m.score, m.band, m.candidate, m.signals,
    (select max(x.score) from mis_internal.identity_matches_shadow x where x.match_kind=m.match_kind
       and x.external_appointment_id=m.external_appointment_id and x.rank=2) s2,
    d.decision
  from mis_internal.identity_matches_shadow m
  left join mis_internal.identity_match_decisions_shadow d using (match_kind, external_appointment_id, candidate_key)
  where m.rank=1;
  alter table _best add column accepted text;
  update _best set accepted = case
    when decision='rejected' then null
    when decision='confirmed' then 'agent confirmed'
    when band='sure' then 'rubric'
    when band='check' and (signals->>'phone')::int=25 and (s2 is null or score-s2>=15) then 'rubric auto'
    end;

  create temp table _p on commit drop as
  select r.*, o.patient_id o_pid, o.crm_appointment_id o_appt, o.crm_status o_crm_status,
    bp.accepted p_acc, (bp.candidate->>'patient_id')::int bp_pid, (bp.candidate->>'crm_appointment_id')::bigint bp_appt,
    (bp.candidate->>'crm_appointment')::date bp_appt_date, bp.aid is not null has_cand, bp.band p_band,
    bv.accepted v_acc, (bv.candidate->>'invoice_id')::bigint v_inv, (bv.candidate->>'date')::date v_date, bv.score v_score
  from _r r
  left join mis_internal.appointment_outcomes_shadow o on o.source='mysoft' and o.external_appointment_id=r.aid
  left join _best bp on bp.match_kind='crm_patient' and bp.aid=r.aid
  left join _best bv on bv.match_kind='mis_visit' and bv.aid=r.aid;

  -- One bill credits one booking.
  create temp table _bill on commit drop as
  select aid, v_inv, v_date from (
    select aid, v_inv, v_date, row_number() over (partition by v_inv order by (v_acc='agent confirmed') desc, v_score desc,
      (st ~* '(complet|present)') desc, abs(v_date-d), aid) k
    from _p where v_acc is not null) z where k=1;

  delete from mis_internal.nightly_plan_shadow;
  insert into mis_internal.nightly_plan_shadow (external_appointment_id, appointment_date, mysoft_status, patient_id, patient_key, patient_action,
    crm_appointment_id, crm_date, crm_status, calendar_action, bill_invoice_id, bill_date, bill_how, status_action, new_status, lead_id, booking, rule_version)
  select p.aid, p.d, p.st, pid.pid,
    case when pid.pid is not null then 'patient:'||pid.pid when pid.action='new patient' then 'new:'||p.aid end,
    pid.action, a.id, a.appointment_date, a.appointment_status,
    case when pid.action='retry' then 'wait for patient match'
         when a.id is null and p.d < today-30 then 'history only'
         when a.id is null then 'create appointment'
         when p.st ~* 'cancel' and coalesce(a.appointment_status,'') !~* 'cancel' then 'cancel appointment'
         when a.appointment_date<>p.d then 'reschedule appointment'
         when p.o_appt is null then 'link appointment'
         else 'already linked' end,
    b.v_inv, b.v_date, case when b.v_inv is not null then p.v_acc end,
    s.action, s.new_status,
    coalesce(a.lead_id, pt.first_lead_id),
    jsonb_build_object('hn',p.hn,'name',p.name_raw,'phone',p.phone_raw,'doctor',p.doctor,'type',p.atype,'time',p.time_slot,'mpo',p.mpo),
    rv
  from _p p
  cross join lateral (select case
      when p.o_pid is not null then p.o_pid
      when p.p_acc is not null then p.bp_pid end pid,
    case when p.o_pid is not null then 'HN'
      when p.p_acc is not null then p.p_acc
      when p.name_raw is not null and p.ph is not null and (not p.has_cand or p.p_band='none') then 'new patient'
      else 'retry' end action) pid
  left join public.patients pt on pt.id=pid.pid
  left join public.crm_appointments a on a.id=coalesce(p.o_appt, case when p.p_acc is not null and p.bp_appt_date=p.d then p.bp_appt end)
  left join _bill b on b.aid=p.aid
  cross join lateral (select case
      when p.d >= today then 'future'
      when p.d > mis_max then 'wait for MIS'
      when b.v_inv is not null and b.v_date=p.d then 'mark completed'
      when b.v_inv is not null then 'mark completed other day'
      when p.st ~* 'cancel' then 'mark cancelled'
      when p.st ~* '(complet|present)' and p.d <= mis_max-3 then 'came, not billed'
      when p.st ~* '(complet|present)' then 'wait for MIS'
      else 'mark no-show' end action) s0
  cross join lateral (select s0.action,
      case s0.action when 'mark completed' then 'Completed' when 'mark completed other day' then 'Completed'
        when 'mark cancelled' then 'Cancelled' when 'mark no-show' then 'No-show' when 'came, not billed' then 'Completed' end new_status) s;
  get diagnostics row_n = row_count;

  delete from mis_internal.patient_enrichment_shadow;
  insert into mis_internal.patient_enrichment_shadow (patient_key, patient_id, is_new, add_hn, add_phone, first_referral, latest_referral,
    usual_doctor, last_visit, next_booking, visits, no_shows, cancellations, fill_acquisition_source, current)
  select g.patient_key, g.patient_id, g.patient_id is null,
    case when mis_internal.mysoft_hospital_key(pt.hn) is null then g.hn end,
    case when g.phone is not null and (pt.id is null or (public.normalize_bd_phone(pt.phone) is distinct from g.phone
      and public.normalize_bd_phone(pt.secondary_phone) is distinct from g.phone)) and pt.id is not null then g.phone_raw end,
    g.first_ref, g.latest_ref, g.usual_doctor, g.last_visit, g.next_booking, g.visits, g.no_shows, g.cancellations,
    case when (pt.id is null or coalesce(pt.acquisition_source,'unknown')='unknown') and g.first_ref is not null then
      case g.first_ref->>'type' when 'Facebook' then 'facebook' when 'Clinic doctor' then 'Doctor Recommendation'
        when 'Outside doctor' then 'Doctor Recommendation' else 'referral' end end,
    case when pt.id is not null then jsonb_build_object('hn',pt.hn,'phone',pt.phone,'secondary_phone',pt.secondary_phone,
      'acquisition_source',pt.acquisition_source) end
  from (
    select n.patient_key, n.patient_id,
      (array_agg(n.booking->>'hn' order by n.appointment_date desc) filter (where n.booking->>'hn' is not null))[1] hn,
      (array_agg(public.normalize_bd_phone(n.booking->>'phone') order by n.appointment_date desc) filter (where n.booking->>'phone' is not null))[1] phone,
      (array_agg(n.booking->>'phone' order by n.appointment_date desc) filter (where n.booking->>'phone' is not null))[1] phone_raw,
      (array_agg(n.booking->'mpo' order by n.appointment_date) filter (where jsonb_typeof(n.booking->'mpo')='object'))[1] first_ref,
      (array_agg(n.booking->'mpo' order by n.appointment_date desc) filter (where jsonb_typeof(n.booking->'mpo')='object'))[1] latest_ref,
      mode() within group (order by n.booking->>'doctor') usual_doctor,
      max(coalesce(n.bill_date, n.appointment_date)) filter (where n.new_status='Completed') last_visit,
      min(n.appointment_date) filter (where n.appointment_date>=today and coalesce(n.mysoft_status,'') !~* 'cancel') next_booking,
      count(*) filter (where n.new_status='Completed')::int visits,
      count(*) filter (where n.new_status='No-show')::int no_shows,
      count(*) filter (where n.new_status='Cancelled')::int cancellations
    from mis_internal.nightly_plan_shadow n where n.patient_key is not null group by 1,2
  ) g left join public.patients pt on pt.id=g.patient_id;

  return jsonb_build_object('bookings',row_n,'rule_version',rv,'mis_covers_to',mis_max);
end $$;
revoke all on function mis_internal.compute_nightly_plan_shadow() from public, anon, authenticated;

create or replace function public.nightly_plan_shadow_summary()
returns jsonb language plpgsql stable security definer set search_path to '' as $$
begin
  if auth.uid() is not null and not exists(select 1 from public.user_profiles where id=auth.uid() and is_active and role='admin') then
    raise exception 'Admin access required' using errcode='42501';
  end if;
  return jsonb_build_object(
    'computed_at',(select max(computed_at) from mis_internal.nightly_plan_shadow),
    'rule_version',(select max(rule_version) from mis_internal.nightly_plan_shadow),
    'patient',(select jsonb_agg(jsonb_build_object('action',patient_action,'n',n) order by n desc)
      from (select patient_action,count(*) n from mis_internal.nightly_plan_shadow group by 1) z),
    'calendar',(select jsonb_agg(jsonb_build_object('action',calendar_action,'n',n) order by n desc)
      from (select calendar_action,count(*) n from mis_internal.nightly_plan_shadow group by 1) z),
    'status',(select jsonb_agg(jsonb_build_object('action',status_action,'crm',crm,'n',n) order by n desc)
      from (select status_action, coalesce(crm_status,'not in CRM') crm, count(*) n from mis_internal.nightly_plan_shadow group by 1,2) z),
    'enrichment',(select jsonb_build_object('patients',count(*),'new_patients',count(*) filter (where is_new),
        'add_hn',count(add_hn),'add_phone',count(add_phone),'with_referral',count(first_referral),
        'fill_acquisition',count(fill_acquisition_source),'next_booking',count(next_booking))
      from mis_internal.patient_enrichment_shadow),
    'referral_types',(select jsonb_agg(jsonb_build_object('type',t,'n',n) order by n desc)
      from (select latest_referral->>'type' t,count(*) n from mis_internal.patient_enrichment_shadow where latest_referral is not null group by 1) z),
    'samples',(select jsonb_agg(s) from (
      select jsonb_build_object('appointment',n.external_appointment_id,'date',n.appointment_date,'mysoft',n.mysoft_status,
        'patient_id',n.patient_id,'name',coalesce(pt.full_name,n.booking->>'name'),'hn',coalesce(pt.hn,n.booking->>'hn'),
        'patient_action',n.patient_action,'calendar',n.calendar_action,'crm_status',n.crm_status,'status',n.status_action,
        'new_status',n.new_status,'doctor',n.booking->>'doctor','referral',n.booking->'mpo'->>'name') s
      from (select n.*, row_number() over (partition by n.calendar_action, n.status_action order by n.appointment_date desc) k
            from mis_internal.nightly_plan_shadow n) n
      left join public.patients pt on pt.id=n.patient_id
      where n.k<=15 order by n.appointment_date desc) z)
  );
end $$;
revoke all on function public.nightly_plan_shadow_summary() from public, anon;
grant execute on function public.nightly_plan_shadow_summary() to authenticated, service_role;
