-- One read-only lookup that gathers every message, call note, comment and
-- ad touch for a patient so call center agents can see the whole story.
-- Light by design: every branch uses an index and is capped, so it can run
-- from the outgoing-calls panel without slowing the call center.

create index if not exists idx_messenger_contacts_phone on public.messenger_contacts (phone);
create index if not exists idx_meta_page_inbox_backfill_psid on public.meta_page_inbox_backfill (psid);
create index if not exists idx_zernio_conversations_participant on public.zernio_conversations (participant_id);
create index if not exists idx_outbound_visited_patient on public.outbound_already_visited_reports (patient_id);

create or replace function public.get_patient_context(
  p_patient_id integer default null,
  p_phone text default null,
  p_limit integer default 250
) returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_limit int := least(greatest(coalesce(p_limit, 250), 20), 500);
  v_patient record;
  v_phones text[] := '{}';
  v_lead_ids bigint[] := '{}';
  v_conv_ids text[] := '{}';
  v_psids text[] := '{}';
  v_inbox_ids text[] := '{}';
  v_timeline jsonb;
  v_ads jsonb;
  v_convs jsonb;
  v_summary jsonb;
begin
  if not coalesce(public.is_active_staff(), false) then
    return jsonb_build_object('allowed', false);
  end if;
  if p_patient_id is null and nullif(trim(coalesce(p_phone, '')), '') is null then
    return jsonb_build_object('allowed', true, 'timeline', '[]'::jsonb, 'ads', '[]'::jsonb, 'conversations', '[]'::jsonb);
  end if;

  -- With no patient id this selects no row and leaves every field null.
  select id, phone, phone_e164, secondary_phone, crm_notes, updated_at,
           acquisition_meta_ad_id, acquisition_source, acquisition_set_at, first_lead_id,
           messenger_score, messenger_grade
      into v_patient from patients where id = p_patient_id;

  -- Phones: given phone + patient's phones, minus clinic / shared numbers.
  select coalesce(array_agg(distinct ph), '{}') into v_phones
  from unnest(array[
    normalize_bd_phone(p_phone),
    v_patient.phone_e164,
    normalize_bd_phone(v_patient.phone),
    normalize_bd_phone(v_patient.secondary_phone)
  ]) ph
  where ph is not null and ph ~ '^\+8801\d{9}$'
    and not exists (select 1 from meta_conversion_excluded_phones x where x.phone_e164 = ph);

  -- Leads for this patient or these phones.
  select coalesce(array_agg(id), '{}') into v_lead_ids from (
    select l.id from crm_leads l
    where (p_patient_id is not null and l.patient_id = p_patient_id)
       or (cardinality(v_phones) > 0 and l.phone_normalized = any(v_phones))
    order by l.created_at desc limit 60
  ) s;

  -- Messenger chats (Zernio) linked to the leads or where the patient typed one of the phones.
  select coalesce(array_agg(distinct cid), '{}') into v_conv_ids from (
    select l.zernio_conversation_id cid from crm_leads l where l.id = any(v_lead_ids) and l.zernio_conversation_id is not null
    union select z.zernio_conversation_id from zernio_conversations z where z.crm_lead_id = any(v_lead_ids)
    union (select m.zernio_conversation_id from zernio_messages m
           where cardinality(v_phones) > 0 and m.extracted_phones && v_phones limit 20)
  ) s where cid is not null;

  -- Older Messenger people (page-scoped ids) tied by phone or first chat.
  select coalesce(array_agg(distinct psid), '{}') into v_psids from (
    select mc.psid from messenger_contacts mc where cardinality(v_phones) > 0 and mc.phone = any(v_phones)
    union select c.psid from meta_message_phone_candidates c where cardinality(v_phones) > 0 and c.phone_e164 = any(v_phones)
    union select b.psid from meta_page_inbox_backfill b
          where b.conversation_id in (select l.messenger_first_chat_id from crm_leads l where l.id = any(v_lead_ids))
    union select z.participant_id from zernio_conversations z where z.zernio_conversation_id = any(v_conv_ids)
  ) s where psid is not null;
  if cardinality(v_psids) > 20 then v_psids := v_psids[1:20]; end if;

  -- Zernio chats with the same Messenger person (e.g. a later chat not yet linked).
  select coalesce(array_agg(distinct cid), '{}') into v_conv_ids from (
    select unnest(v_conv_ids) cid
    union select z.zernio_conversation_id from zernio_conversations z where z.participant_id = any(v_psids)
  ) s;

  select coalesce(array_agg(distinct b.conversation_id), '{}') into v_inbox_ids
  from meta_page_inbox_backfill b
  where b.psid = any(v_psids)
     or b.conversation_id in (select l.messenger_first_chat_id from crm_leads l where l.id = any(v_lead_ids));

  -- ---------------------------------------------------------------- timeline
  with ev as (
    -- Messenger messages saved through Zernio (both directions)
    (select m.sent_at at, 'zernio' source, 'message' kind,
            case when m.direction = 'incoming' then 'in' else 'out' end direction,
            case when m.direction = 'incoming' then z.participant_name else coalesce(m.sender_name, 'Page') end author,
            m.message_text body,
            jsonb_strip_nulls(jsonb_build_object(
              'channel', 'Messenger', 'sender', m.sender_name, 'conversation_id', m.zernio_conversation_id,
              'attachments', (select jsonb_agg(jsonb_build_object('type', a->>'type', 'url', a->>'url'))
                              from jsonb_array_elements(case when jsonb_typeof(m.attachments) = 'array' then m.attachments else '[]'::jsonb end) a)
            )) meta
     from zernio_messages m
     left join zernio_conversations z on z.zernio_conversation_id = m.zernio_conversation_id
     where m.zernio_conversation_id = any(v_conv_ids)
     order by m.sent_at desc limit 400)
    union all
    -- Older Messenger messages from the webhook copy (patient side only)
    (select e.received_at, 'messenger_webhook', 'message', 'in', null, e.message_text,
            jsonb_strip_nulls(jsonb_build_object(
              'channel', 'Messenger', 'ad_name', coalesce(e.ad_name, e.ad_title),
              'attachments', (select jsonb_agg(jsonb_build_object('type', a->>'type', 'url', coalesce(a->>'url', a#>>'{payload,url}')))
                              from jsonb_array_elements(case when jsonb_typeof(e.attachments) = 'array' then e.attachments else '[]'::jsonb end) a)
            ))
     from messenger_events e
     where e.psid = any(v_psids) and e.event_type = 'message'
       and (coalesce(e.message_text, '') <> '' or jsonb_typeof(e.attachments) = 'array')
       and not exists (
         select 1 from zernio_messages m2
         where m2.zernio_conversation_id = any(v_conv_ids) and m2.direction = 'incoming'
           and m2.sent_at between e.received_at - interval '2 minutes' and e.received_at + interval '2 minutes'
           and coalesce(m2.message_text, '') = coalesce(e.message_text, ''))
     order by e.received_at desc limit 300)
    union all
    -- Chats we know happened but whose text was not saved
    (select coalesce(b.last_message_at, b.first_message_at), 'page_inbox', 'chat_summary', null, b.participant_name,
            'Messenger chat' || case when b.messages_read is not null then ' (' || b.messages_read || ' messages)' else '' end
              || '. Text was not saved.',
            jsonb_strip_nulls(jsonb_build_object('channel', 'Messenger', 'labels', to_jsonb(b.labels),
              'first_at', b.first_message_at, 'last_at', b.last_message_at))
     from meta_page_inbox_backfill b
     where b.conversation_id = any(v_inbox_ids)
       and not exists (select 1 from zernio_conversations z where z.zernio_conversation_id = any(v_conv_ids) and z.participant_id = b.psid)
       and not exists (select 1 from messenger_events e where e.psid = b.psid and e.event_type = 'message'
                       and e.received_at between b.first_message_at - interval '1 day' and coalesce(b.last_message_at, b.first_message_at) + interval '1 day')
     limit 20)
    union all
    -- Leads (form fills, hotline, Messenger, WhatsApp)
    (select l.created_at, 'crm_leads', 'lead', 'in', l.agent_name,
            nullif(concat_ws(E'\n', l.main_problem, l.notes), ''),
            jsonb_strip_nulls(jsonb_build_object('lead_id', l.id, 'channel', l.source, 'source_system', l.source_system,
              'topic', l.campaign_name, 'main_problem', l.main_problem, 'lead_status', l.lead_status, 'urgency', l.urgency,
              'no_appointment_reasons', to_jsonb(l.no_appointment_reasons), 'doctor', l.preferred_doctor,
              'preferred_visit_date', l.preferred_visit_date, 'ad_name', l.pasted_ad_name))
     from crm_leads l where l.id = any(v_lead_ids))
    union all
    -- Outbound call sheet attempts
    (select coalesce(a.called_at, a.created_at), 'outgoing_call_attempts', 'call', 'out', a.assigned_agent, a.notes,
            jsonb_strip_nulls(jsonb_build_object('outcome', a.outcome, 'outcome_code', a.outcome_code, 'status', a.status,
              'callback_at', a.callback_at, 'reason', q.reason, 'followup_number', a.followup_number))
     from outgoing_call_attempts a join outgoing_call_queue q on q.id = a.queue_id
     where ((p_patient_id is not null and q.patient_id = p_patient_id) or (cardinality(v_phones) > 0 and q.phone = any(v_phones)))
       and (a.status <> 'pending' or a.notes is not null or a.called_at is not null)
     order by coalesce(a.called_at, a.created_at) desc limit 100)
    union all
    -- Calls logged in the CRM (inbound and outbound)
    (select coalesce(c.call_started_at, c.created_at), 'crm_call_interactions', 'call',
            case when c.call_direction ilike 'in%' then 'in' when c.call_direction ilike 'out%' then 'out' end,
            c.agent_name, nullif(concat_ws(E'\n', c.summary, case when c.next_action is not null then 'Next: ' || c.next_action end), ''),
            jsonb_strip_nulls(jsonb_build_object('outcome', coalesce(c.call_outcome, c.call_status), 'channel', c.channel,
              'recording_url', c.recording_url, 'duration_seconds', c.duration_seconds))
     from crm_call_interactions c
     where (p_patient_id is not null and c.patient_id = p_patient_id) or c.lead_id = any(v_lead_ids)
     order by coalesce(c.call_started_at, c.created_at) desc limit 100)
    union all
    (select coalesce(f.call_date::timestamp at time zone 'Asia/Dhaka', f.created_at), 'crm_follow_ups', 'follow_up', 'out', f.agent_name, f.notes,
            jsonb_strip_nulls(jsonb_build_object('outcome', f.outcome, 'followup_number', f.follow_up_number,
              'next_follow_up_date', f.next_follow_up_date))
     from crm_follow_ups f
     where ((p_patient_id is not null and f.patient_id = p_patient_id) or f.lead_id = any(v_lead_ids))
       and (f.notes is not null or f.outcome is not null)
     order by f.created_at desc limit 60)
    union all
    (select ev.created_at, 'appointment_events', 'appointment', null, ev.agent_name,
            nullif(concat_ws(E'\n',
              case when ev.old_value is not null or ev.new_value is not null
                   then initcap(replace(ev.event_type, '_', ' ')) || ': ' || coalesce(ev.old_value, '—') || ' → ' || coalesce(ev.new_value, '—')
                   else initcap(replace(ev.event_type, '_', ' ')) end,
              ev.notes), ''),
            jsonb_strip_nulls(jsonb_build_object('event_type', ev.event_type, 'appointment_id', ev.appointment_id))
     from appointment_events ev
     where p_patient_id is not null and ev.patient_id = p_patient_id
     order by ev.created_at desc limit 80)
    union all
    (select coalesce(ap.created_at, ap.appointment_date::timestamp at time zone 'Asia/Dhaka'), 'crm_appointments', 'appointment', null, ap.created_by,
            nullif(concat_ws(E'\n', ap.notes, case when ap.visit_outcome_reason is not null then 'Outcome reason: ' || ap.visit_outcome_reason end), ''),
            jsonb_strip_nulls(jsonb_build_object('appointment_date', ap.appointment_date, 'appointment_time', ap.appointment_time,
              'doctor', ap.doctor_service, 'status', ap.appointment_status, 'appointment_type', ap.appointment_type))
     from crm_appointments ap
     where p_patient_id is not null and ap.patient_id = p_patient_id
     order by ap.appointment_date desc limit 60)
    union all
    -- Legacy call center sheet comments
    (select coalesce(cl.log_date::timestamp at time zone 'Asia/Dhaka', cl.created_at), 'call_center_logs', 'note', null, cl.call_center_person,
            nullif(concat_ws(E'\n', cl.comments, case when cl.followup_notes is not null then 'Follow-up: ' || cl.followup_notes end), ''),
            jsonb_strip_nulls(jsonb_build_object('channel', coalesce(cl.call_source, cl.lead_source), 'ad_name', cl.ad_campaign,
              'outcome', coalesce(cl.last_call_outcome, cl.appointment_final_status), 'topic', cl.call_category))
     from call_center_logs cl
     where ((p_patient_id is not null and (cl.patient_id = p_patient_id or cl.matched_patient_id = p_patient_id))
            or (cardinality(v_phones) > 0 and cl.mobile_e164 = any(v_phones)))
       and (cl.comments is not null or cl.followup_notes is not null)
     order by cl.log_date desc limit 40)
    union all
    (select r.reported_at, 'outbound_already_visited_reports', 'note', null, r.agent_name,
            'Patient said they already visited.' || coalesce(E'\n' || r.notes, ''),
            jsonb_strip_nulls(jsonb_build_object('status', r.reconciliation_status))
     from outbound_already_visited_reports r
     where p_patient_id is not null and r.patient_id = p_patient_id
     limit 20)
    union all
    (select s.updated_at, 'messenger_call_list_status', 'note', null, null, s.note,
            jsonb_build_object('channel', 'Messenger call list', 'status', s.status)
     from messenger_call_list_status s
     where s.zernio_conversation_id = any(v_conv_ids) and coalesce(s.note, '') <> '')
    union all
    (select coalesce(v_patient.updated_at, now()), 'patients', 'note', null, null, v_patient.crm_notes,
            jsonb_build_object('label', 'Patient notes')
     where coalesce(v_patient.crm_notes, '') <> '')
  )
  select coalesce(jsonb_agg(jsonb_build_object('at', at, 'source', source, 'kind', kind, 'direction', direction,
                                               'author', author, 'body', body, 'meta', meta) order by at desc), '[]'::jsonb)
    into v_timeline
  from (select * from ev where at is not null order by at desc limit v_limit) t;

  -- ---------------------------------------------------------------- ads
  with touch as (
    select l.id lead_id, l.created_at lead_at, l.source, l.campaign_name topic,
           coalesce(l.validated_meta_ad_id, l.meta_ad_id, l.chat_ad_id, l.comment_meta_ad_id, z.first_meta_ad_id, z.meta_ad_id) ad_id,
           case when l.validated_meta_ad_id is not null then 'checked chat match'
                when l.meta_ad_id is not null then coalesce(replace(l.meta_ad_id_source, '_', ' '), 'lead form')
                when l.chat_ad_id is not null then 'linked chat'
                when l.comment_meta_ad_id is not null then 'agent comment'
                when z.meta_ad_id is not null then 'Messenger chat' end ad_id_basis,
           l.ad_match_confidence confidence,
           coalesce(l.messenger_first_chat_at, z.first_ad_seen_at, l.created_at) first_touch_at,
           z.meta_ad_name z_ad, z.meta_adset_name z_adset, z.meta_campaign_name z_campaign
    from crm_leads l
    left join zernio_conversations z on z.zernio_conversation_id = l.zernio_conversation_id
    where l.id = any(v_lead_ids)
    union all
    select null, null, 'Messenger', null, coalesce(z.first_meta_ad_id, z.meta_ad_id), 'Messenger chat', null,
           coalesce(z.first_ad_seen_at, z.ad_captured_at), z.meta_ad_name, z.meta_adset_name, z.meta_campaign_name
    from zernio_conversations z where z.zernio_conversation_id = any(v_conv_ids) and coalesce(z.first_meta_ad_id, z.meta_ad_id) is not null
    union all
    (select null, null, 'Messenger', null, t.ad_id, 'Messenger ad click', null, t.touched_at, t.ad_name, t.adset_name, t.campaign_name
     from messenger_attribution_touches t where t.psid = any(v_psids) and t.ad_id is not null
     order by t.touched_at desc limit 20)
    union all
    select v_patient.first_lead_id, v_patient.acquisition_set_at, v_patient.acquisition_source, null,
           v_patient.acquisition_meta_ad_id, 'patient record', null, v_patient.acquisition_set_at, null, null, null
    where v_patient.acquisition_meta_ad_id is not null
  ), best as (
    select distinct on (ad_id) * from touch where ad_id is not null
    order by ad_id, (lead_id is not null) desc, first_touch_at asc nulls last
  )
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
           'lead_id', b.lead_id, 'lead_at', b.lead_at, 'first_touch_at', b.first_touch_at, 'source', b.source,
           'topic', b.topic, 'ad_id', b.ad_id, 'ad_id_basis', b.ad_id_basis, 'confidence', b.confidence,
           'ad_name', coalesce(ad.name, o.ad_name, aa.ad_name, b.z_ad),
           'adset_name', coalesce(ast.name, o.adset_name, aa.adset_name, b.z_adset),
           'campaign_name', coalesce(cmp.name, o.campaign_name, aa.campaign_name, b.z_campaign),
           'headline', cr.title, 'body', left(cr.body, 600), 'cta', cr.call_to_action_type,
           'image_url', coalesce(cr.thumbnail_url, cr.image_url)))
         order by b.first_touch_at desc nulls last), '[]'::jsonb)
    into v_ads
  from best b
  left join meta_ad_entities ad  on ad.entity_id = b.ad_id and ad.level = 'ad'
  left join meta_ad_entities ast on ast.entity_id = ad.adset_id
  left join meta_ad_entities cmp on cmp.entity_id = ad.campaign_id
  left join meta_ad_options o    on o.ad_id = b.ad_id
  left join lateral (select x.ad_name, x.adset_name, x.campaign_name, x.creative_id from meta_active_ads x
                     where x.ad_id = b.ad_id order by x.is_current desc nulls last limit 1) aa on true
  left join lateral (select i.creative_id from meta_ad_daily_insights i
                     where i.ad_id = b.ad_id and i.creative_id is not null
                     order by i.metric_date desc limit 1) ci on true
  left join meta_ad_creatives cr on cr.creative_id = coalesce(ci.creative_id, aa.creative_id);

  -- ---------------------------------------------------------------- conversations
  select coalesce(jsonb_agg(c order by (c->>'last_at') desc nulls last), '[]'::jsonb) into v_convs from (
    select jsonb_strip_nulls(jsonb_build_object(
             'id', z.zernio_conversation_id, 'source', 'zernio', 'participant_name', z.participant_name,
             'first_at', (select min(m.sent_at) from zernio_messages m where m.zernio_conversation_id = z.zernio_conversation_id),
             'last_at', z.last_message_at,
             'message_count', (select count(*) from zernio_messages m where m.zernio_conversation_id = z.zernio_conversation_id),
             'has_text', true,
             'labels', to_jsonb(coalesce(z.page_labels, z.tags, '{}')),
             'ad_name', coalesce(z.first_meta_ad_name, z.meta_ad_name),
             'chat_score', z.chat_score, 'chat_grade', z.chat_grade,
             'agent_note', (select s.note from messenger_call_list_status s where s.zernio_conversation_id = z.zernio_conversation_id))) c
    from zernio_conversations z where z.zernio_conversation_id = any(v_conv_ids)
    union all
    select jsonb_strip_nulls(jsonb_build_object(
             'id', 'psid:' || p.psid, 'source', 'messenger_webhook',
             'first_at', min(e.received_at), 'last_at', max(e.received_at), 'message_count', count(*),
             'has_text', true, 'labels', '[]'::jsonb, 'ad_name', max(coalesce(e.ad_name, e.ad_title))))
    from unnest(v_psids) p(psid)
    join messenger_events e on e.psid = p.psid and e.event_type = 'message'
    group by p.psid
    union all
    select jsonb_strip_nulls(jsonb_build_object(
             'id', b.conversation_id, 'source', 'page_inbox', 'participant_name', b.participant_name,
             'first_at', b.first_message_at, 'last_at', b.last_message_at, 'message_count', b.messages_read,
             'has_text', false, 'labels', to_jsonb(coalesce(b.labels, '{}'))))
    from meta_page_inbox_backfill b where b.conversation_id = any(v_inbox_ids)
  ) s;

  -- ---------------------------------------------------------------- summary
  select jsonb_strip_nulls(jsonb_build_object(
    'first_contact_at', fc.at, 'first_source', fc.src, 'first_topic', fc.topic,
    'ad_name', v_ads->0->>'ad_name', 'adset_name', v_ads->0->>'adset_name',
    'campaign_name', v_ads->0->>'campaign_name', 'headline', v_ads->0->>'headline',
    'last_patient_message_at', lm->>'at', 'last_patient_message', left(lm->>'body', 400),
    'last_call_at', lc->>'at', 'last_call_outcome', lc#>>'{meta,outcome}', 'last_call_note', left(lc->>'body', 400),
    'last_call_agent', lc->>'author',
    'message_count', (select count(*) from jsonb_array_elements(v_timeline) e where e->>'kind' = 'message'),
    'patient_message_count', (select count(*) from jsonb_array_elements(v_timeline) e where e->>'kind' = 'message' and e->>'direction' = 'in'),
    'call_count', (select count(*) from jsonb_array_elements(v_timeline) e where e->>'kind' in ('call', 'follow_up')),
    'lead_count', cardinality(v_lead_ids),
    'chat_score', coalesce(v_patient.messenger_score, (select max(z.chat_score) from zernio_conversations z where z.zernio_conversation_id = any(v_conv_ids))),
    'chat_grade', coalesce(v_patient.messenger_grade, (select z.chat_grade from zernio_conversations z where z.zernio_conversation_id = any(v_conv_ids) order by z.chat_score desc nulls last limit 1)),
    'topics', (select coalesce(jsonb_agg(distinct t), '[]'::jsonb) from (
                 select nullif(trim(l.main_problem), '') t from crm_leads l where l.id = any(v_lead_ids)
                 union select nullif(trim(l.campaign_name), '') from crm_leads l where l.id = any(v_lead_ids)) x where t is not null),
    'chats_without_text', (select count(*) from jsonb_array_elements(v_timeline) e where e->>'kind' = 'chat_summary')
  )) into v_summary
  from (select 1) one
  left join lateral (
    select at, src, topic from (
      select l.created_at at, l.source src, coalesce(l.main_problem, l.campaign_name) topic from crm_leads l where l.id = any(v_lead_ids)
      union all select min(m.sent_at), 'Messenger', null from zernio_messages m where m.zernio_conversation_id = any(v_conv_ids) having min(m.sent_at) is not null
      union all select min(e.received_at), 'Messenger', null from messenger_events e where e.psid = any(v_psids) and e.event_type = 'message' having min(e.received_at) is not null
      union all select min(b.first_message_at), 'Messenger', null from meta_page_inbox_backfill b where b.conversation_id = any(v_inbox_ids) having min(b.first_message_at) is not null
    ) f order by at asc nulls last limit 1) fc on true
  left join lateral (select e from jsonb_array_elements(v_timeline) e
                     where e->>'kind' = 'message' and e->>'direction' = 'in' limit 1) lm(lm) on true
  left join lateral (select e from jsonb_array_elements(v_timeline) e
                     where e->>'kind' in ('call', 'follow_up') limit 1) lc(lc) on true;

  return jsonb_build_object(
    'allowed', true,
    'patient_id', p_patient_id,
    'phones', to_jsonb(v_phones),
    'summary', v_summary,
    'ads', v_ads,
    'conversations', v_convs,
    'timeline', v_timeline
  );
end;
$$;

revoke all on function public.get_patient_context(integer, text, integer) from public, anon;
grant execute on function public.get_patient_context(integer, text, integer) to authenticated, service_role;

comment on function public.get_patient_context(integer, text, integer) is
  'Read-only: messages, calls, notes and ad touches for one patient, for the call center panels. Staff only.';
