-- Report invoice progress from the sealed source, invoice gateway, and the
-- finance/snapshot publication barrier. Counts are scoped to each receipt.
CREATE OR REPLACE FUNCTION mis_internal.mis_upload_daily_status(
  p_actor_id uuid, p_upload_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $function$
DECLARE
  v_status jsonb;
BEGIN
  -- Older installations use the gateway publication barrier only.
  IF to_regprocedure('public.get_mis_daily_upload_status(uuid,uuid)') IS NULL THEN
    RETURN NULL;
  END IF;
  EXECUTE 'SELECT public.get_mis_daily_upload_status($1, $2)'
    INTO v_status USING p_actor_id, p_upload_id;
  RETURN v_status;
END;
$function$;

REVOKE ALL ON FUNCTION mis_internal.mis_upload_daily_status(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION mis_internal.mis_upload_daily_status(uuid, uuid)
  TO service_role;

CREATE OR REPLACE FUNCTION mis_internal.list_mis_uploads(
  p_actor_id uuid,
  p_limit integer DEFAULT 50
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  PERFORM mis_internal.assert_mis_upload_admin(p_actor_id);

  WITH recent AS (
    SELECT f.id, f.original_file_name, f.source_file_sha256,
           f.byte_count, f.received_at, s.state, s.active_parse_id
    FROM mis_internal.mis_upload_files f
    JOIN mis_internal.mis_upload_state s ON s.upload_id = f.id
    ORDER BY f.received_at DESC
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100)
  ), items AS (
    SELECT f.received_at,
           jsonb_build_object(
             'uploadId', f.id,
             'fileName', f.original_file_name,
             'sha256', f.source_file_sha256,
             'byteCount', f.byte_count,
             'receivedAt', f.received_at,
             'state', f.state,
             'sourceRowCount', p.source_row_count,
             'blankRecordCount', p.blank_record_count,
             'validationCount', COALESCE(v.validation_count, 0),
             'sourceInvoiceCount', CASE WHEN p.status = 'sealed' THEN src.invoice_count ELSE NULL END,
             'queuedInvoiceCount', COALESCE(j.queued, 0),
             'misProcessedInvoiceCount', COALESCE(j.processed, 0),
             'downstreamReconciledInvoiceCount', CASE
               WHEN b.id >= 6 AND (daily.status ->> 'published')::boolean IS TRUE
                 THEN COALESCE(j.processed, 0)
               WHEN daily.status IS NULL AND pub.stage = 'complete'
                    AND pub.published_batch_id >= b.id
                 THEN COALESCE(j.processed, 0)
               ELSE 0 END,
             'pendingInvoiceCount', COALESCE(j.pending, 0),
             'failedInvoiceCount', COALESCE(j.failed, 0),
             'supersededInvoiceCount', COALESCE(j.superseded, 0),
             'enqueuePhase', COALESCE(ep.phase, 'not_started'),
             'publicationHoldReason', daily.status ->> 'holdReason',
             'publicationStage', CASE
               WHEN b.id IS NULL THEN 'not_started'
               WHEN daily.status IS NOT NULL THEN COALESCE(daily.status ->> 'stage', 'waiting')
               WHEN pub.stage = 'complete' AND pub.published_batch_id >= b.id THEN 'complete'
               WHEN pub.stage = 'complete' THEN 'waiting'
               ELSE COALESCE(pub.stage, 'not_started') END
           ) AS item
    FROM recent f
    LEFT JOIN LATERAL (
      SELECT p0.* FROM mis_internal.mis_upload_parses p0
      WHERE p0.upload_id = f.id ORDER BY p0.created_at DESC LIMIT 1
    ) p ON true
    LEFT JOIN LATERAL (
      SELECT count(*)::integer AS validation_count
      FROM mis_internal.mis_import_validations v0
      WHERE v0.parse_id = p.id AND v0.outcome IN ('rejected', 'conflict')
    ) v ON true
    LEFT JOIN LATERAL (
      SELECT count(DISTINCT lower(btrim(r.normalized_values ->> 'invoice_id')))::integer AS invoice_count
      FROM mis_internal.mis_upload_rows r
      WHERE r.parse_id = p.id AND r.disposition = 'parsed'
        AND NULLIF(btrim(r.normalized_values ->> 'invoice_id'), '') IS NOT NULL
    ) src ON true
    LEFT JOIN mis_internal.mis_gateway_enqueue_progress ep ON ep.parse_id = f.active_parse_id
    LEFT JOIN mis_internal.mis_gateway_batches b ON b.parse_id = f.active_parse_id
    LEFT JOIN LATERAL (
      SELECT count(*)::integer AS queued,
             count(*) FILTER (WHERE status = 'completed')::integer AS processed,
             count(*) FILTER (WHERE status = 'pending')::integer AS pending,
             count(*) FILTER (WHERE status = 'failed')::integer AS failed,
             count(*) FILTER (WHERE status = 'superseded')::integer AS superseded
      FROM mis_internal.mis_gateway_jobs
      WHERE batch_id = b.id
    ) j ON true
    LEFT JOIN LATERAL (
      SELECT mis_internal.mis_upload_daily_status(p_actor_id, f.id) AS status
      WHERE b.id >= 6
    ) daily ON true
    LEFT JOIN mis_internal.mis_gateway_publication pub ON pub.singleton
  )
  SELECT COALESCE(jsonb_agg(item ORDER BY received_at DESC), '[]'::jsonb)
  INTO v_result FROM items;
  RETURN v_result;
END;
$function$;
