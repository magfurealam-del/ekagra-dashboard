-- Allow the one-off Page inbox review to be started like the Zernio syncs.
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
  if p_function not in ('zernio-inbox-sync', 'zernio-insights-sync', 'meta-page-inbox-backfill') then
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
