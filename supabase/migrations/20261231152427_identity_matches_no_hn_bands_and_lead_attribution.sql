-- Bookings without an HN (often new patients) can't earn the 50 HN points, so their bands start lower:
-- sure at 60 or more, check at 40 to 59. Bookings with an HN keep 75 and 50.
create or replace function mis_internal.compute_identity_matches_shadow()
returns jsonb language plpgsql set search_path to '' set statement_timeout to '150s' as $$
declare rv text := 'identity-2026-12-31.2'; n integer;
begin
  create temp table _b on commit drop as
  select r.appointment_id aid, r.appointment_date d, k.hn, p.id hn_patient,
    coalesce(nullif(btrim(r.patient_name),''), p.full_name) name_raw,
    mis_internal.mysoft_person_name(coalesce(nullif(btrim(r.patient_name),''), p.full_name)) nm,
    coalesce(nullif(btrim(r.phone),''), p.phone) phone_raw,
    public.normalize_bd_phone(coalesce(nullif(btrim(r.phone),''), p.phone)) ph,
    r.doctor doctor_raw, mis_internal.doctor_match_key(r.doctor) doc, r.appointment_type atype, r.external_status st
  from (select distinct on (appointment_id) * from mis_internal.mysoft_shadow_rows
        order by appointment_id, import_id desc, source_row_number desc) r
  cross join lateral (select mis_internal.mysoft_hospital_key(r.hospital_number) hn) k
  left join lateral (select p.id, p.full_name, p.phone from public.patients p where k.hn is not null and p.hn=k.hn order by p.id limit 1) p on true;

  create temp table _shared on commit drop as
  select key_value ph from public.patient_identity_keys
  where is_active and key_type in ('phone_e164','phone','secondary_phone_e164') group by 1 having count(distinct patient_id)>=3;

  create temp table _v on commit drop as
  select distinct on (hn, d) id, d, hn, name_raw, mis_internal.mysoft_person_name(name_raw) nm, phone_raw,
    public.normalize_bd_phone(phone_raw) ph, doctor_raw, mis_internal.doctor_match_key(doctor_raw) doc, invoice_type
  from (select i.id, i.invoice_date d, mis_internal.mysoft_hospital_key(i.hn) hn, i.patient_name_raw name_raw, i.patient_phone phone_raw,
          i.consultant_name_raw doctor_raw, i.invoice_type
        from public.invoices i where i.source_system='mis_report' and i.net_bill>0 and i.invoice_status='final'
          and i.invoice_date between date '2026-04-28' and date '2026-12-30') i
  where hn is not null
  order by hn, d, (invoice_type in ('daycare','ipd')) desc, id;
  create index on _v (hn); create index on _v (ph); create index on _v (d);

  create temp table _first on commit drop as
  select mis_internal.mysoft_hospital_key(hn) hn, min(invoice_date) first_d from public.invoices
  where source_system='mis_report' and invoice_status='final' and hn is not null group by 1;

  -- MIS visit candidates: same HN, same phone, or same-day similar name, within 3 days.
  create temp table _mc on commit drop as
  with pairs as (
    select b.aid, v.id vid from _b b join _v v on v.hn=b.hn and v.d between b.d-3 and b.d+3
    union select b.aid, v.id from _b b join _v v on v.ph=b.ph and v.d between b.d-3 and b.d+3
    union select b.aid, v.id from _b b join _v v on v.d=b.d and extensions.similarity(v.nm,b.nm)>=0.4
  )
  select b.aid, b.d, v.id vid, v.hn vhn, v.d vd,
    jsonb_build_object(
      'hn', case when v.hn=b.hn then 50 else 0 end,
      'new_hn', case when b.hn is null and f.first_d between v.d-1 and v.d then 15 else 0 end,
      'phone', case when v.ph=b.ph then case when s.ph is not null then 10 else 25 end else 0 end,
      'name', case when v.nm=b.nm then 20 when extensions.similarity(v.nm,b.nm)>=0.6 then 12 when extensions.similarity(v.nm,b.nm)>=0.4 then 6 else 0 end,
      'date', case abs(v.d-b.d) when 0 then 15 when 1 then 8 else 4 end,
      'doctor', case when v.doc=b.doc then 10 else 0 end) sig,
    jsonb_build_object('invoice_id',v.id,'hn',v.hn,'name',v.name_raw,'phone',v.phone_raw,'date',v.d,'doctor',v.doctor_raw,
      'first_bill',f.first_d,'shared_phone',s.ph is not null) cand
  from pairs x join _b b on b.aid=x.aid join _v v on v.id=x.vid
  left join _first f on f.hn=v.hn left join _shared s on s.ph=b.ph
  where b.d between date '2026-05-01' and date '2026-12-30';

  -- CRM patient candidates, only for bookings whose HN doesn't find a CRM patient (new patients often have none).
  create temp table _pk on commit drop as
  select patient_id pid, key_value ph from public.patient_identity_keys
    where is_active and key_type in ('phone_e164','phone','secondary_phone_e164','call_phone','invoice_phone')
  union select id, public.normalize_bd_phone(phone) from public.patients where phone is not null;
  create index on _pk (ph);
  create temp table _ca on commit drop as
  select a.id, a.patient_id pid, a.appointment_date d, mis_internal.doctor_match_key(a.doctor_service) doc, a.lead_id
  from public.crm_appointments a where a.patient_id is not null and a.appointment_date between date '2026-01-01' and date '2027-03-31';
  create index on _ca (pid); create index on _ca (d);
  create temp table _pc on commit drop as
  with nb as (select * from _b where hn_patient is null),
  pairs as (
    select b.aid, k.pid from nb b join _pk k on k.ph=b.ph
    union select b.aid, k.patient_id from nb b join public.patient_identity_keys k
      on b.hn is not null and k.key_value=b.hn and k.is_active and k.key_type in ('hospital_hn','hn','referral_report_hn')
    union select b.aid, a.pid from nb b join _ca a on a.d between b.d-3 and b.d+3 join public.patients p on p.id=a.pid
      where extensions.similarity(mis_internal.mysoft_person_name(p.full_name), b.nm)>=0.4
  )
  select b.aid, b.d, p.id pid,
    jsonb_build_object(
      'hn', case when b.hn is not null and (p.hn=b.hn or exists(select 1 from public.patient_identity_keys k where k.patient_id=p.id and k.key_value=b.hn
              and k.is_active and k.key_type in ('hospital_hn','hn','referral_report_hn'))) then 50 else 0 end,
      'new_hn', 0,
      'phone', case when exists(select 1 from _pk k where k.pid=p.id and k.ph=b.ph) then case when s.ph is not null then 10 else 25 end else 0 end,
      'name', case when pn.nm=b.nm then 20 when extensions.similarity(pn.nm,b.nm)>=0.6 then 12 when extensions.similarity(pn.nm,b.nm)>=0.4 then 6 else 0 end,
      'date', case near.gap when 0 then 15 when 1 then 8 when 2 then 4 when 3 then 4 else 0 end,
      'doctor', case when near.doc is not null and near.doc=b.doc then 10 else 0 end) sig,
    jsonb_build_object('patient_id',p.id,'hn',p.hn,'name',p.full_name,'phone',p.phone,'crm_appointment',near.d,'crm_appointment_id',near.id,'lead_id',coalesce(near.lead_id,p.first_lead_id),'shared_phone',s.ph is not null) cand
  from pairs x join _b b on b.aid=x.aid join public.patients p on p.id=x.pid
  cross join lateral (select mis_internal.mysoft_person_name(p.full_name) nm) pn
  left join lateral (select a.id, a.lead_id, a.d, a.doc, abs(a.d-b.d) gap from _ca a where a.pid=p.id and a.d between b.d-3 and b.d+3
                     order by abs(a.d-b.d), (a.doc=b.doc) desc nulls last limit 1) near on true
  left join _shared s on s.ph=b.ph;

  delete from mis_internal.identity_matches_shadow;
  insert into mis_internal.identity_matches_shadow (match_kind, external_appointment_id, appointment_date, booking, candidate_key, candidate, signals, score, rank, band, rule_version)
  select kind, aid, d, booking, ckey, cand, sig, score, rnk,
    case when (booking->>'has_hn')::boolean then case when score>=75 then 'sure' when score>=50 then 'check' else 'none' end
         else case when score>=60 then 'sure' when score>=40 then 'check' else 'none' end end, rv
  from (
    select c.*, row_number() over (partition by kind, aid order by score desc, ckey) rnk
    from (
      select 'mis_visit' kind, m.aid, m.d, 'invoice:'||m.vid ckey, m.cand, m.sig,
        least(100, (select sum(value::int) from jsonb_each_text(m.sig))) score from _mc m
      union all
      select 'crm_patient', c.aid, c.d, 'patient:'||c.pid, c.cand, c.sig,
        least(100, (select sum(value::int) from jsonb_each_text(c.sig))) from _pc c
    ) c
  ) r
  join lateral (select jsonb_build_object('hn',b.hn,'name',b.name_raw,'phone',b.phone_raw,'doctor',b.doctor_raw,'type',b.atype,
      'status',b.st,'crm_patient',b.hn_patient,'has_hn',b.hn is not null) booking from _b b where b.aid=r.aid) bk on true
  where r.rnk<=3;
  get diagnostics n = row_count;
  return jsonb_build_object('rows',n,'rule_version',rv);
end $$;
revoke all on function mis_internal.compute_identity_matches_shadow() from public, anon, authenticated;

-- Lead attribution chain in shadow: Mysoft booking -> CRM patient -> CRM appointment -> lead, and Mysoft booking -> MIS bill.
-- Patients come from a verified HN first, then a match an agent confirmed, then a sure rubric match. Bills likewise.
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
), vm as (
  select distinct on (m.external_appointment_id) m.external_appointment_id, (m.candidate->>'invoice_id')::bigint invoice_id,
    (m.candidate->>'date')::date bill_date, case when d.decision='confirmed' then 'agent confirmed' else 'rubric' end how
  from mis_internal.identity_matches_shadow m
  left join mis_internal.identity_match_decisions_shadow d using (match_kind, external_appointment_id, candidate_key)
  where m.match_kind='mis_visit' and (d.decision='confirmed' or (m.rank=1 and m.band='sure' and d.decision is null))
  order by m.external_appointment_id, (d.decision='confirmed') desc nulls last, m.rank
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
create or replace function public.identity_match_review_shadow()
returns jsonb language plpgsql stable security definer set search_path to '' as $$
begin
  if auth.uid() is not null and not exists(select 1 from public.user_profiles where id=auth.uid() and is_active and role='admin') then
    raise exception 'Admin access required' using errcode='42501';
  end if;
  return jsonb_build_object(
    'computed_at',(select max(computed_at) from mis_internal.identity_matches_shadow),
    'rule_version',(select max(rule_version) from mis_internal.identity_matches_shadow),
    'attribution',(select jsonb_agg(jsonb_build_object('status',attribution_status,'came',came,'n',n,'net',net))
      from (select attribution_status, booking_status ~* '(complet|present)' came, count(*) n, round(sum(bill_net)) net
            from mis_internal.vw_shadow_lead_attribution group by 1,2) z),
    'bands',(select jsonb_agg(jsonb_build_object('kind',match_kind,'has_hn',has_hn,'band',band,'n',n))
      from (select match_kind,(booking->>'has_hn')::boolean has_hn,band,count(*) n from mis_internal.identity_matches_shadow where rank=1 group by 1,2,3) z),
    'rows',(select jsonb_agg(jsonb_build_object('id',m.id,'kind',m.match_kind,'appointment',m.external_appointment_id,'date',m.appointment_date,
        'booking',m.booking,'candidate',m.candidate,'signals',m.signals,'score',m.score,'rank',m.rank,'band',m.band,'decision',d.decision)
        order by m.appointment_date desc, m.external_appointment_id, m.rank)
      from mis_internal.identity_matches_shadow m
      left join mis_internal.identity_match_decisions_shadow d using (match_kind, external_appointment_id, candidate_key)
      where m.external_appointment_id in (select external_appointment_id from mis_internal.identity_matches_shadow t
        where t.rank=1 and t.band='check' and t.match_kind=m.match_kind) and m.score>=40)
  );
end $$;
revoke all on function public.identity_match_review_shadow() from public, anon;
grant execute on function public.identity_match_review_shadow() to authenticated, service_role;

