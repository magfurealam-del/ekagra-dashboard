SET LOCAL lock_timeout = '750ms';
SET LOCAL statement_timeout = '20s';

CREATE OR REPLACE FUNCTION mis_internal.mysoft_calendar_sync_row(p_external_id text)
RETURNS text LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  s mis_internal.mysoft_appointment_sources%rowtype;
  r mis_internal.mysoft_import_rows%rowtype;
  a public.crm_appointments%rowtype;
  match_result jsonb;
  appt_id bigint;
  predecessor bigint;
  desired_status text;
  schedule_changed boolean;
BEGIN
  SELECT * INTO STRICT s FROM mis_internal.mysoft_appointment_sources
    WHERE external_appointment_id=p_external_id FOR UPDATE;
  SELECT * INTO STRICT r FROM mis_internal.mysoft_import_rows
    WHERE import_id=s.import_id AND source_row_number=s.source_row_number;
  IF r.patient_id IS DISTINCT FROM s.patient_id OR r.validation_error IS NOT NULL
     OR r.result NOT IN ('linked','imported','review') THEN RETURN 'review'; END IF;

  IF s.crm_appointment_id IS NULL THEN
    IF s.appointment_date < (now() AT TIME ZONE 'Asia/Dhaka')::date
       OR coalesce(s.external_status,'') !~* '^scheduled$'
       OR s.doctor_id IS NULL OR s.start_time IS NULL OR s.service_key IS NULL
       OR r.reason IS NULL OR r.reason NOT IN ('external_appointment_without_crm_match','same_day_appointment_unmatched')
       OR EXISTS (
         SELECT 1 FROM mis_internal.mysoft_review x
         WHERE x.import_id=r.import_id AND x.source_row_number=r.source_row_number
           AND x.reason IN ('phone_name_or_verification_conflict','shared_phone_review',
             'different_verified_hn','missing_verified_identity','unmatched_hn',
             'overlap_patient_identity_changed')
       ) THEN RETURN 'review'; END IF;
    IF r.reason='same_day_appointment_unmatched' THEN
      -- Only one same-day predecessor, already rescheduled, without a replacement.
      SELECT min(c.id) INTO predecessor FROM public.crm_appointments c
      WHERE c.patient_id=s.patient_id AND c.appointment_date=s.appointment_date
      HAVING count(*)=1 AND bool_and(c.appointment_status='Rescheduled'
        AND c.rescheduled_to_appointment_id IS NULL AND c.visit_verified IS FALSE
        AND coalesce(c.doctor_id,mis_internal.mysoft_doctor(c.doctor_service))=s.doctor_id);
      IF predecessor IS NULL OR mis_internal.mysoft_positive_mis_invoice(s.patient_id,s.appointment_date) OR EXISTS (
        SELECT 1 FROM public.crm_appointments other
        WHERE other.patient_id=s.patient_id AND other.id<>predecessor
          AND other.appointment_date BETWEEN s.appointment_date-2 AND s.appointment_date+2
          AND other.appointment_status IN ('Booked','Scheduled','Confirmed','Completed')
      ) THEN RETURN 'review'; END IF;
      PERFORM 1 FROM public.crm_appointments c WHERE c.id=predecessor
        AND c.appointment_status='Rescheduled' AND c.rescheduled_to_appointment_id IS NULL
        AND c.visit_verified IS FALSE FOR UPDATE;
      IF NOT FOUND THEN RETURN 'review'; END IF;
    ELSE
      match_result:=mis_internal.mysoft_appointment_match(r.normalized,s.patient_id);
      IF match_result->>'reason' IS DISTINCT FROM 'external_appointment_without_crm_match'
         THEN RETURN 'review'; END IF;
    END IF;

    INSERT INTO public.crm_appointments
      (patient_id,lead_id,appointment_date,appointment_time,doctor_service,appointment_type,
       appointment_status,confirmation_status,source_system,external_appointment_id,created_by,updated_by,previous_appointment_id)
    VALUES (s.patient_id,(SELECT p.first_lead_id FROM public.patients p WHERE p.id=s.patient_id),
      s.appointment_date,to_char(s.start_time,'HH24:MI'),s.doctor_description,
      mis_internal.mysoft_crm_type(r.normalized->>'appointment_type'),
      'Booked','Not Confirmed','mysoft',p_external_id,'Mysoft upload','mysoft_calendar_sync',predecessor)
    RETURNING id INTO appt_id;
    IF predecessor IS NOT NULL THEN
      UPDATE public.crm_appointments SET rescheduled_to_appointment_id=appt_id,
        updated_by='mysoft_calendar_sync',updated_at=clock_timestamp()
      WHERE id=predecessor;
    END IF;

    UPDATE mis_internal.mysoft_appointment_sources
      SET crm_appointment_id=appt_id WHERE external_appointment_id=p_external_id;
    INSERT INTO mis_internal.mysoft_booking_links(external_appointment_id,crm_appointment_id,patient_id,how)
      VALUES(p_external_id,appt_id,s.patient_id,'calendar sync from approved upload')
      ON CONFLICT(external_appointment_id) DO UPDATE
      SET crm_appointment_id=EXCLUDED.crm_appointment_id,patient_id=EXCLUDED.patient_id,
          how=EXCLUDED.how,linked_at=clock_timestamp();
    UPDATE mis_internal.mysoft_import_rows SET appointment_id=appt_id,
      result=CASE WHEN EXISTS (
        SELECT 1 FROM mis_internal.mysoft_review x
        WHERE x.import_id=r.import_id AND x.source_row_number=r.source_row_number
          AND x.reason NOT IN ('external_appointment_without_crm_match','same_day_appointment_unmatched')) THEN 'review' ELSE 'linked' END,
      reason=(SELECT x.reason FROM mis_internal.mysoft_review x
        WHERE x.import_id=r.import_id AND x.source_row_number=r.source_row_number
          AND x.reason NOT IN ('external_appointment_without_crm_match','same_day_appointment_unmatched')
        ORDER BY x.priority DESC,x.id LIMIT 1)
      WHERE import_id=r.import_id AND source_row_number=r.source_row_number;
    UPDATE mis_internal.mysoft_referral_events SET appointment_id=appt_id,updated_at=clock_timestamp()
      WHERE source_system='mysoft' AND referral_type='appointment'
        AND source_record_id=p_external_id AND patient_id=s.patient_id;
    RETURN 'created';
  END IF;

  SELECT * INTO a FROM public.crm_appointments WHERE id=s.crm_appointment_id FOR UPDATE;
  IF NOT FOUND OR a.patient_id IS DISTINCT FROM s.patient_id THEN RETURN 'review'; END IF;
  IF a.source_system IS DISTINCT FROM 'mysoft'
     OR a.external_appointment_id IS DISTINCT FROM p_external_id THEN RETURN 'linked_existing'; END IF;
  IF a.visit_verified OR a.appointment_status='Completed' THEN RETURN 'protected_by_mis'; END IF;
  desired_status:=CASE
    WHEN s.external_status ~* '^scheduled$' AND a.appointment_status IN ('Booked','Confirmed')
      THEN a.appointment_status
    WHEN s.external_status ~* '^scheduled$' THEN 'Booked'
    WHEN s.external_status ~* 'cancel' THEN 'Cancelled'
    WHEN s.external_status ~* 'reschedul' THEN 'Rescheduled'
    ELSE a.appointment_status END;
  schedule_changed:=a.appointment_date IS DISTINCT FROM s.appointment_date
    OR a.appointment_time IS DISTINCT FROM to_char(s.start_time,'HH24:MI')
    OR a.doctor_service IS DISTINCT FROM s.doctor_description;
  IF schedule_changed AND EXISTS (
    SELECT 1 FROM public.crm_appointments other
    WHERE other.id<>a.id AND other.patient_id=s.patient_id
      AND other.appointment_date=s.appointment_date
      AND coalesce(other.doctor_id,mis_internal.mysoft_doctor(other.doctor_service))=s.doctor_id
      AND mis_internal.mysoft_start_time(other.appointment_time)=s.start_time
      AND other.appointment_status NOT IN ('Cancelled','Rescheduled')
  ) THEN RETURN 'review'; END IF;
  IF schedule_changed AND s.external_status ~* '^scheduled$' THEN desired_status:='Booked'; END IF;
  IF schedule_changed OR a.appointment_status IS DISTINCT FROM desired_status THEN
    UPDATE public.crm_appointments SET
      appointment_date=s.appointment_date,
      appointment_time=coalesce(to_char(s.start_time,'HH24:MI'),appointment_time),
      doctor_service=coalesce(s.doctor_description,doctor_service),
      appointment_type=coalesce(mis_internal.mysoft_crm_type(r.normalized->>'appointment_type'),appointment_type),
      appointment_status=desired_status,
      confirmation_status=CASE WHEN schedule_changed THEN 'Not Confirmed' ELSE confirmation_status END,
      night_before_status=CASE WHEN schedule_changed THEN NULL ELSE night_before_status END,
      morning_of_status=CASE WHEN schedule_changed THEN NULL ELSE morning_of_status END,
      confirmation_cycle_started_at=CASE WHEN schedule_changed THEN clock_timestamp() ELSE confirmation_cycle_started_at END,
      updated_by='mysoft_calendar_sync',updated_at=clock_timestamp()
    WHERE id=a.id;
    RETURN 'updated';
  END IF;
  RETURN 'linked_existing';
END;
$$;

REVOKE ALL ON FUNCTION mis_internal.mysoft_calendar_sync_row(text) FROM PUBLIC,anon,authenticated;

-- Revisit the narrow set that can now become a successor booking.
UPDATE mis_internal.mysoft_calendar_sync_state state SET state='retry',next_attempt_at=clock_timestamp()
FROM mis_internal.mysoft_appointment_sources s
JOIN mis_internal.mysoft_import_rows r ON r.import_id=s.import_id AND r.source_row_number=s.source_row_number
WHERE state.external_appointment_id=s.external_appointment_id AND state.state='review'
  AND s.crm_appointment_id IS NULL AND s.external_status='Scheduled'
  AND s.appointment_date>=(now() AT TIME ZONE 'Asia/Dhaka')::date
  AND r.reason='same_day_appointment_unmatched'
  AND NOT mis_internal.mysoft_positive_mis_invoice(s.patient_id,s.appointment_date)
  AND (SELECT count(*) FROM public.crm_appointments c WHERE c.patient_id=s.patient_id AND c.appointment_date=s.appointment_date)=1
  AND EXISTS (SELECT 1 FROM public.crm_appointments c WHERE c.patient_id=s.patient_id
    AND c.appointment_date=s.appointment_date AND c.appointment_status='Rescheduled'
    AND c.rescheduled_to_appointment_id IS NULL AND c.visit_verified IS FALSE
    AND coalesce(c.doctor_id,mis_internal.mysoft_doctor(c.doctor_service))=s.doctor_id)
  AND NOT EXISTS (SELECT 1 FROM public.crm_appointments c WHERE c.patient_id=s.patient_id
    AND c.appointment_date BETWEEN s.appointment_date-2 AND s.appointment_date+2
    AND c.appointment_status IN ('Booked','Scheduled','Confirmed','Completed'));
