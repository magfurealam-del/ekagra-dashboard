-- Promote only unambiguous, current Mysoft bookings to the CRM calendar.
-- The existing one-minute import cron owns the bounded worker. No browser or
-- overnight uploader is needed, and a failed row cannot block the next row.
SET LOCAL lock_timeout = '750ms';
SET LOCAL statement_timeout = '20s';

CREATE UNIQUE INDEX IF NOT EXISTS crm_mysoft_external_booking_unique
  ON public.crm_appointments (external_appointment_id)
  WHERE source_system = 'mysoft' AND external_appointment_id IS NOT NULL;

ALTER TABLE public.crm_appointments
  ADD COLUMN IF NOT EXISTS confirmation_cycle_started_at timestamptz;

CREATE TABLE IF NOT EXISTS mis_internal.mysoft_calendar_sync_state (
  external_appointment_id text PRIMARY KEY REFERENCES mis_internal.mysoft_appointment_sources(external_appointment_id) ON DELETE CASCADE,
  import_id bigint NOT NULL,
  source_row_number integer NOT NULL,
  crm_appointment_id bigint REFERENCES public.crm_appointments(id),
  state text NOT NULL CHECK (state IN ('created','updated','linked_existing','review','retry','protected_by_mis')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  last_sqlstate text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE mis_internal.mysoft_calendar_sync_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON mis_internal.mysoft_calendar_sync_state FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION mis_internal.mysoft_calendar_sync_row(p_external_id text)
RETURNS text LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  s mis_internal.mysoft_appointment_sources%rowtype;
  r mis_internal.mysoft_import_rows%rowtype;
  a public.crm_appointments%rowtype;
  match_result jsonb;
  appt_id bigint;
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
       OR r.reason IS DISTINCT FROM 'external_appointment_without_crm_match'
       OR EXISTS (
         SELECT 1 FROM mis_internal.mysoft_review x
         WHERE x.import_id=r.import_id AND x.source_row_number=r.source_row_number
           AND x.reason IN ('phone_name_or_verification_conflict','shared_phone_review',
             'different_verified_hn','missing_verified_identity','unmatched_hn',
             'overlap_patient_identity_changed')
       ) THEN RETURN 'review'; END IF;
    match_result:=mis_internal.mysoft_appointment_match(r.normalized,s.patient_id);
    IF match_result->>'reason' IS DISTINCT FROM 'external_appointment_without_crm_match'
       THEN RETURN 'review'; END IF;

    INSERT INTO public.crm_appointments
      (patient_id,lead_id,appointment_date,appointment_time,doctor_service,appointment_type,
       appointment_status,confirmation_status,source_system,external_appointment_id,created_by,updated_by)
    VALUES (s.patient_id,(SELECT p.first_lead_id FROM public.patients p WHERE p.id=s.patient_id),
      s.appointment_date,to_char(s.start_time,'HH24:MI'),s.doctor_description,
      mis_internal.mysoft_crm_type(r.normalized->>'appointment_type'),
      'Booked','Not Confirmed','mysoft',p_external_id,'Mysoft upload','mysoft_calendar_sync')
    RETURNING id INTO appt_id;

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
          AND x.reason<>'external_appointment_without_crm_match') THEN 'review' ELSE 'linked' END,
      reason=(SELECT x.reason FROM mis_internal.mysoft_review x
        WHERE x.import_id=r.import_id AND x.source_row_number=r.source_row_number
          AND x.reason<>'external_appointment_without_crm_match'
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

CREATE OR REPLACE FUNCTION mis_internal.mysoft_calendar_tick(p_limit integer DEFAULT 12)
RETURNS integer LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE s record; done integer:=0; result text; previous_attempts integer;
  deadline timestamptz:=clock_timestamp()+interval '1500 milliseconds';
BEGIN
  FOR s IN
    SELECT source.external_appointment_id,source.import_id,source.source_row_number,
      coalesce(state.attempts,0) attempts
    FROM mis_internal.mysoft_appointment_sources source
    LEFT JOIN mis_internal.mysoft_calendar_sync_state state USING (external_appointment_id)
    WHERE source.appointment_date >= (now() AT TIME ZONE 'Asia/Dhaka')::date
      AND (state.external_appointment_id IS NULL
        OR state.import_id IS DISTINCT FROM source.import_id
        OR state.source_row_number IS DISTINCT FROM source.source_row_number
        OR (state.state='retry' AND state.next_attempt_at<=clock_timestamp()))
    ORDER BY source.import_id DESC,source.source_row_number
    LIMIT greatest(1,least(p_limit,12))
    FOR UPDATE OF source SKIP LOCKED
  LOOP
    previous_attempts:=s.attempts;
    BEGIN
      result:=mis_internal.mysoft_calendar_sync_row(s.external_appointment_id);
      INSERT INTO mis_internal.mysoft_calendar_sync_state AS state
        (external_appointment_id,import_id,source_row_number,crm_appointment_id,state,attempts,next_attempt_at,last_sqlstate)
      VALUES (s.external_appointment_id,s.import_id,s.source_row_number,
        (SELECT crm_appointment_id FROM mis_internal.mysoft_appointment_sources
         WHERE external_appointment_id=s.external_appointment_id),result,0,NULL,NULL)
      ON CONFLICT(external_appointment_id) DO UPDATE SET
        import_id=EXCLUDED.import_id,source_row_number=EXCLUDED.source_row_number,
        crm_appointment_id=EXCLUDED.crm_appointment_id,state=EXCLUDED.state,
        attempts=0,next_attempt_at=NULL,last_sqlstate=NULL,updated_at=clock_timestamp();
    EXCEPTION WHEN OTHERS THEN
      INSERT INTO mis_internal.mysoft_calendar_sync_state AS state
        (external_appointment_id,import_id,source_row_number,state,attempts,next_attempt_at,last_sqlstate)
      VALUES (s.external_appointment_id,s.import_id,s.source_row_number,'retry',previous_attempts+1,
        clock_timestamp()+least(60,5*(previous_attempts+1))*interval '1 minute',SQLSTATE)
      ON CONFLICT(external_appointment_id) DO UPDATE SET
        import_id=EXCLUDED.import_id,source_row_number=EXCLUDED.source_row_number,
        state='retry',attempts=EXCLUDED.attempts,next_attempt_at=EXCLUDED.next_attempt_at,
        last_sqlstate=EXCLUDED.last_sqlstate,updated_at=clock_timestamp();
    END;
    done:=done+1;
    EXIT WHEN clock_timestamp()>=deadline;
  END LOOP;
  RETURN done;
END;
$$;
REVOKE ALL ON FUNCTION mis_internal.mysoft_calendar_tick(integer) FROM PUBLIC,anon,authenticated;

-- Reuse the already active one-minute cron. The MIS lease prevents concurrent
-- heavy work, and each tick processes only changed source records.
CREATE OR REPLACE FUNCTION mis_internal.mysoft_run_tick()
RETURNS integer LANGUAGE plpgsql
SET search_path = '' SET lock_timeout = '750ms' SET statement_timeout = '5s' AS $$
DECLARE target bigint; lease uuid; done integer:=0;
BEGIN
  IF NOT pg_try_advisory_xact_lock(806731,7153) THEN RETURN 0; END IF;
  SELECT lease_id INTO STRICT lease FROM mis_internal.mis_worker_control
    WHERE singleton FOR UPDATE NOWAIT;
  IF lease IS NOT NULL OR NOT pg_try_advisory_xact_lock(806731,7001)
     OR NOT pg_try_advisory_xact_lock(806731,7100) THEN RETURN 0; END IF;
  SELECT id INTO target FROM mis_internal.mysoft_imports
    WHERE status IN ('queued','running') ORDER BY id DESC LIMIT 1;
  IF target IS NOT NULL THEN done:=mis_internal.mysoft_process_import(target,25); END IF;
  RETURN done+mis_internal.mysoft_calendar_tick(12);
EXCEPTION WHEN lock_not_available THEN RETURN 0;
END;
$$;

-- A changed appointment schedule starts a new confirmation cycle. Keep the
-- historical calls, but do not count an old call as confirming the new slot.
CREATE OR REPLACE VIEW public.calendar_appointment_detail WITH (security_invoker=true) AS
 SELECT ca.id AS appointment_id,
    ca.appointment_date,
    ca.appointment_time,
    ca.doctor_service,
    ca.appointment_type AS service_type,
    ca.appointment_status,
    ca.confirmation_status,
    ca.no_show_risk,
    ca.night_before_status,
    ca.morning_of_status,
    ca.notes,
    COALESCE(ca.patient_id, p2.id) AS patient_id,
    COALESCE(p.full_name, p2.full_name, l.lead_name) AS patient_name,
    COALESCE(p.phone_e164, p2.phone_e164, l.phone) AS phone,
    COALESCE(p.area, p2.area) AS location,
    COALESCE(p.hn, p2.hn) AS hn,
    COALESCE(p.hospital_patient_id, p2.hospital_patient_id) AS hospital_patient_id,
    COALESCE(p.patient_type, p2.patient_type) AS patient_type,
    nb.outcome AS nb_outcome,
    nb.agent_name AS nb_agent,
    nb.called_at AS nb_called_at,
    mo.outcome AS mo_outcome,
    mo.agent_name AS mo_agent,
    mo.called_at AS mo_called_at,
    ca.updated_by AS status_updated_by,
    ca.updated_at AS status_updated_at,
    COALESCE(p.updated_by, p2.updated_by) AS patient_updated_by,
    COALESCE(p.updated_at, p2.updated_at) AS patient_updated_at,
    dav.conflict_reason AS doctor_availability_conflict,
    ca.visit_outcome_reason,
    public.has_mis_visit_proof(ca.id) AS mis_visit_proven,
    public.is_mis_no_show_appointment(ca.id) AS mis_no_show
   FROM ((((((crm_appointments ca
     LEFT JOIN crm_leads l ON ((l.id = ca.lead_id)))
     LEFT JOIN patients p ON ((p.id = ca.patient_id)))
     LEFT JOIN LATERAL ( SELECT p3.id,
            p3.full_name,
            p3.phone_e164,
            p3.area,
            p3.hn,
            p3.hospital_patient_id,
            p3.patient_type,
            p3.updated_by,
            p3.updated_at
           FROM patients p3
          WHERE ((ca.patient_id IS NULL) AND (p3.phone_e164 = l.phone_normalized))
          ORDER BY p3.id
         LIMIT 1) p2 ON (true))
     LEFT JOIN LATERAL ( SELECT acc.outcome,
            acc.agent_name,
            acc.called_at
           FROM appointment_confirmation_calls acc
          WHERE ((acc.appointment_id = ca.id) AND (acc.call_type = 'night_before'::text) AND (ca.confirmation_cycle_started_at IS NULL OR acc.called_at >= ca.confirmation_cycle_started_at))
          ORDER BY acc.called_at DESC
         LIMIT 1) nb ON (true))
     LEFT JOIN LATERAL ( SELECT acc.outcome,
            acc.agent_name,
            acc.called_at
           FROM appointment_confirmation_calls acc
          WHERE ((acc.appointment_id = ca.id) AND (acc.call_type = 'morning_of'::text) AND (ca.confirmation_cycle_started_at IS NULL OR acc.called_at >= ca.confirmation_cycle_started_at))
          ORDER BY acc.called_at DESC
         LIMIT 1) mo ON (true))
     LEFT JOIN LATERAL (
 SELECT CASE WHEN ca.appointment_date >= (now() AT TIME ZONE 'Asia/Dhaka')::date
 AND public.resolve_booking_doctor(ca.doctor_service) IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM public.doctor_booking_slots(ca.doctor_service,ca.appointment_date) slot WHERE slot=ca.appointment_time)
 THEN 'Outside current doctor availability — review or reschedule'::text ELSE NULL::text END AS conflict_reason
 ) dav ON (true));
