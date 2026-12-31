-- Dec 31, from Magfur's question on making sure the CRM lead's name and phone match the Messenger
-- chat that carries the ad: every chat-to-lead link gets three checks, recorded on the lead.
--   1. the lead's phone was typed in that chat, 2. the chat came 0 to 14 days before the lead
--   (or the same day), 3. the Facebook name on the chat agrees with the lead's name.
-- All three: 'sure'. Otherwise the lead goes to the Data review page.
alter table public.crm_leads
  add column if not exists chat_link_check text check (chat_link_check in ('sure', 'check_name', 'check_date', 'phone_not_typed')),
  add column if not exists chat_link_details jsonb;

-- Name tokens without titles and filler words, lower case, letters only.
create or replace function public.name_tokens(p text)
returns text[]
language sql immutable
as $$
  select coalesce(array_agg(t), '{}') from (
    select t from unnest(regexp_split_to_array(lower(regexp_replace(coalesce(p, ''), '[^[:alpha:][:space:]]', ' ', 'g')), '\s+')) t
    where length(t) >= 3 and t not in ('md', 'mohammad', 'mohammed', 'muhammad', 'mohd', 'mst', 'mosammat', 'mosammad', 'most',
      'mrs', 'miss', 'begum', 'khatun', 'akter', 'akhter', 'sheikh', 'shaikh', 'syed', 'kazi', 'the', 'abdul', 'abu')
  ) s
$$;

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
  if v_result <> 'sure' and not exists (select 1 from public.crm_reconciliation_review r
      where r.lead_id = p_lead_id and r.run_label = 'chat-link-check' and r.status = 'open') then
    insert into public.crm_reconciliation_review (run_label, kind, lead_id, patient_id, proposed, evidence, confidence)
    values ('chat-link-check', 'lead_ad_match', p_lead_id, l.patient_id,
      jsonb_build_object('candidates', case when c.meta_ad_id is null then '[]'::jsonb else jsonb_build_array(jsonb_build_object(
        'ad_id', c.meta_ad_id, 'ad_name', c.meta_ad_name, 'source', 'zernio_chat', 'days_apart', v_days)) end,
        'current_meta_ad_id', l.meta_ad_id),
      case v_result
        when 'phone_not_typed' then 'The lead is linked to a Messenger chat, but the lead''s phone was never typed in that chat.'
        when 'check_date' then 'The phone was typed in the chat ' || v_days || ' days before the lead, outside 0 to 14 days.'
        else 'The Facebook name on the chat does not match the lead''s name; it may be a relative writing for the patient.' end,
      'unsure');
  end if;
  return v_result;
end $$;
revoke all on function public.check_lead_chat_link(bigint) from public, anon;

-- Run the check whenever a lead gets linked to a chat (at save, or later when the patient types the number).
create or replace function public.trg_crm_lead_chat_link_check()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.zernio_conversation_id is not null and new.zernio_conversation_id is distinct from old.zernio_conversation_id then
    perform public.check_lead_chat_link(new.id);
  end if;
  return null;
end $$;
drop trigger if exists trg_crm_lead_chat_link_check on public.crm_leads;
create trigger trg_crm_lead_chat_link_check after update of zernio_conversation_id on public.crm_leads
  for each row execute function public.trg_crm_lead_chat_link_check();

-- Leads already linked to a chat get the check once now.
select public.check_lead_chat_link(id) from public.crm_leads where zernio_conversation_id is not null;
