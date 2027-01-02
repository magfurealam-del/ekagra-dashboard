-- 1) The 6 AM send treated ReturnVisit as a 7-day event and set 159 of them aside on Jan 1.
--    In-person visits (Purchase, ReturnVisit) are accepted by Meta up to about 60 days; use 58 to match the sender.
-- 2) Weekly refresh of the three CRM patient lists in Meta (on Magfur's "Refresh weekly", Jan 1):
--    Mondays 6:30 AM Dhaka, after the 6 AM send. Adds new people; Meta ignores ones already in a list.

create or replace function public.send_meta_conversions_daily()
returns bigint language plpgsql security definer set search_path = public, pg_temp as $function$
declare
  v_id uuid;
begin
  update public.meta_offline_conversion_queue
     set excluded = true, exclusion_reason = 'too_old_for_meta', status = 'excluded', updated_at = now()
   where status = 'pending' and not excluded
     and event_time < now() - case when event_name in ('Purchase','ReturnVisit') then interval '58 days' else interval '7 days' end;
  insert into public.meta_conversion_send_requests (mode, note) values ('live', 'daily 6 AM send') returning id into v_id;
  return net.http_post(
    url := rtrim((select decrypted_secret from vault.decrypted_secrets where name = 'SUPABASE_PROJECT_URL' limit 1), '/') || '/functions/v1/meta-conversions-send',
    headers := jsonb_build_object('Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'SUPABASE_PUBLISHABLE_KEY' limit 1), 'Content-Type', 'application/json'),
    body := jsonb_build_object('mode', 'live', 'request_id', v_id),
    timeout_milliseconds := 120000);
end $function$;

-- Put back the return visits that were set aside by mistake, if Meta still accepts them.
update public.meta_offline_conversion_queue
   set excluded = false, exclusion_reason = null, status = 'pending', updated_at = now()
 where event_name = 'ReturnVisit' and status = 'excluded' and exclusion_reason = 'too_old_for_meta'
   and event_time >= now() - interval '58 days';

create or replace function public.refresh_meta_customer_audiences()
returns bigint language plpgsql security definer set search_path = public, pg_temp as $function$
declare
  v_id uuid;
begin
  insert into public.meta_conversion_send_requests (mode, note) values ('audience', 'weekly patient list refresh') returning id into v_id;
  return net.http_post(
    url := rtrim((select decrypted_secret from vault.decrypted_secrets where name = 'SUPABASE_PROJECT_URL' limit 1), '/') || '/functions/v1/meta-audience-upload',
    headers := jsonb_build_object('Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'SUPABASE_PUBLISHABLE_KEY' limit 1), 'Content-Type', 'application/json'),
    body := jsonb_build_object('request_id', v_id),
    timeout_milliseconds := 120000);
end $function$;
revoke all on function public.refresh_meta_customer_audiences() from public, anon, authenticated;

select cron.unschedule(jobid) from cron.job where jobname = 'refresh-meta-customer-audiences';
select cron.schedule('refresh-meta-customer-audiences', '30 0 * * 1',
  $c$set statement_timeout = '60s'; set lock_timeout = '2s'; select public.refresh_meta_customer_audiences();$c$);
