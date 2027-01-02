-- Overnight Mysoft sync, built switched off. Bookings come from the two loaded reports plus every later
-- admin upload (newest upload wins per booking). The sync writes only through mis_internal.nightly_sync_apply,
-- which does nothing unless nightly_sync_control.enabled is true, runs only 12:15-7:45 AM Dhaka, after
-- Mysoft imports finish, in batches, with short lock and statement timeouts. No cron job is added here.
create table if not exists mis_internal.nightly_sync_control (
  singleton boolean primary key default true check (singleton),
  enabled boolean not null default false,
  batch_size integer not null default 50 check (batch_size between 1 and 200),
  last_prepare_at timestamptz, last_prepare jsonb,
  last_apply_at timestamptz, last_apply jsonb
);
insert into mis_internal.nightly_sync_control(singleton) values (true) on conflict do nothing;
create table if not exists mis_internal.mysoft_booking_links (
  external_appointment_id text primary key,
  crm_appointment_id bigint unique references public.crm_appointments(id),
  patient_id integer references public.patients(id),
  how text not null,
  linked_at timestamptz not null default now()
);
create table if not exists mis_internal.nightly_sync_applied (
  external_appointment_id text primary key,
  plan_hash text not null,
  applied_at timestamptz not null default now(),
  result jsonb not null
);
create table if not exists mis_internal.patient_booking_profile (
  patient_id integer primary key references public.patients(id),
  first_referral jsonb, latest_referral jsonb, usual_doctor text,
  last_visit date, next_booking date, visits integer, no_shows integer, cancellations integer,
  updated_at timestamptz not null default now()
);
alter table mis_internal.nightly_sync_control enable row level security;
alter table mis_internal.mysoft_booking_links enable row level security;
alter table mis_internal.nightly_sync_applied enable row level security;
alter table mis_internal.patient_booking_profile enable row level security;
revoke all on mis_internal.nightly_sync_control, mis_internal.mysoft_booking_links, mis_internal.nightly_sync_applied,
  mis_internal.patient_booking_profile from public, anon, authenticated;

create or replace view mis_internal.vw_mysoft_booking_rows as
select import_id, source_row_number, appointment_id, appointment_date, hospital_number, patient_name, phone, doctor,
  appointment_type, time_slot, external_status, mpo, description
from mis_internal.mysoft_shadow_rows
union all
select 1000000000+r.import_id, r.source_row_number, btrim(r.normalized->>'appointment_id'), (r.normalized->>'appointment_date')::date,
  nullif(btrim(r.normalized->>'hospital_number'),''), nullif(btrim(r.normalized->>'patient_name'),''), nullif(btrim(r.normalized->>'phone'),''),
  nullif(btrim(r.normalized->>'doctor'),''), nullif(btrim(r.normalized->>'appointment_type'),''), nullif(btrim(r.normalized->>'time_slot'),''),
  nullif(btrim(r.normalized->>'external_status'),''), nullif(btrim(r.normalized->>'mpo'),''), nullif(btrim(r.normalized->>'description'),'')
from mis_internal.mysoft_import_rows r join mis_internal.mysoft_imports i on i.id=r.import_id
where i.report_type='appointment' and i.status in ('queued','running','completed') and r.validation_error is null
  and nullif(btrim(r.normalized->>'appointment_id'),'') is not null and (r.normalized->>'appointment_date') ~ '^\d{4}-\d{2}-\d{2}$';
revoke all on mis_internal.vw_mysoft_booking_rows from public, anon, authenticated;
create index if not exists mysoft_import_rows_appointment_key_idx on mis_internal.mysoft_import_rows ((btrim(normalized->>'appointment_id')));

-- Point the three nightly calculations at the combined booking rows (loaded reports plus admin uploads),
-- and fold the Completed/Rescheduled guards into the nightly plan.
do $do$
declare d text; f text;
begin
  foreach f in array array['mis_internal.compute_appointment_outcomes_shadow()','mis_internal.compute_identity_matches_shadow()',
    'mis_internal.compute_nightly_plan_shadow()'] loop
    d := pg_get_functiondef(f::regprocedure);
    if position('mis_internal.mysoft_shadow_rows' in d)=0 then raise exception '% does not read mysoft_shadow_rows', f; end if;
    d := replace(d,'mis_internal.mysoft_shadow_rows','mis_internal.vw_mysoft_booking_rows');
    if f='mis_internal.compute_nightly_plan_shadow()' then
      if position('''nightly-2027-01-02.1''' in d)=0 or position('get diagnostics row_n = row_count;' in d)=0 then
        raise exception 'nightly plan function is not the expected version';
      end if;
      d := replace(d,'''nightly-2027-01-02.1''','''nightly-2027-01-02.2''');
      d := replace(d,'get diagnostics row_n = row_count;', 'get diagnostics row_n = row_count;
  -- Never turn a CRM appointment already Completed or Rescheduled into a no-show or a cancellation.
  update mis_internal.nightly_plan_shadow set status_action=''keep CRM completed'', new_status=null
    where crm_status=''Completed'' and new_status in (''No-show'',''Cancelled'');
  update mis_internal.nightly_plan_shadow set status_action=''keep CRM rescheduled'', new_status=null
    where crm_status=''Rescheduled'' and new_status in (''No-show'',''Cancelled'');
  update mis_internal.nightly_plan_shadow set calendar_action=''already linked''
    where calendar_action=''cancel appointment'' and crm_status in (''Completed'',''Rescheduled'');');
    end if;
    execute d;
  end loop;
end $do$;

-- Mysoft appointment type in the CRM's own words.
create or replace function mis_internal.mysoft_crm_type(p_type text)
returns text language sql immutable set search_path to '' as $$
  select case
    when p_type is null then null
    when p_type ~* 'consult' then 'Consultation'
    when p_type ~* 'dressing' then 'Dressing'
    when p_type ~* 'follow' then 'Follow-up Visit'
    when p_type ~* 'surgery' then 'Surgery / Procedure'
    when p_type ~* 'vacuarc' then 'Vacuarc Therapy'
    when p_type ~* 'diagnos' then 'Screening'
    else p_type end
$$;

-- Applies one booking's plan to the live CRM. Called only by nightly_sync_apply, one sub-transaction per booking.
create or replace function mis_internal.nightly_sync_apply_row(p_aid text)
returns jsonb language plpgsql set search_path to '' as $$
declare
  n mis_internal.nightly_plan_shadow%rowtype;
  e mis_internal.patient_enrichment_shadow%rowtype;
  pid integer; appt bigint; cur public.crm_appointments%rowtype;
  v_hn text; v_ph text; did text[] := '{}';
  t time;
begin
  select * into strict n from mis_internal.nightly_plan_shadow where external_appointment_id=p_aid;
  v_hn := public.normalize_hospital_identifier(n.booking->>'hn');
  v_ph := public.normalize_bd_phone(n.booking->>'phone');
  pid := coalesce(n.patient_id, (select l.patient_id from mis_internal.mysoft_booking_links l where l.external_appointment_id=p_aid));

  -- 1. Patient.
  -- New patients are added only when the booking goes on the calendar or MIS shows a visit.
  if pid is null and n.patient_action='new patient'
     and (n.calendar_action='create appointment' or n.status_action in ('mark completed','mark completed other day')) then
    -- A phone that already belongs to exactly one patient links to that patient instead of creating a second one.
    select min(k.patient_id) into pid from public.patient_identity_keys k
      where k.is_active and k.key_value=v_ph and k.key_type in ('phone_e164','phone')
      having count(distinct k.patient_id)=1;
    if pid is null and nullif(btrim(n.booking->>'name'),'') is null then
      return jsonb_build_object('skipped','new patient has no name');
    end if;
    if pid is null then
      select * into e from mis_internal.patient_enrichment_shadow where patient_key='new:'||p_aid;
      insert into public.patients(full_name, phone, phone_e164, hn, source_system, acquisition_source, acquisition_set_at, updated_by)
      values (n.booking->>'name', v_ph, v_ph, case when v_hn is not null and not exists(select 1 from public.patients x where x.hn=v_hn) then v_hn end,
        'mysoft', e.fill_acquisition_source, case when e.fill_acquisition_source is not null then now() end, 'mysoft_nightly_sync')
      returning id into pid;
      did := array_append(did, ('created patient')::text);
      if v_ph is not null then perform public.upsert_patient_identity_key(pid,'phone_e164',v_ph,'mysoft_booking',p_aid,.95,true); end if;
      perform public.upsert_patient_identity_key(pid,'normalized_name',n.booking->>'name','mysoft_booking',p_aid,.75,false);
    else
      did := array_append(did, ('linked new booking by phone')::text);
    end if;
  end if;
  if pid is null then return jsonb_build_object('skipped','no patient'); end if;
  -- Learn the booking's HN and phone on the patient, so the same change links by itself next time.
  if v_hn is not null then
    perform public.upsert_patient_identity_key(pid,'hospital_hn',v_hn,'mysoft_booking',p_aid,1,
      n.patient_action in ('HN','agent confirmed','new patient'));
  end if;
  if v_ph is not null and n.patient_action<>'HN' then
    perform public.upsert_patient_identity_key(pid,'secondary_phone_e164',v_ph,'mysoft_booking',p_aid,.8,n.patient_action='agent confirmed');
  end if;

  -- 2. Calendar.
  appt := coalesce(n.crm_appointment_id, (select l.crm_appointment_id from mis_internal.mysoft_booking_links l where l.external_appointment_id=p_aid));
  if appt is null and n.calendar_action='create appointment' then
    t := mis_internal.mysoft_start_time(n.booking->>'time');
    insert into public.crm_appointments(patient_id, lead_id, appointment_date, appointment_time, doctor_service, appointment_type,
      appointment_status, source_system, external_appointment_id, created_by, updated_by, notes)
    values (pid, coalesce(n.lead_id,(select p.first_lead_id from public.patients p where p.id=pid)), n.appointment_date, to_char(t,'HH24:MI'), n.booking->>'doctor', mis_internal.mysoft_crm_type(n.booking->>'type'),
      case when n.mysoft_status ~* 'cancel' then 'Cancelled' else 'Booked' end, 'mysoft', p_aid, 'Mysoft nightly sync', 'mysoft_nightly_sync',
      'Added from Mysoft booking '||p_aid)
    returning id into appt;
    did := array_append(did, ('added to calendar')::text);
  end if;
  if appt is not null and exists(select 1 from mis_internal.mysoft_booking_links l where l.crm_appointment_id=appt and l.external_appointment_id<>p_aid) then
    return jsonb_build_object('patient_id',pid,'crm_appointment_id',appt,'did',to_jsonb(did),'skipped','CRM appointment already linked to another Mysoft booking');
  end if;
  if appt is not null then
    insert into mis_internal.mysoft_booking_links(external_appointment_id, crm_appointment_id, patient_id, how)
    values (p_aid, appt, pid, coalesce(n.patient_action,'')||' / '||n.calendar_action)
    on conflict (external_appointment_id) do update set crm_appointment_id=coalesce(mysoft_booking_links.crm_appointment_id, excluded.crm_appointment_id),
      patient_id=excluded.patient_id, how=excluded.how, linked_at=now();
    select * into cur from public.crm_appointments where id=appt for update;
    if n.calendar_action='reschedule appointment' and cur.appointment_status not in ('Completed','Rescheduled','Cancelled')
       and cur.appointment_date<>n.appointment_date then
      update public.crm_appointments set appointment_date=n.appointment_date, updated_by='mysoft_nightly_sync', updated_at=now() where id=appt;
      did := array_append(did, ('moved date')::text);
    end if;
    -- 3. Status, once MIS covers the date. Completed and Rescheduled are never downgraded.
    select * into cur from public.crm_appointments where id=appt;
    if n.status_action in ('mark completed','mark completed other day') and n.bill_invoice_id is not null
       and (cur.appointment_status<>'Completed' or cur.visit_verified is not true) then
      update public.crm_appointments set appointment_status='Completed', visit_verified=true, visit_verified_by='mysoft_nightly_sync',
        visit_verified_at=now(), matched_invoice_id=coalesce(matched_invoice_id, n.bill_invoice_id), visit_match_confidence=coalesce(visit_match_confidence,.9),
        original_status_before_invoice=coalesce(original_status_before_invoice, cur.appointment_status),
        updated_by='mysoft_nightly_sync', updated_at=now()
      where id=appt;
      did := array_append(did, ('marked completed')::text);
    elsif n.new_status in ('No-show','Cancelled') and cur.appointment_status not in ('Completed','Rescheduled')
       and cur.appointment_status is distinct from n.new_status then
      update public.crm_appointments set appointment_status=n.new_status, updated_by='mysoft_nightly_sync', updated_at=now() where id=appt;
      did := array_append(did, (('marked '||lower(n.new_status)))::text);
    end if;
  end if;

  -- 4. Patient details.
  select * into e from mis_internal.patient_enrichment_shadow where patient_key in ('patient:'||pid, 'new:'||p_aid) order by (patient_key='patient:'||pid) desc limit 1;
  if found then
    insert into mis_internal.patient_booking_profile(patient_id, first_referral, latest_referral, usual_doctor, last_visit, next_booking, visits, no_shows, cancellations)
    values (pid, e.first_referral, e.latest_referral, e.usual_doctor, e.last_visit, e.next_booking, e.visits, e.no_shows, e.cancellations)
    on conflict (patient_id) do update set first_referral=coalesce(patient_booking_profile.first_referral, excluded.first_referral),
      latest_referral=coalesce(excluded.latest_referral, patient_booking_profile.latest_referral), usual_doctor=excluded.usual_doctor,
      last_visit=greatest(patient_booking_profile.last_visit, excluded.last_visit), next_booking=excluded.next_booking,
      visits=excluded.visits, no_shows=excluded.no_shows, cancellations=excluded.cancellations, updated_at=now();
    update public.patients p set
      hn=case when p.hn is null and e.add_hn is not null and not exists(select 1 from public.patients x where x.hn=public.normalize_hospital_identifier(e.add_hn))
             then public.normalize_hospital_identifier(e.add_hn) else p.hn end,
      secondary_phone=coalesce(p.secondary_phone, e.add_phone),
      acquisition_source=case when coalesce(p.acquisition_source,'unknown')='unknown' and e.fill_acquisition_source is not null then e.fill_acquisition_source else p.acquisition_source end,
      acquisition_set_at=case when coalesce(p.acquisition_source,'unknown')='unknown' and e.fill_acquisition_source is not null then now() else p.acquisition_set_at end,
      updated_by='mysoft_nightly_sync'
    where p.id=pid and ((p.hn is null and e.add_hn is not null) or (p.secondary_phone is null and e.add_phone is not null)
      or (coalesce(p.acquisition_source,'unknown')='unknown' and e.fill_acquisition_source is not null));
    if found then did := array_append(did, 'filled patient details'::text); end if;
  end if;
  return jsonb_build_object('patient_id',pid,'crm_appointment_id',appt,'did',to_jsonb(did));
end $$;
revoke all on function mis_internal.nightly_sync_apply_row(text) from public, anon, authenticated;

-- One small batch. Does nothing unless the sync is switched on (p_force is for supervised tests only).
create or replace function mis_internal.nightly_sync_apply(p_limit integer default null, p_force boolean default false)
returns jsonb language plpgsql set search_path to '' set statement_timeout to '25s' set lock_timeout to '750ms' as $$
declare c mis_internal.nightly_sync_control%rowtype; r record; ok integer := 0; bad integer := 0; res jsonb; lim integer;
begin
  select * into c from mis_internal.nightly_sync_control where singleton;
  if not p_force and (not c.enabled or not mis_internal.mysoft_in_processing_window(now())
     or exists(select 1 from mis_internal.mysoft_imports where status in ('queued','running','staging'))) then
    return jsonb_build_object('skipped',true);
  end if;
  if not pg_try_advisory_xact_lock(806731,7300) then return jsonb_build_object('skipped','busy'); end if;
  lim := coalesce(p_limit, c.batch_size);
  perform set_config('app.mis_worker','on',true);
  for r in
    select n.external_appointment_id aid,
      md5(concat_ws('|',n.patient_action,n.patient_id,n.calendar_action,n.crm_appointment_id,n.status_action,n.bill_invoice_id,
        n.appointment_date,n.booking->>'time',n.booking->>'doctor',n.mysoft_status)) h
    from mis_internal.nightly_plan_shadow n
    where n.patient_action<>'retry'
      and not exists(select 1 from mis_internal.nightly_sync_applied a where a.external_appointment_id=n.external_appointment_id
        and a.plan_hash=md5(concat_ws('|',n.patient_action,n.patient_id,n.calendar_action,n.crm_appointment_id,n.status_action,n.bill_invoice_id,
          n.appointment_date,n.booking->>'time',n.booking->>'doctor',n.mysoft_status)))
    order by n.appointment_date desc, n.external_appointment_id
    limit lim
  loop
    begin
      res := mis_internal.nightly_sync_apply_row(r.aid);
      ok := ok + 1;
    exception when others then
      res := jsonb_build_object('error',left(sqlerrm,300));
      bad := bad + 1;
    end;
    insert into mis_internal.nightly_sync_applied(external_appointment_id, plan_hash, applied_at, result)
    values (r.aid, r.h, now(), res)
    on conflict (external_appointment_id) do update set plan_hash=excluded.plan_hash, applied_at=excluded.applied_at, result=excluded.result;
  end loop;
  perform set_config('app.mis_worker','',true);
  update mis_internal.nightly_sync_control set last_apply_at=now(), last_apply=jsonb_build_object('ok',ok,'failed',bad) where singleton;
  return jsonb_build_object('ok',ok,'failed',bad);
end $$;
revoke all on function mis_internal.nightly_sync_apply(integer, boolean) from public, anon, authenticated;

-- Rebuilds the plan once a night from the newest uploads. Does nothing unless switched on.
create or replace function mis_internal.nightly_sync_prepare(p_force boolean default false)
returns jsonb language plpgsql set search_path to '' set statement_timeout to '290s' as $$
declare c mis_internal.nightly_sync_control%rowtype; a jsonb; b jsonb; d jsonb;
begin
  select * into c from mis_internal.nightly_sync_control where singleton;
  if not p_force and (not c.enabled or not mis_internal.mysoft_in_processing_window(now())
     or exists(select 1 from mis_internal.mysoft_imports where status in ('queued','running','staging'))) then
    return jsonb_build_object('skipped',true);
  end if;
  a := mis_internal.compute_appointment_outcomes_shadow();
  b := mis_internal.compute_identity_matches_shadow();
  d := mis_internal.compute_nightly_plan_shadow();
  update mis_internal.nightly_sync_control set last_prepare_at=now(), last_prepare=jsonb_build_object('outcomes',a->'by_status','matches',b,'plan',d) where singleton;
  return jsonb_build_object('outcomes',a->'by_status','matches',b,'plan',d);
end $$;
revoke all on function mis_internal.nightly_sync_prepare(boolean) from public, anon, authenticated;

-- What the sync would still do, for admins. Read-only.
create or replace function public.nightly_sync_status()
returns jsonb language plpgsql stable security definer set search_path to '' as $$
begin
  if auth.uid() is not null and not exists(select 1 from public.user_profiles where id=auth.uid() and is_active and role='admin') then
    raise exception 'Admin access required' using errcode='42501';
  end if;
  return (select jsonb_build_object('enabled',c.enabled,'batch_size',c.batch_size,'last_prepare_at',c.last_prepare_at,'last_apply_at',c.last_apply_at,
      'last_apply',c.last_apply,'applied',(select count(*) from mis_internal.nightly_sync_applied),
      'failed',(select count(*) from mis_internal.nightly_sync_applied where result ? 'error'),
      'links',(select count(*) from mis_internal.mysoft_booking_links))
    from mis_internal.nightly_sync_control c where c.singleton);
end $$;
revoke all on function public.nightly_sync_status() from public, anon;
grant execute on function public.nightly_sync_status() to authenticated, service_role;
