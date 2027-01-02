-- Call center outcomes to Meta through Zernio.
-- Builds Lead, Schedule and Purchase events from the CRM into
-- meta_offline_conversion_queue, and stores Zernio webhook events.
-- Nothing here sends data: the meta-conversions-send Edge Function does that.
-- Privacy: only phone, lead id, event time and (for Purchase) the bill amount
-- are queued. No problem, diagnosis, doctor, service or department fields.

alter table public.meta_offline_conversion_queue
  add column if not exists lead_id bigint,
  add column if not exists appointment_id bigint,
  add column if not exists invoice_id bigint,
  add column if not exists destination_route text not null default 'crm',
  add column if not exists messaging jsonb,
  add column if not exists test_sent_at timestamptz,
  add column if not exists zernio_status text,
  add column if not exists zernio_response jsonb,
  add column if not exists delivered_at timestamptz;

alter table public.meta_offline_conversion_queue
  drop constraint if exists meta_offline_conversion_queue_source_path_check,
  add constraint meta_offline_conversion_queue_source_path_check
    check (source_path = any (array['screening','wound','call_center'])),
  drop constraint if exists meta_offline_conversion_queue_destination_route_check,
  add constraint meta_offline_conversion_queue_destination_route_check
    check (destination_route = any (array['crm','messenger','whatsapp']));

create index if not exists idx_meta_queue_lead_id
  on public.meta_offline_conversion_queue (lead_id);

comment on column public.meta_offline_conversion_queue.destination_route is
  'Which route the event goes to Meta by: crm (hashed phone, website dataset), messenger (Page dataset, chat id), whatsapp (WABA dataset, click id). One route per lead.';

-- Builder: idempotent, safe to run any number of times.
create or replace function public.build_call_center_meta_events(p_days integer default 7)
returns table(lead_events integer, schedule_events integer, purchase_events integer)
language plpgsql
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_since timestamptz := now() - make_interval(days => greatest(1, least(p_days, 30)));
  -- Invoices can reach the database days late; Meta takes in-person (offline)
  -- events up to about 60 days old, so Purchase looks back further.
  v_purchase_since date := (now() - interval '60 days')::date;
  v_lead int := 0;
  v_sched int := 0;
  v_purch int := 0;
begin
  -- Lead: a real contact logged by the call center, with a valid BD mobile.
  insert into public.meta_offline_conversion_queue (
    lead_id, source_lead_id, patient_id, source_path, meta_route, destination_route,
    event_name, event_time, event_id, action_source, normalized_phone, country, status)
  select l.id, l.id::int, l.patient_id, 'call_center', 'route_a', 'crm',
         'Lead', l.created_at, 'lead-' || l.id,
         case when l.source ilike any (array['%hotline%','%phone%','%call%']) then 'phone_call' else 'crm' end,
         l.phone_normalized, 'bd', 'pending'
  from public.crm_leads l
  where l.created_at >= v_since
    and l.source_system = 'app'
    and coalesce(l.lead_status, '') <> 'suppressed'
    and l.phone_normalized ~ '^\+8801[3-9][0-9]{8}$'
  on conflict (event_id) do nothing;
  get diagnostics v_lead = row_count;

  -- Schedule: the first appointment booked for each lead.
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
    and l.source_system = 'app'
    and coalesce(l.lead_status, '') <> 'suppressed'
    and l.phone_normalized ~ '^\+8801[3-9][0-9]{8}$'
  on conflict (event_id) do nothing;
  get diagnostics v_sched = row_count;

  -- Purchase: the first paid invoice linked to the lead, within 90 days of the lead.
  insert into public.meta_offline_conversion_queue (
    lead_id, source_lead_id, patient_id, invoice_id, source_path, meta_route, destination_route,
    event_name, event_time, event_id, action_source, normalized_phone, country, value, currency, status)
  select p.lead_id, p.lead_id::int, p.patient_id, p.invoice_id, 'call_center', 'route_a', 'crm',
         'Purchase',
         least(now(), (p.invoice_date + time '12:00') at time zone 'Asia/Dhaka'),
         'visit-' || p.invoice_id, 'offline', p.phone_normalized, 'bd', p.net_bill, 'BDT', 'pending'
  from (
    select distinct on (l.id)
           l.id as lead_id, l.created_at as lead_created_at, l.patient_id, l.phone_normalized,
           i.id as invoice_id, i.invoice_date, i.net_bill, i.payment_status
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
    where l.source_system = 'app'
      and coalesce(l.lead_status, '') <> 'suppressed'
      and l.phone_normalized ~ '^\+8801[3-9][0-9]{8}$'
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

revoke all on function public.build_call_center_meta_events(integer) from public, anon, authenticated;

-- Raw Zernio webhook events (signed, verified by the zernio-webhook Edge Function).
create table if not exists public.zernio_webhook_events (
  webhook_event_id text primary key,
  event_type text not null,
  zernio_account_id text,
  received_at timestamptz not null default now(),
  payload jsonb not null,
  processed_at timestamptz,
  process_error text
);
alter table public.zernio_webhook_events enable row level security;
create index if not exists idx_zernio_webhook_events_type on public.zernio_webhook_events (event_type, received_at desc);
comment on table public.zernio_webhook_events is
  'Raw signed webhook events from Zernio (messages, conversations, conversion delivery). Service role only.';

-- Daily build at 05:30 Dhaka (23:30 UTC). Builds the queue only; sends nothing.
select cron.schedule('build-call-center-meta-events', '30 23 * * *',
  $$select public.build_call_center_meta_events(7);$$);
