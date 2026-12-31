SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

-- The existing one-minute cron is bounded to 25 rows / 2 seconds per tick.
-- Let an approved upload start at the next tick, while keeping the MIS lease
-- and advisory locks that protect call center and finance work.
CREATE OR REPLACE FUNCTION mis_internal.mysoft_run_tick()
RETURNS integer LANGUAGE plpgsql
SET search_path = '' SET lock_timeout = '750ms' SET statement_timeout = '5s' AS $$
DECLARE target bigint; lease uuid;
BEGIN
  SELECT id INTO target FROM mis_internal.mysoft_imports
  WHERE status IN ('queued','running') ORDER BY id LIMIT 1;
  IF target IS NULL OR NOT pg_try_advisory_xact_lock(806731,7153) THEN RETURN 0; END IF;
  SELECT lease_id INTO STRICT lease FROM mis_internal.mis_worker_control
  WHERE singleton FOR UPDATE NOWAIT;
  IF lease IS NOT NULL OR NOT pg_try_advisory_xact_lock(806731,7001)
    OR NOT pg_try_advisory_xact_lock(806731,7100) THEN RETURN 0; END IF;
  RETURN mis_internal.mysoft_process_import(target,25);
EXCEPTION WHEN lock_not_available THEN RETURN 0;
END;
$$;

-- Show progress without exposing names, phones, or source rows in the upload
-- history. Row-level evidence remains in the protected Mysoft review RPC.
CREATE FUNCTION public.mysoft_appointment_import_summary(p_import bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_summary jsonb;
BEGIN
  PERFORM mis_internal.mysoft_admin();
  SELECT jsonb_build_object(
    'id',i.id,'status',i.status,'filename',i.filename,
    'dateFrom',i.source_date_from,'dateTo',i.source_date_to,
    'expectedRows',i.expected_rows,
    'stagedRows',count(r.source_row_number),
    'processedRows',count(r.source_row_number) FILTER (WHERE r.result<>'pending'),
    'crmLinkedRows',count(r.source_row_number) FILTER (WHERE r.appointment_id IS NOT NULL),
    'reviewRows',count(r.source_row_number) FILTER (WHERE r.result='review'),
    'reviewReasons',
      (SELECT coalesce(jsonb_agg(jsonb_build_object('reason',x.reason,'count',x.n)
        ORDER BY x.n DESC,x.reason),'[]'::jsonb)
       FROM (SELECT coalesce(q.reason,'unspecified') reason,count(*) n
             FROM mis_internal.mysoft_import_rows q
             WHERE q.import_id=i.id AND q.result='review'
             GROUP BY 1) x),
    'invalidRows',count(r.source_row_number) FILTER (WHERE r.validation_error IS NOT NULL),
    'sourceOnlyAppointments',
      (SELECT count(*) FROM mis_internal.mysoft_appointment_sources s
       WHERE s.import_id=i.id AND s.crm_appointment_id IS NULL),
    'finishedAt',i.completed_at
  ) INTO v_summary
  FROM mis_internal.mysoft_imports i
  LEFT JOIN mis_internal.mysoft_import_rows r ON r.import_id=i.id
  WHERE i.id=p_import AND i.report_type='appointment'
  GROUP BY i.id;
  RETURN v_summary;
END;
$$;
REVOKE ALL ON FUNCTION public.mysoft_appointment_import_summary(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mysoft_appointment_import_summary(bigint) TO authenticated;
