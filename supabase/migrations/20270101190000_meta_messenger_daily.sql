-- Daily Messenger sends (on Magfur's "Start daily Messenger sends", Jan 2).
-- Leads linked to a Facebook Messenger chat go to the Page's own dataset as business_messaging
-- events (Lead -> LeadSubmitted, Schedule -> QualifiedLead, Purchase stays Purchase), and no longer
-- to the main dataset, so Meta counts each once. Return visits and everyone else stay on the main dataset.

alter table public.meta_offline_conversion_queue
  add column if not exists meta_channel text not null default 'web',
  add column if not exists messaging_page_id text,
  add column if not exists messaging_psid text;

alter table public.meta_conversion_send_requests drop constraint if exists meta_conversion_send_requests_mode_check;
alter table public.meta_conversion_send_requests add constraint meta_conversion_send_requests_mode_check
  check (mode in ('test','live','audience','messenger_test','messenger_live'));

-- Mark pending rows of Messenger-linked leads, only while Meta still takes messaging events (7 days).
create or replace function public.mark_messenger_queue_rows()
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare v int := 0;
begin
  update public.meta_offline_conversion_queue q
     set meta_channel = 'messenger', messaging_page_id = c.page_id, messaging_psid = c.participant_id, updated_at = now()
    from public.crm_leads l
    join public.zernio_conversations c on c.zernio_conversation_id = l.zernio_conversation_id
   where q.lead_id = l.id
     and q.status = 'pending' and not q.excluded and q.meta_channel = 'web'
     and q.source_path = 'call_center'
     and q.event_name in ('Lead','Schedule','Purchase')
     and q.event_time >= now() - interval '7 days'
     and c.platform ilike '%facebook%' and c.page_id is not null and c.participant_id is not null;
  get diagnostics v = row_count;
  return v;
end $$;
revoke all on function public.mark_messenger_queue_rows() from public, anon, authenticated;

create or replace function public.send_meta_conversions_daily()
returns bigint language plpgsql security definer set search_path = public, pg_temp as $function$
declare
  v_id uuid; v_msg uuid; v_req bigint;
begin
  update public.meta_offline_conversion_queue
     set excluded = true, exclusion_reason = 'too_old_for_meta', status = 'excluded', updated_at = now()
   where status = 'pending' and not excluded
     and event_time < now() - case when event_name in ('Purchase','ReturnVisit') and meta_channel = 'web' then interval '58 days' else interval '7 days' end;
  perform public.mark_messenger_queue_rows();
  insert into public.meta_conversion_send_requests (mode, note) values ('live', 'daily 6 AM send') returning id into v_id;
  v_req := net.http_post(
    url := rtrim((select decrypted_secret from vault.decrypted_secrets where name = 'SUPABASE_PROJECT_URL' limit 1), '/') || '/functions/v1/meta-conversions-send',
    headers := jsonb_build_object('Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'SUPABASE_PUBLISHABLE_KEY' limit 1), 'Content-Type', 'application/json'),
    body := jsonb_build_object('mode', 'live', 'request_id', v_id),
    timeout_milliseconds := 120000);
  insert into public.meta_conversion_send_requests (mode, note) values ('messenger_live', 'daily 6 AM Messenger send') returning id into v_msg;
  perform net.http_post(
    url := rtrim((select decrypted_secret from vault.decrypted_secrets where name = 'SUPABASE_PROJECT_URL' limit 1), '/') || '/functions/v1/meta-messenger-send',
    headers := jsonb_build_object('Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'SUPABASE_PUBLISHABLE_KEY' limit 1), 'Content-Type', 'application/json'),
    body := jsonb_build_object('mode', 'messenger_live', 'request_id', v_msg),
    timeout_milliseconds := 120000);
  return v_req;
end $function$;
