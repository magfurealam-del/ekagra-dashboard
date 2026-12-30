-- Lets the one-time zernio-webhook-setup function keep the webhook's signing
-- secret in Vault. Service role only, and only once: a second call is refused.
create or replace function public.store_zernio_webhook_secret(p_secret text)
returns void
language plpgsql
security definer
set search_path to 'vault', 'pg_temp'
as $$
begin
  if p_secret is null or length(p_secret) < 16 then
    raise exception 'invalid secret';
  end if;
  if exists (select 1 from vault.secrets where name = 'zernio_webhook_secret') then
    raise exception 'already stored';
  end if;
  perform vault.create_secret(p_secret, 'zernio_webhook_secret', 'Zernio webhook signing secret (conversions and inbox)');
end;
$$;
revoke all on function public.store_zernio_webhook_secret(text) from public, anon, authenticated;
grant execute on function public.store_zernio_webhook_secret(text) to service_role;
