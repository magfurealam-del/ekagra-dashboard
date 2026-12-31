-- One MIS bill credits one Mysoft booking: the agent-confirmed one, else the highest score, else the booking Mysoft marked completed, else the nearest date.
create or replace view mis_internal.vw_shadow_lead_attribution as
with o as (
  select * from mis_internal.appointment_outcomes_shadow where source='mysoft'
), pm as (
  select distinct on (m.external_appointment_id) m.external_appointment_id, (m.candidate->>'patient_id')::int pid,
    (m.candidate->>'crm_appointment_id')::bigint appt, case when d.decision='confirmed' then 'agent confirmed' else 'rubric' end how
  from mis_internal.identity_matches_shadow m
  left join mis_internal.identity_match_decisions_shadow d using (match_kind, external_appointment_id, candidate_key)
  where m.match_kind='crm_patient' and (d.decision='confirmed' or (m.rank=1 and m.band='sure' and d.decision is null))
  order by m.external_appointment_id, (d.decision='confirmed') desc nulls last, m.rank
), vm0 as (
  select distinct on (m.external_appointment_id) m.external_appointment_id, (m.candidate->>'invoice_id')::bigint invoice_id,
    (m.candidate->>'date')::date bill_date, m.appointment_date, m.score, coalesce(m.booking->>'status','') st,
    d.decision='confirmed' confirmed, case when d.decision='confirmed' then 'agent confirmed' else 'rubric' end how
  from mis_internal.identity_matches_shadow m
  left join mis_internal.identity_match_decisions_shadow d using (match_kind, external_appointment_id, candidate_key)
  where m.match_kind='mis_visit' and (d.decision='confirmed' or (m.rank=1 and m.band='sure' and d.decision is null))
  order by m.external_appointment_id, (d.decision='confirmed') desc nulls last, m.rank
), vm as (
  select * from (
    select vm0.*, row_number() over (partition by invoice_id order by coalesce(confirmed,false) desc, score desc,
      (st ~* '(complet|present)') desc, abs(bill_date-appointment_date), external_appointment_id) r
    from vm0) z where r=1
), j as (
  select o.external_appointment_id, o.appointment_date, o.source_status booking_status,
    coalesce(o.patient_id, pm.pid) patient_id,
    case when o.patient_id is not null then 'HN' when pm.pid is not null then pm.how end patient_how,
    coalesce(o.crm_appointment_id, pm.appt) crm_appointment_id,
    vm.invoice_id, vm.bill_date, vm.how bill_how
  from o left join pm using (external_appointment_id) left join vm using (external_appointment_id)
)
select j.*, a.lead_id appointment_lead_id, p.first_lead_id patient_first_lead_id,
  coalesce(a.lead_id, p.first_lead_id) lead_id,
  case when a.lead_id is not null then 'CRM appointment' when p.first_lead_id is not null then 'patient first lead' end lead_how,
  i.net_bill bill_net,
  case when j.invoice_id is not null and coalesce(a.lead_id, p.first_lead_id) is not null then 'visit attributed to a lead'
       when j.invoice_id is not null and j.patient_id is not null then 'visit, patient has no lead'
       when j.invoice_id is not null then 'visit, patient not found in CRM'
       when coalesce(a.lead_id, p.first_lead_id) is not null then 'lead, no MIS visit'
       when j.patient_id is not null then 'patient, no lead and no visit'
       else 'not linked' end attribution_status
from j left join public.crm_appointments a on a.id=j.crm_appointment_id
left join public.patients p on p.id=j.patient_id
left join public.invoices i on i.id=j.invoice_id;
revoke all on mis_internal.vw_shadow_lead_attribution from public, anon, authenticated;
