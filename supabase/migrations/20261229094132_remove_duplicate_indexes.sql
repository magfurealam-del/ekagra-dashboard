-- Keep the equivalent index on every table. The named indexes below are not
-- constraint-backed and had no dependent objects in the production catalog.
SET lock_timeout = '5s';

DO $$
DECLARE missing_keepers text;
BEGIN
  SELECT string_agg(keeper, ', ')
  INTO missing_keepers
  FROM (VALUES
    ('idx_admissions_patient_id', 'idx_admissions_patient'),
    ('idx_call_interactions_lead_id', 'call_interactions_lead_id_idx'),
    ('idx_ccl_mobile_normalised', 'idx_ccl_mobile'),
    ('idx_callback_tasks_lead_id', 'callback_tasks_lead_id_idx'),
    ('idx_crm_appts_patient_date_status', 'idx_crm_appointments_patient_date_status'),
    ('uq_crm_billing_source_invoice', 'crm_billing_links_source_table_source_record_id_invoice_id_key'),
    ('idx_crm_leads_phone_normalized', 'idx_crm_leads_phone'),
    ('marketing_creative_tags_ad_id_key', 'marketing_creative_tags_meta_ad_id_key'),
    ('meta_active_ads_account_ad_uidx', 'meta_active_ads_ad_account_id_ad_id_key'),
    ('idx_mis_reports_invoice_key_repair', 'mis_reports_gateway_invoice_idx')
  ) AS pairs(redundant, keeper)
  WHERE to_regclass('public.' || redundant) IS NOT NULL
    AND to_regclass('public.' || keeper) IS NULL;

  IF missing_keepers IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot remove duplicate indexes; retained indexes missing: %', missing_keepers;
  END IF;
END $$;

DROP INDEX IF EXISTS public.idx_admissions_patient_id;
DROP INDEX IF EXISTS public.idx_call_interactions_lead_id;
DROP INDEX IF EXISTS public.idx_ccl_mobile_normalised;
DROP INDEX IF EXISTS public.idx_callback_tasks_lead_id;
DROP INDEX IF EXISTS public.idx_crm_appts_patient_date_status;
DROP INDEX IF EXISTS public.uq_crm_billing_source_invoice;
DROP INDEX IF EXISTS public.idx_crm_leads_phone_normalized;
DROP INDEX IF EXISTS public.marketing_creative_tags_ad_id_key;
DROP INDEX IF EXISTS public.meta_active_ads_account_ad_uidx;
DROP INDEX IF EXISTS public.idx_mis_reports_invoice_key_repair;

RESET lock_timeout;
