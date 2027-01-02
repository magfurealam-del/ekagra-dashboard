-- Messenger conversions go to the Facebook Page's own Meta dataset (on Magfur's "Use the daily send key", Jan 2).
create table if not exists public.meta_messenger_dataset (
  page_account_id text primary key,
  destination_id text,
  created_at timestamptz not null default now(),
  last_result jsonb
);
revoke all on public.meta_messenger_dataset from anon, authenticated;
grant select, insert, update, delete on public.meta_messenger_dataset to service_role;
alter table public.meta_messenger_dataset enable row level security;

alter table public.meta_conversion_send_requests drop constraint if exists meta_conversion_send_requests_mode_check;
alter table public.meta_conversion_send_requests add constraint meta_conversion_send_requests_mode_check
  check (mode in ('test','live','audience','messenger_test'));

-- Recent call center events of leads linked to a Facebook Messenger chat, with the chat's Page id and PSID.
create or replace function public.meta_messenger_event_rows(p_days int default 7, p_limit int default 50)
returns table (event_name text, event_id text, event_time timestamptz, normalized_phone text, lead_id bigint,
               first_name text, last_name text, gender text, city text, value numeric, currency text,
               page_id text, psid text)
language sql stable security definer set search_path = public, pg_temp as $$
  select q.event_name, q.event_id, q.event_time, q.normalized_phone, q.lead_id,
         q.first_name, q.last_name, q.gender, q.city, q.value, q.currency,
         c.page_id, c.participant_id
  from public.meta_offline_conversion_queue q
  join public.crm_leads l on l.id = q.lead_id
  join public.zernio_conversations c on c.zernio_conversation_id = l.zernio_conversation_id
  where c.platform ilike '%facebook%' and c.page_id is not null and c.participant_id is not null
    and q.source_path = 'call_center' and not q.excluded
    and q.event_time >= now() - make_interval(days => greatest(1, least(p_days, 58)))
  order by q.event_time desc
  limit greatest(1, least(p_limit, 500));
$$;
revoke all on function public.meta_messenger_event_rows(int, int) from public, anon, authenticated;
grant execute on function public.meta_messenger_event_rows(int, int) to service_role;
