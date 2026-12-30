-- Lets the Zernio Edge Functions read a named runtime secret from Vault
-- (only the names below). Service role only. No secret values live in git.
create or replace function public.zernio_runtime_secret(p_name text)
returns text
language sql
security definer
set search_path to 'vault', 'pg_temp'
as $$
  select decrypted_secret from vault.decrypted_secrets
  where name = p_name and p_name in ('zernio_webhook_secret', 'conversions_cron_secret')
  limit 1
$$;
revoke all on function public.zernio_runtime_secret(text) from public, anon, authenticated;
grant execute on function public.zernio_runtime_secret(text) to service_role;
