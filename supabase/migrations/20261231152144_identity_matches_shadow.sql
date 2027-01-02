-- Shadow identity matching rubric: scores Mysoft bookings against MIS visit bills and CRM patients.
-- Points: same HN 50; new HN issued at this visit (booking had no HN) 15; same phone 25 (10 if 3+ patients share it);
-- name exact 20 / close 12 / partly alike 6; date 15 same day, 8 one day off, 4 two or three days off; same doctor 10. Capped at 100.
-- Bands: 75+ sure, 50-74 check (agent confirms), under 50 none. Shadow only: nothing here writes to live tables.
create table if not exists mis_internal.identity_matches_shadow (
  id bigserial primary key,
  match_kind text not null check (match_kind in ('mis_visit','crm_patient')),
  external_appointment_id text not null,
  appointment_date date not null,
  booking jsonb not null,
  candidate_key text not null,
  candidate jsonb not null,
  signals jsonb not null,
  score integer not null,
  rank smallint not null,
  band text not null check (band in ('sure','check','none')),
  rule_version text not null,
  computed_at timestamptz not null default now(),
  unique (match_kind, external_appointment_id, candidate_key)
);
create table if not exists mis_internal.identity_match_decisions_shadow (
  match_kind text not null,
  external_appointment_id text not null,
  candidate_key text not null,
  decision text not null check (decision in ('confirmed','rejected')),
  decided_by uuid,
  decided_at timestamptz not null default now(),
  primary key (match_kind, external_appointment_id, candidate_key)
);
alter table mis_internal.identity_matches_shadow enable row level security;
alter table mis_internal.identity_match_decisions_shadow enable row level security;
revoke all on mis_internal.identity_matches_shadow, mis_internal.identity_match_decisions_shadow from public, anon, authenticated;

create or replace function mis_internal.compute_identity_matches_shadow()
returns jsonb language plpgsql set search_path to '' set statement_timeout to '150s' as $$
declare rv text := 'identity-2026-12-31.1'; n integer;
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
  select a.patient_id pid, a.appointment_date d, mis_internal.doctor_match_key(a.doctor_service) doc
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
    jsonb_build_object('patient_id',p.id,'hn',p.hn,'name',p.full_name,'phone',p.phone,'crm_appointment',near.d,'shared_phone',s.ph is not null) cand
  from pairs x join _b b on b.aid=x.aid join public.patients p on p.id=x.pid
  cross join lateral (select mis_internal.mysoft_person_name(p.full_name) nm) pn
  left join lateral (select a.d, a.doc, abs(a.d-b.d) gap from _ca a where a.pid=p.id and a.d between b.d-3 and b.d+3
                     order by abs(a.d-b.d), (a.doc=b.doc) desc nulls last limit 1) near on true
  left join _shared s on s.ph=b.ph;

  delete from mis_internal.identity_matches_shadow;
  insert into mis_internal.identity_matches_shadow (match_kind, external_appointment_id, appointment_date, booking, candidate_key, candidate, signals, score, rank, band, rule_version)
  select kind, aid, d, booking, ckey, cand, sig, score, rnk, case when score>=75 then 'sure' when score>=50 then 'check' else 'none' end, rv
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

create or replace function public.identity_match_review_shadow()
returns jsonb language plpgsql stable security definer set search_path to '' as $$
begin
  if auth.uid() is not null and not exists(select 1 from public.user_profiles where id=auth.uid() and is_active and role='admin') then
    raise exception 'Admin access required' using errcode='42501';
  end if;
  return jsonb_build_object(
    'computed_at',(select max(computed_at) from mis_internal.identity_matches_shadow),
    'rule_version',(select max(rule_version) from mis_internal.identity_matches_shadow),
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

create or replace function public.decide_identity_match_shadow(p_id bigint, p_decision text)
returns text language plpgsql security definer set search_path to '' as $$
declare m mis_internal.identity_matches_shadow%rowtype;
begin
  if not exists(select 1 from public.user_profiles where id=auth.uid() and is_active and role='admin') then
    raise exception 'Admin access required' using errcode='42501';
  end if;
  if p_decision not in ('confirmed','rejected','clear') then raise exception 'Unknown decision'; end if;
  select * into m from mis_internal.identity_matches_shadow where id=p_id;
  if not found then raise exception 'Match not found'; end if;
  if p_decision='clear' then
    delete from mis_internal.identity_match_decisions_shadow
      where match_kind=m.match_kind and external_appointment_id=m.external_appointment_id and candidate_key=m.candidate_key;
    return 'cleared';
  end if;
  if p_decision='confirmed' then
    delete from mis_internal.identity_match_decisions_shadow
      where match_kind=m.match_kind and external_appointment_id=m.external_appointment_id and decision='confirmed';
  end if;
  insert into mis_internal.identity_match_decisions_shadow (match_kind, external_appointment_id, candidate_key, decision, decided_by)
  values (m.match_kind, m.external_appointment_id, m.candidate_key, p_decision, auth.uid())
  on conflict (match_kind, external_appointment_id, candidate_key) do update set decision=excluded.decision, decided_by=excluded.decided_by, decided_at=now();
  return p_decision;
end $$;
revoke all on function public.decide_identity_match_shadow(bigint, text) from public, anon;
grant execute on function public.decide_identity_match_shadow(bigint, text) to authenticated;
