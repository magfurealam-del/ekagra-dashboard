-- Require every published MIS invoice to have its CRM invoice record,
-- completed repair marker, and care setting attribution. Exact appointment and lead matches stay
-- conditional; conflicting attendance remains in the review queue.
CREATE OR REPLACE FUNCTION mis_internal.mis_daily_verify_invoice(j mis_internal.mis_gateway_jobs, p_parse_id uuid, p_generation bigint)
 RETURNS mis_internal.mis_daily_invoice_versions
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  i public.invoices%rowtype;
  source record;
  canonical jsonb;
  lines record;
  valid_links integer;
  total_links integer;
  valid_reconciliations integer;
  total_reconciliations integer;
begin
  select * into i from public.invoices where lower(invoice_no)=j.invoice_key;
  if not found or i.reconciliation_status is distinct from 'matched' then
    raise exception 'invoice_not_reconciled' using errcode='23514';
  end if;

  select count(*)::integer as row_count, min(m.invoice_date) as business_date,
    max(m.invoice_date) as last_date, min(public.normalize_hospital_identifier(m.hospital_number)) as hn,
    min(public.normalize_hospital_identifier(m.admission_id_raw)) as an,
    sum(m.sales_amount) as gross, sum(m.item_discount) as discount, sum(m.net_sales) as net,
    sum(round(m.net_sales,2)) as line_net, sum(round(m.sales_amount,2)) as line_gross,
    sum(round(m.item_discount,2)) as line_discount, sum(m.net_collection) as collections,
    sum(m.cancellation_amount) as cancellations,
    jsonb_agg(q.payload order by q.payload::text) as payload
  into source
  from mis_internal.mis_upload_rows r
  cross join lateral mis_internal.gateway_source_record(r.normalized_values) m
  cross join lateral (select mis_internal.gateway_row_payload(m) as payload) q
  where r.parse_id=p_parse_id and lower(btrim(r.normalized_values->>'invoice_id'))=j.invoice_key;

  select jsonb_agg(q.payload order by q.payload::text) into canonical
  from (select mis_internal.gateway_row_payload(m) as payload from public.mis_reports m
        where lower(btrim(m.invoice_id_raw))=j.invoice_key) q;
  if source.row_count < 1 or source.payload is distinct from canonical
    or i.invoice_date is distinct from source.business_date or source.business_date is distinct from source.last_date
    or (j.import_id is not null and not exists(
      select 1 from public.mis_report_imports m join public.mis_reconciliation_runs r on r.mis_import_id=m.id
      where m.id=j.import_id and m.status='completed' and r.status='completed'
        and m.source_row_count=source.row_count
    )) then
    raise exception 'source_invoice_mismatch' using errcode='23514';
  end if;
  if not exists(select 1 from public.patients p where p.id=i.patient_id
      and public.normalize_hospital_identifier(p.hn)=source.hn)
    or ((i.admission_id is not null or nullif(source.an,'') is not null) and not exists(
      select 1 from public.admissions a where a.id=i.admission_id and a.patient_id=i.patient_id
        and (nullif(source.an,'') is null or public.normalize_hospital_identifier(a.an)=source.an)
    )) then
    raise exception 'invoice_identity_mismatch' using errcode='23514';
  end if;

  select count(*)::integer as row_count, sum(l.gross_amount) as gross,
    sum(l.discount_amt) as discount, sum(l.net_amount) as net,
    count(*) filter(where l.patient_id is distinct from i.patient_id or l.line_date is distinct from i.invoice_date) as wrong_identity
  into lines from public.invoice_line_items l where l.invoice_id=i.id;
  if lines.row_count <> source.row_count or lines.wrong_identity <> 0
    or (lines.gross,lines.discount,lines.net) is distinct from (source.line_gross,source.line_discount,source.line_net)
    or round(source.net,2) is distinct from (case when source.net<0 then -i.total_refund else i.net_bill end)
    or (i.raw_header->>'raw_net_sales')::numeric is distinct from source.net then
    raise exception 'invoice_finance_mismatch' using errcode='23514';
  end if;

  select count(*), count(*) filter(where b.source_record_id=j.invoice_key and
    (b.patient_id,b.admission_id,b.invoice_date,b.attributed_revenue) is not distinct from
    (i.patient_id,i.admission_id,i.invoice_date,i.net_bill)) into total_links, valid_links
  from public.crm_billing_links b where b.invoice_id=i.id and b.source_table='mis_reports';
  select count(*)::integer,
    count(*) filter(where c.patient_id=i.patient_id
      and c.admission_id is not distinct from i.admission_id
      and c.match_status='matched' and c.match_confidence=1)::integer
  into total_reconciliations,valid_reconciliations
  from public.crm_invoice_reconciliation c
  where lower(btrim(c.invoice_no))=j.invoice_key
    and c.source_truth='mis_report' and c.attribution_type='primary';
  if total_links<>1 or valid_links<>1
    or total_reconciliations<>1 or valid_reconciliations<>1
    or not exists(select 1 from mis_internal.downstream_repair_queue d
      where d.invoice_id=i.id and d.status='completed' and d.last_error is null)
    or not exists(select 1 from public.invoice_care_setting_attribution care
      where care.invoice_id=i.id)
  then
    raise exception 'invoice_crm_mismatch' using errcode='23514';
  end if;

  return row(j.invoice_key,p_generation,j.id,i.invoice_date,source.row_count,
    source.gross,source.discount,source.net,source.collections,source.cancellations,
    case when source.net<0 then -source.net else 0 end,
    case when i.invoice_status in ('void','cancelled') then 1 else 0 end)::mis_internal.mis_daily_invoice_versions;
end;
$function$;

-- Surface conditional downstream conflicts on each receipt without implying
-- an appointment was verified when it requires human attendance evidence.
CREATE OR REPLACE FUNCTION mis_internal.list_mis_uploads(p_actor_id uuid, p_limit integer DEFAULT 50)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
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
             'openDownstreamReviewCount', COALESCE(review.open_count, 0),
             'supersededInvoiceCount', COALESCE(j.superseded, 0),
             'enqueuePhase', COALESCE(ep.phase, 'not_started'),
             'automaticIntake', ep.automatic_attempt_id IS NOT NULL,
             'cloudPauseReason', ep.cloud_pause_reason,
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
      SELECT count(*)::integer AS open_count
      FROM mis_internal.downstream_repair_exceptions e
      JOIN public.invoices invoice ON invoice.id = e.invoice_id
      WHERE e.review_status IN ('open', 'awaiting_staff_evidence')
        AND EXISTS (
          SELECT 1 FROM mis_internal.mis_gateway_jobs job
          WHERE job.batch_id = b.id AND job.invoice_key = lower(invoice.invoice_no)
        )
    ) review ON true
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

-- The cloud scheduler runs throughout the day; do not report a false
-- overnight-window hold while a receipt is still processing.
CREATE OR REPLACE FUNCTION public.get_mis_daily_upload_status(p_actor_id uuid, p_upload_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare outcome jsonb;
begin
  perform mis_internal.assert_mis_upload_admin(p_actor_id);
  select case
    when run.phase='published' then jsonb_build_object('published',true,'stage','complete',
      'publishedAt',run.published_at,'dataThrough',run.data_through,'batchId',b.id,
      'elapsedSeconds',run.elapsed_seconds,'invoicesVerified',run.invoices_verified,'rowsVerified',run.rows_verified)
    when b.id between published.first_batch_id and published.through_batch_id then
      jsonb_build_object('published',true,'stage','complete','publishedAt',published.published_at)
    when run.batch_id is not null then
      jsonb_build_object('published',false,'stage',case when run.phase='publication' then coalesce(candidate.stage,run.phase)
        when run.phase='repair' then 'downstream repairs' else run.phase end,
        'holdReason',coalesce(run.reason,candidate.hold_reason,
          case when scheduler.enabled and scheduler.last_scan_at<now()-interval '3 minutes' then 'mis_schedule_stalled'
          when run.phase in ('repair','publication') and
            coalesce(scheduler.last_tick_at,run.last_progress_at)<now()-interval '5 minutes' then 'mis_runner_stalled' end),
        'batchId',b.id,'invoicesVerified',run.invoices_verified,'rowsVerified',run.rows_verified,
        'dateReviews',run.date_reviews,'pauseCount',run.pause_count,'recoveries',run.recoveries,
        'lastProgressAt',run.last_progress_at,'lastAttemptAt',run.last_attempt_at,
        'heldAt',case when run.phase='held' then run.updated_at end,'holdJobId',run.held_job_id)
    when b.id between candidate.first_batch_id and candidate.through_batch_id then
      jsonb_build_object('published',false,'stage',candidate.stage,'holdReason',candidate.hold_reason)
    when b.id=6 and repair.status in ('held','running','ready') then
      jsonb_build_object('published',false,'stage',case when repair.status='held' then 'held' else 'downstream repairs' end,
        'holdReason',repair.hold_reason)
    end into outcome
  from mis_internal.mis_gateway_batches b join mis_internal.mis_upload_parses p on p.id=b.parse_id
  cross join mis_internal.mis_daily_pointer ptr
  cross join mis_internal.mis_batch6_repair repair
  cross join mis_internal.mis_reconciliation_worker scheduler
  left join mis_internal.mis_daily_generations published on published.id=ptr.generation_id
  left join mis_internal.mis_daily_generations candidate on candidate.stage not in ('published','discarded') and candidate.through_batch_id=b.id
  left join mis_internal.mis_reconciliation_batches run on run.batch_id=b.id
  where p.upload_id=p_upload_id and ptr.singleton and repair.singleton and scheduler.singleton order by b.id desc limit 1;
  return outcome;
end;
$function$;
