-- 1. The backend (service role) can write the tables the Zernio functions fill.
--    New tables in this project get read-only grants by default, so contacts,
--    chat labels, webhook events and the conversion queue could not be written.
grant insert, update, delete on table
  public.zernio_contacts,
  public.zernio_conversation_labels,
  public.zernio_webhook_events,
  public.clinic_own_phone_numbers,
  public.meta_offline_conversion_queue
to service_role;

-- 2. Numbers that never go to Meta: staff, test and the clinic's own lines.
create table if not exists public.meta_conversion_excluded_phones (
  phone_e164 text primary key check (phone_e164 ~ '^\+[0-9]{8,15}$'),
  reason text not null check (reason in ('staff', 'test', 'clinic', 'shared_number')),
  note text,
  added_at timestamptz not null default now(),
  added_by uuid
);
alter table public.meta_conversion_excluded_phones enable row level security;
grant select, insert, update, delete on public.meta_conversion_excluded_phones to service_role;
grant select, insert, update, delete on public.meta_conversion_excluded_phones to authenticated;

create policy "staff can read excluded phones" on public.meta_conversion_excluded_phones
  for select to authenticated using (exists (
    select 1 from public.user_profiles
    where user_profiles.id = (select auth.uid())
      and user_profiles.role = any (array['admin', 'call_center_agent'])
      and user_profiles.is_active = true));
create policy "admins manage excluded phones" on public.meta_conversion_excluded_phones
  for all to authenticated using (exists (
    select 1 from public.user_profiles
    where user_profiles.id = (select auth.uid())
      and user_profiles.role = 'admin' and user_profiles.is_active = true))
  with check (exists (
    select 1 from public.user_profiles
    where user_profiles.id = (select auth.uid())
      and user_profiles.role = 'admin' and user_profiles.is_active = true));

insert into public.meta_conversion_excluded_phones (phone_e164, reason, note)
select phone_e164, 'clinic', coalesce(label, 'clinic line') from public.clinic_own_phone_numbers
on conflict (phone_e164) do nothing;

-- One number logged under 4 or more different names in 180 days is likely
-- a staff or shared phone. Kept out until someone reviews it.
insert into public.meta_conversion_excluded_phones (phone_e164, reason, note)
select phone_normalized, 'shared_number', count(distinct lower(trim(lead_name))) || ' different names on this number'
from public.crm_leads
where created_at > now() - interval '180 days' and phone_normalized ~ '^\+8801[3-9][0-9]{8}$'
group by phone_normalized
having count(distinct lower(trim(lead_name))) >= 4
on conflict (phone_e164) do nothing;

-- A lead counts as test data by its name or notes.
create or replace function public.is_test_crm_lead(p_name text, p_notes text)
returns boolean language sql immutable as $$
  select coalesce(p_name, '') ~* '(^|\s)(test|testing|demo|dummy)(\s|$)'
      or coalesce(p_notes, '') ~* '\m(test lead|testing)\M'
$$;

-- 3. The daily builder now covers every lead source, and skips suppressed,
--    test, staff, clinic and shared numbers. Website form leads get no Lead event,
--    because the website's pixel already reports the form; their bookings and visits do go.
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

-- Unsent rows that the new rules leave out are marked excluded, not deleted.
update public.meta_offline_conversion_queue q
set status = 'excluded'
from public.crm_leads l
where q.status = 'pending' and q.source_path = 'call_center'
  and l.id = q.lead_id
  and (public.is_test_crm_lead(l.lead_name, l.notes)
       or exists (select 1 from public.meta_conversion_excluded_phones x where x.phone_e164 = q.normalized_phone));

-- 4. Meta tags every chat that started from a click-to-Messenger ad with a Page label
--    "ad_id.<ad id>". Zernio returns no ad details for chats from before it was
--    connected, so the label is the ad source for those; the ad's names come from
--    the synced ads.
create or replace function public.zernio_conversation_tags()
returns trigger
language plpgsql
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_label_ad text;
  v_ad record;
begin
  if new.meta_ad_id is null then
    select substring(x from '^ad_id\.([0-9]+)$') into v_label_ad
    from unnest(new.page_labels) x where x ~ '^ad_id\.[0-9]+$' limit 1;
    if v_label_ad is not null then
      new.meta_ad_id := v_label_ad;
    end if;
  end if;
  if new.meta_ad_id is not null and (new.meta_ad_name is null or new.meta_campaign_id is null) then
    select ad_name, platform_campaign_id, campaign_name, platform_adset_id, adset_name, platform_ad_account_id
    into v_ad from public.zernio_ads where platform_ad_id = new.meta_ad_id limit 1;
    if found then
      new.meta_ad_name := coalesce(new.meta_ad_name, v_ad.ad_name);
      new.meta_campaign_id := coalesce(new.meta_campaign_id, v_ad.platform_campaign_id);
      new.meta_campaign_name := coalesce(new.meta_campaign_name, v_ad.campaign_name);
      new.meta_adset_id := coalesce(new.meta_adset_id, v_ad.platform_adset_id);
      new.meta_adset_name := coalesce(new.meta_adset_name, v_ad.adset_name);
      new.meta_ad_account_id := coalesce(new.meta_ad_account_id, v_ad.platform_ad_account_id);
    end if;
  end if;
  new.entry_source := case when new.meta_ad_id is not null then 'ad' else coalesce(new.entry_source, 'organic') end;
  new.tags := array_remove(array[
    'source:' || new.entry_source,
    'platform:' || coalesce(new.platform, 'unknown'),
    case when new.meta_ad_id is not null then 'ad:' || new.meta_ad_id end,
    case when new.meta_campaign_id is not null then 'campaign:' || new.meta_campaign_id end,
    case when new.meta_adset_id is not null then 'adset:' || new.meta_adset_id end,
    case when new.crm_lead_id is not null then 'lead:linked' end
  ], null)
  || coalesce((select array_agg(distinct 'label:' || lower(x)) from unnest(new.page_labels) x where x !~* '^ad_id\.'), '{}')
  || coalesce((select array_agg(distinct 'contact_tag:' || lower(x)) from unnest(new.contact_tags) x), '{}');
  return new;
end;
$function$;

drop trigger if exists trg_zernio_conversation_tags on public.zernio_conversations;
create trigger trg_zernio_conversation_tags
  before insert or update on public.zernio_conversations
  for each row execute function public.zernio_conversation_tags();

-- When a chat learns its ad after it was linked, pass the ad to its messages and,
-- if the lead has none yet, to the lead.
create or replace function public.zernio_conversation_ad_followup()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
begin
  if new.meta_ad_id is not null and new.meta_ad_id is distinct from old.meta_ad_id then
    update public.zernio_messages set meta_ad_id = new.meta_ad_id
    where zernio_conversation_id = new.zernio_conversation_id and meta_ad_id is distinct from new.meta_ad_id;
    if new.crm_lead_id is not null then
      update public.crm_leads
      set meta_ad_id = new.meta_ad_id,
          meta_ad_id_source = 'zernio_conversation',
          meta_ad_id_resolution_status = 'zernio_phone_match',
          meta_ad_id_synced_at = now()
      where id = new.crm_lead_id and meta_ad_id is null;
    end if;
  end if;
  return null;
end;
$function$;

drop trigger if exists trg_zernio_conversation_ad_followup on public.zernio_conversations;
create trigger trg_zernio_conversation_ad_followup
  after update on public.zernio_conversations
  for each row execute function public.zernio_conversation_ad_followup();

-- Re-tag the chats already stored.
update public.zernio_conversations set page_labels = page_labels where cardinality(page_labels) > 0;
