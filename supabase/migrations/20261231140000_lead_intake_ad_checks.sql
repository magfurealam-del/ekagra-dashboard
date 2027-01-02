-- Dec 31, asked for by Magfur ("Let's implement 2-4 ... a place to copy and paste the ad name from
-- Zernio in the lead addition so that we can have a secondary check"):
--  2. a chat's ad is set on the lead automatically (already done when the lead is linked to the chat);
--     the chat now also keeps the first ad it came from and every ad it was tagged with;
--     the agent can paste the ad name Zernio shows, which is checked against the lead's ad;
--  3. a lead from the same person within 30 days of an earlier lead is marked a repeat contact,
--     and sends no second Lead event to Meta;
--  4. Lead intake says whether a known phone is the same patient or a family member; a family
--     member gets their own patient record instead of being filed under the existing one.

-- 2a. Chats keep their first ad and every ad they were tagged with.
alter table public.zernio_conversations
  add column if not exists first_meta_ad_id text,
  add column if not exists first_meta_ad_name text,
  add column if not exists first_ad_seen_at timestamptz,
  add column if not exists ad_ids_seen text[] not null default '{}';

create or replace function public.trg_zernio_conversation_first_ad()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if nullif(trim(new.meta_ad_id), '') is not null then
    if new.first_meta_ad_id is null then
      new.first_meta_ad_id := new.meta_ad_id;
      new.first_meta_ad_name := new.meta_ad_name;
      new.first_ad_seen_at := coalesce(new.ad_captured_at, now());
    end if;
    if not (new.meta_ad_id = any (coalesce(new.ad_ids_seen, '{}'))) then
      new.ad_ids_seen := coalesce(new.ad_ids_seen, '{}') || new.meta_ad_id;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists trg_zernio_conversation_first_ad on public.zernio_conversations;
create trigger trg_zernio_conversation_first_ad before insert or update of meta_ad_id on public.zernio_conversations
  for each row execute function public.trg_zernio_conversation_first_ad();

-- Existing chats: the ad they carry now is the best first ad known; add Meta's ad_id.* labels to the list.
update public.zernio_conversations c set
  first_meta_ad_id = coalesce(c.first_meta_ad_id, c.meta_ad_id),
  first_meta_ad_name = coalesce(c.first_meta_ad_name, c.meta_ad_name),
  first_ad_seen_at = coalesce(c.first_ad_seen_at, c.ad_captured_at, c.synced_at),
  ad_ids_seen = (select coalesce(array_agg(distinct x), '{}') from (
      select c.meta_ad_id x where c.meta_ad_id is not null
      union select substr(l, 7) from unnest(coalesce(c.page_labels, '{}')) l where l ~ '^ad_id\.[0-9]+$') s)
where c.meta_ad_id is not null or exists (select 1 from unnest(coalesce(c.page_labels, '{}')) l where l ~ '^ad_id\.[0-9]+$');

-- New lead columns.
alter table public.crm_leads
  add column if not exists pasted_ad_name text,
  add column if not exists pasted_ad_id text,
  add column if not exists chat_ad_id text,
  add column if not exists ad_check_status text check (ad_check_status in ('match', 'mismatch', 'pasted_only', 'not_pasted', 'name_not_found')),
  add column if not exists household_check text check (household_check in ('same_patient', 'family_member')),
  add column if not exists is_repeat_contact boolean not null default false,
  add column if not exists repeat_of_lead_id bigint;
comment on column public.crm_leads.pasted_ad_name is 'Ad name the agent copied from Zernio when adding the lead; checked against the lead''s ad.';
comment on column public.crm_leads.is_repeat_contact is 'Same person had a lead in the 30 days before; the first lead keeps the ad credit and this one sends no Lead event to Meta.';

-- Ad name -> ad id, when exactly one ad has that name.
create or replace function public.resolve_meta_ad_name(p_name text)
returns text
language sql stable
set search_path = public, pg_temp
as $$
  select case when count(distinct o.ad_id) = 1 then min(o.ad_id) end
  from public.meta_ad_options o
  where nullif(trim(p_name), '') is not null
    and lower(regexp_replace(trim(o.ad_name), '\s+', ' ', 'g')) = lower(regexp_replace(trim(p_name), '\s+', ' ', 'g'))
$$;

-- 3 + pasted name, before the lead is saved.
create or replace function public.trg_crm_lead_intake_checks()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_first bigint;
begin
  -- Repeat contact: an earlier lead on this phone in the 30 days before, unless the agent said
  -- this caller is a different family member.
  if new.phone_normalized ~ '^\+8801[3-9][0-9]{8}$' and new.household_check is distinct from 'family_member' then
    select l.id into v_first from public.crm_leads l
    where l.phone_normalized = new.phone_normalized
      and l.created_at >= coalesce(new.created_at, now()) - interval '30 days'
      and l.created_at < coalesce(new.created_at, now())
      and coalesce(l.household_check, '') <> 'family_member'
    order by l.created_at, l.id limit 1;
    if v_first is not null then
      new.is_repeat_contact := true;
      new.repeat_of_lead_id := (select coalesce(l.repeat_of_lead_id, l.id) from public.crm_leads l where l.id = v_first);
    end if;
  end if;
  -- The pasted ad name, if it names exactly one ad, fills an empty ad.
  if nullif(trim(new.pasted_ad_name), '') is not null then
    new.pasted_ad_id := public.resolve_meta_ad_name(new.pasted_ad_name);
    if nullif(trim(new.meta_ad_id), '') is null and new.pasted_ad_id is not null then
      new.meta_ad_id := new.pasted_ad_id;
      new.meta_ad_id_source := 'pasted_ad_name';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists trg_crm_lead_intake_checks on public.crm_leads;
create trigger trg_crm_lead_intake_checks before insert on public.crm_leads
  for each row execute function public.trg_crm_lead_intake_checks();

-- After the lead is linked to its chat (trg_link_zernio_on_lead runs first, by name order),
-- record the chat's ad and compare it with the pasted name. A disagreement goes to Data review.
create or replace function public.trg_zz_crm_lead_ad_check()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  l public.crm_leads;
  v_chat_ad text;
  v_status text;
  v_name text;
begin
  select * into l from public.crm_leads where id = new.id;
  select c.meta_ad_id into v_chat_ad from public.zernio_conversations c where c.zernio_conversation_id = l.zernio_conversation_id;
  v_status := case
    when nullif(trim(l.pasted_ad_name), '') is null then 'not_pasted'
    when l.pasted_ad_id is null then 'name_not_found'
    when v_chat_ad is null and (l.meta_ad_id is null or l.meta_ad_id_source = 'pasted_ad_name') then 'pasted_only'
    when l.pasted_ad_id = coalesce(v_chat_ad, l.meta_ad_id) then 'match'
    else 'mismatch' end;
  update public.crm_leads set chat_ad_id = v_chat_ad, ad_check_status = v_status where id = new.id;
  if v_status in ('mismatch', 'name_not_found') then
    select o.ad_name into v_name from public.meta_ad_options o where o.ad_id = coalesce(v_chat_ad, l.meta_ad_id) limit 1;
    insert into public.crm_reconciliation_review (run_label, kind, lead_id, patient_id, proposed, evidence, confidence)
    values ('lead-intake-check', 'lead_ad_match', new.id, l.patient_id,
      jsonb_build_object('candidates',
          case when coalesce(v_chat_ad, l.meta_ad_id) is null then '[]'::jsonb
               else jsonb_build_array(jsonb_build_object('ad_id', coalesce(v_chat_ad, l.meta_ad_id), 'ad_name', v_name,
                      'source', case when v_chat_ad is not null then 'zernio_chat' else 'lead_form' end)) end
          || case when l.pasted_ad_id is null then '[]'::jsonb
               else jsonb_build_array(jsonb_build_object('ad_id', l.pasted_ad_id, 'ad_name', l.pasted_ad_name, 'source', 'pasted_ad_name')) end,
        'pasted_ad_name', l.pasted_ad_name, 'current_meta_ad_id', l.meta_ad_id),
      case when v_status = 'mismatch' then 'The ad name pasted from Zernio is a different ad from the one on the lead.'
           else 'The ad name pasted from Zernio matches no ad in the ad list.' end,
      'conflict');
  end if;
  return null;
end $$;
drop trigger if exists trg_zz_crm_lead_ad_check on public.crm_leads;
create trigger trg_zz_crm_lead_ad_check after insert on public.crm_leads
  for each row execute function public.trg_zz_crm_lead_ad_check();

-- 4. Lead intake: same patient or family member. A family member gets their own patient record;
--    the same patient picked in the lookup is used as is. Pasted ad name and the answer are saved.
CREATE OR REPLACE FUNCTION public.save_lead_intake(payload jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  norm text; pid integer; lid bigint; aid bigint; fid bigint;
  outcome text := payload->>'intake_outcome';
  agent text := coalesce(public.current_agent_label(), payload->>'agent_name', 'agent');
  due timestamptz; lead_status_val text;
  call_dir text := lower(coalesce(nullif(payload->>'call_direction',''),'Incoming'));
  v_lock_key bigint;
  v_household text := nullif(payload->>'household_check', '');
  v_picked integer := nullif(payload->>'patient_id', '')::integer;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'active staff authentication required' USING ERRCODE = '42501';
  END IF;
  IF v_household IS NOT NULL AND v_household NOT IN ('same_patient', 'family_member') THEN
    RAISE EXCEPTION 'household_check must be same_patient or family_member';
  END IF;
  norm := public.normalize_bd_phone(payload->>'phone');
  v_lock_key := ('x' || substr(md5(norm), 1, 15))::bit(60)::bigint;
  PERFORM pg_advisory_xact_lock(v_lock_key);

  IF v_household = 'family_member' THEN
    pid := NULL;  -- a different person on a shared phone: never file under the existing patient
  ELSIF v_picked IS NOT NULL AND EXISTS (SELECT 1 FROM public.patients WHERE id = v_picked) THEN
    pid := v_picked;
  ELSE
    SELECT id INTO pid FROM public.patients WHERE phone_e164=norm LIMIT 1;
  END IF;
  IF pid IS NULL THEN
    INSERT INTO public.patients(hn,full_name,phone,gender,area,patient_type,source_system,updated_by)
    VALUES (public.normalize_hospital_identifier('APP-'||to_char(now(),'YYMMDDHH24MISS')||'-'||floor(random()*1000000)::text),payload->>'patient_name',payload->>'phone',payload->>'gender',payload->>'location',payload->>'new_old_status','app',agent)
    RETURNING id INTO pid;
  ELSIF v_household = 'same_patient' THEN
    -- The agent confirmed it is the same person: keep the record's name, fill only a missing area.
    UPDATE public.patients SET area=coalesce(area, payload->>'location'),updated_by=agent,updated_at=now() WHERE id=pid;
  ELSE
    UPDATE public.patients SET full_name=coalesce(payload->>'patient_name',full_name),area=coalesce(payload->>'location',area),updated_by=agent,updated_at=now() WHERE id=pid;
  END IF;

  lead_status_val := CASE outcome
    WHEN 'appointment_booked' THEN 'appointment_booked'
    WHEN 'no_appointment_yet' THEN 'no_appointment_follow_up'
    WHEN 'call_later' THEN 'callback_scheduled'
    WHEN 'not_reached' THEN 'no_appointment_follow_up'
    WHEN 'busy' THEN 'no_appointment_follow_up'
    WHEN 'switched_off' THEN 'no_appointment_follow_up'
    WHEN 'wrong_number' THEN 'suppressed'
    WHEN 'not_interested' THEN 'suppressed'
    ELSE 'no_appointment_follow_up'
  END;

  SELECT id INTO lid
  FROM public.crm_leads
  WHERE patient_id = pid
    AND agent_name = agent
    AND lead_status = lead_status_val
    AND created_at > now() - interval '60 seconds'
  ORDER BY id
  LIMIT 1;

  IF lid IS NOT NULL THEN
    SELECT id INTO aid FROM public.crm_appointments WHERE lead_id = lid LIMIT 1;
    SELECT id INTO fid FROM public.crm_follow_ups WHERE patient_id = pid ORDER BY created_at DESC LIMIT 1;
    RETURN jsonb_build_object('patient_id',pid,'lead_id',lid,'appointment_id',aid,'follow_up_id',fid,'lead_status',lead_status_val);
  END IF;

  INSERT INTO public.crm_leads(patient_id,lead_name,phone,phone_normalized,source,campaign_name,referral_name,patient_type,main_problem,lead_bucket,urgency,diabetes_status,lead_status,priority,meta_ad_id,agent_name,notes,source_system,call_direction,no_appointment_reasons,pasted_ad_name,household_check)
  VALUES (pid,payload->>'patient_name',payload->>'phone',norm,payload->>'source_channel',
    coalesce(nullif(payload->>'campaign_bucket',''), payload->>'lead_bucket'),
    payload->>'referral_name',payload->>'new_old_status',payload->>'main_concern',payload->>'lead_bucket',payload->>'urgency',payload->>'diabetes_status',lead_status_val,coalesce(payload->>'follow_up_priority','P3'),nullif(payload->>'meta_ad_id',''),agent,payload->>'notes','app',payload->>'call_direction',CASE WHEN outcome='no_appointment_yet' THEN ARRAY(SELECT jsonb_array_elements_text(coalesce(payload->'no_appointment_reasons','[]'::jsonb))) ELSE '{}'::text[] END,
    nullif(trim(payload->>'pasted_ad_name'),''),v_household)
  RETURNING id INTO lid;

  IF outcome='appointment_booked' THEN
    INSERT INTO public.crm_appointments(patient_id,lead_id,appointment_date,appointment_time,doctor_service,appointment_type,appointment_status,confirmation_status,notes,created_by,source_system,screening_package_price,screening_package_type)
    VALUES(pid,lid,(payload->>'appointment_date')::date,payload->>'appointment_time',payload->>'doctor',payload->>'service_type','Booked','Not Confirmed',payload->>'internal_note',agent,'app',nullif(payload->>'screening_package_price',''),nullif(payload->>'screening_package_type',''))
    RETURNING id INTO aid;
    INSERT INTO public.appointment_events(appointment_id,patient_id,event_type,new_value,agent_name,notes) VALUES(aid,pid,'created','Booked',agent,payload->>'internal_note');
  ELSIF outcome IN ('no_appointment_yet','call_later','not_reached','busy','switched_off') THEN
    due := NULLIF(payload->>'follow_up_due_at','')::timestamptz;
    INSERT INTO public.crm_follow_ups(patient_id,lead_id,follow_up_number,call_date,next_follow_up_date,due_at,outcome,notes,agent_name,source_system)
    VALUES(pid,lid,1+coalesce((SELECT count(*) FROM public.crm_follow_ups WHERE patient_id=pid),0),current_date,due::date,due,outcome,coalesce(payload->>'internal_note',payload->>'notes'),agent,'app')
    RETURNING id INTO fid;
  END IF;

  INSERT INTO public.crm_call_interactions(patient_id,lead_id,appointment_id,follow_up_id,phone_normalized,call_direction,channel,call_status,call_outcome,agent_name,next_action,source_system)
  VALUES(pid,lid,aid,fid,norm,CASE WHEN call_dir='outgoing' THEN 'outbound' ELSE 'inbound' END,'phone','completed',outcome,agent,lead_status_val,'app');

  INSERT INTO public.sync_audit_log(source_system,table_name,operation,internal_id,status,payload)
  VALUES('app','crm_leads','insert',lid::text,'ok',payload||jsonb_build_object('_authenticated_agent',agent));

  RETURN jsonb_build_object('patient_id',pid,'lead_id',lid,'appointment_id',aid,'follow_up_id',fid,'lead_status',lead_status_val,
    'is_repeat_contact',(SELECT is_repeat_contact FROM public.crm_leads WHERE id=lid),
    'ad_check_status',(SELECT ad_check_status FROM public.crm_leads WHERE id=lid));
END;
$function$;


-- 3. The daily queue builder sends no Lead event for a repeat contact (the first lead already did).
create or replace function public.build_call_center_meta_events(p_days integer default 7)
returns table(lead_events integer, schedule_events integer, purchase_events integer)
language plpgsql
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_since timestamptz := now() - make_interval(days => greatest(1, least(p_days, 30)));
  v_purchase_since date := (now() - interval '60 days')::date;
  v_lead int := 0;
  v_sched int := 0;
  v_purch int := 0;
begin
  insert into public.meta_offline_conversion_queue (
    lead_id, source_lead_id, patient_id, source_path, meta_route, destination_route,
    event_name, event_time, event_id, action_source, normalized_phone, country, status)
  select l.id, l.id::int, l.patient_id, 'call_center', 'route_a', 'crm',
         'Lead', l.created_at, 'lead-' || l.id,
         case when l.source ilike any (array['%hotline%','%phone%','%call%']) then 'phone_call' else 'crm' end,
         l.phone_normalized, 'bd', 'pending'
  from public.crm_leads l
  where l.created_at >= v_since
    and not l.is_repeat_contact
    and coalesce(l.source_system, '') <> 'website'
    and coalesce(l.lead_status, '') <> 'suppressed'
    and not public.is_test_crm_lead(l.lead_name, l.notes)
    and l.phone_normalized ~ '^\+8801[3-9][0-9]{8}$'
    and not exists (select 1 from public.meta_conversion_excluded_phones x where x.phone_e164 = l.phone_normalized)
  on conflict (event_id) do nothing;
  get diagnostics v_lead = row_count;

  insert into public.meta_offline_conversion_queue (
    lead_id, source_lead_id, patient_id, appointment_id, source_path, meta_route, destination_route,
    event_name, event_time, event_id, action_source, normalized_phone, country, status)
  select f.lead_id, f.lead_id::int, l.patient_id, f.id, 'call_center', 'route_a', 'crm',
         'Schedule', f.created_at, 'schedule-' || f.lead_id,
         case when l.source ilike any (array['%hotline%','%phone%','%call%']) then 'phone_call' else 'crm' end,
         l.phone_normalized, 'bd', 'pending'
  from (
    select distinct on (a.lead_id) a.id, a.lead_id, a.created_at
    from public.crm_appointments a
    where a.lead_id is not null
    order by a.lead_id, a.created_at, a.id
  ) f
  join public.crm_leads l on l.id = f.lead_id
  where f.created_at >= v_since
    and coalesce(l.lead_status, '') <> 'suppressed'
    and not public.is_test_crm_lead(l.lead_name, l.notes)
    and l.phone_normalized ~ '^\+8801[3-9][0-9]{8}$'
    and not exists (select 1 from public.meta_conversion_excluded_phones x where x.phone_e164 = l.phone_normalized)
  on conflict (event_id) do nothing;
  get diagnostics v_sched = row_count;

  insert into public.meta_offline_conversion_queue (
    lead_id, source_lead_id, patient_id, invoice_id, source_path, meta_route, destination_route,
    event_name, event_time, event_id, action_source, normalized_phone, country, value, currency, status)
  select p.lead_id, p.lead_id::int, p.patient_id, p.invoice_id, 'call_center', 'route_a', 'crm',
         'Purchase',
         least(now(), (p.invoice_date + time '12:00') at time zone 'Asia/Dhaka'),
         'visit-' || p.invoice_id, 'offline', p.phone_normalized, 'bd', p.net_bill, 'BDT', 'pending'
  from (
    select distinct on (l.id)
           l.id as lead_id, l.patient_id, l.phone_normalized,
           i.id as invoice_id, i.invoice_date, i.net_bill
    from public.crm_leads l
    join (
      select cl.id as lead_id, cl.first_invoice_id as invoice_id
      from public.crm_leads cl where cl.first_invoice_id is not null
      union
      select a.lead_id, a.matched_invoice_id
      from public.crm_appointments a
      where a.lead_id is not null and a.matched_invoice_id is not null
    ) c on c.lead_id = l.id
    join public.invoices i on i.id = c.invoice_id
    where coalesce(l.lead_status, '') <> 'suppressed'
      and not public.is_test_crm_lead(l.lead_name, l.notes)
      and l.phone_normalized ~ '^\+8801[3-9][0-9]{8}$'
      and not exists (select 1 from public.meta_conversion_excluded_phones x where x.phone_e164 = l.phone_normalized)
      and i.invoice_date between l.created_at::date and l.created_at::date + 90
      and i.payment_status in ('paid', 'partial')
      and coalesce(i.net_bill, 0) > 0
    order by l.id, i.invoice_date, i.id
  ) p
  where p.invoice_date >= v_purchase_since
  on conflict (event_id) do nothing;
  get diagnostics v_purch = row_count;

  return query select v_lead, v_sched, v_purch;
end;
$function$;
