-- Patient funnel, version 2: the same report as mis_internal.patient_funnel with people split
-- into new and returning, so existing patients who call again are not counted as first visits.
--
--   * new: no final matched, non-void MIS invoice on the person's patient record or phone dated
--     before their first lead in the period (same rule as the Meta ads executive summary);
--   * returning: at least one such earlier invoice.
-- All version 1 fields are kept and mean the same; new_people, returning_people and per-source
-- new/returning fields are added. Read-only and admin-guarded: one private helper and one
-- public entry point, no tables, indexes, triggers, crons or writes. The live
-- get_patient_funnel and mis_internal.patient_funnel are not changed.

CREATE OR REPLACE FUNCTION mis_internal.patient_funnel_v2(p_start date, p_end date, p_source text)
RETURNS jsonb
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'mis_internal'
SET jit = off
AS $function$
WITH clock AS (SELECT (now() AT TIME ZONE 'Asia/Dhaka')::date AS today),
leads AS MATERIALIZED (
  SELECT el.id, el.patient_id, el.lead_date, el.phone_normalized,
    CASE
      WHEN el.source_name = 'Facebook' THEN 'facebook'
      WHEN el.source_name = 'Hotline' THEN 'hotline'
      WHEN el.source_name = 'Whatsapp' THEN 'whatsapp'
      WHEN el.source_name IN ('Book Appointment Form', 'Website Submission', 'Website') THEN 'website'
      ELSE 'other'
    END AS source_key,
    (l0.messenger_first_chat_id IS NOT NULL) AS chat_linked
  FROM mis_internal.executive_leads el
  JOIN crm_leads l0 ON l0.id = el.id
  WHERE el.lead_date BETWEEN p_start AND p_end
    AND coalesce(el.lead_status, '') <> 'suppressed'
    AND NOT coalesce(public.is_test_crm_lead(el.lead_name, el.notes), false)
),
zlinked AS (
  SELECT DISTINCT crm_lead_id AS lead_id FROM zernio_conversations
  WHERE crm_lead_id IS NOT NULL AND platform = 'facebook'
),
-- One person per linked patient, else per lead. The person's first lead in the period sets
-- their date and source.
person_leads AS (
  SELECT l.*, coalesce('p' || l.patient_id, 'l' || l.id) AS person_key,
    (l.chat_linked OR z.lead_id IS NOT NULL) AS traced_to_chat,
    row_number() OVER (PARTITION BY coalesce('p' || l.patient_id, 'l' || l.id) ORDER BY l.lead_date, l.id) AS rn
  FROM leads l LEFT JOIN zlinked z ON z.lead_id = l.id
),
people AS MATERIALIZED (
  SELECT f.person_key, f.patient_id, f.lead_date AS first_date, f.source_key,
    count(*) AS lead_count,
    bool_or(pl.traced_to_chat) AS traced_to_chat
  FROM person_leads f
  JOIN person_leads pl ON pl.person_key = f.person_key
  WHERE f.rn = 1
  GROUP BY f.person_key, f.patient_id, f.lead_date, f.source_key
),
appts AS (
  SELECT pl.person_key,
    bool_or(a.appointment_status NOT IN ('Cancelled', 'Rescheduled')) AS booked,
    bool_or(a.attended) AS verified_visit
  FROM person_leads pl
  JOIN people p ON p.person_key = pl.person_key
  JOIN mis_internal.executive_appointments a ON a.lead_id = pl.id AND a.appointment_date >= p.first_date
  GROUP BY pl.person_key
),
-- MIS often files a Messenger or WhatsApp caller under a different patient record than the
-- one the CRM created, so an invoice counts for a person when it is on their linked patient
-- or on the same phone number (MIS keeps 01XXXXXXXXX). Clinic and shared numbers are
-- excluded. Each invoice counts once: patient-record matches win, then the person whose
-- first lead came last before the invoice.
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
-- Returning: a final matched invoice on the person's patient record or phone dated before
-- their first lead in the period. Everyone else is new.
prior AS (
  SELECT DISTINCT person_key FROM invoice_matches WHERE invoice_date < first_date
),
invoice_owner AS (
  SELECT DISTINCT ON (invoice_id) person_key, invoice_id, invoice_date, net_bill, match_rank
  FROM invoice_matches
  WHERE invoice_date >= first_date
  ORDER BY invoice_id, match_rank, first_date DESC, person_key
),
bills AS (
  SELECT person_key, invoice_date, sum(coalesce(net_bill, 0)) AS revenue,
    bool_and(match_rank = 2) AS phone_only
  FROM invoice_owner
  GROUP BY person_key, invoice_date
),
billed AS (
  SELECT b.person_key,
    min(b.invoice_date) AS first_bill_date,
    count(DISTINCT b.invoice_date) AS bill_days,
    bool_and(b.phone_only) AS phone_only
  FROM bills b GROUP BY b.person_key
),
revenue AS (
  SELECT b.person_key,
    sum(b.revenue) FILTER (WHERE b.invoice_date = bd.first_bill_date) AS first_revenue,
    sum(b.revenue) FILTER (WHERE b.invoice_date > bd.first_bill_date) AS repeat_revenue,
    bd.bill_days, bd.phone_only
  FROM bills b JOIN billed bd USING (person_key)
  GROUP BY b.person_key, bd.bill_days, bd.phone_only
),
rows AS MATERIALIZED (
  SELECT p.*, coalesce(a.booked, false) AS booked, coalesce(a.verified_visit, false) AS verified_visit,
    r.person_key IS NOT NULL AS billed, coalesce(r.first_revenue, 0) AS first_revenue,
    coalesce(r.bill_days, 0) > 1 AS returned, coalesce(r.repeat_revenue, 0) AS repeat_revenue,
    coalesce(r.phone_only, false) AS billed_by_phone_only,
    pr.person_key IS NOT NULL AS is_returning
  FROM people p
  LEFT JOIN appts a USING (person_key)
  LEFT JOIN revenue r USING (person_key)
  LEFT JOIN prior pr USING (person_key)
),
selected AS (SELECT * FROM rows WHERE p_source = 'all' OR source_key = p_source),
-- Messenger chats: one row per Facebook person, first seen at the earliest message on record.
chat_sources AS (
  SELECT psid, first_message_at AS first_at, phones, NULL::bigint AS lead_id
  FROM meta_page_inbox_backfill
  WHERE psid IS NOT NULL
  UNION ALL
  SELECT c.participant_id, min(m.sent_at),
    array_agg(DISTINCT ph) FILTER (WHERE ph IS NOT NULL),
    max(c.crm_lead_id)
  FROM zernio_conversations c
  JOIN zernio_messages m ON m.zernio_conversation_id = c.zernio_conversation_id
  LEFT JOIN LATERAL unnest(m.extracted_phones) ph ON m.direction = 'incoming'
  WHERE c.platform = 'facebook' AND c.participant_id IS NOT NULL
  GROUP BY c.participant_id
),
chat_people AS MATERIALIZED (
  SELECT s.psid, min(s.first_at) AS first_at,
    array_agg(DISTINCT ph) FILTER (WHERE ph IS NOT NULL) AS phones,
    max(s.lead_id) AS lead_id
  FROM chat_sources s
  LEFT JOIN LATERAL unnest(s.phones) ph ON true
  GROUP BY s.psid
  HAVING (min(s.first_at) AT TIME ZONE 'Asia/Dhaka')::date BETWEEN p_start AND p_end
),
chat_rows AS (
  SELECT cp.psid, cp.phones IS NOT NULL AS shared_phone,
    (cp.lead_id IS NOT NULL OR EXISTS (
      SELECT 1 FROM crm_leads l
      WHERE cp.phones IS NOT NULL
        AND l.phone_normalized = ANY (cp.phones)
        AND l.created_at >= cp.first_at - interval '1 day'
        AND l.created_at < cp.first_at + interval '15 days'
    )) AS became_lead
  FROM chat_people cp
),
by_source AS (
  SELECT source_key, count(*) AS people, count(*) FILTER (WHERE booked) AS booked,
    count(*) FILTER (WHERE billed) AS billed, sum(first_revenue) AS first_revenue,
    count(*) FILTER (WHERE returned) AS returned, sum(repeat_revenue) AS repeat_revenue,
    count(*) FILTER (WHERE verified_visit) AS verified_visits,
    count(*) FILTER (WHERE NOT is_returning) AS new_people,
    count(*) FILTER (WHERE NOT is_returning AND booked) AS new_booked,
    count(*) FILTER (WHERE NOT is_returning AND billed) AS new_billed,
    coalesce(sum(first_revenue) FILTER (WHERE NOT is_returning), 0) AS new_first_revenue,
    count(*) FILTER (WHERE is_returning) AS returning_people,
    count(*) FILTER (WHERE is_returning AND billed) AS returning_billed,
    coalesce(sum(first_revenue + repeat_revenue) FILTER (WHERE is_returning), 0) AS returning_revenue
  FROM rows GROUP BY source_key
)
SELECT jsonb_build_object(
  'version', 2,
  'read_at', now(),
  'start_date', p_start,
  'end_date', p_end,
  'source', p_source,
  'latest_invoice_date', (SELECT max(invoice_date) FROM invoices WHERE reconciliation_status = 'matched'),
  'maturing_after', (SELECT today - 14 FROM clock),
  'chats', CASE WHEN p_source IN ('all', 'facebook') THEN jsonb_build_object(
      'history_starts', date '2026-10-01',
      'started', (SELECT count(*) FROM chat_rows),
      'shared_phone', (SELECT count(*) FILTER (WHERE shared_phone) FROM chat_rows),
      'became_lead', (SELECT count(*) FILTER (WHERE became_lead) FROM chat_rows))
    END,
  'people', (SELECT jsonb_build_object(
      'count', count(*),
      'leads', coalesce(sum(lead_count), 0),
      'unlinked', count(*) FILTER (WHERE patient_id IS NULL),
      'traced_to_chat', count(*) FILTER (WHERE traced_to_chat),
      'maturing', count(*) FILTER (WHERE first_date > (SELECT today - 14 FROM clock)),
      'booked', count(*) FILTER (WHERE booked),
      'verified_visits', count(*) FILTER (WHERE verified_visit),
      'billed', count(*) FILTER (WHERE billed),
      'billed_by_phone_only', count(*) FILTER (WHERE billed_by_phone_only),
      'first_revenue', coalesce(sum(first_revenue), 0),
      'returned', count(*) FILTER (WHERE returned),
      'repeat_revenue', coalesce(sum(repeat_revenue), 0)) FROM selected),
  'new_people', (SELECT jsonb_build_object(
      'count', count(*),
      'booked', count(*) FILTER (WHERE booked),
      'verified_visits', count(*) FILTER (WHERE verified_visit),
      'billed', count(*) FILTER (WHERE billed),
      'first_revenue', coalesce(sum(first_revenue), 0),
      'returned', count(*) FILTER (WHERE returned),
      'repeat_revenue', coalesce(sum(repeat_revenue), 0)) FROM selected WHERE NOT is_returning),
  'returning_people', (SELECT jsonb_build_object(
      'count', count(*),
      'booked', count(*) FILTER (WHERE booked),
      'billed', count(*) FILTER (WHERE billed),
      'revenue', coalesce(sum(first_revenue + repeat_revenue), 0)) FROM selected WHERE is_returning),
  'sources', coalesce((SELECT jsonb_agg(jsonb_build_object(
      'key', source_key, 'people', people, 'booked', booked, 'billed', billed,
      'first_revenue', first_revenue, 'returned', returned, 'repeat_revenue', repeat_revenue,
      'verified_visits', verified_visits, 'new_people', new_people, 'new_booked', new_booked,
      'new_billed', new_billed, 'new_first_revenue', new_first_revenue,
      'returning_people', returning_people, 'returning_billed', returning_billed,
      'returning_revenue', returning_revenue) ORDER BY people DESC) FROM by_source), '[]'::jsonb)
);
$function$;

REVOKE ALL ON FUNCTION mis_internal.patient_funnel_v2(date, date, text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.get_patient_funnel_v2(p_start_date date, p_end_date date, p_source text DEFAULT 'all')
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'mis_internal'
SET statement_timeout = '20s'
AS $function$
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Admin access required.';
  END IF;
  IF p_start_date IS NULL OR p_end_date IS NULL OR p_end_date < p_start_date
     OR p_end_date - p_start_date > 365 THEN
    RAISE EXCEPTION 'Choose a date range of up to 366 days.';
  END IF;
  IF coalesce(p_source, '') NOT IN ('all', 'facebook', 'hotline', 'whatsapp', 'website', 'other') THEN
    RAISE EXCEPTION 'Unknown source.';
  END IF;
  RETURN mis_internal.patient_funnel_v2(p_start_date, p_end_date, p_source);
END;
$function$;

REVOKE ALL ON FUNCTION public.get_patient_funnel_v2(date, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_patient_funnel_v2(date, date, text) TO authenticated;
