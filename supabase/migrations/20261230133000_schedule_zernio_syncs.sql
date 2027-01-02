-- Run the Zernio syncs from Supabase itself: inbox every 5 minutes, contacts,
-- labels, inbox stats and ad results every 30 minutes. The scheduler sends the
-- project's public key (from Vault); the functions rate-limit such calls.
create or replace function public.kick_zernio_sync(p_function text)
returns bigint
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_url text;
  v_key text;
begin
  if p_function not in ('zernio-inbox-sync', 'zernio-insights-sync') then
    raise exception 'unknown sync function';
  end if;
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'SUPABASE_PROJECT_URL' limit 1;
  select decrypted_secret into v_key from vault.decrypted_secrets where name = 'SUPABASE_PUBLISHABLE_KEY' limit 1;
  return net.http_post(
    url := rtrim(v_url, '/') || '/functions/v1/' || p_function,
    headers := jsonb_build_object('Authorization', 'Bearer ' || v_key, 'Content-Type', 'application/json'),
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
end;
$function$;
revoke all on function public.kick_zernio_sync(text) from public, anon, authenticated;

select cron.schedule('zernio-inbox-sync', '*/5 * * * *', $$select public.kick_zernio_sync('zernio-inbox-sync');$$);
select cron.schedule('zernio-insights-sync', '*/30 * * * *', $$select public.kick_zernio_sync('zernio-insights-sync');$$);
