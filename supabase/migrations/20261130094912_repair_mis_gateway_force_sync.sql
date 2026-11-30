-- Restore the singleton publication row if it was removed. Without it,
-- mis_gateway_status()'s old CROSS JOIN returned NULL and the admin force-sync
-- route incorrectly concluded that no work existed.
INSERT INTO mis_internal.mis_gateway_publication (singleton, target_batch_id, published_batch_id, stage)
VALUES (true, 0, 0, 'complete')
ON CONFLICT (singleton) DO NOTHING;

CREATE OR REPLACE FUNCTION mis_internal.mis_gateway_status(p_actor_id uuid, p_upload_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'mis_internal', 'public', 'extensions'
AS $function$
DECLARE
  result jsonb;
BEGIN
  PERFORM mis_internal.assert_mis_upload_admin(p_actor_id);

  SELECT jsonb_build_object(
    'batchId', b.id,
    'acceptedAt', b.accepted_at,
    'authority', b.authority,
    'invoices', count(j.id),
    'completed', count(*) FILTER (WHERE j.status = 'completed'),
    'superseded', count(*) FILTER (WHERE j.status = 'superseded'),
    'failed', count(*) FILTER (WHERE j.status = 'failed'),
    'pending', count(*) FILTER (WHERE j.status = 'pending'),
    'attempts', coalesce(sum(j.attempts), 0),
    'published', coalesce(pub.stage = 'complete' AND pub.published_batch_id >= b.id, false),
    'publicationStage', pub.stage,
    'publicationResult', pub.last_result,
    'errorCodes', coalesce(
      jsonb_agg(DISTINCT j.error_code) FILTER (WHERE j.error_code IS NOT NULL),
      '[]'::jsonb
    ),
    'errors', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'invoiceKey', x.invoice_key,
        'status', x.status,
        'attempts', x.attempts,
        'code', x.error_code,
        'detail', ev.detail,
        'occurredAt', ev.occurred_at
      ) ORDER BY x.id DESC)
      FROM (
        SELECT q.id, q.invoice_key, q.status, q.attempts, q.error_code
        FROM mis_internal.mis_gateway_jobs q
        WHERE q.batch_id = b.id AND q.error_code IS NOT NULL
        ORDER BY q.id DESC
        LIMIT 25
      ) x
      LEFT JOIN LATERAL (
        SELECT e.detail, e.occurred_at
        FROM mis_internal.mis_gateway_events e
        WHERE e.job_id = x.id
          AND e.event IN ('attempt_retryable', 'attempt_terminal', 'attempt_failed')
        ORDER BY e.id DESC
        LIMIT 1
      ) ev ON true
    ), '[]'::jsonb)
  ) INTO result
  FROM mis_internal.mis_gateway_batches b
  JOIN mis_internal.mis_upload_parses p ON p.id = b.parse_id
  JOIN mis_internal.mis_gateway_jobs j ON j.batch_id = b.id
  LEFT JOIN mis_internal.mis_gateway_publication pub ON pub.singleton
  WHERE p.upload_id = p_upload_id
  GROUP BY b.id, pub.published_batch_id, pub.stage, pub.last_result
  ORDER BY b.id DESC
  LIMIT 1;

  RETURN result;
END;
$function$;

CREATE OR REPLACE FUNCTION mis_internal.retry_mis_gateway_error_chunk(
  p_actor_id uuid,
  p_upload_id uuid,
  p_error_code text,
  p_chunk_size integer DEFAULT 100
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  changed integer;
BEGIN
  PERFORM mis_internal.assert_mis_upload_admin(p_actor_id);
  IF p_error_code IS DISTINCT FROM '22P02' THEN
    RAISE EXCEPTION 'Only the corrected 22P02 mapping failure is eligible for force retry.'
      USING ERRCODE = '22023';
  END IF;

  WITH target AS MATERIALIZED (
    SELECT j.id
    FROM mis_internal.mis_gateway_jobs j
    JOIN mis_internal.mis_gateway_batches b ON b.id = j.batch_id
    JOIN mis_internal.mis_upload_parses p ON p.id = b.parse_id
    WHERE p.upload_id = p_upload_id
      AND j.status = 'failed'
      AND j.error_code = p_error_code
    ORDER BY j.id
    FOR UPDATE OF j SKIP LOCKED
    LIMIT LEAST(GREATEST(COALESCE(p_chunk_size, 100), 1), 100)
  ), updated AS (
    UPDATE mis_internal.mis_gateway_jobs j
    SET status = 'pending', attempts = 0, next_attempt_at = now(), error_code = NULL,
        completed_at = NULL
    FROM target t
    WHERE j.id = t.id
    RETURNING j.id
  )
  INSERT INTO mis_internal.mis_gateway_events(job_id, event, code, actor_id)
  SELECT id, 'administrator_retry', p_error_code, p_actor_id FROM updated;

  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN jsonb_build_object(
    'requeued', changed,
    'chunk_size', LEAST(GREATEST(COALESCE(p_chunk_size, 100), 1), 100),
    'error_code', p_error_code
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.retry_mis_gateway_error_chunk(
  p_actor_id uuid,
  p_upload_id uuid,
  p_error_code text,
  p_chunk_size integer DEFAULT 100
) RETURNS jsonb
LANGUAGE sql
SECURITY INVOKER
SET search_path TO ''
AS $function$
  SELECT mis_internal.retry_mis_gateway_error_chunk(p_actor_id, p_upload_id, p_error_code, p_chunk_size)
$function$;

REVOKE ALL ON FUNCTION mis_internal.retry_mis_gateway_error_chunk(uuid, uuid, text, integer)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.retry_mis_gateway_error_chunk(uuid, uuid, text, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION mis_internal.retry_mis_gateway_error_chunk(uuid, uuid, text, integer)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.retry_mis_gateway_error_chunk(uuid, uuid, text, integer)
  TO service_role;
