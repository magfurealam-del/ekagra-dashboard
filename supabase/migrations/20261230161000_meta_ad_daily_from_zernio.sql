-- Fills the Meta ad table from Zernio's copy of Meta's numbers (history, and
-- the Vascular Care account the Meta connector can't read yet). A row loaded
-- by the daily Meta read (source 'meta_mcp') is never overwritten.
create or replace function public.refresh_meta_ad_daily_from_zernio()
returns integer
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare v_rows integer;
begin
  insert into public.meta_ad_daily_insights as t (
    ad_id, metric_date, ad_account_id, campaign_id, campaign_name, adset_id, adset_name, ad_name,
    effective_status, currency, spend, impressions, reach, frequency, clicks, link_clicks, ctr, cpm, cpc,
    results, result_type, cost_per_result, messaging_conversations_started, raw, source, fetched_at)
  select a.platform_ad_id, m.metric_date, replace(coalesce(a.platform_ad_account_id, acc.platform_ad_account_id), 'act_', ''),
         a.platform_campaign_id, a.campaign_name, a.platform_adset_id, a.adset_name, a.ad_name,
         upper(a.ad_status), coalesce(m.currency, a.currency), m.spend, m.impressions, m.reach,
         round(m.impressions::numeric / nullif(m.reach, 0), 4), m.clicks, m.link_clicks,
         round(m.clicks * 100.0 / nullif(m.impressions, 0), 4), round(m.spend * 1000 / nullif(m.impressions, 0), 4),
         round(m.spend / nullif(m.clicks, 0), 4),
         coalesce(m.messaging_conversations_started, m.conversions), 'messaging_conversation_started_7d',
         round(m.spend / nullif(coalesce(m.messaging_conversations_started, m.conversions), 0), 4),
         m.messaging_conversations_started, m.raw_metrics, 'zernio', now()
  from public.zernio_ad_metrics_daily m
  join public.zernio_ads a on a.zernio_ad_id = m.zernio_ad_id
  left join public.zernio_ad_accounts acc on acc.zernio_ad_account_id = a.zernio_ad_account_id
  where a.platform_ad_id is not null and coalesce(m.spend, 0) > 0
  on conflict (ad_id, metric_date) do update set
    spend = excluded.spend, impressions = excluded.impressions, reach = excluded.reach, frequency = excluded.frequency,
    clicks = excluded.clicks, link_clicks = excluded.link_clicks, ctr = excluded.ctr, cpm = excluded.cpm, cpc = excluded.cpc,
    results = excluded.results, cost_per_result = excluded.cost_per_result,
    messaging_conversations_started = excluded.messaging_conversations_started, raw = excluded.raw, fetched_at = now()
  where t.source = 'zernio';
  get diagnostics v_rows = row_count;
  return v_rows;
end;
$$;
revoke all on function public.refresh_meta_ad_daily_from_zernio() from public, anon, authenticated;
grant execute on function public.refresh_meta_ad_daily_from_zernio() to service_role;
