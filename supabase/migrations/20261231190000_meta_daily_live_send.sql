-- Dec 31, Magfur said "Turn it on": the daily live send to Meta through Zernio, every day at
-- 6:00 AM Dhaka (00:00 UTC), after the 5:00 AM ad check and the 5:30 AM queue build.
-- First it sets aside events Meta no longer accepts (leads and bookings over 7 days old, paid
-- visits over 60 days), then it asks the sender for one live run with a one-time request.
alter table public.meta_conversion_send_requests drop constraint if exists meta_conversion_send_requests_mode_check;
alter table public.meta_conversion_send_requests add constraint meta_conversion_send_requests_mode_check check (mode in ('test', 'live'));

create or replace function public.send_meta_conversions_daily()
returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  update public.meta_offline_conversion_queue
     set excluded = true, exclusion_reason = 'too_old_for_meta', status = 'excluded', updated_at = now()
   where status = 'pending' and not excluded
     and event_time < now() - case when event_name = 'Purchase' then interval '60 days' else interval '7 days' end;
  insert into public.meta_conversion_send_requests (mode, note) values ('live', 'daily 6 AM send') returning id into v_id;
  return net.http_post(
    url := rtrim((select decrypted_secret from vault.decrypted_secrets where name = 'SUPABASE_PROJECT_URL' limit 1), '/') || '/functions/v1/meta-conversions-send',
    headers := jsonb_build_object('Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'SUPABASE_PUBLISHABLE_KEY' limit 1), 'Content-Type', 'application/json'),
    body := jsonb_build_object('mode', 'live', 'request_id', v_id),
    timeout_milliseconds := 120000);
end $$;
revoke all on function public.send_meta_conversions_daily() from public, anon, authenticated;

select cron.unschedule(jobid) from cron.job where jobname = 'send-meta-conversions-daily';
select cron.schedule('send-meta-conversions-daily', '0 0 * * *',
  $c$set statement_timeout = '60s'; set lock_timeout = '2s'; select public.send_meta_conversions_daily();$c$);
