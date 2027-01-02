-- Fills the 90 days of ad history now instead of over many mornings: runs the
-- Zernio ad sync every 11 minutes until the history is in, then removes itself.
-- The normal once-a-day run at 4:30 AM Dhaka stays as it is.
create or replace function public.zernio_ads_history_catchup()
returns text
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare v_next int;
begin
  select coalesce(nullif(next_cursor, '')::int, 3) into v_next
  from public.zernio_sync_state where sync_kind = 'ads_backfill' and scope_id = 'all';
  if coalesce(v_next, 3) >= 90 then
    perform cron.unschedule('zernio-ads-history-catchup');
    return 'done';
  end if;
  perform public.kick_zernio_sync('zernio-insights-sync');
  return 'running';
end;
$$;
revoke all on function public.zernio_ads_history_catchup() from public, anon, authenticated;

select cron.schedule('zernio-ads-history-catchup', '*/11 * * * *', $$select public.zernio_ads_history_catchup()$$);
