-- Meta ads executive summary for the admin dashboard (weekly and monthly).
--
-- One small precomputed summary, rebuilt once a day at 6:40 AM Dhaka (00:40 UTC), after the
-- overnight Mysoft sync, the 6 AM call sheet and the morning patient-context pull. The dashboard
-- reads only these tables through one admin-guarded RPC, so opening it never scans leads,
-- invoices or Meta data live.
--
-- Populations, per period (Monday weeks and calendar months, Bangladesh dates):
--   * people: CRM contacts whose first lead in the period falls in it, one per linked patient
--     (else per lead), under the source of that first lead (same rules as the patient funnel);
--   * new: no final matched MIS invoice (patient record or phone) dated before that lead date;
--     returning: at least one such earlier invoice. Returning people are never ad results;
--   * paying: an invoice on or after the lead date. First revenue is the first bill day, all
--     revenue every bill day from the lead date to the latest loaded invoice.
--   * spend, Meta chats: meta_ad_daily_insights for the Ekagra Health ad account, one row per
--     ad and day; Facebook chats band: mis_internal.patient_funnel(..., 'facebook').chats.
-- Writes only to its own three tables. No patient, lead, appointment or billing rows change.

CREATE TABLE IF NOT EXISTS mis_internal.meta_exec_settings (
  id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  usd_to_bdt numeric NOT NULL DEFAULT 122 CHECK (usd_to_bdt > 0),
  ad_account_id text NOT NULL DEFAULT '700609876173906',
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO mis_internal.meta_exec_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS mis_internal.meta_exec_period (
  period_type text NOT NULL CHECK (period_type IN ('week', 'month')),
  period_start date NOT NULL,
  period_end date NOT NULL,
  spend_usd numeric NOT NULL DEFAULT 0,
  meta_chats numeric NOT NULL DEFAULT 0,
  impressions bigint NOT NULL DEFAULT 0,
  link_clicks bigint NOT NULL DEFAULT 0,
  fb_chats_started int,
  fb_shared_phone int,
  fb_became_lead int,
  refreshed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (period_type, period_start)
);

CREATE TABLE IF NOT EXISTS mis_internal.meta_exec_source (
  period_type text NOT NULL,
  period_start date NOT NULL,
  source_key text NOT NULL,
  people int NOT NULL DEFAULT 0,
  new_people int NOT NULL DEFAULT 0,
  new_booked int NOT NULL DEFAULT 0,
  new_paying int NOT NULL DEFAULT 0,
  new_first_revenue numeric NOT NULL DEFAULT 0,
  new_all_revenue numeric NOT NULL DEFAULT 0,
  returning_paying int NOT NULL DEFAULT 0,
  returning_revenue numeric NOT NULL DEFAULT 0,
  leads int NOT NULL DEFAULT 0,
  leads_with_ad int NOT NULL DEFAULT 0,
  PRIMARY KEY (period_type, period_start, source_key),
  FOREIGN KEY (period_type, period_start) REFERENCES mis_internal.meta_exec_period ON DELETE CASCADE
);

ALTER TABLE mis_internal.meta_exec_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE mis_internal.meta_exec_period ENABLE ROW LEVEL SECURITY;
ALTER TABLE mis_internal.meta_exec_source ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON mis_internal.meta_exec_settings, mis_internal.meta_exec_period, mis_internal.meta_exec_source FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION mis_internal.meta_exec_source_rows(p_start date, p_end date)
RETURNS TABLE (source_key text, people int, new_people int, new_booked int, new_paying int,
  new_first_revenue numeric, new_all_revenue numeric, returning_paying int, returning_revenue numeric,
  leads int, leads_with_ad int)
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'mis_internal'
SET jit = off
AS $function$
WITH leads AS MATERIALIZED (
  SELECT el.id, el.patient_id, el.lead_date, el.phone_normalized,
    CASE
      WHEN el.source_name = 'Facebook' THEN 'facebook'
      WHEN el.source_name = 'Hotline' THEN 'hotline'
      WHEN el.source_name = 'Whatsapp' THEN 'whatsapp'
      WHEN el.source_name IN ('Book Appointment Form', 'Website Submission', 'Website') THEN 'website'
      ELSE 'other'
    END AS source_key,
    (coalesce(el.validated_meta_ad_id, el.meta_ad_id, l0.chat_ad_id, l0.pasted_ad_id) IS NOT NULL
      OR EXISTS (SELECT 1 FROM zernio_conversations c WHERE c.crm_lead_id = el.id AND c.first_meta_ad_id IS NOT NULL)) AS has_ad
  FROM mis_internal.executive_leads el
  JOIN crm_leads l0 ON l0.id = el.id
  WHERE el.lead_date BETWEEN $1 AND $2
    AND coalesce(el.lead_status, '') <> 'suppressed'
    AND NOT coalesce(public.is_test_crm_lead(el.lead_name, el.notes), false)
),
person_leads AS (
  SELECT l.*, coalesce('p' || l.patient_id, 'l' || l.id) AS person_key,
    row_number() OVER (PARTITION BY coalesce('p' || l.patient_id, 'l' || l.id) ORDER BY l.lead_date, l.id) AS rn
  FROM leads l
),
people AS MATERIALIZED (
  SELECT person_key, patient_id, lead_date AS first_date, source_key FROM person_leads WHERE rn = 1
),
appts AS (
  SELECT pl.person_key, bool_or(a.appointment_status NOT IN ('Cancelled', 'Rescheduled')) AS booked
  FROM person_leads pl
  JOIN people p ON p.person_key = pl.person_key
  JOIN mis_internal.executive_appointments a ON a.lead_id = pl.id AND a.appointment_date >= p.first_date
  GROUP BY pl.person_key
),
person_phones AS (
  SELECT DISTINCT pl.person_key, '0' || substr(pl.phone_normalized, 5) AS mis_phone
  FROM person_leads pl
  WHERE pl.phone_normalized ~ '^\+8801[0-9]{9}$'
    AND NOT EXISTS (SELECT 1 FROM meta_conversion_excluded_phones x WHERE x.phone_e164 = pl.phone_normalized)
),
invoice_matches AS (
  SELECT p.person_key, p.first_date, i.id AS invoice_id, i.invoice_date, i.net_bill, 1 AS match_rank
  FROM people p
  JOIN invoices i ON i.patient_id = p.patient_id
  WHERE i.reconciliation_status = 'matched' AND coalesce(i.invoice_status, '') NOT IN ('void', 'cancelled')
  UNION ALL
  SELECT p.person_key, p.first_date, i.id, i.invoice_date, i.net_bill, 2
  FROM person_phones pp
  JOIN people p ON p.person_key = pp.person_key
  JOIN invoices i ON i.patient_phone = pp.mis_phone
  WHERE i.reconciliation_status = 'matched' AND coalesce(i.invoice_status, '') NOT IN ('void', 'cancelled')
),
prior AS (
  SELECT DISTINCT person_key FROM invoice_matches WHERE invoice_date < first_date
),
invoice_owner AS (
  SELECT DISTINCT ON (invoice_id) person_key, invoice_date, net_bill
  FROM invoice_matches
  WHERE invoice_date >= first_date
  ORDER BY invoice_id, match_rank, first_date DESC, person_key
),
bills AS (
  SELECT person_key, invoice_date, sum(coalesce(net_bill, 0)) AS revenue FROM invoice_owner GROUP BY 1, 2
),
rev AS (
  SELECT b.person_key,
    sum(b.revenue) FILTER (WHERE b.invoice_date = f.first_bill) AS first_revenue,
    sum(b.revenue) AS all_revenue
  FROM bills b JOIN (SELECT person_key, min(invoice_date) AS first_bill FROM bills GROUP BY 1) f USING (person_key)
  GROUP BY b.person_key
),
rows AS (
  SELECT p.source_key, coalesce(a.booked, false) AS booked, (pr.person_key IS NOT NULL) AS is_returning,
    r.person_key IS NOT NULL AS paid, coalesce(r.first_revenue, 0) AS first_revenue, coalesce(r.all_revenue, 0) AS all_revenue
  FROM people p
  LEFT JOIN appts a USING (person_key)
  LEFT JOIN prior pr USING (person_key)
  LEFT JOIN rev r USING (person_key)
)
SELECT lc.source_key,
  coalesce(g.people, 0)::int AS people, coalesce(g.new_people, 0)::int AS new_people,
  coalesce(g.new_booked, 0)::int AS new_booked, coalesce(g.new_paying, 0)::int AS new_paying,
  coalesce(g.new_first_revenue, 0)::numeric AS new_first_revenue, coalesce(g.new_all_revenue, 0)::numeric AS new_all_revenue,
  coalesce(g.returning_paying, 0)::int AS returning_paying, coalesce(g.returning_revenue, 0)::numeric AS returning_revenue,
  lc.leads::int AS leads, lc.leads_with_ad::int AS leads_with_ad
FROM (SELECT source_key, count(*) AS leads, count(*) FILTER (WHERE has_ad) AS leads_with_ad FROM leads GROUP BY 1) lc
LEFT JOIN (
  SELECT source_key, count(*) AS people,
    count(*) FILTER (WHERE NOT is_returning) AS new_people,
    count(*) FILTER (WHERE NOT is_returning AND booked) AS new_booked,
    count(*) FILTER (WHERE NOT is_returning AND paid) AS new_paying,
    sum(first_revenue) FILTER (WHERE NOT is_returning) AS new_first_revenue,
    sum(all_revenue) FILTER (WHERE NOT is_returning) AS new_all_revenue,
    count(*) FILTER (WHERE is_returning AND paid) AS returning_paying,
    sum(all_revenue) FILTER (WHERE is_returning) AS returning_revenue
  FROM rows GROUP BY 1) g USING (source_key)
;
$function$;
REVOKE ALL ON FUNCTION mis_internal.meta_exec_source_rows(date, date) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION mis_internal.refresh_meta_exec_summary(p_days int DEFAULT 100)
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'mis_internal'
SET statement_timeout TO '120s'
AS $function$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_account text := (SELECT ad_account_id FROM mis_internal.meta_exec_settings WHERE id = 1);
  v_from date := greatest(date '2026-09-28', v_today - p_days);
  r record;
  v_end date;
  v_chats jsonb;
  v_count int := 0;
BEGIN
  FOR r IN
    SELECT 'week'::text AS t, d::date AS s FROM generate_series(date_trunc('week', v_from), v_today, interval '7 days') d
    UNION ALL
    SELECT 'month', d::date FROM generate_series(date_trunc('month', v_from), v_today, interval '1 month') d
  LOOP
    v_end := CASE WHEN r.t = 'week' THEN r.s + 6 ELSE (r.s + interval '1 month')::date - 1 END;
    v_chats := mis_internal.patient_funnel(r.s, least(v_end, v_today), 'facebook') -> 'chats';
    DELETE FROM mis_internal.meta_exec_period WHERE period_type = r.t AND period_start = r.s;
    INSERT INTO mis_internal.meta_exec_period (period_type, period_start, period_end, spend_usd, meta_chats,
      impressions, link_clicks, fb_chats_started, fb_shared_phone, fb_became_lead, refreshed_at)
    SELECT r.t, r.s, v_end, coalesce(sum(spend), 0), coalesce(sum(messaging_conversations_started), 0),
      coalesce(sum(impressions), 0), coalesce(sum(link_clicks), 0),
      (v_chats ->> 'started')::int, (v_chats ->> 'shared_phone')::int, (v_chats ->> 'became_lead')::int, now()
    FROM (
      SELECT DISTINCT ON (ad_id, metric_date) spend, messaging_conversations_started, impressions, link_clicks
      FROM meta_ad_daily_insights
      WHERE ad_account_id = v_account AND metric_date BETWEEN r.s AND v_end
      ORDER BY ad_id, metric_date, fetched_at DESC NULLS LAST
    ) d;
    INSERT INTO mis_internal.meta_exec_source
    SELECT r.t, r.s, x.* FROM mis_internal.meta_exec_source_rows(r.s, least(v_end, v_today)) x;
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$function$;
REVOKE ALL ON FUNCTION mis_internal.refresh_meta_exec_summary(int) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_meta_exec_dashboard(p_period_type text DEFAULT 'week', p_limit int DEFAULT 12)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'mis_internal'
SET statement_timeout TO '5s'
AS $function$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Admin access required.';
  END IF;
  IF coalesce(p_period_type, '') NOT IN ('week', 'month') THEN
    RAISE EXCEPTION 'Choose week or month.';
  END IF;
  RETURN jsonb_build_object(
    'version', 1,
    'period_type', p_period_type,
    'usd_to_bdt', (SELECT usd_to_bdt FROM mis_internal.meta_exec_settings WHERE id = 1),
    'refreshed_at', (SELECT max(refreshed_at) FROM mis_internal.meta_exec_period),
    'latest_invoice_date', (SELECT max(invoice_date) FROM invoices WHERE reconciliation_status = 'matched'),
    'latest_spend_date', (SELECT max(metric_date) FROM meta_ad_daily_insights
                           WHERE ad_account_id = (SELECT ad_account_id FROM mis_internal.meta_exec_settings WHERE id = 1)),
    'periods', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'start', p.period_start, 'end', p.period_end, 'spend_usd', round(p.spend_usd, 2),
        'meta_chats', p.meta_chats, 'impressions', p.impressions, 'link_clicks', p.link_clicks,
        'fb_chats_started', p.fb_chats_started, 'fb_shared_phone', p.fb_shared_phone, 'fb_became_lead', p.fb_became_lead,
        'sources', coalesce((SELECT jsonb_agg(jsonb_build_object(
            'key', s.source_key, 'people', s.people, 'new_people', s.new_people, 'new_booked', s.new_booked,
            'new_paying', s.new_paying, 'new_first_revenue', s.new_first_revenue, 'new_all_revenue', s.new_all_revenue,
            'returning_paying', s.returning_paying, 'returning_revenue', s.returning_revenue,
            'leads', s.leads, 'leads_with_ad', s.leads_with_ad) ORDER BY s.source_key)
          FROM mis_internal.meta_exec_source s
          WHERE s.period_type = p.period_type AND s.period_start = p.period_start), '[]'::jsonb))
        ORDER BY p.period_start DESC)
      FROM (SELECT * FROM mis_internal.meta_exec_period WHERE period_type = p_period_type
            ORDER BY period_start DESC LIMIT least(greatest(coalesce(p_limit, 12), 1), 26)) p), '[]'::jsonb)
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.get_meta_exec_dashboard(text, int) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_meta_exec_dashboard(text, int) TO authenticated;

DO $$
BEGIN
  PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'refresh-meta-exec-summary';
  PERFORM cron.schedule('refresh-meta-exec-summary', '40 0 * * *',
    $cmd$SET statement_timeout = '120s'; SELECT mis_internal.refresh_meta_exec_summary(100);$cmd$);
END $$;
