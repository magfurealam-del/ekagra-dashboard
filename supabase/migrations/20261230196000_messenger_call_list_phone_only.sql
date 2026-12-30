-- The call list holds only chats where the patient shared a phone number (Magfur, Dec 30).
-- Chats without a phone still get their score; it shows in the CRM, not on this list.
drop view if exists public.vw_messenger_call_list;
create view public.vw_messenger_call_list
with (security_invoker = true) as
with chats as (
  select c.zernio_conversation_id, c.participant_name, c.platform, c.meta_ad_id,
         c.meta_ad_name, c.meta_adset_id, c.meta_adset_name, c.meta_campaign_id, c.meta_campaign_name,
         c.page_labels, c.crm_lead_id, c.chat_score, c.chat_grade, c.chat_score_reasons,
         count(m.*) filter (where m.direction = 'incoming') as patient_messages,
         min(m.sent_at) as first_message_at,
         max(m.sent_at) filter (where m.direction = 'incoming') as last_patient_message_at
  from public.zernio_conversations c
  join public.zernio_messages m on m.zernio_conversation_id = c.zernio_conversation_id
  group by c.zernio_conversation_id
)
select ch.zernio_conversation_id, ch.participant_name, ch.platform, p.phone,
       ch.meta_ad_id,
       coalesce(ch.meta_ad_name, o.ad_name) as meta_ad_name,
       coalesce(ch.meta_adset_id, o.adset_id) as meta_adset_id,
       coalesce(ch.meta_adset_name, o.adset_name) as meta_adset_name,
       coalesce(ch.meta_campaign_id, o.campaign_id) as meta_campaign_id,
       coalesce(ch.meta_campaign_name, o.campaign_name) as meta_campaign_name,
       ch.page_labels,
       coalesce(ch.chat_score, 0) as chat_score, ch.chat_grade, ch.chat_score_reasons,
       ch.patient_messages, ch.first_message_at, ch.last_patient_message_at,
       lm.last_patient_message,
       rm.recent_messages,
       case when p.phone is not null then 'shared_phone' else 'replied_3_plus' end as reason,
       coalesce(s.status, 'open') as status, s.note, s.updated_at as status_updated_at
from chats ch
left join public.meta_ad_options o on o.ad_id = ch.meta_ad_id
left join lateral (
  select ph as phone
  from public.zernio_messages m, unnest(m.extracted_phones) ph
  where m.zernio_conversation_id = ch.zernio_conversation_id and m.direction = 'incoming'
  order by m.sent_at desc limit 1
) p on true
left join lateral (
  select left(m.message_text, 300) as last_patient_message
  from public.zernio_messages m
  where m.zernio_conversation_id = ch.zernio_conversation_id and m.direction = 'incoming'
    and nullif(btrim(m.message_text), '') is not null
  order by m.sent_at desc limit 1
) lm on true
left join lateral (
  select jsonb_agg(jsonb_build_object('from', x.direction, 'at', x.sent_at, 'text', x.txt) order by x.sent_at) as recent_messages
  from (
    select m.direction, m.sent_at,
           coalesce(nullif(left(btrim(m.message_text), 300), ''), case when jsonb_typeof(m.attachments) = 'array' and jsonb_array_length(m.attachments) > 0 then '[attachment]' end) as txt
    from public.zernio_messages m
    where m.zernio_conversation_id = ch.zernio_conversation_id
    order by m.sent_at desc limit 8
  ) x where x.txt is not null
) rm on true
left join public.messenger_call_list_status s on s.zernio_conversation_id = ch.zernio_conversation_id
where ch.crm_lead_id is null
  and p.phone is not null
  and not exists (
    select 1 from public.crm_leads l
    where p.phone is not null and l.phone_normalized = p.phone and l.created_at > now() - interval '60 days');
grant select on public.vw_messenger_call_list to authenticated, service_role;
