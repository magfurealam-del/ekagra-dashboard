-- Zernio's ad and contact sync now runs once a day, at 4:30 AM Dhaka.
select cron.alter_job((select jobid from cron.job where jobname = 'zernio-insights-sync'), schedule := '30 22 * * *');

-- Chat depth and the creative each ad uses, on the daily Meta numbers.
alter table public.meta_ad_daily_insights
  add column if not exists creative_id text,
  add column if not exists messaging_depth_2 numeric,
  add column if not exists messaging_depth_3 numeric,
  add column if not exists messaging_depth_5 numeric,
  add column if not exists messaging_blocks numeric;

-- What each ad shows: image or video, headline and text.
create table if not exists public.meta_ad_creatives (
  creative_id text primary key,
  ad_account_id text,
  name text,
  title text,
  body text,
  description text,
  link_url text,
  call_to_action_type text,
  object_type text,
  image_url text,
  thumbnail_url text,
  video_id text,
  page_id text,
  raw jsonb,
  source text not null default 'meta_mcp',
  fetched_at timestamptz not null default now()
);

-- Weekly results by age and gender, and by placement, per ad.
create table if not exists public.meta_ad_audience_weekly (
  ad_id text not null,
  week_start date not null,
  breakdown text not null check (breakdown in ('age_gender', 'placement')),
  segment text not null,
  ad_account_id text not null,
  campaign_id text,
  campaign_name text,
  ad_name text,
  spend numeric,
  impressions bigint,
  reach bigint,
  clicks bigint,
  results numeric,
  messaging_conversations_started numeric,
  raw jsonb,
  source text not null default 'meta_mcp',
  fetched_at timestamptz not null default now(),
  primary key (ad_id, week_start, breakdown, segment)
);
create index if not exists meta_ad_audience_weekly_week_idx on public.meta_ad_audience_weekly (week_start desc, breakdown);

alter table public.meta_ad_creatives enable row level security;
alter table public.meta_ad_audience_weekly enable row level security;
grant select, insert, update, delete on public.meta_ad_creatives, public.meta_ad_audience_weekly to service_role;
grant select on public.meta_ad_creatives, public.meta_ad_audience_weekly to authenticated;
create policy "staff can read meta ad creatives" on public.meta_ad_creatives
  for select to authenticated using (exists (
    select 1 from public.user_profiles
    where user_profiles.id = (select auth.uid())
      and user_profiles.role = any (array['admin', 'call_center_agent'])
      and user_profiles.is_active = true));
create policy "staff can read meta ad audience weekly" on public.meta_ad_audience_weekly
  for select to authenticated using (exists (
    select 1 from public.user_profiles
    where user_profiles.id = (select auth.uid())
      and user_profiles.role = any (array['admin', 'call_center_agent'])
      and user_profiles.is_active = true));
