-- Zernio contacts (tags, custom fields), Page labels on chats, inbox stats and
-- per-ad daily results, joined to CRM outcomes. Filled by zernio-insights-sync
-- and zernio-inbox-sync. Read-only copies of Zernio data.

create table if not exists public.zernio_contacts (
  zernio_contact_id text primary key,
  profile_id text,
  name text,
  platform text,
  platform_identifier text,
  tags text[] not null default '{}',
  custom_fields jsonb not null default '{}'::jsonb check (jsonb_typeof(custom_fields) = 'object'),
  is_subscribed boolean,
  is_blocked boolean,
  messages_sent_count integer,
  messages_received_count integer,
  last_message_received_at timestamptz,
  source_created_at timestamptz,
  source_updated_at timestamptz,
  synced_at timestamptz not null default now()
);
alter table public.zernio_contacts enable row level security;
create index if not exists idx_zernio_contacts_identifier on public.zernio_contacts (platform, platform_identifier);
create policy "staff can read zernio contacts" on public.zernio_contacts for select to authenticated using (exists (select 1 from public.user_profiles where user_profiles.id = (select auth.uid()) and user_profiles.role = any (array['admin','call_center_agent']) and user_profiles.is_active = true));

create table if not exists public.zernio_conversation_labels (
  zernio_conversation_id text not null references public.zernio_conversations(zernio_conversation_id) on delete cascade,
  label_id text not null,
  label_name text not null,
  synced_at timestamptz not null default now(),
  primary key (zernio_conversation_id, label_id)
);
alter table public.zernio_conversation_labels enable row level security;
create policy "staff can read zernio conversation labels" on public.zernio_conversation_labels for select to authenticated using (exists (select 1 from public.user_profiles where user_profiles.id = (select auth.uid()) and user_profiles.role = any (array['admin','call_center_agent']) and user_profiles.is_active = true));

alter table public.zernio_conversations
  add column if not exists page_labels text[] not null default '{}',
  add column if not exists contact_tags text[] not null default '{}';

alter table public.zernio_ad_metrics_daily
  add column if not exists messaging_conversations_started numeric,
  add column if not exists link_clicks numeric,
  add column if not exists cost_per_result numeric,
  add column if not exists raw_metrics jsonb;

-- Conversation tags now also carry the team's Page labels and contact tags.
-- Meta's own automatic "ad_id.<n>" labels are left out (the ad tag covers them).
create or replace function public.zernio_conversation_tags()
returns trigger
language plpgsql
set search_path to 'public', 'pg_temp'
as $function$
begin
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

-- Lead tags: where the lead came from, its ad, and the chat's labels and tags.
create or replace view public.vw_crm_lead_tags
with (security_invoker = true) as
select l.id as lead_id,
       array_remove(array[
         'source:' || coalesce(nullif(lower(l.source), ''), 'unknown'),
         case when l.meta_ad_id is not null then 'ad:' || l.meta_ad_id end,
         case when c.meta_campaign_id is not null then 'campaign:' || c.meta_campaign_id end,
         case when c.meta_adset_id is not null then 'adset:' || c.meta_adset_id end,
         case when c.zernio_conversation_id is not null then 'chat:' || c.platform end,
         case when exists (select 1 from public.crm_appointments a where a.lead_id = l.id) then 'outcome:booked' end,
         case when l.first_invoice_id is not null then 'outcome:paid' end
       ], null)
       || coalesce((select array_agg(t) from unnest(c.tags) t where t like 'label:%' or t like 'contact_tag:%'), '{}') as tags,
       l.meta_ad_id,
       c.meta_ad_name, c.meta_campaign_name, c.meta_adset_name,
       c.zernio_conversation_id
from public.crm_leads l
left join public.zernio_conversations c on c.zernio_conversation_id = l.zernio_conversation_id;

-- Per ad: Meta's numbers (last 30 days) next to what the CRM saw from it.
create or replace view public.vw_zernio_ad_outcomes
with (security_invoker = true) as
with metrics as (
  select m.zernio_ad_id,
         sum(m.spend) as spend_30d, sum(m.impressions) as impressions_30d, sum(m.clicks) as clicks_30d,
         sum(m.messaging_conversations_started) as messaging_started_30d, max(m.currency) as currency
  from public.zernio_ad_metrics_daily m
  where m.metric_date >= current_date - 30
  group by m.zernio_ad_id
), chats as (
  select c.meta_ad_id, count(*) as chats, count(c.crm_lead_id) as chats_with_lead
  from public.zernio_conversations c where c.meta_ad_id is not null group by c.meta_ad_id
), leads as (
  select l.meta_ad_id, count(*) as leads,
         count(*) filter (where exists (select 1 from public.crm_appointments a where a.lead_id = l.id)) as booked,
         count(l.first_invoice_id) as paid,
         sum(i.net_bill) as first_visit_revenue_bdt
  from public.crm_leads l
  left join public.invoices i on i.id = l.first_invoice_id
  where l.meta_ad_id is not null
  group by l.meta_ad_id
)
select a.platform_ad_id as meta_ad_id, a.ad_name, a.campaign_name, a.adset_name, a.ad_status,
       mt.currency, mt.spend_30d, mt.impressions_30d, mt.clicks_30d, mt.messaging_started_30d,
       coalesce(ch.chats, 0) as zernio_chats, coalesce(ch.chats_with_lead, 0) as zernio_chats_with_lead,
       coalesce(ld.leads, 0) as crm_leads, coalesce(ld.booked, 0) as crm_booked, coalesce(ld.paid, 0) as crm_paid,
       ld.first_visit_revenue_bdt
from public.zernio_ads a
left join metrics mt on mt.zernio_ad_id = a.zernio_ad_id
left join chats ch on ch.meta_ad_id = a.platform_ad_id
left join leads ld on ld.meta_ad_id = a.platform_ad_id;

-- The sync functions accept the project's publishable key (public, read from
-- Vault by the scheduler) for a rate-limited run; nothing secret is involved.
create or replace function public.zernio_runtime_secret(p_name text)
returns text
language sql
security definer
set search_path to 'vault', 'pg_temp'
as $$
  select decrypted_secret from vault.decrypted_secrets
  where name = p_name and p_name in ('zernio_webhook_secret', 'conversions_cron_secret', 'SUPABASE_PUBLISHABLE_KEY')
  limit 1
$$;
revoke all on function public.zernio_runtime_secret(text) from public, anon, authenticated;
grant execute on function public.zernio_runtime_secret(text) to service_role;

-- Copy each contact's tags onto its chats, so chat and lead tags carry them.
create or replace function public.refresh_zernio_contact_tags()
returns integer
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare v_count integer;
begin
  update public.zernio_conversations c
     set contact_tags = ct.tags
    from public.zernio_contacts ct
   where ct.platform_identifier = c.participant_id
     and ct.platform = c.platform
     and c.contact_tags is distinct from ct.tags;
  get diagnostics v_count = row_count;
  return v_count;
end;
$function$;
revoke all on function public.refresh_zernio_contact_tags() from public, anon, authenticated;
grant execute on function public.refresh_zernio_contact_tags() to service_role;
