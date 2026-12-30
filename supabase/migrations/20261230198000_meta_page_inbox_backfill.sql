-- One-off review of the Page's older Messenger chats (Oct 1 to Dec 27, before Zernio),
-- asked for by Magfur on Dec 30. For each chat we keep only: who, which ad it came
-- from (Meta's ad_id.* label), and the phone numbers the patient typed. Message text
-- is not stored. Leads are then matched to an ad by phone.
create table if not exists public.meta_page_inbox_backfill (
  conversation_id text primary key,
  psid text,
  participant_name text,
  ad_id text,
  labels text[],
  phones text[] not null default '{}',
  first_message_at timestamptz,
  last_message_at timestamptz,
  messages_read integer,
  fetched_at timestamptz not null default now()
);
alter table public.meta_page_inbox_backfill enable row level security;
grant select, insert, update, delete on public.meta_page_inbox_backfill to service_role;

-- Called by the meta-page-inbox-backfill function with the patient's message texts.
create or replace function public.store_page_inbox_chat(
  p_conversation_id text, p_psid text, p_name text, p_labels text[], p_patient_texts text[],
  p_first timestamptz, p_last timestamptz, p_messages integer)
returns integer
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare v_phones text[]; v_ad text;
begin
  select coalesce(array_agg(distinct x.phone_e164), '{}') into v_phones
  from unnest(coalesce(p_patient_texts, '{}')) t, lateral public.extract_bd_phone_numbers(t) x
  where x.phone_e164 not in (select phone_e164 from public.clinic_own_phone_numbers);
  select substring(l from '^ad_id\.(\d+)$') into v_ad from unnest(coalesce(p_labels, '{}')) l
  where l ~ '^ad_id\.\d+$' limit 1;
  insert into public.meta_page_inbox_backfill as b (conversation_id, psid, participant_name, ad_id, labels, phones,
    first_message_at, last_message_at, messages_read, fetched_at)
  values (p_conversation_id, p_psid, p_name, v_ad, p_labels, v_phones, p_first, p_last, p_messages, now())
  on conflict (conversation_id) do update set psid = excluded.psid, participant_name = excluded.participant_name,
    ad_id = coalesce(excluded.ad_id, b.ad_id), labels = excluded.labels, phones = excluded.phones,
    first_message_at = excluded.first_message_at, last_message_at = excluded.last_message_at,
    messages_read = excluded.messages_read, fetched_at = now();
  return cardinality(v_phones);
end; $$;
revoke all on function public.store_page_inbox_chat(text, text, text, text[], text[], timestamptz, timestamptz, integer) from public, anon, authenticated;
grant execute on function public.store_page_inbox_chat(text, text, text, text[], text[], timestamptz, timestamptz, integer) to service_role;

-- Proposed matches for review: a lead whose phone a patient typed in a Page chat that
-- came from an ad. sure = the number appears in exactly one ad chat and belongs to one lead.
create or replace view public.vw_page_inbox_lead_matches with (security_invoker = true) as
select l.id as lead_id, l.created_at as lead_created_at, l.meta_ad_id as lead_ad_id,
       b.ad_id as chat_ad_id, b.conversation_id, b.first_message_at, b.last_message_at, ph as phone,
       (select count(distinct b2.ad_id) from public.meta_page_inbox_backfill b2 where ph = any(b2.phones) and b2.ad_id is not null) as ads_for_phone,
       (select count(*) from public.crm_leads l2 where l2.phone_normalized = ph) as leads_for_phone,
       abs(extract(epoch from (l.created_at - b.last_message_at)) / 86400)::numeric(8,1) as days_apart
from public.meta_page_inbox_backfill b
cross join lateral unnest(b.phones) ph
join public.crm_leads l on l.phone_normalized = ph
where b.ad_id is not null;
