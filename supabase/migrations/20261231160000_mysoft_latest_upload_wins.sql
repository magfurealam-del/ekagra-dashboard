SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

-- The import rows are immutable source versions. An appointment ID in a
-- newer approved receipt takes precedence even if an older receipt is queued.
CREATE INDEX mysoft_import_rows_external_appointment_version_idx
ON mis_internal.mysoft_import_rows ((normalized->>'appointment_id'), import_id);

CREATE OR REPLACE FUNCTION mis_internal.mysoft_process_import(p_import bigint, p_limit integer)
RETURNS integer LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  receipt mis_internal.mysoft_imports%rowtype;
  r mis_internal.mysoft_import_rows%rowtype;
  outcome jsonb;
  processed integer:=0;
  deadline timestamptz:=clock_timestamp()+interval '2 seconds';
  reason text;
BEGIN
  SELECT * INTO STRICT receipt FROM mis_internal.mysoft_imports WHERE id=p_import FOR UPDATE;
  IF receipt.status NOT IN ('queued','running') THEN RETURN 0; END IF;
  UPDATE mis_internal.mysoft_imports SET status='running' WHERE id=p_import AND status='queued';
  FOR r IN SELECT * FROM mis_internal.mysoft_import_rows
    WHERE import_id=p_import AND result='pending'
    ORDER BY source_row_number LIMIT greatest(1,least(p_limit,25)) FOR UPDATE
  LOOP
    IF receipt.report_type='appointment' AND nullif(btrim(r.normalized->>'appointment_id'),'') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM mis_internal.mysoft_import_rows newer
        JOIN mis_internal.mysoft_imports incoming ON incoming.id=newer.import_id
        WHERE newer.import_id>r.import_id AND incoming.report_type='appointment'
          AND incoming.status IN ('queued','running','completed')
          AND newer.validation_error IS NULL
          AND newer.normalized->>'appointment_id'=r.normalized->>'appointment_id'
      ) THEN
      outcome:=jsonb_build_object('result','rejected','reason','superseded_by_newer_upload');
    ELSE
      BEGIN
        outcome:=mis_internal.mysoft_apply_row(r,receipt.report_type);
      EXCEPTION WHEN lock_not_available OR deadlock_detected OR query_canceled THEN
        RETURN processed;
      WHEN data_exception OR integrity_constraint_violation THEN
        reason:='row_validation_'||lower(sqlstate);
        PERFORM mis_internal.mysoft_record_review(r,reason);
        outcome:=jsonb_build_object('result','review','reason',reason);
      END;
    END IF;
    UPDATE mis_internal.mysoft_import_rows SET result=outcome->>'result',reason=outcome->>'reason',
      patient_id=(outcome->>'patient_id')::integer,appointment_id=(outcome->>'appointment_id')::bigint,
      processed_at=clock_timestamp()
    WHERE import_id=p_import AND source_row_number=r.source_row_number;
    processed:=processed+1;
    EXIT WHEN clock_timestamp()>=deadline;
  END LOOP;
  IF NOT EXISTS(SELECT 1 FROM mis_internal.mysoft_import_rows
                WHERE import_id=p_import AND result='pending') THEN
    UPDATE mis_internal.mysoft_imports SET status='completed',completed_at=clock_timestamp() WHERE id=p_import;
  END IF;
  RETURN processed;
END;
$$;

-- Work on the most recently approved receipt first. Older non-overlapping
-- rows still process; overlapping rows are marked superseded above.
CREATE OR REPLACE FUNCTION mis_internal.mysoft_run_tick()
RETURNS integer LANGUAGE plpgsql
SET search_path = '' SET lock_timeout = '750ms' SET statement_timeout = '5s' AS $$
DECLARE target bigint; lease uuid;
BEGIN
  SELECT id INTO target FROM mis_internal.mysoft_imports
  WHERE status IN ('queued','running') ORDER BY id DESC LIMIT 1;
  IF target IS NULL OR NOT pg_try_advisory_xact_lock(806731,7153) THEN RETURN 0; END IF;
  SELECT lease_id INTO STRICT lease FROM mis_internal.mis_worker_control
  WHERE singleton FOR UPDATE NOWAIT;
  IF lease IS NOT NULL OR NOT pg_try_advisory_xact_lock(806731,7001)
    OR NOT pg_try_advisory_xact_lock(806731,7100) THEN RETURN 0; END IF;
  RETURN mis_internal.mysoft_process_import(target,25);
EXCEPTION WHEN lock_not_available THEN RETURN 0;
END;
$$;

-- The old upsert intentionally held schedule/status changes for review. Once
-- the patient identity is unchanged, the latest Mysoft row is the current
-- source snapshot. A conflicting patient remains in review.
CREATE FUNCTION mis_internal.mysoft_promote_latest_appointment_row()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  external_id text:=nullif(btrim(NEW.normalized->>'appointment_id'),'');
  visit_date date;
  existing_patient integer;
  mpo_code text:=nullif(btrim(upper(NEW.normalized->>'mpo_code')),'');
  mpo mis_internal.mysoft_mpo_directory%rowtype;
  source_link bigint;
BEGIN
  IF NEW.result NOT IN ('linked','imported','review') OR NEW.validation_error IS NOT NULL
    OR NEW.patient_id IS NULL OR external_id IS NULL THEN RETURN NEW; END IF;
  IF NOT EXISTS(SELECT 1 FROM mis_internal.mysoft_imports i
                WHERE i.id=NEW.import_id AND i.report_type='appointment') THEN RETURN NEW; END IF;
  IF EXISTS (
    SELECT 1 FROM mis_internal.mysoft_import_rows newer
    JOIN mis_internal.mysoft_imports incoming ON incoming.id=newer.import_id
    WHERE newer.import_id>NEW.import_id AND incoming.report_type='appointment'
      AND incoming.status IN ('queued','running','completed')
      AND newer.validation_error IS NULL
      AND newer.normalized->>'appointment_id'=external_id
  ) THEN RETURN NEW; END IF;
  visit_date:=(NEW.normalized->>'appointment_date')::date;
  IF visit_date IS NULL THEN RETURN NEW; END IF;

  SELECT patient_id INTO existing_patient FROM mis_internal.mysoft_appointment_sources
  WHERE external_appointment_id=external_id FOR UPDATE;
  IF FOUND AND existing_patient<>NEW.patient_id THEN
    PERFORM mis_internal.mysoft_record_review(NEW,'overlap_patient_identity_changed',NEW.patient_id,NEW.appointment_id,10);
    RETURN NEW;
  END IF;

  INSERT INTO mis_internal.mysoft_appointment_sources AS current_source (
    external_appointment_id,patient_id,appointment_date,doctor_id,doctor_description,
    service_key,start_time,external_status,crm_appointment_id,import_id,source_row_number
  ) VALUES (
    external_id,NEW.patient_id,visit_date,
    mis_internal.mysoft_doctor(NEW.normalized->>'doctor'),nullif(btrim(NEW.normalized->>'doctor'),''),
    mis_internal.mysoft_service_key(NEW.normalized->>'appointment_type'),
    mis_internal.mysoft_start_time(NEW.normalized->>'time_slot'),
    nullif(btrim(NEW.normalized->>'external_status'),''),
    CASE WHEN NEW.result='linked' THEN NEW.appointment_id ELSE NULL END,
    NEW.import_id,NEW.source_row_number
  ) ON CONFLICT(external_appointment_id) DO UPDATE SET
    appointment_date=excluded.appointment_date,doctor_id=excluded.doctor_id,
    doctor_description=excluded.doctor_description,service_key=excluded.service_key,
    start_time=excluded.start_time,external_status=excluded.external_status,
    crm_appointment_id=coalesce(current_source.crm_appointment_id,excluded.crm_appointment_id),
    import_id=excluded.import_id,source_row_number=excluded.source_row_number
  WHERE current_source.patient_id=excluded.patient_id
    AND (current_source.import_id<excluded.import_id OR
         (current_source.import_id=excluded.import_id AND current_source.source_row_number<=excluded.source_row_number));

  SELECT crm_appointment_id INTO source_link FROM mis_internal.mysoft_appointment_sources
  WHERE external_appointment_id=external_id AND import_id=NEW.import_id
    AND source_row_number=NEW.source_row_number;
  IF NOT FOUND THEN RETURN NEW; END IF;

  IF mpo_code IS NULL OR mpo_code !~ '^[A-Z0-9][A-Z0-9_-]{0,31}$'
    OR mpo_code IN ('00000001','NA','NONE','UNKNOWN') THEN
    DELETE FROM mis_internal.mysoft_referral_events e
    WHERE e.source_system='mysoft' AND e.referral_type='appointment'
      AND e.source_record_id=external_id AND e.import_id<=NEW.import_id;
    RETURN NEW;
  END IF;
  INSERT INTO mis_internal.mysoft_mpo_directory(external_mpo_code,display_name)
  VALUES(mpo_code,nullif(btrim(NEW.normalized->>'mpo_label'),''))
  ON CONFLICT(external_mpo_code) DO NOTHING;
  SELECT * INTO STRICT mpo FROM mis_internal.mysoft_mpo_directory WHERE external_mpo_code=mpo_code;
  INSERT INTO mis_internal.mysoft_referral_events AS previous (
    patient_id,mpo_id,referring_doctor_id,appointment_id,referral_type,
    source_record_id,referral_event_date,date_basis,raw_mpo_value,
    confidence,verification_status,import_id,source_row_number
  ) VALUES (
    NEW.patient_id,mpo.id,mpo.doctor_id,source_link,'appointment',external_id,
    visit_date,'appointment_date',NEW.normalized->>'mpo',
    CASE WHEN mpo.mpo_type='unclassified' THEN .5 ELSE 1 END,
    CASE WHEN mpo.mpo_type='unclassified' THEN 'review' ELSE 'verified' END,
    NEW.import_id,NEW.source_row_number
  ) ON CONFLICT(source_system,referral_type,source_record_id) DO UPDATE SET
    mpo_id=excluded.mpo_id,referring_doctor_id=excluded.referring_doctor_id,
    appointment_id=excluded.appointment_id,referral_event_date=excluded.referral_event_date,
    raw_mpo_value=excluded.raw_mpo_value,confidence=excluded.confidence,
    verification_status=excluded.verification_status,import_id=excluded.import_id,
    source_row_number=excluded.source_row_number,updated_at=clock_timestamp()
  WHERE previous.patient_id=excluded.patient_id AND previous.import_id<=excluded.import_id;
  RETURN NEW;
END;
$$;
CREATE TRIGGER mysoft_promote_latest_appointment_row
AFTER UPDATE OF result ON mis_internal.mysoft_import_rows
FOR EACH ROW WHEN (OLD.result='pending' AND NEW.result IN ('linked','imported','review'))
EXECUTE FUNCTION mis_internal.mysoft_promote_latest_appointment_row();

-- A changed or removed Facebook MPO must rebuild first-touch attribution.
CREATE OR REPLACE FUNCTION mis_internal.mysoft_mark_acquisition_dirty()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM mis_internal.mysoft_mpo_directory d
    WHERE d.external_mpo_code='FB2002'
      AND d.id IN (CASE WHEN TG_OP='INSERT' THEN NEW.mpo_id
                        WHEN TG_OP='DELETE' THEN OLD.mpo_id
                        ELSE OLD.mpo_id END,
                   CASE WHEN TG_OP='DELETE' THEN OLD.mpo_id ELSE NEW.mpo_id END)
  ) THEN
    UPDATE mis_internal.marketing_reconciliation_state SET revision=revision+1 WHERE singleton;
  END IF;
  RETURN coalesce(NEW,OLD);
END;
$$;
DROP TRIGGER mysoft_mark_acquisition_dirty ON mis_internal.mysoft_referral_events;
CREATE TRIGGER mysoft_mark_acquisition_dirty
AFTER INSERT OR UPDATE OF verification_status,mpo_id,patient_id,referral_event_date OR DELETE
ON mis_internal.mysoft_referral_events
FOR EACH ROW EXECUTE FUNCTION mis_internal.mysoft_mark_acquisition_dirty();

CREATE OR REPLACE FUNCTION public.mysoft_appointment_import_summary(p_import bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_summary jsonb;
BEGIN
  PERFORM mis_internal.mysoft_admin();
  SELECT jsonb_build_object(
    'id',i.id,'status',i.status,'filename',i.filename,
    'dateFrom',i.source_date_from,'dateTo',i.source_date_to,
    'expectedRows',i.expected_rows,'stagedRows',count(r.source_row_number),
    'processedRows',count(r.source_row_number) FILTER (WHERE r.result<>'pending'),
    'crmLinkedRows',count(r.source_row_number) FILTER (WHERE r.appointment_id IS NOT NULL),
    'reviewRows',count(r.source_row_number) FILTER (WHERE r.result='review'),
    'supersededRows',count(r.source_row_number) FILTER
      (WHERE r.result='rejected' AND r.reason='superseded_by_newer_upload'),
    'reviewReasons',
      (SELECT coalesce(jsonb_agg(jsonb_build_object('reason',x.reason,'count',x.n)
        ORDER BY x.n DESC,x.reason),'[]'::jsonb)
       FROM (SELECT coalesce(q.reason,'unspecified') reason,count(*) n
             FROM mis_internal.mysoft_import_rows q
             WHERE q.import_id=i.id AND q.result='review' GROUP BY 1) x),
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
