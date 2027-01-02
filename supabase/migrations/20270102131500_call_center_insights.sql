-- Call center insights: the granular figures behind the Call center tab's second half.
--
-- One row, rebuilt at 7:02 AM Dhaka (01:02 UTC) after the daily call center summary, and read
-- by public.get_call_center_dashboard as "insights". Writes only to its own table.
--   * first_reply: new Messenger chats (first patient message with no earlier message in that
--     chat), last 60 days: minutes to the first reply by a person (after 30 seconds), by hour and
--     weekday the chat arrived. Zernio chat history starts on Dec 26 2026.
--   * night: new chats from 9 PM to 9 AM, and how many got a person's reply by 10 AM.
--   * number_to_call: phone numbers typed in chat, last 60 days, by wait to the first logged
--     outgoing call, and whether a CRM booking followed for that number.
--   * booking_grid: CRM leads, last 90 days, by weekday and hour they were created: booked, and
--     visited (visit verified against MIS).
--   * call_grid: calls logged, last 90 days, by weekday and hour, with the number of each weekday
--     in the window so the tab can show averages.
--   * chat_grid: Messenger chats with a patient message, counted once per chat per day and hour,
--     from Dec 26 2026 (or the last 60 days), with their own weekday counts. Agents usually create
--     the CRM lead during the call, so chats, not leads, show when demand arrives.
--   * agents: call center bookings by who created them, last 60 days: booked, due, visited,
--     MIS revenue on the matched visit.
--   * callback_hours: follow-up call attempts, last 60 days, by hour: reached and booked.
-- Weekdays are ISO (1 = Monday). Hours are Dhaka clock.

CREATE TABLE IF NOT EXISTS mis_internal.cc_insights (
  id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  refreshed_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE mis_internal.cc_insights ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON mis_internal.cc_insights FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION mis_internal.refresh_cc_insights()
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'mis_internal'
SET statement_timeout = '60s'
SET lock_timeout = '2s'
SET jit = off
AS $function$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_60 timestamptz := ((v_today - 60)::timestamp AT TIME ZONE 'Asia/Dhaka');
  v_90 timestamptz := ((v_today - 90)::timestamp AT TIME ZONE 'Asia/Dhaka');
  v_end timestamptz := (v_today::timestamp AT TIME ZONE 'Asia/Dhaka');
  v_payload jsonb;
BEGIN
  WITH firsts AS MATERIALIZED (
    SELECT zernio_conversation_id AS c, min(sent_at) AS t
    FROM zernio_messages
    WHERE platform = 'facebook' AND direction = 'incoming' AND sent_at >= v_60 AND sent_at < v_end
    GROUP BY 1
  ),
  fresh AS MATERIALIZED (
    SELECT f.c, f.t, f.t AT TIME ZONE 'Asia/Dhaka' AS lt,
      (SELECT min(z.sent_at) FROM zernio_messages z WHERE z.zernio_conversation_id = f.c AND z.direction = 'outgoing'
         AND z.sent_at > f.t + interval '30 seconds') AS hr
    FROM firsts f
    WHERE NOT EXISTS (SELECT 1 FROM zernio_messages z WHERE z.zernio_conversation_id = f.c AND z.sent_at < f.t)
  ),
  fr AS (SELECT *, extract(epoch FROM hr - t) / 60 AS mins FROM fresh),
  fr_hour AS (
    SELECT extract(hour FROM lt)::int AS k, count(*) AS n, count(hr) AS replied,
      count(*) FILTER (WHERE mins <= 15) AS within15,
      round((percentile_cont(0.5) WITHIN GROUP (ORDER BY mins))::numeric, 1) AS med
    FROM fr GROUP BY 1
  ),
  fr_dow AS (
    SELECT extract(isodow FROM lt)::int AS k, count(*) AS n, count(hr) AS replied,
      count(*) FILTER (WHERE mins <= 15) AS within15,
      round((percentile_cont(0.5) WITHIN GROUP (ORDER BY mins))::numeric, 1) AS med
    FROM fr GROUP BY 1
  ),
  night AS (
    SELECT count(*) AS n,
      count(*) FILTER (WHERE hr IS NOT NULL AND (hr AT TIME ZONE 'Asia/Dhaka') <=
        (CASE WHEN extract(hour FROM lt) >= 21 THEN lt::date + 1 ELSE lt::date END) + time '10:00') AS by_10am,
      round((percentile_cont(0.5) WITHIN GROUP (ORDER BY mins))::numeric, 1) AS med
    FROM fr WHERE extract(hour FROM lt) >= 21 OR extract(hour FROM lt) < 9
  ),
  shared AS (
    SELECT p AS phone, min(m.sent_at) AS got
    FROM zernio_messages m, unnest(m.extracted_phones) p
    WHERE m.direction = 'incoming' AND m.sent_at >= v_60 AND m.sent_at < v_end
    GROUP BY p
  ),
  ntc AS (
    SELECT s.got,
      (SELECT min(ci.call_started_at) FROM crm_call_interactions ci
        WHERE ci.phone_normalized = s.phone AND ci.call_direction = 'outbound' AND ci.call_started_at >= s.got) AS called,
      EXISTS (SELECT 1 FROM crm_leads l JOIN mis_internal.executive_appointments a ON a.lead_id = l.id
        WHERE l.phone_normalized = s.phone AND a.created_at >= s.got - interval '1 hour') AS booked
    FROM shared s
  ),
  ntc_b AS (
    SELECT CASE WHEN called IS NULL THEN 'not_called'
                WHEN called <= got + interval '15 minutes' THEN 'under_15m'
                WHEN called <= got + interval '1 hour' THEN '15_60m'
                WHEN called <= got + interval '4 hours' THEN '1_4h'
                ELSE 'over_4h' END AS k,
      count(*) AS n, count(*) FILTER (WHERE booked) AS booked
    FROM ntc GROUP BY 1
  ),
  leads AS (
    SELECT el.id, el.created_at AT TIME ZONE 'Asia/Dhaka' AS lt
    FROM mis_internal.executive_leads el
    WHERE el.created_at >= v_90 AND el.created_at < v_end AND coalesce(el.lead_status, '') <> 'suppressed'
      AND NOT coalesce(public.is_test_crm_lead(el.lead_name, el.notes), false)
  ),
  lb AS (
    SELECT lead_id, bool_or(coalesce(attended, false)) AS visited
    FROM mis_internal.executive_appointments WHERE lead_id IS NOT NULL GROUP BY 1
  ),
  bgrid AS (
    SELECT extract(isodow FROM l.lt)::int AS d, extract(hour FROM l.lt)::int AS h, count(*) AS n,
      count(lb.lead_id) AS booked, count(*) FILTER (WHERE lb.visited) AS visited
    FROM leads l LEFT JOIN lb ON lb.lead_id = l.id GROUP BY 1, 2
  ),
  cgrid AS (
    SELECT extract(isodow FROM call_started_at AT TIME ZONE 'Asia/Dhaka')::int AS d,
      extract(hour FROM call_started_at AT TIME ZONE 'Asia/Dhaka')::int AS h, count(*) AS n
    FROM crm_call_interactions
    WHERE call_started_at >= v_90 AND call_started_at < v_end AND call_direction IN ('inbound', 'outbound')
    GROUP BY 1, 2
  ),
  wdays AS (
    SELECT extract(isodow FROM d)::int AS d, count(*) AS n
    FROM generate_series(v_today - 90, v_today - 1, interval '1 day') d GROUP BY 1
  ),
  ag AS (
    SELECT coalesce(nullif(btrim(a.created_by), ''), 'Not recorded') AS agent, count(*) AS booked,
      count(*) FILTER (WHERE a.appointment_date < v_today AND coalesce(a.appointment_status, '') NOT IN ('Cancelled', 'Rescheduled')) AS due,
      count(*) FILTER (WHERE a.appointment_date < v_today AND a.attended) AS visited,
      coalesce(sum(i.net_bill) FILTER (WHERE a.attended), 0) AS revenue
    FROM mis_internal.executive_appointments a
    LEFT JOIN invoices i ON i.id = a.matched_invoice_id
    WHERE a.created_at >= v_60 AND a.created_at < v_end AND a.source_system IN ('app', 'outgoing_call_queue')
    GROUP BY 1
  ),
  chats AS (
    SELECT extract(isodow FROM sent_at AT TIME ZONE 'Asia/Dhaka')::int AS d,
      extract(hour FROM sent_at AT TIME ZONE 'Asia/Dhaka')::int AS h,
      count(DISTINCT zernio_conversation_id::text || (sent_at AT TIME ZONE 'Asia/Dhaka')::date::text) AS n
    FROM zernio_messages
    WHERE platform = 'facebook' AND direction = 'incoming' AND sent_at >= greatest(v_60, timestamptz '2026-12-26 00:00+06') AND sent_at < v_end
    GROUP BY 1, 2
  ),
  chat_days AS (
    SELECT extract(isodow FROM d)::int AS d, count(*) AS n
    FROM generate_series(greatest(v_today - 60, date '2026-12-26'), v_today - 1, interval '1 day') d GROUP BY 1
  ),
  cbh AS (
    SELECT extract(hour FROM called_at AT TIME ZONE 'Asia/Dhaka')::int AS h, count(*) AS n,
      count(*) FILTER (WHERE outcome_code IN ('reached', 'booked_appointment', 'already_visited', 'not_interested')) AS reached,
      count(*) FILTER (WHERE outcome_code = 'booked_appointment' OR booked_appointment_id IS NOT NULL) AS booked
    FROM outgoing_call_attempts
    WHERE called_at >= v_60 AND called_at < v_end
    GROUP BY 1
  )
  SELECT jsonb_build_object(
    'from_60', v_today - 60, 'from_90', v_today - 90, 'to', v_today - 1,
    'chat_history_starts', (SELECT (min(sent_at) FILTER (WHERE sent_at >= date '2026-12-01') AT TIME ZONE 'Asia/Dhaka')::date FROM zernio_messages WHERE platform = 'facebook'),
    'first_reply', jsonb_build_object(
      'total', (SELECT jsonb_build_object('n', count(*), 'replied', count(hr), 'within15', count(*) FILTER (WHERE mins <= 15),
                 'med', round((percentile_cont(0.5) WITHIN GROUP (ORDER BY mins))::numeric, 1)) FROM fr),
      'by_hour', coalesce((SELECT jsonb_agg(jsonb_build_object('k', k, 'n', n, 'replied', replied, 'within15', within15, 'med', med) ORDER BY k) FROM fr_hour), '[]'::jsonb),
      'by_dow', coalesce((SELECT jsonb_agg(jsonb_build_object('k', k, 'n', n, 'replied', replied, 'within15', within15, 'med', med) ORDER BY k) FROM fr_dow), '[]'::jsonb)),
    'night', (SELECT jsonb_build_object('n', n, 'by_10am', by_10am, 'med', med) FROM night),
    'number_to_call', coalesce((SELECT jsonb_agg(jsonb_build_object('k', k, 'n', n, 'booked', booked)) FROM ntc_b), '[]'::jsonb),
    'booking_grid', coalesce((SELECT jsonb_agg(jsonb_build_array(d, h, n, booked, visited) ORDER BY d, h) FROM bgrid), '[]'::jsonb),
    'call_grid', coalesce((SELECT jsonb_agg(jsonb_build_array(d, h, n) ORDER BY d, h) FROM cgrid), '[]'::jsonb),
    'weekday_counts', coalesce((SELECT jsonb_object_agg(d::text, n) FROM wdays), '{}'::jsonb),
    'chat_grid', coalesce((SELECT jsonb_agg(jsonb_build_array(d, h, n) ORDER BY d, h) FROM chats), '[]'::jsonb),
    'chat_weekday_counts', coalesce((SELECT jsonb_object_agg(d::text, n) FROM chat_days), '{}'::jsonb),
    'agents', coalesce((SELECT jsonb_agg(jsonb_build_object('agent', agent, 'booked', booked, 'due', due, 'visited', visited, 'revenue', round(revenue)) ORDER BY booked DESC) FROM ag), '[]'::jsonb),
    'callback_hours', coalesce((SELECT jsonb_agg(jsonb_build_object('h', h, 'n', n, 'reached', reached, 'booked', booked) ORDER BY h) FROM cbh), '[]'::jsonb)
  ) INTO v_payload;

  INSERT INTO mis_internal.cc_insights (id, payload, refreshed_at) VALUES (1, v_payload, now())
  ON CONFLICT (id) DO UPDATE SET payload = excluded.payload, refreshed_at = excluded.refreshed_at;
  RETURN jsonb_build_object('bytes', length(v_payload::text));
END;
$function$;
REVOKE ALL ON FUNCTION mis_internal.refresh_cc_insights() FROM PUBLIC, anon, authenticated;

-- Add "insights" to the dashboard read (changed in place so any other edit stays).
DO $migration$
DECLARE
  v_def text := pg_get_functiondef('public.get_call_center_dashboard(integer)'::regprocedure);
  v_new text;
BEGIN
  v_new := replace(v_def, '''today'', (now() AT TIME ZONE ''Asia/Dhaka'')::date,',
    '''today'', (now() AT TIME ZONE ''Asia/Dhaka'')::date,
    ''insights'', (SELECT payload || jsonb_build_object(''refreshed_at'', refreshed_at) FROM mis_internal.cc_insights WHERE id = 1),');
  IF v_new = v_def THEN RAISE EXCEPTION 'get_call_center_dashboard did not match the expected text'; END IF;
  EXECUTE v_new;
END;
$migration$;

-- 7:02 AM Dhaka (01:02 UTC), after the daily call center summary.
SELECT cron.schedule('refresh-call-center-insights', '2 1 * * *', $$SELECT mis_internal.refresh_cc_insights()$$);
