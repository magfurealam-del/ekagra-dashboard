-- Source funnels for the admin dashboard: every lead source side by side, plus the website
-- steps, for one date range.
--
-- Read-only and admin-guarded. One public entry point, no tables, indexes, triggers, crons or
-- writes. People, new vs existing and revenue come from mis_internal.meta_exec_source_rows, so
-- the numbers match the Meta ads tab and the Patient funnel tab:
--   * new: no final matched MIS invoice on the person's patient record or phone before their
--     first lead in the period; existing: at least one;
--   * paying: an invoice on or after that lead date; first revenue is the first bill day, all
--     revenue every bill day since.
-- Spend is meta_ad_daily_insights for the Ekagra Health ad account (one row per ad and day). It
-- pays for Messenger and WhatsApp chats together, so it is never split between them.
-- Website: form leads in the period, and how many carry a Zernio visitor id or a Meta ad click
-- id. Site visits are not stored in the CRM yet; they start once the Zernio tag is on the site.

CREATE OR REPLACE FUNCTION public.get_source_funnels(p_start_date date, p_end_date date)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'pg_catalog', 'public', 'mis_internal'
SET statement_timeout = '20s'
AS $function$
DECLARE
  v_account text := (SELECT ad_account_id FROM mis_internal.meta_exec_settings WHERE id = 1);
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'Admin access required.';
  END IF;
  IF p_start_date IS NULL OR p_end_date IS NULL OR p_end_date < p_start_date
     OR p_end_date - p_start_date > 185 THEN
    RAISE EXCEPTION 'Choose a date range of up to 186 days.';
  END IF;
  RETURN (
    WITH src AS (SELECT * FROM mis_internal.meta_exec_source_rows(p_start_date, p_end_date)),
    spend AS (
      SELECT coalesce(sum(spend), 0) AS spend_usd, coalesce(sum(messaging_conversations_started), 0) AS meta_chats
      FROM (
        SELECT DISTINCT ON (ad_id, metric_date) spend, messaging_conversations_started
        FROM meta_ad_daily_insights
        WHERE ad_account_id = v_account AND metric_date BETWEEN p_start_date AND p_end_date
        ORDER BY ad_id, metric_date, fetched_at DESC NULLS LAST
      ) d
    ),
    web AS (
      SELECT count(*) AS form_leads,
        count(*) FILTER (WHERE l.zernio_visitor_id IS NOT NULL) AS with_visitor_id,
        count(*) FILTER (WHERE l.meta_fbc IS NOT NULL) AS with_ad_click
      FROM mis_internal.executive_leads el
      JOIN crm_leads l ON l.id = el.id
      WHERE el.lead_date BETWEEN p_start_date AND p_end_date
        AND el.source_name IN ('Book Appointment Form', 'Website Submission', 'Website')
        AND coalesce(el.lead_status, '') <> 'suppressed'
        AND NOT coalesce(public.is_test_crm_lead(el.lead_name, el.notes), false)
    )
    SELECT jsonb_build_object(
      'version', 1,
      'read_at', now(),
      'start_date', p_start_date,
      'end_date', p_end_date,
      'usd_to_bdt', (SELECT usd_to_bdt FROM mis_internal.meta_exec_settings WHERE id = 1),
      'latest_invoice_date', (SELECT max(invoice_date) FROM invoices WHERE reconciliation_status = 'matched'),
      'latest_spend_date', (SELECT max(metric_date) FROM meta_ad_daily_insights WHERE ad_account_id = v_account),
      'spend_usd', (SELECT round(spend_usd, 2) FROM spend),
      'meta_chats', (SELECT meta_chats FROM spend),
      'sources', coalesce((SELECT jsonb_agg(jsonb_build_object(
          'key', s.source_key, 'leads', s.leads, 'leads_with_ad', s.leads_with_ad, 'people', s.people,
          'new_people', s.new_people, 'new_booked', s.new_booked, 'new_paying', s.new_paying,
          'new_first_revenue', s.new_first_revenue, 'new_all_revenue', s.new_all_revenue,
          'returning_paying', s.returning_paying, 'returning_revenue', s.returning_revenue)
          ORDER BY s.people DESC) FROM src s), '[]'::jsonb),
      'website', (SELECT jsonb_build_object('form_leads', form_leads, 'with_visitor_id', with_visitor_id,
          'with_ad_click', with_ad_click) FROM web)
    )
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.get_source_funnels(date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_source_funnels(date, date) TO authenticated;
