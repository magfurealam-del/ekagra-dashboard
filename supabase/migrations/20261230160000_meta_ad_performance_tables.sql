-- Ad performance straight from Meta, kept apart from the CRM.
-- meta_ad_entities: one row per campaign, ad set and ad, with its settings.
-- meta_ad_daily_insights: one row per ad per day, with Meta's own numbers.
-- Filled from the Meta Ads connector (source 'meta_mcp') or Zernio's ad feed
-- (source 'zernio'); refreshed every morning at 5 AM Dhaka.
create table if not exists public.meta_ad_entities (
  entity_id text primary key,
  level text not null check (level in ('campaign', 'adset', 'ad')),
  ad_account_id text not null,
  name text,
  campaign_id text,
  adset_id text,
  status text,
  effective_status text,
  objective text,
  optimization_goal text,
  daily_budget numeric,
  lifetime_budget numeric,
  created_time timestamptz,
  updated_time timestamptz,
  raw jsonb,
  source text not null default 'meta_mcp',
  fetched_at timestamptz not null default now()
);
create index if not exists meta_ad_entities_account_level_idx on public.meta_ad_entities (ad_account_id, level);

create table if not exists public.meta_ad_daily_insights (
  ad_id text not null,
  metric_date date not null,
  ad_account_id text not null,
  campaign_id text,
  campaign_name text,
  adset_id text,
  adset_name text,
  ad_name text,
  effective_status text,
  currency text,
  spend numeric,
  impressions bigint,
  reach bigint,
  frequency numeric,
  clicks bigint,
  link_clicks bigint,
  ctr numeric,
  cpm numeric,
  cpc numeric,
  results numeric,
  result_type text,
  cost_per_result numeric,
  messaging_conversations_started numeric,
  messaging_first_replies numeric,
  leads numeric,
  post_engagement numeric,
  thruplays numeric,
  raw jsonb,
  source text not null default 'meta_mcp',
  fetched_at timestamptz not null default now(),
  primary key (ad_id, metric_date)
);
create index if not exists meta_ad_daily_insights_date_idx on public.meta_ad_daily_insights (metric_date desc);
create index if not exists meta_ad_daily_insights_campaign_idx on public.meta_ad_daily_insights (campaign_id, metric_date);

alter table public.meta_ad_entities enable row level security;
alter table public.meta_ad_daily_insights enable row level security;
grant select, insert, update, delete on public.meta_ad_entities, public.meta_ad_daily_insights to service_role;
grant select on public.meta_ad_entities, public.meta_ad_daily_insights to authenticated;

create policy "staff can read meta ad entities" on public.meta_ad_entities
  for select to authenticated using (exists (
    select 1 from public.user_profiles
    where user_profiles.id = (select auth.uid())
      and user_profiles.role = any (array['admin', 'call_center_agent'])
      and user_profiles.is_active = true));
create policy "staff can read meta ad daily insights" on public.meta_ad_daily_insights
  for select to authenticated using (exists (
    select 1 from public.user_profiles
    where user_profiles.id = (select auth.uid())
      and user_profiles.role = any (array['admin', 'call_center_agent'])
      and user_profiles.is_active = true));

-- Daily totals per campaign, for a quick read without the CRM.
create or replace view public.vw_meta_campaign_daily
with (security_invoker = true) as
select metric_date, ad_account_id, campaign_id, max(campaign_name) as campaign_name,
       sum(spend) as spend, sum(impressions) as impressions, sum(clicks) as clicks,
       sum(link_clicks) as link_clicks, sum(results) as results,
       sum(messaging_conversations_started) as messaging_conversations_started,
       case when sum(results) > 0 then round(sum(spend) / sum(results), 4) end as cost_per_result,
       case when sum(impressions) > 0 then round(sum(spend) * 1000 / sum(impressions), 4) end as cpm
from public.meta_ad_daily_insights
group by metric_date, ad_account_id, campaign_id;
grant select on public.vw_meta_campaign_daily to authenticated, service_role;
