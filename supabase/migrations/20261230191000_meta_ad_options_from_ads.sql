-- Keeps the lead form's ad list (meta_ad_options) complete: every ad Zernio or the
-- daily Meta read stores is added or renamed there, with its campaign and ad set
-- names and numbers. Ads already in the list keep their row; nothing is removed.
create or replace function public.upsert_meta_ad_option(
  p_ad_id text, p_ad_name text, p_campaign_id text, p_campaign_name text, p_adset_id text, p_adset_name text)
returns void
language sql
security definer
set search_path to 'public', 'pg_temp'
as $$
  insert into public.meta_ad_options (ad_id, ad_name, campaign_id, campaign_name, adset_id, adset_name, last_synced_at, updated_at)
  values (p_ad_id, p_ad_name, p_campaign_id, p_campaign_name, p_adset_id, p_adset_name, now(), now())
  on conflict (ad_id) do update set
    ad_name = coalesce(excluded.ad_name, meta_ad_options.ad_name),
    campaign_id = coalesce(excluded.campaign_id, meta_ad_options.campaign_id),
    campaign_name = coalesce(excluded.campaign_name, meta_ad_options.campaign_name),
    adset_id = coalesce(excluded.adset_id, meta_ad_options.adset_id),
    adset_name = coalesce(excluded.adset_name, meta_ad_options.adset_name),
    last_synced_at = now(), updated_at = now()
  where (meta_ad_options.ad_name, meta_ad_options.campaign_id, meta_ad_options.campaign_name, meta_ad_options.adset_id, meta_ad_options.adset_name)
    is distinct from (coalesce(excluded.ad_name, meta_ad_options.ad_name), coalesce(excluded.campaign_id, meta_ad_options.campaign_id),
      coalesce(excluded.campaign_name, meta_ad_options.campaign_name), coalesce(excluded.adset_id, meta_ad_options.adset_id),
      coalesce(excluded.adset_name, meta_ad_options.adset_name))
$$;
revoke all on function public.upsert_meta_ad_option(text, text, text, text, text, text) from public, anon, authenticated;

create or replace function public.zernio_ads_to_ad_options()
returns trigger language plpgsql security definer set search_path to 'public', 'pg_temp' as $$
begin
  if new.platform_ad_id is not null then
    perform public.upsert_meta_ad_option(new.platform_ad_id, new.ad_name, new.platform_campaign_id, new.campaign_name, new.platform_adset_id, new.adset_name);
  end if;
  return null;
end; $$;
drop trigger if exists trg_zernio_ads_to_ad_options on public.zernio_ads;
create trigger trg_zernio_ads_to_ad_options after insert or update on public.zernio_ads
  for each row execute function public.zernio_ads_to_ad_options();

create or replace function public.meta_ad_daily_to_ad_options()
returns trigger language plpgsql security definer set search_path to 'public', 'pg_temp' as $$
begin
  perform public.upsert_meta_ad_option(new.ad_id, new.ad_name, new.campaign_id, new.campaign_name, new.adset_id, new.adset_name);
  return null;
end; $$;
drop trigger if exists trg_meta_ad_daily_to_ad_options on public.meta_ad_daily_insights;
create trigger trg_meta_ad_daily_to_ad_options after insert or update on public.meta_ad_daily_insights
  for each row execute function public.meta_ad_daily_to_ad_options();

-- Fill the gap now.
select public.upsert_meta_ad_option(platform_ad_id, ad_name, platform_campaign_id, campaign_name, platform_adset_id, adset_name)
from public.zernio_ads where platform_ad_id is not null;
