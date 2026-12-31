-- Dec 31, from Magfur: every 5 minutes Supabase closes the Messenger people who are already
-- in the CRM and tags them "Added to CRM". Each person is closed this way once
-- (added_to_crm_at), so an agent can still reopen someone and the job leaves them open.
alter table public.messenger_call_list_status add column if not exists added_to_crm_at timestamptz;

create or replace function public.close_messenger_people_in_crm()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare v_n integer;
begin
  with phones as (
    select c.zernio_conversation_id, c.crm_lead_id,
      (select ph from public.zernio_messages m, unnest(m.extracted_phones) ph
        where m.zernio_conversation_id = c.zernio_conversation_id and m.direction = 'incoming'
        order by m.sent_at desc limit 1) phone
    from public.zernio_conversations c
    left join public.messenger_call_list_status s on s.zernio_conversation_id = c.zernio_conversation_id
    where s.added_to_crm_at is null
  ), in_crm as (
    select zernio_conversation_id from phones
    where phone is not null and (crm_lead_id is not null or public.messenger_phone_already_known(phone))
  )
  insert into public.messenger_call_list_status (zernio_conversation_id, status, note, updated_at, added_to_crm_at)
  select zernio_conversation_id, 'closed', 'Added to CRM', now(), now() from in_crm
  on conflict (zernio_conversation_id) do update
    set status = 'closed', added_to_crm_at = now(), updated_at = now(),
        note = coalesce(public.messenger_call_list_status.note, 'Added to CRM');
  get diagnostics v_n = row_count;
  return v_n;
end $$;
revoke all on function public.close_messenger_people_in_crm() from public, anon, authenticated;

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
    (s.status IS NOT NULL) AS status_set_by_hand,
    s.added_to_crm_at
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
  WHERE NOT ch.in_crm OR (s.status IS NOT NULL AND s.added_to_crm_at IS NULL) OR ch.last_patient_message_at > now() - interval '30 days';

select public.close_messenger_people_in_crm();
select cron.unschedule(jobid) from cron.job where jobname = 'close-messenger-people-in-crm';
select cron.schedule('close-messenger-people-in-crm', '*/5 * * * *', 'select public.close_messenger_people_in_crm();');
