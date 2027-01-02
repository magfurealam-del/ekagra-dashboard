-- Unit economics for the admin dashboard: funnels by channel, lead bucket and main concern,
-- cohorts by first paid month, and revenue LTV against ad CAC.
--
-- One small precomputed summary, rebuilt once a day at 6:50 AM Dhaka (00:50 UTC), after the
-- Meta ads summary. The dashboard reads only these tables through one admin-guarded RPC, so
-- opening it never scans leads or invoices live. Writes only to its own four tables.
--
-- Rubric (agreed with Magfur, Jan 2 2027):
--   * person: one per linked patient, else per lead. Test leads and website spam (a link in the
--     concern) are left out. Monthly population: people whose first lead in the month falls in it.
--   * new vs existing: existing if a final matched MIS invoice on the person's patient record or
--     phone is dated before that lead. Existing people are reported apart, never as acquisitions.
--   * channel, one per person: doctor_rec if the person had a Doctor Recommendation lead on or
--     before this lead (so a later hotline or WhatsApp lead does not count for that channel);
--     otherwise the first lead's source: hotline, messenger, whatsapp, website, other.
--   * bucket and concern: lead_bucket and main_problem of the first lead; uncommon or free-text
--     concerns group as 'written_or_rare'.
--   * steps: booked (a linked appointment on or after the lead date, not cancelled or moved),
--     paid (an invoice on or after the lead date), came back (bills on a second day).
--   * revenue: MIS net bill. No margin.
--   * cohorts: MIS patients by month of their first final matched invoice (data from May 2026,
--     cohorts from June 2026). Channel from a CRM lead in the 90 days up to the first invoice
--     (doctor_rec first, then the earliest lead's source); none means walk_in.
--   * CAC: Meta ad spend in the month (Ekagra Health ad account) / new paying cohort patients
--     that month from messenger, whatsapp and hotline. LTV: revenue per cohort patient within
--     90 and 180 days of the first invoice.

CREATE TABLE IF NOT EXISTS mis_internal.unit_econ_funnel (
  month date NOT NULL,
  channel text NOT NULL,
  bucket text NOT NULL,
  concern text NOT NULL,
  new_people int NOT NULL DEFAULT 0,
  new_booked int NOT NULL DEFAULT 0,
  new_paid int NOT NULL DEFAULT 0,
  new_came_back int NOT NULL DEFAULT 0,
  new_first_revenue numeric NOT NULL DEFAULT 0,
  new_revenue numeric NOT NULL DEFAULT 0,
  existing_people int NOT NULL DEFAULT 0,
  existing_paid int NOT NULL DEFAULT 0,
  existing_revenue numeric NOT NULL DEFAULT 0,
  PRIMARY KEY (month, channel, bucket, concern)
);

CREATE TABLE IF NOT EXISTS mis_internal.unit_econ_cohort (
  cohort_month date NOT NULL,
  channel text NOT NULL,
  patients int NOT NULL,
  rev_90 numeric NOT NULL DEFAULT 0,
  rev_180 numeric NOT NULL DEFAULT 0,
  rev_to_date numeric NOT NULL DEFAULT 0,
  observed_90 int NOT NULL DEFAULT 0,
  observed_180 int NOT NULL DEFAULT 0,
  PRIMARY KEY (cohort_month, channel)
);

CREATE TABLE IF NOT EXISTS mis_internal.unit_econ_cohort_month (
  cohort_month date NOT NULL,
  channel text NOT NULL,
  month_offset int NOT NULL,
  active int NOT NULL,
  revenue numeric NOT NULL,
  PRIMARY KEY (cohort_month, channel, month_offset)
);

CREATE TABLE IF NOT EXISTS mis_internal.unit_econ_meta (
  id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  refreshed_at timestamptz,
  latest_invoice_date date,
  latest_spend_date date,
  spend jsonb NOT NULL DEFAULT '{}'::jsonb
);

ALTER TABLE mis_internal.unit_econ_funnel ENABLE ROW LEVEL SECURITY;
ALTER TABLE mis_internal.unit_econ_cohort ENABLE ROW LEVEL SECURITY;
ALTER TABLE mis_internal.unit_econ_cohort_month ENABLE ROW LEVEL SECURITY;
ALTER TABLE mis_internal.unit_econ_meta ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON mis_internal.unit_econ_funnel, mis_internal.unit_econ_cohort,
  mis_internal.unit_econ_cohort_month, mis_internal.unit_econ_meta FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION mis_internal.unit_econ_channel(p_source text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_source = 'Doctor Recommendation' THEN 'doctor_rec'
    WHEN p_source = 'Hotline' THEN 'hotline'
    WHEN p_source = 'Facebook' THEN 'messenger'
    WHEN p_source = 'Whatsapp' THEN 'whatsapp'
    WHEN p_source IN ('Book Appointment Form', 'Website Submission', 'Website') THEN 'website'
    ELSE 'other' END
$$;

CREATE OR REPLACE FUNCTION mis_internal.unit_econ_concern(p_problem text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN p_problem IS NULL OR btrim(p_problem) = '' THEN '(none)'
    WHEN p_problem IN ('Diabetic foot wound', 'Dressing', 'Other', 'Screening package', 'Doctor consultation',
      'Varicose veins', 'Vascular pain', 'Foot pain / burning', 'Numbness / tingling', 'Other wound', 'Aesthetic',
      'Hair transplant / hair problem', 'Surgery follow-up', 'Burn wound', 'Bed sore', 'Gangrene') THEN p_problem
    ELSE 'written_or_rare' END
$$;

CREATE OR REPLACE FUNCTION mis_internal.unit_econ_funnel_rows(p_start date, p_end date)
RETURNS TABLE (channel text, bucket text, concern text, is_existing boolean, booked boolean, paid boolean,
  came_back boolean, first_revenue numeric, revenue numeric)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'mis_internal'
SET jit = off
AS $function$
WITH leads AS MATERIALIZED (
  SELECT el.id, el.patient_id, el.lead_date, el.phone_normalized, el.source_name,
    coalesce(nullif(btrim(el.lead_bucket), ''), '(none)') AS bucket,
    mis_internal.unit_econ_concern(el.main_problem) AS concern
  FROM mis_internal.executive_leads el
  WHERE el.lead_date BETWEEN p_start AND p_end
    AND coalesce(el.lead_status, '') <> 'suppressed'
    AND NOT coalesce(public.is_test_crm_lead(el.lead_name, el.notes), false)
    AND coalesce(el.main_problem, '') !~* 'https?://'
),
doc AS MATERIALIZED (
  SELECT patient_id, phone_normalized, lead_date FROM mis_internal.executive_leads
  WHERE source_name = 'Doctor Recommendation' AND lead_date <= p_end
),
pl AS (
  SELECT l.*, coalesce('p' || l.patient_id, 'l' || l.id) AS pk,
    row_number() OVER (PARTITION BY coalesce('p' || l.patient_id, 'l' || l.id) ORDER BY l.lead_date, l.id) AS rn
  FROM leads l
),
people AS MATERIALIZED (
  SELECT f.pk, f.patient_id, f.lead_date AS fd, f.bucket, f.concern,
    CASE WHEN EXISTS (
      SELECT 1 FROM doc d WHERE d.lead_date <= f.lead_date
        AND ((f.patient_id IS NOT NULL AND d.patient_id = f.patient_id)
          OR (f.phone_normalized IS NOT NULL AND d.phone_normalized = f.phone_normalized)))
    THEN 'doctor_rec' ELSE mis_internal.unit_econ_channel(f.source_name) END AS channel
  FROM pl f WHERE f.rn = 1
),
appts AS (
  SELECT pl.pk, bool_or(a.appointment_status NOT IN ('Cancelled', 'Rescheduled')) AS booked
  FROM pl JOIN people p USING (pk)
  JOIN mis_internal.executive_appointments a ON a.lead_id = pl.id AND a.appointment_date >= p.fd
  GROUP BY pl.pk
),
ph AS (
  SELECT DISTINCT pl.pk, '0' || substr(pl.phone_normalized, 5) AS mp
  FROM pl
  WHERE pl.phone_normalized ~ '^\+8801[0-9]{9}$'
    AND NOT EXISTS (SELECT 1 FROM meta_conversion_excluded_phones x WHERE x.phone_e164 = pl.phone_normalized)
),
im AS (
  SELECT p.pk, p.fd, i.id AS iid, i.invoice_date, i.net_bill, 1 AS r
  FROM people p JOIN invoices i ON i.patient_id = p.patient_id
  WHERE i.reconciliation_status = 'matched' AND coalesce(i.invoice_status, '') NOT IN ('void', 'cancelled')
  UNION ALL
  SELECT p.pk, p.fd, i.id, i.invoice_date, i.net_bill, 2
  FROM ph JOIN people p USING (pk) JOIN invoices i ON i.patient_phone = ph.mp
  WHERE i.reconciliation_status = 'matched' AND coalesce(i.invoice_status, '') NOT IN ('void', 'cancelled')
),
prior AS (SELECT DISTINCT pk FROM im WHERE invoice_date < fd),
own AS (
  SELECT DISTINCT ON (iid) pk, invoice_date, net_bill FROM im WHERE invoice_date >= fd
  ORDER BY iid, r, fd DESC, pk
),
bills AS (SELECT pk, invoice_date, sum(coalesce(net_bill, 0)) AS rev FROM own GROUP BY 1, 2),
rev AS (
  SELECT b.pk, sum(b.rev) AS revenue, sum(b.rev) FILTER (WHERE b.invoice_date = f.first_bill) AS first_revenue,
    count(*) AS days
  FROM bills b JOIN (SELECT pk, min(invoice_date) AS first_bill FROM bills GROUP BY 1) f USING (pk)
  GROUP BY b.pk
)
SELECT p.channel, p.bucket, p.concern, pr.pk IS NOT NULL, coalesce(a.booked, false), r.pk IS NOT NULL,
  coalesce(r.days, 0) > 1, coalesce(r.first_revenue, 0), coalesce(r.revenue, 0)
FROM people p
LEFT JOIN appts a USING (pk)
LEFT JOIN prior pr USING (pk)
LEFT JOIN rev r USING (pk);
$function$;

REVOKE ALL ON FUNCTION mis_internal.unit_econ_funnel_rows(date, date) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION mis_internal.refresh_unit_economics()
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'mis_internal'
SET statement_timeout = '120s'
SET lock_timeout = '2s'
AS $function$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_month date;
  v_account text := coalesce((SELECT ad_account_id FROM mis_internal.meta_exec_settings WHERE id = 1), '700609876173906');
  v_months int := 0;
BEGIN
  DELETE FROM mis_internal.unit_econ_funnel;
  v_month := date '2026-06-01';
  WHILE v_month <= date_trunc('month', v_today)::date LOOP
    INSERT INTO mis_internal.unit_econ_funnel
    SELECT v_month, r.channel, r.bucket, r.concern,
      count(*) FILTER (WHERE NOT r.is_existing),
      count(*) FILTER (WHERE NOT r.is_existing AND r.booked),
      count(*) FILTER (WHERE NOT r.is_existing AND r.paid),
      count(*) FILTER (WHERE NOT r.is_existing AND r.came_back),
      coalesce(sum(r.first_revenue) FILTER (WHERE NOT r.is_existing), 0),
      coalesce(sum(r.revenue) FILTER (WHERE NOT r.is_existing), 0),
      count(*) FILTER (WHERE r.is_existing),
      count(*) FILTER (WHERE r.is_existing AND r.paid),
      coalesce(sum(r.revenue) FILTER (WHERE r.is_existing), 0)
    FROM mis_internal.unit_econ_funnel_rows(v_month, least((v_month + interval '1 month - 1 day')::date, v_today)) r
    GROUP BY r.channel, r.bucket, r.concern;
    v_months := v_months + 1;
    v_month := (v_month + interval '1 month')::date;
  END LOOP;

  DELETE FROM mis_internal.unit_econ_cohort;
  DELETE FROM mis_internal.unit_econ_cohort_month;
  CREATE TEMP TABLE _ue_pat ON COMMIT DROP AS
  WITH inv AS (
    SELECT patient_id, invoice_date, net_bill, patient_phone FROM invoices
    WHERE reconciliation_status = 'matched' AND coalesce(invoice_status, '') NOT IN ('void', 'cancelled')
      AND patient_id IS NOT NULL AND invoice_date >= date '2026-05-01'
  ),
  firsts AS (
    SELECT DISTINCT ON (patient_id) patient_id, invoice_date AS first_date,
      CASE WHEN patient_phone ~ '^01[0-9]{9}$' THEN '+88' || patient_phone END AS phone
    FROM inv ORDER BY patient_id, invoice_date, (patient_phone IS NULL)
  ),
  leads AS (
    SELECT el.id, el.patient_id, el.phone_normalized, el.lead_date, el.source_name
    FROM mis_internal.executive_leads el
    WHERE el.lead_date >= date '2026-02-01' AND coalesce(el.lead_status, '') <> 'suppressed'
      AND NOT coalesce(public.is_test_crm_lead(el.lead_name, el.notes), false)
  ),
  matched AS (
    SELECT f.patient_id, l.lead_date, l.id, l.source_name
    FROM firsts f JOIN leads l ON l.patient_id = f.patient_id
    WHERE l.lead_date BETWEEN f.first_date - 90 AND f.first_date
    UNION
    SELECT f.patient_id, l.lead_date, l.id, l.source_name
    FROM firsts f JOIN leads l ON l.phone_normalized = f.phone
    WHERE f.phone IS NOT NULL AND l.lead_date BETWEEN f.first_date - 90 AND f.first_date
      AND NOT EXISTS (SELECT 1 FROM meta_conversion_excluded_phones x WHERE x.phone_e164 = f.phone)
  ),
  ch AS (
    SELECT patient_id,
      CASE WHEN bool_or(source_name = 'Doctor Recommendation') THEN 'doctor_rec'
           ELSE mis_internal.unit_econ_channel((array_agg(source_name ORDER BY lead_date, id))[1]) END AS channel
    FROM matched GROUP BY patient_id
  )
  SELECT f.patient_id, f.first_date, date_trunc('month', f.first_date)::date AS cohort_month,
    coalesce(ch.channel, 'walk_in') AS channel
  FROM firsts f LEFT JOIN ch USING (patient_id)
  WHERE f.first_date >= date '2026-06-01';

  INSERT INTO mis_internal.unit_econ_cohort
  SELECT p.cohort_month, p.channel, count(DISTINCT p.patient_id),
    coalesce(sum(i.net_bill) FILTER (WHERE i.invoice_date < p.first_date + 90), 0),
    coalesce(sum(i.net_bill) FILTER (WHERE i.invoice_date < p.first_date + 180), 0),
    coalesce(sum(i.net_bill), 0),
    count(DISTINCT p.patient_id) FILTER (WHERE p.first_date + 90 <= v_today),
    count(DISTINCT p.patient_id) FILTER (WHERE p.first_date + 180 <= v_today)
  FROM _ue_pat p
  LEFT JOIN invoices i ON i.patient_id = p.patient_id AND i.invoice_date >= p.first_date
    AND i.reconciliation_status = 'matched' AND coalesce(i.invoice_status, '') NOT IN ('void', 'cancelled')
  GROUP BY 1, 2;

  INSERT INTO mis_internal.unit_econ_cohort_month
  SELECT p.cohort_month, p.channel,
    ((extract(year FROM i.invoice_date) - extract(year FROM p.cohort_month)) * 12
      + extract(month FROM i.invoice_date) - extract(month FROM p.cohort_month))::int,
    count(DISTINCT p.patient_id), sum(coalesce(i.net_bill, 0))
  FROM _ue_pat p
  JOIN invoices i ON i.patient_id = p.patient_id AND i.invoice_date >= p.first_date
    AND i.reconciliation_status = 'matched' AND coalesce(i.invoice_status, '') NOT IN ('void', 'cancelled')
  GROUP BY 1, 2, 3;

  INSERT INTO mis_internal.unit_econ_meta (id, refreshed_at, latest_invoice_date, latest_spend_date, spend)
  SELECT 1, now(),
    (SELECT max(invoice_date) FROM invoices WHERE reconciliation_status = 'matched'),
    (SELECT max(metric_date) FROM meta_ad_daily_insights WHERE ad_account_id = v_account),
    coalesce((SELECT jsonb_object_agg(m, round(s, 2)) FROM (
      SELECT to_char(date_trunc('month', metric_date), 'YYYY-MM-DD') AS m, sum(spend) AS s
      FROM (SELECT DISTINCT ON (ad_id, metric_date) metric_date, spend FROM meta_ad_daily_insights
            WHERE ad_account_id = v_account AND metric_date >= date '2026-06-01'
            ORDER BY ad_id, metric_date, fetched_at DESC NULLS LAST) d
      GROUP BY 1) x), '{}'::jsonb)
  ON CONFLICT (id) DO UPDATE SET refreshed_at = excluded.refreshed_at, latest_invoice_date = excluded.latest_invoice_date,
    latest_spend_date = excluded.latest_spend_date, spend = excluded.spend;

  RETURN jsonb_build_object('months', v_months, 'funnel_rows', (SELECT count(*) FROM mis_internal.unit_econ_funnel),
    'cohort_rows', (SELECT count(*) FROM mis_internal.unit_econ_cohort));
END;
$function$;

REVOKE ALL ON FUNCTION mis_internal.refresh_unit_economics() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_unit_economics()
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'mis_internal'
SET statement_timeout = '10s'
AS $function$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Admin access required.';
  END IF;
  RETURN (
    SELECT jsonb_build_object(
      'version', 1,
      'refreshed_at', m.refreshed_at,
      'latest_invoice_date', m.latest_invoice_date,
      'latest_spend_date', m.latest_spend_date,
      'usd_to_bdt', (SELECT usd_to_bdt FROM mis_internal.meta_exec_settings WHERE id = 1),
      'spend_usd', m.spend,
      'funnel', coalesce((SELECT jsonb_agg(jsonb_build_array(f.month, f.channel, f.bucket, f.concern, f.new_people,
          f.new_booked, f.new_paid, f.new_came_back, round(f.new_first_revenue), round(f.new_revenue),
          f.existing_people, f.existing_paid, round(f.existing_revenue)) ORDER BY f.month, f.channel)
        FROM mis_internal.unit_econ_funnel f), '[]'::jsonb),
      'cohorts', coalesce((SELECT jsonb_agg(jsonb_build_object('month', c.cohort_month, 'channel', c.channel,
          'patients', c.patients, 'rev_90', round(c.rev_90), 'rev_180', round(c.rev_180), 'rev_to_date', round(c.rev_to_date),
          'observed_90', c.observed_90, 'observed_180', c.observed_180) ORDER BY c.cohort_month, c.channel)
        FROM mis_internal.unit_econ_cohort c), '[]'::jsonb),
      'cohort_months', coalesce((SELECT jsonb_agg(jsonb_build_array(c.cohort_month, c.channel, c.month_offset, c.active,
          round(c.revenue)) ORDER BY c.cohort_month, c.channel, c.month_offset)
        FROM mis_internal.unit_econ_cohort_month c), '[]'::jsonb)
    )
    FROM mis_internal.unit_econ_meta m WHERE m.id = 1
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.get_unit_economics() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_unit_economics() TO authenticated;

-- 6:50 AM Dhaka, after the Meta ads summary (6:40 AM) and the overnight Mysoft sync.
SELECT cron.schedule('refresh-unit-economics', '50 0 * * *', $$SELECT mis_internal.refresh_unit_economics()$$);
