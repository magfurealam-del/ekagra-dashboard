-- Chat to lead matching and the Messenger funnel for the Call center tab.
--
-- mis_internal.chat_lead_match holds one CRM lead for each Messenger chat we can tie to one. It is
-- this dashboard's own table: zernio_conversations.crm_lead_id and crm_leads.zernio_conversation_id
-- are not changed, so the Meta conversion sends stay as they are. Matches, strongest first:
--   1. zernio_link: the chat's own crm_lead_id, or a lead whose zernio_conversation_id is the chat.
--   2. phone_in_chat: a phone number the patient typed in the chat equals the lead's phone, and the
--      lead was created from 1 day before the chat's first message to 14 days after it.
--   3. name: the chat's Facebook name equals the lead name (case and spacing ignored), the lead is
--      a Facebook lead created from 1 day before the first message to 3 days after the last one,
--      and no other chat or lead in that window has the same name.
-- mis_internal.refresh_chat_funnel() rebuilds the matches and writes cc_insights.chat at 7:04 AM
-- Dhaka (a few seconds): the chat funnel, by chat grade, by ad (with that ad's Meta spend over
-- the same days) and by the agent who created the lead. Agents are known only through the leads
-- they create: Zernio sends every reply as the clinic page.

CREATE TABLE IF NOT EXISTS mis_internal.chat_lead_match (
  zernio_conversation_id text PRIMARY KEY,
  crm_lead_id bigint NOT NULL,
  method text NOT NULL CHECK (method IN ('zernio_link', 'phone_in_chat', 'name')),
  matched_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE mis_internal.chat_lead_match ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON mis_internal.chat_lead_match FROM PUBLIC, anon, authenticated;

ALTER TABLE mis_internal.cc_insights ADD COLUMN IF NOT EXISTS chat jsonb;

CREATE OR REPLACE FUNCTION mis_internal.refresh_chat_funnel()
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'mis_internal'
SET statement_timeout = '60s'
SET lock_timeout = '2s'
SET jit = off
AS $function$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_from date := greatest(v_today - 60, date '2026-12-26');
  v_start timestamptz := (v_from::timestamp AT TIME ZONE 'Asia/Dhaka');
  v_end timestamptz := (v_today::timestamp AT TIME ZONE 'Asia/Dhaka');
  v_account text := coalesce((SELECT ad_account_id FROM mis_internal.meta_exec_settings WHERE id = 1), '700609876173906');
  v_chat jsonb;
  v_counts jsonb;
BEGIN
  CREATE TEMP TABLE _cf_conv ON COMMIT DROP AS
  SELECT c.zernio_conversation_id::text AS cid, c.crm_lead_id, c.participant_name, c.chat_grade,
    coalesce(c.first_meta_ad_id, c.meta_ad_id) AS ad_id, coalesce(c.meta_ad_name, c.first_meta_ad_name) AS ad_name,
    m.first_in, m.last_at
  FROM zernio_conversations c
  JOIN (SELECT zernio_conversation_id, min(sent_at) FILTER (WHERE direction = 'incoming') AS first_in, max(sent_at) AS last_at
        FROM zernio_messages WHERE platform = 'facebook' GROUP BY 1) m USING (zernio_conversation_id)
  WHERE c.platform = 'facebook' AND m.first_in IS NOT NULL;

  DELETE FROM mis_internal.chat_lead_match;

  INSERT INTO mis_internal.chat_lead_match (zernio_conversation_id, crm_lead_id, method)
  SELECT cid, crm_lead_id, 'zernio_link' FROM _cf_conv WHERE crm_lead_id IS NOT NULL
  ON CONFLICT DO NOTHING;
  INSERT INTO mis_internal.chat_lead_match (zernio_conversation_id, crm_lead_id, method)
  SELECT DISTINCT ON (l.zernio_conversation_id) l.zernio_conversation_id::text, l.id, 'zernio_link'
  FROM crm_leads l JOIN _cf_conv c ON c.cid = l.zernio_conversation_id::text
  ORDER BY l.zernio_conversation_id, l.created_at
  ON CONFLICT DO NOTHING;

  INSERT INTO mis_internal.chat_lead_match (zernio_conversation_id, crm_lead_id, method)
  SELECT DISTINCT ON (c.cid) c.cid, l.id, 'phone_in_chat'
  FROM _cf_conv c
  JOIN zernio_messages m ON m.zernio_conversation_id::text = c.cid AND m.direction = 'incoming' AND cardinality(m.extracted_phones) > 0
  CROSS JOIN LATERAL unnest(m.extracted_phones) p
  JOIN crm_leads l ON l.phone_normalized = p
    AND l.created_at BETWEEN c.first_in - interval '1 day' AND c.first_in + interval '14 days'
  WHERE NOT EXISTS (SELECT 1 FROM mis_internal.chat_lead_match x WHERE x.zernio_conversation_id = c.cid)
  ORDER BY c.cid, l.created_at
  ON CONFLICT DO NOTHING;

  -- Names: normalise once on each side, then join on equal names (a hash join, not a scan per chat).
  CREATE TEMP TABLE _cf_names ON COMMIT DROP AS
  SELECT cid, lower(regexp_replace(btrim(participant_name), '\s+', ' ', 'g')) AS nm, first_in, last_at
  FROM _cf_conv c
  WHERE length(btrim(coalesce(participant_name, ''))) >= 4
    AND NOT EXISTS (SELECT 1 FROM mis_internal.chat_lead_match x WHERE x.zernio_conversation_id = c.cid);
  CREATE TEMP TABLE _cf_leadnames ON COMMIT DROP AS
  SELECT l.id AS lead_id, lower(regexp_replace(btrim(l.lead_name), '\s+', ' ', 'g')) AS nm, l.created_at
  FROM crm_leads l
  WHERE l.created_at >= (SELECT min(first_in) FROM _cf_conv) - interval '1 day'
    AND coalesce(l.source, '') ILIKE '%facebook%'
    AND NOT EXISTS (SELECT 1 FROM mis_internal.chat_lead_match x WHERE x.crm_lead_id = l.id);

  WITH cand AS (
    SELECT n.cid, ln.lead_id
    FROM _cf_names n JOIN _cf_leadnames ln ON ln.nm = n.nm
      AND ln.created_at BETWEEN n.first_in - interval '1 day' AND n.last_at + interval '3 days'
  ),
  uniq AS (
    SELECT cid, min(lead_id) AS lead_id FROM cand
    GROUP BY cid HAVING count(DISTINCT lead_id) = 1
  ),
  lead_once AS (SELECT lead_id FROM cand GROUP BY 1 HAVING count(DISTINCT cid) = 1)
  INSERT INTO mis_internal.chat_lead_match (zernio_conversation_id, crm_lead_id, method)
  SELECT u.cid, u.lead_id, 'name' FROM uniq u JOIN lead_once USING (lead_id)
  ON CONFLICT DO NOTHING;

  SELECT jsonb_object_agg(method, n) INTO v_counts FROM (SELECT method, count(*) AS n FROM mis_internal.chat_lead_match GROUP BY 1) x;

  -- Appointments of matched leads, read once from the appointments view.
  CREATE TEMP TABLE _cf_appts ON COMMIT DROP AS
  SELECT a.lead_id, true AS booked, bool_or(coalesce(a.attended, false)) AS visited,
    sum(i.net_bill) FILTER (WHERE a.attended) AS revenue
  FROM mis_internal.executive_appointments a
  LEFT JOIN invoices i ON i.id = a.matched_invoice_id
  WHERE a.lead_id IN (SELECT crm_lead_id FROM mis_internal.chat_lead_match)
  GROUP BY a.lead_id;

  WITH chats AS (
    SELECT c.*, mt.crm_lead_id AS lead_id, mt.method,
      EXISTS (SELECT 1 FROM zernio_messages z WHERE z.zernio_conversation_id::text = c.cid AND z.direction = 'outgoing'
        AND z.sent_at > c.first_in + interval '30 seconds') AS human_reply,
      EXISTS (SELECT 1 FROM zernio_messages z WHERE z.zernio_conversation_id::text = c.cid AND z.direction = 'incoming'
        AND cardinality(z.extracted_phones) > 0) AS shared_phone,
      EXISTS (SELECT 1 FROM zernio_messages z WHERE z.zernio_conversation_id::text = c.cid AND z.direction = 'incoming'
        AND z.attachments IS NOT NULL AND z.attachments::text NOT IN ('[]', 'null', '{}')) AS sent_photo
    FROM _cf_conv c
    LEFT JOIN mis_internal.chat_lead_match mt ON mt.zernio_conversation_id = c.cid
    WHERE c.first_in >= v_start AND c.first_in < v_end
  ),
  outcome AS (
    SELECT ch.*, l.agent_name, l.created_at AS lead_at, ap.booked, ap.visited, coalesce(ap.revenue, 0) AS revenue
    FROM chats ch
    LEFT JOIN crm_leads l ON l.id = ch.lead_id
    LEFT JOIN _cf_appts ap ON ap.lead_id = ch.lead_id
  ),
  steps AS (
    SELECT count(*) AS chats, count(*) FILTER (WHERE human_reply) AS replied, count(*) FILTER (WHERE sent_photo) AS photo,
      count(*) FILTER (WHERE shared_phone) AS shared, count(lead_id) AS leads,
      count(*) FILTER (WHERE booked) AS booked, count(*) FILTER (WHERE visited) AS visited,
      round(coalesce(sum(revenue), 0)) AS revenue
    FROM outcome
  ),
  by_grade AS (
    SELECT coalesce(chat_grade, 'not graded') AS k, count(*) AS chats, count(*) FILTER (WHERE shared_phone) AS shared,
      count(lead_id) AS leads, count(*) FILTER (WHERE booked) AS booked, count(*) FILTER (WHERE visited) AS visited,
      round(coalesce(sum(revenue), 0)) AS revenue
    FROM outcome GROUP BY 1
  ),
  ad_spend AS (
    SELECT ad_id, sum(spend) AS spend FROM (
      SELECT DISTINCT ON (ad_id, metric_date) ad_id, spend FROM meta_ad_daily_insights
      WHERE ad_account_id = v_account AND metric_date >= v_from AND metric_date < v_today
      ORDER BY ad_id, metric_date, fetched_at DESC NULLS LAST) d GROUP BY 1
  ),
  by_ad AS (
    SELECT coalesce(o.ad_id, 'none') AS k, coalesce(max(o.ad_name), max(a.ad_name), CASE WHEN o.ad_id IS NULL THEN 'No ad (organic)' END) AS name,
      count(*) AS chats, count(*) FILTER (WHERE shared_phone) AS shared, count(lead_id) AS leads,
      count(*) FILTER (WHERE booked) AS booked, count(*) FILTER (WHERE visited) AS visited,
      round(coalesce(sum(revenue), 0)) AS revenue, round((SELECT s.spend FROM ad_spend s WHERE s.ad_id = o.ad_id), 2) AS spend_usd
    FROM outcome o LEFT JOIN (SELECT DISTINCT ON (ad_id) ad_id, ad_name FROM meta_ad_daily_insights ORDER BY ad_id, metric_date DESC) a ON a.ad_id = o.ad_id
    GROUP BY o.ad_id
  ),
  by_agent AS (
    SELECT coalesce(nullif(btrim(agent_name), ''), 'Not recorded') AS k, count(*) AS leads,
      round((percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM lead_at - first_in) / 60))::numeric, 1) AS med_min,
      count(*) FILTER (WHERE lead_at <= first_in + interval '1 hour') AS within_1h,
      count(*) FILTER (WHERE chat_grade = 'hot') AS hot, count(*) FILTER (WHERE chat_grade = 'warm') AS warm,
      count(*) FILTER (WHERE booked) AS booked, count(*) FILTER (WHERE visited) AS visited,
      round(coalesce(sum(revenue), 0)) AS revenue
    FROM outcome WHERE lead_id IS NOT NULL AND lead_at >= first_in - interval '1 day'
    GROUP BY 1
  )
  SELECT jsonb_build_object(
    'from', v_from, 'to', v_today - 1, 'matches', coalesce(v_counts, '{}'::jsonb),
    'steps', (SELECT to_jsonb(s) FROM steps s),
    'by_grade', coalesce((SELECT jsonb_agg(to_jsonb(g) ORDER BY CASE g.k WHEN 'hot' THEN 1 WHEN 'warm' THEN 2 WHEN 'cold' THEN 3 ELSE 4 END) FROM by_grade g), '[]'::jsonb),
    'by_ad', coalesce((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.chats DESC) FROM (SELECT * FROM by_ad ORDER BY chats DESC LIMIT 20) a), '[]'::jsonb),
    'by_agent', coalesce((SELECT jsonb_agg(to_jsonb(g) ORDER BY g.leads DESC) FROM by_agent g), '[]'::jsonb)
  ) INTO v_chat;

  INSERT INTO mis_internal.cc_insights (id, chat) VALUES (1, v_chat)
  ON CONFLICT (id) DO UPDATE SET chat = excluded.chat;
  RETURN jsonb_build_object('matches', v_counts, 'bytes', length(v_chat::text));
END;
$function$;
REVOKE ALL ON FUNCTION mis_internal.refresh_chat_funnel() FROM PUBLIC, anon, authenticated;

DO $migration$
DECLARE
  v_def text := pg_get_functiondef('public.get_call_center_dashboard(integer)'::regprocedure);
  v_new text;
BEGIN
  v_new := replace(v_def, 'payload || jsonb_build_object(''refreshed_at'', refreshed_at)',
    'payload || jsonb_build_object(''refreshed_at'', refreshed_at, ''chat'', chat)');
  IF v_new = v_def THEN RAISE EXCEPTION 'get_call_center_dashboard did not match the expected text'; END IF;
  EXECUTE v_new;
END;
$migration$;

-- 7:04 AM Dhaka (01:04 UTC), after the call center insights.
SELECT cron.schedule('refresh-chat-funnel', '4 1 * * *', $$SELECT mis_internal.refresh_chat_funnel()$$);

-- The Unit economics tab shows the same Messenger funnel, with chat grades as the prospect step.
DO $migration$
DECLARE
  v_def text := pg_get_functiondef('public.get_unit_economics()'::regprocedure);
  v_new text;
BEGIN
  v_new := replace(v_def, '''spend_usd'', m.spend,',
    '''spend_usd'', m.spend,
      ''chat'', (SELECT x.chat FROM mis_internal.cc_insights x WHERE x.id = 1),');
  IF v_new = v_def THEN RAISE EXCEPTION 'get_unit_economics did not match the expected text'; END IF;
  EXECUTE v_new;
END;
$migration$;
