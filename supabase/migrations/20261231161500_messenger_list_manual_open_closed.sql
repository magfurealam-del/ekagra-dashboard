-- Dec 31, from Magfur: agents can set each Messenger person to Open or Closed by hand.
-- A hand-set value wins; otherwise a person already in the CRM is Closed and everyone else Open.
-- Only Open people show unless the agent asks to see the closed ones.
alter table public.messenger_call_list_status drop constraint if exists messenger_call_list_status_status_check;
delete from public.messenger_call_list_status where status not in ('open', 'closed');
alter table public.messenger_call_list_status add constraint messenger_call_list_status_status_check check (status in ('open', 'closed'));
create or replace view public.vw_messenger_call_list with (security_invoker = true) as
 WITH chats AS (
         SELECT c.zernio_conversation_id, c.participant_name, c.platform, c.meta_ad_id, c.meta_ad_name,
            c.meta_adset_id, c.meta_adset_name, c.meta_campaign_id, c.meta_campaign_name, c.page_labels,
            c.crm_lead_id, c.chat_score, c.chat_grade, c.chat_score_reasons,
            count(m.*) FILTER (WHERE m.direction = 'incoming'::text) AS patient_messages,
            min(m.sent_at) AS first_message_at,
            max(m.sent_at) FILTER (WHERE m.direction = 'incoming'::text) AS last_patient_message_at
           FROM zernio_conversations c
             JOIN zernio_messages m ON m.zernio_conversation_id = c.zernio_conversation_id
          GROUP BY c.zernio_conversation_id
        ), listed AS (
         SELECT ch.*, p.phone,
            (ch.crm_lead_id IS NOT NULL OR messenger_phone_already_known(p.phone)) AS in_crm
           FROM chats ch
             JOIN LATERAL ( SELECT ph.ph AS phone
                   FROM zernio_messages m, LATERAL unnest(m.extracted_phones) ph(ph)
                  WHERE m.zernio_conversation_id = ch.zernio_conversation_id AND m.direction = 'incoming'::text
                  ORDER BY m.sent_at DESC
                 LIMIT 1) p ON true
        )
 SELECT ch.zernio_conversation_id, ch.participant_name, ch.platform, ch.phone, ch.meta_ad_id,
    COALESCE(ch.meta_ad_name, o.ad_name) AS meta_ad_name,
    COALESCE(ch.meta_adset_id, o.adset_id) AS meta_adset_id,
    COALESCE(ch.meta_adset_name, o.adset_name) AS meta_adset_name,
    COALESCE(ch.meta_campaign_id, o.campaign_id) AS meta_campaign_id,
    COALESCE(ch.meta_campaign_name, o.campaign_name) AS meta_campaign_name,
    ch.page_labels, COALESCE(ch.chat_score, 0) AS chat_score, ch.chat_grade, ch.chat_score_reasons,
    ch.patient_messages, ch.first_message_at, ch.last_patient_message_at,
    lm.last_patient_message, rm.recent_messages,
    'shared_phone'::text AS reason,
    CASE WHEN s.status IN ('open', 'closed') THEN s.status WHEN ch.in_crm THEN 'closed'::text ELSE 'open'::text END AS status,
    s.note, s.updated_at AS status_updated_at,
    ch.in_crm, ch.crm_lead_id,
    (s.status IS NOT NULL) AS status_set_by_hand
   FROM listed ch
     LEFT JOIN meta_ad_options o ON o.ad_id = ch.meta_ad_id
     LEFT JOIN LATERAL ( SELECT "left"(m.message_text, 300) AS last_patient_message
           FROM zernio_messages m
          WHERE m.zernio_conversation_id = ch.zernio_conversation_id AND m.direction = 'incoming'::text AND NULLIF(btrim(m.message_text), ''::text) IS NOT NULL
          ORDER BY m.sent_at DESC
         LIMIT 1) lm ON true
     LEFT JOIN LATERAL ( SELECT jsonb_agg(jsonb_build_object('from', x.direction, 'at', x.sent_at, 'text', x.txt) ORDER BY x.sent_at) AS recent_messages
           FROM ( SELECT m.direction, m.sent_at,
                    COALESCE(NULLIF("left"(btrim(m.message_text), 300), ''::text),
                        CASE WHEN jsonb_typeof(m.attachments) = 'array'::text AND jsonb_array_length(m.attachments) > 0 THEN '[attachment]'::text ELSE NULL::text END) AS txt
                   FROM zernio_messages m
                  WHERE m.zernio_conversation_id = ch.zernio_conversation_id
                  ORDER BY m.sent_at DESC
                 LIMIT 8) x
          WHERE x.txt IS NOT NULL) rm ON true
     LEFT JOIN messenger_call_list_status s ON s.zernio_conversation_id = ch.zernio_conversation_id
  WHERE NOT ch.in_crm OR s.status IS NOT NULL OR ch.last_patient_message_at > now() - interval '30 days';
