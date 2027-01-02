-- Call center performance for the admin dashboard: daily volume, speed, agents, follow-ups,
-- and doctors by month.
--
-- Small precomputed tables. Today and yesterday rebuild every hour from 9 AM to 11 PM Dhaka
-- (about a second), and the last 60 days plus doctor months rebuild at 7:00 AM Dhaka. The
-- dashboard reads only these tables through one admin-guarded RPC. Writes only to its own tables.
--
-- Sources and limits:
--   * calls: crm_call_interactions, which holds the calls agents log in the CRM. There is no
--     phone system feed, so missed calls and call lengths are not known.
--   * chats: zernio_messages (Messenger, from Dec 26 2026). A reply inside 30 seconds counts as
--     an automatic or saved reply; a person's reply is the first outgoing message after that.
--   * numbers: phone numbers people typed in chat; call-back time is to the first outbound call
--     logged to that number.
--   * waiting: chat, WhatsApp and website leads from the last 48 hours with no outbound call and
--     no booking yet (hotline and doctor recommendation leads are already on the phone).
--   * bookings: appointments created in the CRM that day (Lead intake or the outgoing call sheet).
--   * doctors: CRM bookings by appointment month and doctor, visits verified against MIS, and
--     MIS revenue and patients billed under that doctor.

CREATE TABLE IF NOT EXISTS mis_internal.cc_daily (
  day date PRIMARY KEY,
  leads int NOT NULL DEFAULT 0,
  leads_by_source jsonb NOT NULL DEFAULT '{}'::jsonb,
  calls_in int NOT NULL DEFAULT 0,
  calls_out int NOT NULL DEFAULT 0,
  bookings int NOT NULL DEFAULT 0,
  chat_turns int,
  chat_auto int,
  chat_human int,
  chat_human_med_min numeric,
  chat_human_p90_min numeric,
  numbers_shared int,
  numbers_called int,
  numbers_called_1h int,
  callback_med_min numeric,
  followups jsonb NOT NULL DEFAULT '{}'::jsonb,
  hourly jsonb NOT NULL DEFAULT '{}'::jsonb,
  refreshed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mis_internal.cc_agent_daily (
  day date NOT NULL,
  agent text NOT NULL,
  calls_in int NOT NULL DEFAULT 0,
  calls_out int NOT NULL DEFAULT 0,
  reached int NOT NULL DEFAULT 0,
  bookings int NOT NULL DEFAULT 0,
  PRIMARY KEY (day, agent)
);

CREATE TABLE IF NOT EXISTS mis_internal.cc_doctor_month (
  month date NOT NULL,
  doctor text NOT NULL,
  bookings int NOT NULL DEFAULT 0,
  verified_visits int NOT NULL DEFAULT 0,
  mis_patients int NOT NULL DEFAULT 0,
  mis_new_patients int NOT NULL DEFAULT 0,
  mis_revenue numeric NOT NULL DEFAULT 0,
  PRIMARY KEY (month, doctor)
);

CREATE TABLE IF NOT EXISTS mis_internal.cc_meta (
  id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  refreshed_at timestamptz,
  daily_refreshed_at timestamptz,
  waiting int,
  waiting_oldest_at timestamptz,
  waiting_by_source jsonb NOT NULL DEFAULT '{}'::jsonb,
  chat_history_starts date
);

ALTER TABLE mis_internal.cc_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE mis_internal.cc_agent_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE mis_internal.cc_doctor_month ENABLE ROW LEVEL SECURITY;
ALTER TABLE mis_internal.cc_meta ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON mis_internal.cc_daily, mis_internal.cc_agent_daily, mis_internal.cc_doctor_month, mis_internal.cc_meta
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION mis_internal.refresh_call_center(p_days int DEFAULT 1, p_doctors boolean DEFAULT false)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'mis_internal'
SET statement_timeout = '60s'
SET lock_timeout = '2s'
SET jit = off
AS $function$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_from date := v_today - greatest(0, least(coalesce(p_days, 1), 120));
  v_start timestamptz := (v_from::timestamp AT TIME ZONE 'Asia/Dhaka');
BEGIN
  DELETE FROM mis_internal.cc_daily WHERE day >= v_from;
  DELETE FROM mis_internal.cc_agent_daily WHERE day >= v_from;

  WITH days AS (SELECT d::date AS day FROM generate_series(v_from, v_today, interval '1 day') d),
  leads AS (
    SELECT (el.created_at AT TIME ZONE 'Asia/Dhaka') AS t, coalesce(el.source_name, 'Unknown') AS src
    FROM mis_internal.executive_leads el
    WHERE el.created_at >= v_start AND coalesce(el.lead_status, '') <> 'suppressed'
      AND NOT coalesce(public.is_test_crm_lead(el.lead_name, el.notes), false)
  ),
  calls AS (
    SELECT (call_started_at AT TIME ZONE 'Asia/Dhaka') AS t, call_direction AS dir
    FROM crm_call_interactions WHERE call_started_at >= v_start
  ),
  books AS (
    SELECT (created_at AT TIME ZONE 'Asia/Dhaka')::date AS day
    FROM mis_internal.executive_appointments
    WHERE created_at >= v_start AND source_system IN ('app', 'outgoing_call_queue')
  ),
  msgs AS (
    SELECT zernio_conversation_id AS c, direction AS d, sent_at AS t,
      lag(direction) OVER (PARTITION BY zernio_conversation_id ORDER BY sent_at) AS pd
    FROM zernio_messages WHERE sent_at >= v_start - interval '1 day' AND platform = 'facebook'
  ),
  turns AS MATERIALIZED (
    SELECT c, t FROM msgs WHERE d = 'incoming' AND coalesce(pd, 'outgoing') = 'outgoing' AND t >= v_start
  ),
  rep AS (
    SELECT (tu.t AT TIME ZONE 'Asia/Dhaka')::date AS day,
      (SELECT min(z.sent_at) FROM zernio_messages z WHERE z.zernio_conversation_id = tu.c AND z.direction = 'outgoing' AND z.sent_at > tu.t) AS first_reply,
      (SELECT min(z.sent_at) FROM zernio_messages z WHERE z.zernio_conversation_id = tu.c AND z.direction = 'outgoing' AND z.sent_at > tu.t + interval '30 seconds') AS human_reply,
      tu.t
    FROM turns tu
  ),
  chat AS (
    SELECT day, count(*) AS turns,
      count(*) FILTER (WHERE first_reply <= t + interval '30 seconds') AS auto,
      count(human_reply) AS human,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM human_reply - t) / 60) AS med,
      percentile_cont(0.9) WITHIN GROUP (ORDER BY extract(epoch FROM human_reply - t) / 60) AS p90
    FROM rep GROUP BY day
  ),
  shared AS (
    SELECT p AS phone, min(m.sent_at) AS got
    FROM zernio_messages m, unnest(m.extracted_phones) p
    WHERE m.direction = 'incoming' AND m.sent_at >= v_start
    GROUP BY p
  ),
  cb AS (
    SELECT (s.got AT TIME ZONE 'Asia/Dhaka')::date AS day, s.got,
      (SELECT min(ci.call_started_at) FROM crm_call_interactions ci
        WHERE ci.phone_normalized = s.phone AND ci.call_direction = 'outbound' AND ci.call_started_at >= s.got) AS called
    FROM shared s
  ),
  cbd AS (
    SELECT day, count(*) AS shared, count(called) AS called,
      count(*) FILTER (WHERE called <= got + interval '1 hour') AS called_1h,
      percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM called - got) / 60) AS med
    FROM cb GROUP BY day
  ),
  fu AS (
    SELECT day, jsonb_object_agg(code, n) AS j FROM (
      SELECT (called_at AT TIME ZONE 'Asia/Dhaka')::date AS day, coalesce(outcome_code, status) AS code, count(*) AS n
      FROM outgoing_call_attempts WHERE called_at >= v_start GROUP BY 1, 2) x GROUP BY day
  ),
  src AS (
    SELECT day, jsonb_object_agg(src, n) AS j, sum(n)::int AS total
    FROM (SELECT t::date AS day, src, count(*) AS n FROM leads GROUP BY 1, 2) x GROUP BY day
  ),
  hourly_counts AS (
    SELECT t::date AS day, extract(hour FROM t)::int AS h, 'leads' AS k, count(*) AS n FROM leads GROUP BY 1, 2
    UNION ALL
    SELECT t::date, extract(hour FROM t)::int, CASE WHEN dir = 'inbound' THEN 'in' ELSE 'out' END, count(*) FROM calls
    WHERE dir IN ('inbound', 'outbound') GROUP BY 1, 2, 3
  ),
  grid AS (
    SELECT d.day, k.k, h.h, coalesce(hc.n, 0) AS n
    FROM days d CROSS JOIN (VALUES ('leads'), ('in'), ('out')) k(k) CROSS JOIN generate_series(0, 23) h(h)
    LEFT JOIN hourly_counts hc ON hc.day = d.day AND hc.k = k.k AND hc.h = h.h
  ),
  hours AS (
    SELECT day, jsonb_object_agg(k, arr) AS j
    FROM (SELECT day, k, jsonb_agg(n ORDER BY h) AS arr FROM grid GROUP BY day, k) x GROUP BY day
  ),
  calld AS (
    SELECT t::date AS day, count(*) FILTER (WHERE dir = 'inbound') AS cin, count(*) FILTER (WHERE dir = 'outbound') AS cout
    FROM calls GROUP BY 1
  ),
  bookd AS (SELECT day, count(*) AS n FROM books GROUP BY 1)
  INSERT INTO mis_internal.cc_daily (day, leads, leads_by_source, calls_in, calls_out, bookings, chat_turns, chat_auto,
    chat_human, chat_human_med_min, chat_human_p90_min, numbers_shared, numbers_called, numbers_called_1h,
    callback_med_min, followups, hourly, refreshed_at)
  SELECT d.day,
    coalesce(src.total, 0),
    coalesce(src.j, '{}'::jsonb),
    coalesce(calld.cin, 0),
    coalesce(calld.cout, 0),
    coalesce(bookd.n, 0),
    chat.turns, chat.auto, chat.human, round(chat.med::numeric, 1), round(chat.p90::numeric, 1),
    cbd.shared, cbd.called, cbd.called_1h, round(cbd.med::numeric, 1),
    coalesce(fu.j, '{}'::jsonb), hours.j, now()
  FROM days d
  LEFT JOIN chat USING (day)
  LEFT JOIN cbd USING (day)
  LEFT JOIN fu USING (day)
  LEFT JOIN src USING (day)
  LEFT JOIN hours USING (day)
  LEFT JOIN calld USING (day)
  LEFT JOIN bookd USING (day);

  INSERT INTO mis_internal.cc_agent_daily (day, agent, calls_in, calls_out, reached, bookings)
  SELECT day, agent, sum(cin), sum(cout), sum(reached), sum(books) FROM (
    SELECT (call_started_at AT TIME ZONE 'Asia/Dhaka')::date AS day, coalesce(nullif(btrim(agent_name), ''), 'Not recorded') AS agent,
      count(*) FILTER (WHERE call_direction = 'inbound') AS cin, count(*) FILTER (WHERE call_direction = 'outbound') AS cout,
      0 AS reached, 0 AS books
    FROM crm_call_interactions WHERE call_started_at >= v_start GROUP BY 1, 2
    UNION ALL
    SELECT (called_at AT TIME ZONE 'Asia/Dhaka')::date, coalesce(nullif(btrim(assigned_agent), ''), 'Not recorded'), 0, 0,
      count(*) FILTER (WHERE outcome_code IN ('reached', 'booked_appointment', 'already_visited', 'not_interested')), 0
    FROM outgoing_call_attempts WHERE called_at >= v_start GROUP BY 1, 2
    UNION ALL
    SELECT (created_at AT TIME ZONE 'Asia/Dhaka')::date, coalesce(nullif(btrim(created_by), ''), 'Not recorded'), 0, 0, 0, count(*)
    FROM mis_internal.executive_appointments
    WHERE created_at >= v_start AND source_system IN ('app', 'outgoing_call_queue') GROUP BY 1, 2
  ) x GROUP BY day, agent;

  INSERT INTO mis_internal.cc_meta (id, refreshed_at, waiting, waiting_oldest_at, waiting_by_source, chat_history_starts)
  SELECT 1, now(), count(*), min(w.created_at), coalesce(jsonb_object_agg(w.src, w.n) FILTER (WHERE w.src IS NOT NULL), '{}'::jsonb),
    (SELECT (min(sent_at) AT TIME ZONE 'Asia/Dhaka')::date FROM zernio_messages WHERE platform = 'facebook')
  FROM (
    SELECT l.source_name AS src, l.created_at, count(*) OVER (PARTITION BY l.source_name) AS n
    FROM mis_internal.executive_leads l
    WHERE l.created_at >= now() - interval '48 hours'
      AND coalesce(l.source_name, '') NOT IN ('Hotline', 'Doctor Recommendation')
      AND coalesce(l.lead_status, '') <> 'suppressed'
      AND NOT coalesce(public.is_test_crm_lead(l.lead_name, l.notes), false)
      AND NOT EXISTS (SELECT 1 FROM crm_call_interactions ci WHERE ci.call_direction = 'outbound'
        AND (ci.lead_id = l.id OR (l.phone_normalized IS NOT NULL AND ci.phone_normalized = l.phone_normalized))
        AND ci.call_started_at >= l.created_at - interval '1 hour')
      AND NOT EXISTS (SELECT 1 FROM mis_internal.executive_appointments a WHERE a.lead_id = l.id)
  ) w
  ON CONFLICT (id) DO UPDATE SET refreshed_at = excluded.refreshed_at, waiting = excluded.waiting,
    waiting_oldest_at = excluded.waiting_oldest_at, waiting_by_source = excluded.waiting_by_source,
    chat_history_starts = excluded.chat_history_starts;

  IF p_doctors THEN
    DELETE FROM mis_internal.cc_doctor_month;
    INSERT INTO mis_internal.cc_doctor_month (month, doctor, bookings, verified_visits, mis_patients, mis_new_patients, mis_revenue)
    SELECT month, doctor, sum(b), sum(v), sum(p), sum(np), sum(rev) FROM (
      SELECT date_trunc('month', a.appointment_date)::date AS month,
        coalesce(d.name, nullif(btrim(a.doctor_service), ''), 'Not recorded') AS doctor,
        count(*) FILTER (WHERE a.appointment_status NOT IN ('Cancelled', 'Rescheduled')) AS b,
        count(*) FILTER (WHERE a.attended) AS v, 0 AS p, 0 AS np, 0::numeric AS rev
      FROM mis_internal.executive_appointments a LEFT JOIN doctors d ON d.id = a.doctor_id
      WHERE a.appointment_date >= date '2026-10-01' AND a.appointment_date <= v_today
        AND a.source_system IN ('app', 'outgoing_call_queue')
      GROUP BY 1, 2
      UNION ALL
      SELECT date_trunc('month', i.invoice_date)::date, coalesce(d.name, nullif(btrim(i.consultant_name_raw), ''), 'Not recorded'),
        0, 0, count(DISTINCT i.patient_id),
        count(DISTINCT i.patient_id) FILTER (WHERE f.first_date >= date_trunc('month', i.invoice_date)::date),
        sum(coalesce(i.net_bill, 0))
      FROM invoices i
      LEFT JOIN doctors d ON d.id = i.doctor_id
      LEFT JOIN (SELECT patient_id, min(invoice_date) AS first_date FROM invoices
                 WHERE reconciliation_status = 'matched' AND coalesce(invoice_status, '') NOT IN ('void', 'cancelled')
                 GROUP BY 1) f ON f.patient_id = i.patient_id
      WHERE i.invoice_date >= date '2026-10-01' AND i.reconciliation_status = 'matched'
        AND coalesce(i.invoice_status, '') NOT IN ('void', 'cancelled')
      GROUP BY 1, 2
    ) x GROUP BY month, doctor;
    UPDATE mis_internal.cc_meta SET daily_refreshed_at = now() WHERE id = 1;
  END IF;

  RETURN jsonb_build_object('from', v_from, 'days', (SELECT count(*) FROM mis_internal.cc_daily WHERE day >= v_from),
    'doctors', p_doctors);
END;
$function$;

REVOKE ALL ON FUNCTION mis_internal.refresh_call_center(int, boolean) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_call_center_dashboard(p_days int DEFAULT 30)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'mis_internal'
SET statement_timeout = '10s'
AS $function$
DECLARE
  v_from date := (now() AT TIME ZONE 'Asia/Dhaka')::date - greatest(1, least(coalesce(p_days, 30), 90));
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Admin access required.';
  END IF;
  RETURN jsonb_build_object(
    'version', 1,
    'today', (now() AT TIME ZONE 'Asia/Dhaka')::date,
    'meta', (SELECT to_jsonb(m) - 'id' FROM mis_internal.cc_meta m WHERE m.id = 1),
    'days', coalesce((SELECT jsonb_agg(to_jsonb(d) - 'refreshed_at' ORDER BY d.day) FROM mis_internal.cc_daily d WHERE d.day >= v_from), '[]'::jsonb),
    'agents', coalesce((SELECT jsonb_agg(to_jsonb(a) ORDER BY a.day, a.agent) FROM mis_internal.cc_agent_daily a WHERE a.day >= v_from), '[]'::jsonb),
    'doctors', coalesce((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.month, x.mis_revenue DESC) FROM mis_internal.cc_doctor_month x), '[]'::jsonb),
    'offers', coalesce((SELECT jsonb_agg(jsonb_build_object('month', f.month, 'bucket', f.bucket, 'new_people', f.np,
        'new_booked', f.nb, 'new_paid', f.npd, 'new_revenue', f.rev, 'existing_paid', f.ep, 'existing_revenue', f.er) ORDER BY f.month, f.np DESC)
      FROM (SELECT month, bucket, sum(new_people) np, sum(new_booked) nb, sum(new_paid) npd, round(sum(new_revenue)) rev,
              sum(existing_paid) ep, round(sum(existing_revenue)) er
            FROM mis_internal.unit_econ_funnel WHERE month >= date '2026-10-01' GROUP BY 1, 2) f), '[]'::jsonb)
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.get_call_center_dashboard(int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_call_center_dashboard(int) TO authenticated;

-- Hourly from 9 AM to 11 PM Dhaka (03:05-17:05 UTC): today and yesterday only.
SELECT cron.schedule('refresh-call-center-hourly', '5 3-17 * * *', $$SELECT mis_internal.refresh_call_center(1, false)$$);
-- 7:00 AM Dhaka (01:00 UTC): the last 60 days and doctor months.
SELECT cron.schedule('refresh-call-center-daily', '0 1 * * *', $$SELECT mis_internal.refresh_call_center(60, true)$$);
