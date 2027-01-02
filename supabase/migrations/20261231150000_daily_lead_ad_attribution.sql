-- Dec 31, asked for by Magfur: "As long as the phone numbers match, we should attribute to the ad ...
-- We need to run a check daily to put proper attribution. Again at 5am BD time."
-- 1. A name difference no longer sends a phone-matched lead to Data review; it is only noted.
-- 2. Every day at 5:00 AM Dhaka (23:00 UTC), before the Meta queue is built at 5:30, leads from the
--    last 14 days that have no ad get the ad of the Messenger chat where their phone was typed
--    (0 to 30 days before the lead, or up to a day after). Repeat contacts are left to their first lead.

-- 1. Name and date checks are notes, not review items.
create or replace function public.check_lead_chat_link(p_lead_id bigint)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  l public.crm_leads;
  c public.zernio_conversations;
  v_typed_at timestamptz;
  v_days numeric;
  v_name_ok boolean;
  v_result text;
begin
  select * into l from public.crm_leads where id = p_lead_id;
  if l.zernio_conversation_id is null then return null; end if;
  select * into c from public.zernio_conversations where zernio_conversation_id = l.zernio_conversation_id;
  select min(m.sent_at) into v_typed_at from public.zernio_messages m
  where m.zernio_conversation_id = c.zernio_conversation_id and m.extracted_phones @> array[l.phone_normalized];
  v_days := round((extract(epoch from (l.created_at - v_typed_at)) / 86400)::numeric, 1);
  v_name_ok := public.name_tokens(c.participant_name) && public.name_tokens(l.lead_name);
  v_result := case
    when v_typed_at is null then 'phone_not_typed'
    when v_days < -1 or v_days > 14 then 'check_date'
    when not v_name_ok then 'check_name'
    else 'sure' end;
  update public.crm_leads set chat_link_check = v_result,
    chat_link_details = jsonb_build_object('phone_typed_in_chat', v_typed_at is not null, 'days_before_lead', v_days,
      'chat_name_matches_lead', v_name_ok, 'chat_ad_id', c.meta_ad_id, 'checked_at', now())
  where id = p_lead_id;
  return v_result;
end $$;
revoke all on function public.check_lead_chat_link(bigint) from public, anon;

-- The review items the first version opened for name and date differences are closed again.
delete from public.crm_reconciliation_review where run_label = 'chat-link-check' and status = 'open';

-- 2. Daily phone-match attribution.
create table if not exists public.lead_ad_attribution_runs (
  id bigserial primary key,
  ran_at timestamptz not null default now(),
  leads_checked integer,
  chats_linked integer,
  ads_filled integer,
  details jsonb
);
alter table public.lead_ad_attribution_runs enable row level security;
create policy "admins read attribution runs" on public.lead_ad_attribution_runs for select to authenticated
  using (exists (select 1 from public.user_profiles u where u.id = (select auth.uid()) and u.role = 'admin' and u.is_active));

create or replace function public.daily_lead_ad_attribution(p_days integer default 14)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
  v_checked integer := 0;
  v_linked integer := 0;
  v_filled integer := 0;
  v_before text;
  v_after text;
begin
  for r in
    select l.id, l.meta_ad_id, l.zernio_conversation_id,
      (select m.zernio_conversation_id from public.zernio_messages m
         join public.zernio_conversations c on c.zernio_conversation_id = m.zernio_conversation_id
        where m.extracted_phones @> array[l.phone_normalized]
          and m.sent_at between l.created_at - interval '30 days' and l.created_at + interval '1 day'
          and (c.crm_lead_id is null or c.crm_lead_id = l.id)
        order by (c.meta_ad_id is null), abs(extract(epoch from (l.created_at - m.sent_at))) limit 1) as conv
    from public.crm_leads l
    where l.created_at >= now() - make_interval(days => greatest(1, least(p_days, 60)))
      and nullif(trim(l.meta_ad_id), '') is null
      and not l.is_repeat_contact
      and l.phone_normalized ~ '^\+8801[3-9][0-9]{8}$'
      and not exists (select 1 from public.meta_conversion_excluded_phones x where x.phone_e164 = l.phone_normalized)
  loop
    v_checked := v_checked + 1;
    continue when r.conv is null;
    if r.zernio_conversation_id is null then
      perform public.link_zernio_conversation_to_lead(r.conv, r.id, 'daily_phone_match');
      v_linked := v_linked + 1;
    end if;
    select meta_ad_id into v_after from public.crm_leads where id = r.id;
    if nullif(trim(v_after), '') is null then
      -- Linked earlier to a chat whose ad came later: take the chat's ad now.
      update public.crm_leads l set meta_ad_id = c.meta_ad_id, meta_ad_id_source = 'zernio_conversation',
        meta_ad_id_resolution_status = 'zernio_phone_match'
      from public.zernio_conversations c
      where l.id = r.id and c.zernio_conversation_id = coalesce(l.zernio_conversation_id, r.conv) and c.meta_ad_id is not null;
      select meta_ad_id into v_after from public.crm_leads where id = r.id;
    end if;
    if nullif(trim(v_after), '') is not null then
      update public.crm_leads set ad_match_method = 'daily_phone_match', ad_match_confidence = 'sure', ad_match_checked_at = now() where id = r.id;
      insert into public.crm_reconciliation_log (run_label, table_name, row_id, column_name, old_value, new_value, evidence, confidence)
      values ('daily-phone-match', 'crm_leads', r.id::text, 'meta_ad_id', r.meta_ad_id, v_after,
        'phone typed in a Messenger chat from this ad, 0 to 30 days before the lead', 'sure');
      v_filled := v_filled + 1;
    end if;
  end loop;
  insert into public.lead_ad_attribution_runs (leads_checked, chats_linked, ads_filled)
  values (v_checked, v_linked, v_filled);
  return jsonb_build_object('leads_checked', v_checked, 'chats_linked', v_linked, 'ads_filled', v_filled);
end $$;
revoke all on function public.daily_lead_ad_attribution(integer) from public, anon, authenticated;

select cron.unschedule(jobid) from cron.job where jobname = 'daily-lead-ad-attribution';
select cron.schedule('daily-lead-ad-attribution', '0 23 * * *', 'select public.daily_lead_ad_attribution(14);');
