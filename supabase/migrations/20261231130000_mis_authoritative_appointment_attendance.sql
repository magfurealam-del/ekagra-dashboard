-- An exact MIS clinical invoice is authoritative for attendance when a booking
-- can be identified uniquely. A cancelled duplicate remains cancelled when a
-- separate active booking is already linked to that same invoice.
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '10s';

CREATE OR REPLACE FUNCTION mis_internal.resolve_duplicate_appointment_reviews(p_invoice_id bigint)
RETURNS integer
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'mis_internal'
AS $function$
DECLARE resolved_count integer;
BEGIN
  UPDATE mis_internal.downstream_repair_exceptions e
  SET review_status = 'resolved_by_strict_relink',
      resolved_at = now(),
      resolution_note = 'Exact MIS invoice verified a separate active booking for this patient, date and doctor; the cancelled duplicate remains unchanged.'
  FROM public.crm_appointments negative_booking
  WHERE e.invoice_id = p_invoice_id
    AND e.appointment_id = negative_booking.id
    AND e.issue_type = 'billing_conflicts_with_negative_appointment_status'
    AND e.review_status IN ('open', 'awaiting_staff_evidence')
    AND negative_booking.appointment_status IN ('Cancelled', 'No-show', 'Rescheduled')
    AND (SELECT count(*) FROM public.crm_appointments active_booking
         WHERE active_booking.patient_id = negative_booking.patient_id
           AND active_booking.appointment_date = negative_booking.appointment_date
           AND mis_internal.doctor_match_key(active_booking.doctor_service) =
               mis_internal.doctor_match_key(negative_booking.doctor_service)
           AND active_booking.appointment_status NOT IN ('Cancelled', 'No-show', 'Rescheduled')) = 1
    AND EXISTS (
      SELECT 1 FROM public.crm_appointments active_booking
      WHERE active_booking.patient_id = negative_booking.patient_id
        AND active_booking.appointment_date = negative_booking.appointment_date
        AND mis_internal.doctor_match_key(active_booking.doctor_service) =
            mis_internal.doctor_match_key(negative_booking.doctor_service)
        AND active_booking.appointment_status = 'Completed'
        AND active_booking.visit_verified IS TRUE
        AND active_booking.matched_invoice_id = p_invoice_id
    );
  GET DIAGNOSTICS resolved_count = ROW_COUNT;
  RETURN resolved_count;
END;
$function$;

-- Close existing duplicate-booking reviews only where the same invoice has
-- already verified the single active booking. No appointment row is changed.
DO $backfill$
DECLARE invoice_to_check bigint;
BEGIN
  FOR invoice_to_check IN
    SELECT DISTINCT invoice_id
    FROM mis_internal.downstream_repair_exceptions
    WHERE issue_type = 'billing_conflicts_with_negative_appointment_status'
      AND review_status = 'open' AND invoice_id IS NOT NULL
  LOOP
    PERFORM mis_internal.resolve_duplicate_appointment_reviews(invoice_to_check);
  END LOOP;
END;
$backfill$;

REVOKE ALL ON FUNCTION mis_internal.resolve_duplicate_appointment_reviews(bigint) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION mis_internal.gateway_verify_appointment(p_appointment_id bigint, p_invoice_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path TO 'pg_catalog', 'public', 'mis_internal'
AS $function$
DECLARE
  a public.crm_appointments%rowtype;
  i public.invoices%rowtype;
  v_other public.invoices%rowtype;
  v_key text;
  active_count integer;
  booking_count integer;
BEGIN
  SELECT * INTO a FROM public.crm_appointments WHERE id = p_appointment_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('result', 'missing_appointment'); END IF;
  IF a.patient_id IS NULL OR a.appointment_date IS NULL THEN
    RETURN jsonb_build_object('result', 'missing_patient_or_date');
  END IF;
  IF a.doctor_service = 'Screening Only' THEN
    RETURN mis_internal.screening_pilot_verification_result(a.id);
  END IF;
  v_key := mis_internal.doctor_match_key(a.doctor_service);
  IF v_key IS NULL THEN RETURN jsonb_build_object('result', 'doctor_not_specific'); END IF;

  SELECT * INTO i FROM public.invoices x
  WHERE (p_invoice_id IS NULL OR x.id = p_invoice_id)
    AND x.patient_id = a.patient_id AND x.invoice_date = a.appointment_date
    AND x.invoice_status NOT IN ('cancelled', 'void')
    AND coalesce(x.net_bill, 0) > 0
    AND mis_internal.doctor_match_key(x.consultant_name_raw) = v_key
    AND x.reconciliation_status = 'matched'
    AND EXISTS (SELECT 1 FROM public.invoice_line_items li WHERE li.invoice_id = x.id
      AND (lower(btrim(coalesce(li.category_name, ''))) IN
           ('daycare consultation', 'opd services', 'therapeutics', 'ipd consultation', 'ot/surgery', 'ot room charges')
           OR li.item_type = 'procedure'
           OR li.particulars ~* '(consultation|dressing charge|hbot|vacuarc|wound screening|outpatient procedure|therapy session)'))
  ORDER BY x.id ASC LIMIT 1;
  IF NOT FOUND THEN RETURN jsonb_build_object('result', 'no_exact_invoice'); END IF;

  SELECT count(*), count(*) FILTER (WHERE z.appointment_status NOT IN ('Cancelled', 'No-show', 'Rescheduled'))
  INTO booking_count, active_count
  FROM public.crm_appointments z
  WHERE z.patient_id = a.patient_id AND z.appointment_date = a.appointment_date
    AND mis_internal.doctor_match_key(z.doctor_service) = v_key;

  IF a.appointment_status IN ('Cancelled', 'No-show', 'Rescheduled') THEN
    IF active_count = 1 THEN
      PERFORM mis_internal.resolve_duplicate_appointment_reviews(i.id);
      RETURN jsonb_build_object('result', 'separate_active_booking', 'appointment_id', a.id);
    END IF;
    IF booking_count <> 1 THEN
      INSERT INTO mis_internal.downstream_repair_exceptions(invoice_id, appointment_id, issue_type, details)
      VALUES(i.id, a.id, 'billing_conflicts_with_negative_appointment_status',
        jsonb_build_object('appointment_status', a.appointment_status, 'date', a.appointment_date,
          'reason', 'multiple_bookings'))
      ON CONFLICT(invoice_id, appointment_id, issue_type) DO NOTHING;
      RETURN jsonb_build_object('result', 'ambiguous_booking', 'appointment_id', a.id);
    END IF;
  ELSIF active_count <> 1 THEN
    INSERT INTO mis_internal.downstream_repair_exceptions(invoice_id, appointment_id, issue_type, details)
    VALUES(i.id, a.id, 'duplicate_patient_day_doctor_booking',
      jsonb_build_object('active_appointments_on_same_day', active_count))
    ON CONFLICT(invoice_id, appointment_id, issue_type) DO NOTHING;
    RETURN jsonb_build_object('result', 'ambiguous_booking', 'appointment_id', a.id);
  END IF;

  IF a.visit_verified IS TRUE AND a.matched_invoice_id IS NOT NULL THEN
    SELECT * INTO v_other FROM public.invoices WHERE id = a.matched_invoice_id;
    IF v_other.patient_id IS DISTINCT FROM a.patient_id
       OR v_other.invoice_date IS DISTINCT FROM a.appointment_date
       OR mis_internal.doctor_match_key(v_other.consultant_name_raw) IS DISTINCT FROM v_key THEN
      INSERT INTO mis_internal.downstream_repair_exceptions(invoice_id, appointment_id, issue_type, details)
      VALUES(i.id, a.id, 'existing_weak_invoice_match',
        jsonb_build_object('existing_invoice_id', a.matched_invoice_id, 'candidate_invoice_id', i.id))
      ON CONFLICT(invoice_id, appointment_id, issue_type) DO NOTHING;
      RETURN jsonb_build_object('result', 'existing_match_conflict_manual_review', 'appointment_id', a.id);
    END IF;
    IF a.appointment_status IS DISTINCT FROM 'Completed' THEN
      UPDATE public.crm_appointments
      SET appointment_status = 'Completed', updated_by = 'mis_strict_post_sync', updated_at = now()
      WHERE id = a.id;
    END IF;
    PERFORM mis_internal.resolve_duplicate_appointment_reviews(a.matched_invoice_id);
    RETURN jsonb_build_object('result', 'already_verified', 'appointment_id', a.id);
  END IF;

  UPDATE public.crm_appointments
  SET original_status_before_invoice = coalesce(original_status_before_invoice, appointment_status),
      appointment_status = 'Completed', visit_verified = true,
      visit_verified_by = 'mis_exact_patient_date_doctor', visit_verified_at = now(),
      matched_invoice_id = i.id, admission_id = coalesce(admission_id, i.admission_id),
      visit_match_confidence = 1, updated_by = 'mis_strict_post_sync', updated_at = now()
  WHERE id = a.id;

  IF a.lead_id IS NOT NULL THEN
    UPDATE public.crm_leads l
    SET lead_status = 'Visited', conversion_verified = true, conversion_verified_at = now(),
        first_invoice_id = coalesce(l.first_invoice_id, i.id),
        first_visit_date = least(coalesce(l.first_visit_date, i.invoice_date), i.invoice_date),
        updated_by = 'mis_strict_post_sync', updated_at = now()
    WHERE l.id = a.lead_id AND l.patient_id = a.patient_id
      AND l.created_at::date <= i.invoice_date AND l.conversion_verified IS DISTINCT FROM true;
  END IF;

  INSERT INTO public.appointment_events(appointment_id, patient_id, event_type, old_value, new_value, agent_name, notes)
  SELECT a.id, a.patient_id, 'mis_exact_visit_verified', a.appointment_status, 'Completed', 'system',
    'Patient, visit date and doctor matched to MIS invoice ' || i.invoice_no
  WHERE NOT EXISTS (SELECT 1 FROM public.appointment_events e
                    WHERE e.appointment_id = a.id AND e.event_type = 'mis_exact_visit_verified');

  UPDATE mis_internal.downstream_repair_exceptions e
  SET review_status = 'resolved_by_strict_relink', resolved_at = now(),
      resolution_note = 'Unique patient, date and doctor matched an authoritative MIS clinical invoice.'
  WHERE e.invoice_id = i.id AND e.appointment_id = a.id
    AND e.issue_type = 'billing_conflicts_with_negative_appointment_status'
    AND e.review_status IN ('open', 'awaiting_staff_evidence');
  PERFORM mis_internal.resolve_duplicate_appointment_reviews(i.id);
  RETURN jsonb_build_object('result', 'verified', 'appointment_id', a.id, 'invoice_id', i.id);
END;
$function$;

REVOKE ALL ON FUNCTION mis_internal.gateway_verify_appointment(bigint, bigint) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION mis_internal.gateway_verify_appointment(p_appointment_id bigint)
RETURNS jsonb
LANGUAGE sql
SET search_path TO 'pg_catalog', 'public', 'mis_internal'
AS $function$
  SELECT mis_internal.gateway_verify_appointment(p_appointment_id, NULL::bigint);
$function$;

REVOKE ALL ON FUNCTION mis_internal.gateway_verify_appointment(bigint) FROM PUBLIC, anon, authenticated;

-- Re-run appointment verification for unchanged MIS invoices without replacing invoice lines.
CREATE OR REPLACE FUNCTION mis_internal.apply_gateway_invoice(p_job_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'mis_internal', 'public', 'extensions'
AS $function$
DECLARE j mis_internal.mis_gateway_jobs%rowtype; p mis_internal.mis_upload_parses%rowtype;
 f mis_internal.mis_upload_files%rowtype; old_i public.invoices%rowtype; i public.invoices%rowtype;
 imp bigint; st text; cnt integer; old_payload jsonb; new_payload jsonb; a record; rr jsonb;
 expected_count integer; expected_net numeric; expected_lines numeric; actual_net numeric;
 stage_name text := 'load_source';
 stage_started timestamptz := clock_timestamp();
 stage_ms jsonb := '{}'::jsonb;
BEGIN
 SELECT * INTO STRICT j FROM mis_internal.mis_gateway_jobs WHERE id=p_job_id;
 SELECT x.* INTO STRICT p FROM mis_internal.mis_upload_parses x JOIN mis_internal.mis_gateway_batches b ON b.parse_id=x.id WHERE b.id=j.batch_id;
 SELECT * INTO STRICT f FROM mis_internal.mis_upload_files WHERE id=p.upload_id;
 IF EXISTS(SELECT 1 FROM mis_internal.mis_gateway_jobs WHERE invoice_key=j.invoice_key AND batch_id>j.batch_id AND status='completed') THEN
  UPDATE mis_internal.mis_gateway_jobs SET status='superseded',completed_at=now() WHERE id=j.id;
  stage_ms := stage_ms || jsonb_build_object(stage_name,
    round(extract(epoch from clock_timestamp() - stage_started) * 1000, 2));
  RAISE LOG 'MIS stage timings %', jsonb_build_object(
    'job_id', p_job_id, 'outcome', 'superseded', 'stage_ms', stage_ms);
  RETURN jsonb_build_object('status','superseded');
 END IF;
 stage_ms := stage_ms || jsonb_build_object(stage_name,
   round(extract(epoch from clock_timestamp() - stage_started) * 1000, 2));
 stage_name := 'compare_invoice';
 stage_started := clock_timestamp();
 IF EXISTS(SELECT 1 FROM public.mis_reconciliation_runs WHERE status NOT IN ('completed','failed')) THEN
  RAISE EXCEPTION 'legacy reconciliation still active' USING ERRCODE='55P03';
 END IF;
 SELECT jsonb_agg(payload ORDER BY payload::text) INTO old_payload FROM
  (SELECT mis_internal.gateway_row_payload(m) payload FROM public.mis_reports m WHERE lower(btrim(invoice_id_raw))=j.invoice_key) q;
 SELECT jsonb_agg(payload ORDER BY payload::text) INTO new_payload FROM
  (SELECT mis_internal.gateway_row_payload(mis_internal.gateway_source_record(normalized_values)) payload
   FROM mis_internal.mis_upload_rows WHERE parse_id=p.id AND lower(btrim(normalized_values->>'invoice_id'))=j.invoice_key) q;
 SELECT * INTO old_i FROM public.invoices WHERE lower(invoice_no)=j.invoice_key FOR UPDATE;
 IF old_payload IS NOT DISTINCT FROM new_payload AND old_i.reconciliation_status='matched'
   AND old_i.expected_line_item_count=(SELECT count(*) FROM public.invoice_line_items WHERE invoice_id=old_i.id)
   AND old_i.patient_id=(SELECT min(pat.id) FROM public.patients pat JOIN public.mis_reports m
     ON public.normalize_hospital_identifier(pat.hn)=public.normalize_hospital_identifier(m.hospital_number)
     WHERE lower(btrim(m.invoice_id_raw))=j.invoice_key)
   AND round((SELECT sum(m.net_sales) FROM public.mis_reports m WHERE lower(btrim(m.invoice_id_raw))=j.invoice_key),2)
     = (CASE WHEN old_i.invoice_type='refund' THEN -old_i.total_refund ELSE old_i.net_bill END)
   AND NOT EXISTS(SELECT 1 FROM public.invoice_line_items l LEFT JOIN public.mis_reports m
     ON m.import_id=(l.raw_line_json->>'mis_import_id')::bigint AND m.source_row_number=(l.raw_line_json->>'mis_source_row_number')::integer
     WHERE l.invoice_id=old_i.id AND (m.id IS NULL OR
       (l.net_amount,l.gross_amount,l.discount_amt,l.item_code,l.particulars,l.line_date,l.patient_id)
       IS DISTINCT FROM (round(m.net_sales,2),round(m.sales_amount,2),round(m.item_discount,2),m.item_id_raw,m.item_name,m.invoice_date,old_i.patient_id)))
   AND NOT EXISTS(SELECT 1 FROM mis_internal.downstream_repair_queue WHERE invoice_id=old_i.id AND status<>'completed') THEN
  -- An unchanged MIS invoice still repairs appointment attendance after a CRM edit.
  IF old_i.net_bill > 0 AND EXISTS (
    SELECT 1 FROM public.invoice_line_items l WHERE l.invoice_id = old_i.id
      AND (lower(btrim(coalesce(l.category_name,''))) IN
           ('daycare consultation','opd services','therapeutics','ipd consultation','ot/surgery','ot room charges')
           OR l.item_type='procedure'
           OR l.particulars ~* '(consultation|dressing charge|hbot|vacuarc|wound screening|outpatient procedure|therapy session)')
  ) THEN
    FOR a IN SELECT id FROM public.crm_appointments
      WHERE patient_id=old_i.patient_id AND appointment_date=old_i.invoice_date
        AND mis_internal.doctor_match_key(doctor_service)=
            mis_internal.doctor_match_key(old_i.consultant_name_raw) LOOP
      rr := mis_internal.gateway_verify_appointment(a.id, old_i.id);
    END LOOP;
  END IF;
  UPDATE public.crm_leads cl
  SET patient_id=COALESCE(cl.patient_id,old_i.patient_id),
      conversion_verified=TRUE,
      conversion_verified_at=COALESCE(cl.conversion_verified_at,now()),
      first_invoice_id=COALESCE(cl.first_invoice_id,old_i.id),
      first_visit_date=COALESCE(cl.first_visit_date,old_i.invoice_date),
      updated_by='mis_upload_gateway',updated_at=now()
  FROM public.crm_appointments ca
  WHERE ca.matched_invoice_id=old_i.id AND ca.lead_id=cl.id
    AND (cl.patient_id IS NULL OR cl.conversion_verified=FALSE);  UPDATE mis_internal.mis_gateway_jobs SET status='completed',completed_at=now(),error_code=NULL,result='{"action":"unchanged"}' WHERE id=j.id;
  stage_ms := stage_ms || jsonb_build_object(stage_name,
    round(extract(epoch from clock_timestamp() - stage_started) * 1000, 2));
  RAISE LOG 'MIS stage timings %', jsonb_build_object(
    'job_id', p_job_id, 'outcome', 'unchanged', 'stage_ms', stage_ms);
  RETURN jsonb_build_object('status','completed','action','unchanged');
 END IF;
 stage_ms := stage_ms || jsonb_build_object(stage_name,
   round(extract(epoch from clock_timestamp() - stage_started) * 1000, 2));
 stage_name := 'archive_previous';
 stage_started := clock_timestamp();
 PERFORM set_config('app.mis_worker','on',true);
 IF EXISTS(SELECT 1 FROM public.invoice_inventory_movements mv JOIN public.invoice_line_items li ON li.id=mv.invoice_line_item_id WHERE li.invoice_id=old_i.id) THEN
  RAISE EXCEPTION 'inventory movements require reviewed reconciliation before replacing invoice lines' USING ERRCODE='23503';
 END IF;
 INSERT INTO mis_internal.mis_gateway_invoice_history(job_id,invoice_key,previous_rows,previous_invoice,previous_lines,previous_crm)
 SELECT j.id,j.invoice_key,COALESCE((SELECT jsonb_agg(to_jsonb(m) ORDER BY id) FROM public.mis_reports m WHERE lower(btrim(invoice_id_raw))=j.invoice_key),'[]'),
  CASE WHEN old_i.id IS NOT NULL THEN to_jsonb(old_i) END,
  COALESCE((SELECT jsonb_agg(to_jsonb(l) ORDER BY id) FROM public.invoice_line_items l WHERE invoice_id=old_i.id),'[]'),
  jsonb_build_object('billing',COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM public.crm_billing_links x WHERE invoice_id=old_i.id),'[]'),
   'reconciliation',COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM public.crm_invoice_reconciliation x WHERE lower(btrim(invoice_no))=j.invoice_key),'[]'),
   'appointments',COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM public.crm_appointments x WHERE matched_invoice_id=old_i.id),'[]'),
   'leads',COALESCE((SELECT jsonb_agg(to_jsonb(x)) FROM public.crm_leads x WHERE first_invoice_id=old_i.id),'[]'));
 stage_ms := stage_ms || jsonb_build_object(stage_name,
   round(extract(epoch from clock_timestamp() - stage_started) * 1000, 2));
 stage_name := 'write_mis_source';
 stage_started := clock_timestamp();
 SELECT count(*) INTO cnt FROM mis_internal.mis_upload_rows WHERE parse_id=p.id AND lower(btrim(normalized_values->>'invoice_id'))=j.invoice_key;
 INSERT INTO public.mis_report_imports(source_file_name,source_file_sha256,source_row_count,source_date_format,age_derivation_reference_year,imported_by,status,notes)
 VALUES(f.original_file_name,encode(extensions.digest('gateway-job:'||j.id::text,'sha256'),'hex'),cnt,'D/M/YYYY',p.reference_year,'mis_upload_gateway','loading',
  'Invoice slice; original immutable upload='||f.id||'; parse='||p.id||'; job='||j.id) RETURNING id INTO imp;
 DELETE FROM public.mis_reports WHERE lower(btrim(invoice_id_raw))=j.invoice_key;
 INSERT INTO public.mis_reports(import_id,source_row_number,source_file_name,
  doctors_department,hospital_number,patient_name,gender,age_years,birth_year,phone_mobile,marital_status,blood_group,address,
  patient_type,bill_module_name,admission_id_raw,admission_date,discharge_date,invoice_id_raw,invoice_by,invoice_date,invoice_datetime,
  doctor_name,second_doctor_name,contributor_doctor_name,mpo_name,parent_item_type_name,item_type_name,business_unit_name,item_id_raw,item_name,
  sales_amount,item_discount,net_sales,net_collection,cancellation_amount,raw_row)
 SELECT imp,r.source_row_number,f.original_file_name,
  m.doctors_department,public.normalize_hospital_identifier(m.hospital_number),m.patient_name,m.gender,m.age_years,m.birth_year,m.phone_mobile,m.marital_status,m.blood_group,m.address,
  m.patient_type,m.bill_module_name,m.admission_id_raw,m.admission_date,m.discharge_date,j.invoice_key,m.invoice_by,m.invoice_date,m.invoice_datetime,
  m.doctor_name,m.second_doctor_name,m.contributor_doctor_name,m.mpo_name,m.parent_item_type_name,m.item_type_name,m.business_unit_name,m.item_id_raw,m.item_name,
  m.sales_amount,m.item_discount,m.net_sales,m.net_collection,m.cancellation_amount,
  jsonb_build_object('upload_id',f.id,'parse_id',p.id,'source_row_number',r.source_row_number,'cells',r.raw_cells)
 FROM mis_internal.mis_upload_rows r CROSS JOIN LATERAL mis_internal.gateway_source_record(r.normalized_values) m
 WHERE r.parse_id=p.id AND lower(btrim(r.normalized_values->>'invoice_id'))=j.invoice_key;
 stage_ms := stage_ms || jsonb_build_object(stage_name,
   round(extract(epoch from clock_timestamp() - stage_started) * 1000, 2));
 stage_name := 'record_source_fingerprint';
 stage_started := clock_timestamp();
 INSERT INTO public.mis_reconciliation_runs(
  mis_import_id,status,current_stage,source_row_count_snapshot,source_snapshot_hash,
  rows_read,rows_inserted,rows_updated,rows_skipped_duplicates,rows_rejected,notes)
 VALUES(imp,'started','gateway',cnt,mis_internal.source_fingerprint(imp),
  cnt,cnt,0,0,0,'Gateway invoice transaction; row counters describe staged rows applied to the canonical MIS invoice slice.');
 stage_ms := stage_ms || jsonb_build_object(stage_name,
   round(extract(epoch from clock_timestamp() - stage_started) * 1000, 2));
 FOREACH st IN ARRAY ARRAY['processing_patients','processing_doctors','processing_departments','processing_catalog','processing_identity_keys','processing_admissions'] LOOP
  stage_name := st;
  stage_started := clock_timestamp();
  IF st='processing_admissions' AND EXISTS(
   SELECT 1 FROM public.mis_reports src JOIN public.mis_reports other
    ON public.normalize_hospital_identifier(src.admission_id_raw)=public.normalize_hospital_identifier(other.admission_id_raw)
    AND public.normalize_hospital_identifier(src.hospital_number)<>public.normalize_hospital_identifier(other.hospital_number)
   WHERE src.import_id=imp AND other.import_id<>imp AND nullif(btrim(src.admission_id_raw),'') IS NOT NULL
  ) THEN RAISE EXCEPTION 'admission identity conflicts with another canonical invoice' USING ERRCODE='23514'; END IF;
  PERFORM mis_internal.step_dimensions(imp,st,'',3001);
  stage_ms := stage_ms || jsonb_build_object(stage_name,
    round(extract(epoch from clock_timestamp() - stage_started) * 1000, 2));
 END LOOP;
 stage_name := 'processing_invoices';
 stage_started := clock_timestamp();
 DELETE FROM public.invoice_line_items WHERE invoice_id=old_i.id;
 PERFORM mis_internal.step_invoices(imp,'processing_invoices','',1);
 stage_ms := stage_ms || jsonb_build_object(stage_name,
   round(extract(epoch from clock_timestamp() - stage_started) * 1000, 2));
 stage_name := 'processing_invoice_lines';
 stage_started := clock_timestamp();
 PERFORM mis_internal.step_invoices(imp,'processing_invoice_lines','',1);
 stage_ms := stage_ms || jsonb_build_object(stage_name,
   round(extract(epoch from clock_timestamp() - stage_started) * 1000, 2));
 stage_name := 'validate_financial_totals';
 stage_started := clock_timestamp();
 SELECT * INTO STRICT i FROM public.invoices WHERE lower(invoice_no)=j.invoice_key;
 UPDATE public.admissions ad SET doctor_id=i.doctor_id,
  admitted_on=m.admission_date::timestamp AT TIME ZONE 'Asia/Dhaka',
  discharged_on=m.discharge_date::timestamp AT TIME ZONE 'Asia/Dhaka',
  status=CASE WHEN m.discharge_date IS NULL THEN 'Admitted' ELSE 'Discharged' END
 FROM public.mis_reports m WHERE m.import_id=imp AND ad.id=i.admission_id;
 SELECT count(*),sum(net_sales),sum(round(net_sales,2)) INTO expected_count,expected_net,expected_lines FROM public.mis_reports WHERE import_id=imp;
 SELECT sum(net_amount) INTO actual_net FROM public.invoice_line_items WHERE invoice_id=i.id;
 IF expected_count<>(SELECT count(*) FROM public.invoice_line_items WHERE invoice_id=i.id)
 OR expected_lines IS DISTINCT FROM actual_net
 OR round(expected_net,2) IS DISTINCT FROM (CASE WHEN expected_net<0 THEN -i.total_refund ELSE i.net_bill END)
 THEN RAISE EXCEPTION 'gateway financial conservation failed' USING ERRCODE='23514'; END IF;
 stage_ms := stage_ms || jsonb_build_object(stage_name,
   round(extract(epoch from clock_timestamp() - stage_started) * 1000, 2));
 stage_name := 'validate_finance_and_care_setting';
 stage_started := clock_timestamp();
 UPDATE public.invoices SET reconciliation_status='unchecked' WHERE id=i.id;
 IF mis_internal.repair_finance_one(i.id)<>'mis_verified' THEN RAISE EXCEPTION 'gateway finance validation failed' USING ERRCODE='23514'; END IF;
 PERFORM public.classify_invoice_care_setting(i.id);
 stage_ms := stage_ms || jsonb_build_object(stage_name,
   round(extract(epoch from clock_timestamp() - stage_started) * 1000, 2));
 stage_name := 'reconcile_crm_attribution';
 stage_started := clock_timestamp();
 DELETE FROM public.crm_billing_links WHERE invoice_id=i.id;
 DELETE FROM public.crm_invoice_reconciliation WHERE lower(btrim(invoice_no))=j.invoice_key;
 UPDATE public.crm_appointments SET visit_verified=false,visit_verified_by=NULL,visit_verified_at=NULL,
  matched_invoice_id=NULL,visit_match_confidence=NULL,
  appointment_status=COALESCE(original_status_before_invoice,appointment_status),
  original_status_before_invoice=NULL,updated_by='mis_upload_gateway',updated_at=now()
 WHERE matched_invoice_id=i.id AND visit_verified_by='mis_exact_patient_date_doctor';
 UPDATE public.crm_leads SET conversion_verified=false,conversion_verified_at=NULL,first_invoice_id=NULL,first_visit_date=NULL,
  updated_by='mis_upload_gateway',updated_at=now() WHERE first_invoice_id=i.id;
 INSERT INTO public.crm_billing_links(source_table,source_record_id,source_event_date,patient_id,invoice_id,admission_id,invoice_date,
  attributed_revenue,attributed_line_item_revenue,match_method,match_confidence)
 VALUES('mis_reports',j.invoice_key,i.invoice_date,i.patient_id,i.id,i.admission_id,i.invoice_date,i.net_bill,actual_net,'mis_invoice_exact',1);
 INSERT INTO public.crm_invoice_reconciliation(patient_id,admission_id,invoice_no,invoice_date,match_method,match_confidence,match_status,attribution_type,source_truth)
 VALUES(i.patient_id,i.admission_id,j.invoice_key,i.invoice_date,'mis_invoice_exact',1,'matched','primary','mis_report');
 IF i.net_bill>0 AND EXISTS(SELECT 1 FROM public.invoice_line_items l WHERE l.invoice_id=i.id AND
   (lower(btrim(coalesce(l.category_name,''))) IN ('daycare consultation','opd services','therapeutics','ipd consultation','ot/surgery','ot room charges')
    OR l.item_type='procedure' OR l.particulars ~* '(consultation|dressing charge|hbot|vacuarc|wound screening|outpatient procedure|therapy session)')) THEN
  FOR a IN SELECT id FROM public.crm_appointments WHERE patient_id=i.patient_id AND appointment_date=i.invoice_date
   AND mis_internal.doctor_match_key(doctor_service)=mis_internal.doctor_match_key(i.consultant_name_raw) LOOP
   rr:=mis_internal.gateway_verify_appointment(a.id, i.id);
  END LOOP;
 END IF;
 -- link crm_leads to the patient once the appointment is confirmed by the invoice
 UPDATE public.crm_leads cl
 SET
   patient_id             = COALESCE(cl.patient_id, i.patient_id),
   conversion_verified    = TRUE,
   conversion_verified_at = COALESCE(cl.conversion_verified_at, now()),
   first_invoice_id       = COALESCE(cl.first_invoice_id, i.id),
   first_visit_date       = COALESCE(cl.first_visit_date, i.invoice_date),
   updated_by             = 'mis_upload_gateway',
   updated_at             = now()
 FROM public.crm_appointments ca
 WHERE ca.matched_invoice_id = i.id
   AND ca.lead_id             = cl.id
   AND (cl.patient_id IS NULL OR cl.conversion_verified = FALSE);
 stage_ms := stage_ms || jsonb_build_object(stage_name,
   round(extract(epoch from clock_timestamp() - stage_started) * 1000, 2));
 stage_name := 'finalize_reconciliation';
 stage_started := clock_timestamp();
 INSERT INTO mis_internal.downstream_repair_queue(invoice_id,source_import_id,status,processed_at,result)
 VALUES(i.id,imp,'completed',now(),jsonb_build_object('gateway_job',j.id)) ON CONFLICT(invoice_id) DO UPDATE
 SET source_import_id=excluded.source_import_id,status='completed',processed_at=now(),result=excluded.result,last_error=NULL,updated_at=now();
 UPDATE public.mis_reconciliation_runs SET status='completed',current_stage='completed',completed_at=now() WHERE mis_import_id=imp;
 UPDATE public.mis_report_imports SET status='completed' WHERE id=imp;
 UPDATE mis_internal.mis_gateway_jobs SET status='completed',import_id=imp,completed_at=now(),error_code=NULL,
  result=jsonb_build_object('action',CASE WHEN old_i.id IS NULL THEN 'inserted' ELSE 'replaced' END,'rows',cnt) WHERE id=j.id;
 stage_ms := stage_ms || jsonb_build_object(stage_name,
   round(extract(epoch from clock_timestamp() - stage_started) * 1000, 2));
 RAISE LOG 'MIS stage timings %', jsonb_build_object(
   'job_id', p_job_id, 'outcome', 'completed', 'stage_ms', stage_ms);
 RETURN jsonb_build_object('status','completed','rows',cnt);
EXCEPTION WHEN query_canceled OR OTHERS THEN
 stage_ms := stage_ms || jsonb_build_object(stage_name,
   round(extract(epoch from clock_timestamp() - stage_started) * 1000, 2));
 RAISE LOG 'MIS stage error %', jsonb_build_object(
   'job_id', p_job_id, 'stage', stage_name, 'sqlstate', SQLSTATE, 'stage_ms', stage_ms);
 RAISE;
END
$function$;
