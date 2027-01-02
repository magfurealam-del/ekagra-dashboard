create or replace function mis_internal.compute_appointment_outcomes_shadow()
returns jsonb language plpgsql set search_path to '' set statement_timeout to '280s' as $$
declare
  rv text := 'shadow-2026-12-31.2';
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
  select distinct on (p.appointment_id) p.appointment_id, case when p.top_n=1 and p.taken=1 then p.crm_id end crm_id,
    case when p.top_n>1 then 'several_crm_appointments_fit' when p.taken>1 then 'crm_appointment_claimed_twice'
         when p.score>=7 then 'same_day_exact' when p.score>=4 then 'same_day_same_doctor' else 'same_day_other_details' end link_method
  from (select p.*, count(*) over (partition by p.crm_id) taken from s_pick p) p
  order by p.appointment_id, p.crm_id;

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
    and not exists(select 1 from s_pick k where k.crm_id=a.id);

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
