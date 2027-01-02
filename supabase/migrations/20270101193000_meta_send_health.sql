-- Health check for the Meta sends, shown as an alert on the dashboard for admins
-- (on Magfur's "Also need an alert system in the dashboard in case data sending to meta had an error", Jan 2).
-- Reads only counts and times, no patient details. Fast: small indexed tables, a few aggregates.

create index if not exists idx_meta_queue_status_updated on public.meta_offline_conversion_queue (status, updated_at);
create index if not exists idx_zernio_webhook_type_received on public.zernio_webhook_events (event_type, received_at);

create or replace function public.meta_send_health()
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_issues jsonb := '[]'::jsonb;
  v_last_web record; v_last_msg record; v_aud record;
  v_failed int; v_meta_failed int; v_stuck int; v_sent_24h int;
  v_level text := 'ok';
begin
  if not public.is_admin() then
    return jsonb_build_object('level', 'ok', 'issues', '[]'::jsonb, 'hidden', true);
  end if;

  select created_at, used_at, result into v_last_web from public.meta_conversion_send_requests
   where mode = 'live' order by created_at desc limit 1;
  select created_at, used_at, result into v_last_msg from public.meta_conversion_send_requests
   where mode = 'messenger_live' order by created_at desc limit 1;

  select count(*) into v_failed from public.meta_offline_conversion_queue
   where status = 'failed' and updated_at > now() - interval '3 days';
  select count(*) into v_meta_failed from public.zernio_webhook_events
   where event_type in ('conversion.failed', 'conversion.dropped') and received_at > now() - interval '3 days';
  select count(*) into v_stuck from public.meta_offline_conversion_queue
   where status = 'pending' and not excluded and created_at < now() - interval '30 hours';
  select count(*) into v_sent_24h from public.meta_offline_conversion_queue
   where status = 'sent' and sent_at > now() - interval '24 hours';

  if v_last_web.created_at is null or v_last_web.created_at < now() - interval '26 hours' then
    v_issues := v_issues || jsonb_build_object('level','error','text','The daily 6 AM send to Meta did not run in the last day.');
  elsif v_last_web.used_at is null and v_last_web.created_at < now() - interval '15 minutes' then
    v_issues := v_issues || jsonb_build_object('level','error','text','The last send to Meta started but never reached Zernio.');
  elsif exists (select 1 from jsonb_array_elements(coalesce(v_last_web.result->'results','[]'::jsonb)) b where (b->>'ok')::boolean is false) then
    v_issues := v_issues || jsonb_build_object('level','error','text','Zernio turned down part of the last send to Meta.');
  end if;
  if v_last_msg.created_at is not null and (
       (v_last_msg.used_at is null and v_last_msg.created_at < now() - interval '15 minutes')
       or exists (select 1 from jsonb_array_elements(coalesce(v_last_msg.result->'batches','[]'::jsonb)) b where (b->>'ok')::boolean is false)
       or v_last_msg.result ? 'error') then
    v_issues := v_issues || jsonb_build_object('level','error','text','The last Messenger send to Meta had a problem.');
  end if;
  if v_failed > 0 then
    v_issues := v_issues || jsonb_build_object('level','error','text', v_failed || ' events failed to send to Meta in the last 3 days.');
  end if;
  if v_meta_failed > 0 then
    v_issues := v_issues || jsonb_build_object('level','error','text', 'Meta refused ' || v_meta_failed || ' events in the last 3 days.');
  end if;
  if v_stuck > 0 then
    v_issues := v_issues || jsonb_build_object('level','warning','text', v_stuck || ' events have waited more than a day to go to Meta.');
  end if;

  select list_key, last_upload_at, last_result into v_aud from public.meta_customer_audiences
   where last_result is not null and (last_result->>'ok')::boolean is false limit 1;
  if found then
    v_issues := v_issues || jsonb_build_object('level','warning','text','The last patient list refresh in Meta had a problem.');
  end if;

  if exists (select 1 from jsonb_array_elements(v_issues) i where i->>'level' = 'error') then v_level := 'error';
  elsif jsonb_array_length(v_issues) > 0 then v_level := 'warning'; end if;

  return jsonb_build_object(
    'level', v_level, 'issues', v_issues,
    'last_send_at', v_last_web.created_at, 'last_messenger_send_at', v_last_msg.created_at,
    'sent_last_24h', v_sent_24h, 'checked_at', now());
end $$;
revoke all on function public.meta_send_health() from public, anon;
grant execute on function public.meta_send_health() to authenticated;
