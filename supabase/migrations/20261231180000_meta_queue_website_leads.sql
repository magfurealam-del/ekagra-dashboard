-- Dec 31, Magfur said "Add them": website form leads (Book Appointment form on ekagrahospital.com)
-- now go into the daily Meta queue as Lead events. The site's pixel only reports page views,
-- so these fill-outs never reached Meta before. Their bookings and paid visits already follow
-- the same path as other leads.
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
