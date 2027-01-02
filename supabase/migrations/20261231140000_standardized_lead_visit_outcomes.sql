SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';

-- Keep the staff-recorded outcome and the reason separate from MIS visit proof.
ALTER TABLE public.crm_appointments ADD COLUMN visit_outcome_reason text;
ALTER TABLE public.crm_appointments ADD CONSTRAINT crm_appointments_visit_outcome_reason_valid
  CHECK (visit_outcome_reason IS NULL OR
     visit_outcome_reason IN ('cost', 'travel', 'illness', 'schedule_conflict',
                              'changed_mind', 'clinic_change', 'other'));

CREATE FUNCTION public.clear_visit_outcome_reason_on_status_change()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.appointment_status IS DISTINCT FROM OLD.appointment_status
     OR (NEW.visit_verified IS TRUE AND OLD.visit_verified IS DISTINCT FROM TRUE) THEN
    NEW.visit_outcome_reason := NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER clear_visit_outcome_reason_on_status_change
BEFORE UPDATE OF appointment_status, visit_verified ON public.crm_appointments
FOR EACH ROW EXECUTE FUNCTION public.clear_visit_outcome_reason_on_status_change();
REVOKE ALL ON FUNCTION public.clear_visit_outcome_reason_on_status_change() FROM PUBLIC, anon, authenticated;

CREATE FUNCTION public.set_appointment_visit_outcome_reason(p_appointment_id bigint, p_reason text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE appointment public.crm_appointments%rowtype; actor_name text;
BEGIN
  SELECT full_name INTO actor_name FROM public.user_profiles
  WHERE id=auth.uid() AND is_active AND role IN ('admin','call_center_agent');
  IF NOT FOUND THEN RAISE EXCEPTION 'Active staff access required' USING ERRCODE='42501'; END IF;
  IF p_reason IS NOT NULL AND p_reason NOT IN
    ('cost','travel','illness','schedule_conflict','changed_mind','clinic_change','other')
  THEN RAISE EXCEPTION 'Choose a listed visit outcome reason' USING ERRCODE='22023'; END IF;
  SELECT * INTO appointment FROM public.crm_appointments WHERE id=p_appointment_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Appointment not found' USING ERRCODE='P0002'; END IF;
  IF appointment.appointment_status NOT IN ('No-show','Cancelled','Rescheduled')
     AND NOT public.is_mis_no_show_appointment(p_appointment_id) THEN
    RAISE EXCEPTION 'A reason can only be recorded for a missed, cancelled or rescheduled visit' USING ERRCODE='22023';
  END IF;
  IF appointment.visit_outcome_reason IS NOT DISTINCT FROM p_reason THEN RETURN; END IF;
  UPDATE public.crm_appointments SET visit_outcome_reason=p_reason,
    updated_by=coalesce(nullif(actor_name,''),auth.uid()::text), updated_at=now()
  WHERE id=p_appointment_id;
  INSERT INTO public.appointment_events(appointment_id,patient_id,event_type,old_value,new_value,agent_name,notes)
  VALUES(p_appointment_id,appointment.patient_id,'visit_outcome_reason_changed',
    appointment.visit_outcome_reason,p_reason,
    coalesce(nullif(actor_name,''),auth.uid()::text),'Structured reason recorded by staff');
END;
$$;
REVOKE ALL ON FUNCTION public.set_appointment_visit_outcome_reason(bigint,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_appointment_visit_outcome_reason(bigint,text) TO authenticated;

-- Only an exact, current, clinical MIS invoice can prove a Completed visit.
CREATE FUNCTION public.has_mis_visit_proof(p_appointment_id bigint)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.crm_appointments a
    JOIN public.invoices i ON i.id=a.matched_invoice_id
    LEFT JOIN public.crm_leads l ON l.id=a.lead_id
    WHERE a.id=p_appointment_id AND a.appointment_status='Completed'
      AND a.visit_verified IS TRUE
      AND (l.patient_id IS NULL OR l.patient_id=a.patient_id)
      AND i.source_system='mis_report' AND i.patient_id=a.patient_id
      AND i.invoice_date=a.appointment_date AND i.invoice_status='final'
      AND i.invoice_date <= (now() AT TIME ZONE 'Asia/Dhaka')::date
      AND i.reconciliation_status='matched' AND i.needs_review IS FALSE
      AND i.net_bill>0 AND coalesce(i.total_refund,0)<i.net_bill
      AND i.invoice_type NOT IN ('refund','pharmacy','pathology')
      AND public.resolve_booking_doctor(a.doctor_service) IS NOT NULL
      AND public.resolve_booking_doctor(a.doctor_service) NOT IN ('Screening Only','Dressing Change')
      AND public.resolve_booking_doctor(a.doctor_service)=public.resolve_booking_doctor(i.consultant_name_raw)
      AND (SELECT count(*) FROM public.crm_appointments sibling
           WHERE sibling.patient_id=a.patient_id AND sibling.appointment_date=a.appointment_date
             AND sibling.appointment_status NOT IN ('Cancelled','No-show','Rescheduled')
             AND public.resolve_booking_doctor(sibling.doctor_service)=public.resolve_booking_doctor(a.doctor_service))=1
      AND EXISTS (SELECT 1 FROM public.invoice_line_items li WHERE li.invoice_id=i.id
        AND coalesce(li.needs_review,false)=false
        AND (lower(btrim(coalesce(li.category_name,''))) IN
          ('daycare consultation','opd services','therapeutics','ipd consultation','ot/surgery','ot room charges')
          OR li.item_type='procedure'
          OR li.particulars ~* '(consultation|dressing charge|hbot|vacuarc|wound screening|outpatient procedure|therapy session)'))
  );
$$;
REVOKE ALL ON FUNCTION public.has_mis_visit_proof(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.has_mis_visit_proof(bigint) TO authenticated;

-- A missed appointment is inferred only after a published MIS batch covers
-- its date. An explicit staff No-show can be listed earlier. A verified
-- sibling appointment for the same patient, date and doctor prevents a false
-- no-show on a cancelled duplicate booking.
CREATE FUNCTION public.latest_published_mis_date()
RETURNS date LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, mis_internal AS $$
DECLARE covered_through date;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.user_profiles WHERE id=auth.uid() AND is_active
      AND role IN ('admin','call_center_agent')
  ) THEN RAISE EXCEPTION 'Active staff access required' USING ERRCODE='42501'; END IF;
  SELECT max(data_through) INTO covered_through
  FROM mis_internal.mis_reconciliation_batches WHERE phase='published';
  RETURN covered_through;
END;
$$;
REVOKE ALL ON FUNCTION public.latest_published_mis_date() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.latest_published_mis_date() TO authenticated;

CREATE FUNCTION public.is_mis_no_show_appointment(p_appointment_id bigint)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.crm_appointments a
    WHERE a.id=p_appointment_id
      AND a.appointment_date < (now() AT TIME ZONE 'Asia/Dhaka')::date
      AND a.appointment_status <> 'Rescheduled'
      AND (a.appointment_status='No-show' OR
           a.appointment_date <= public.latest_published_mis_date())
      AND NOT public.has_mis_visit_proof(a.id)
      AND NOT EXISTS (
        SELECT 1 FROM public.crm_appointments sibling
        WHERE sibling.id<>a.id AND sibling.patient_id=a.patient_id
          AND sibling.appointment_date=a.appointment_date
          AND public.resolve_booking_doctor(sibling.doctor_service)=
              public.resolve_booking_doctor(a.doctor_service)
          AND public.has_mis_visit_proof(sibling.id)
      )
  );
$$;
REVOKE ALL ON FUNCTION public.is_mis_no_show_appointment(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_mis_no_show_appointment(bigint) TO authenticated;

-- Operational priority, not a predicted probability: recently missed visits
-- and positive pre-visit contact rise to the top. No clinical or demographic
-- attributes are used.
CREATE FUNCTION public.mis_no_show_priority_score(p_appointment_id bigint)
RETURNS integer LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT CASE WHEN days_since <= 3 THEN 60 WHEN days_since <= 7 THEN 50
              WHEN days_since <= 14 THEN 35 WHEN days_since <= 30 THEN 20 ELSE 10 END
       + CASE WHEN lower(coalesce(a.confirmation_status,''))='confirmed'
                   OR EXISTS (SELECT 1 FROM public.appointment_confirmation_calls c
                              WHERE c.appointment_id=a.id AND c.outcome='confirmed')
              THEN 20 ELSE 0 END
       + CASE WHEN EXISTS (SELECT 1 FROM public.appointment_confirmation_calls c
                          WHERE c.appointment_id=a.id AND c.outcome='wants_reschedule')
              THEN 10 ELSE 0 END
  FROM public.crm_appointments a
  CROSS JOIN LATERAL (SELECT ((now() AT TIME ZONE 'Asia/Dhaka')::date-a.appointment_date) days_since) age
  WHERE a.id=p_appointment_id AND public.is_mis_no_show_appointment(a.id);
$$;
REVOKE ALL ON FUNCTION public.mis_no_show_priority_score(bigint) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mis_no_show_priority_score(bigint) TO authenticated;

CREATE TABLE public.mis_no_show_followups (
  appointment_id bigint PRIMARY KEY REFERENCES public.crm_appointments(id) ON DELETE CASCADE,
  assigned_agent_id uuid REFERENCES public.user_profiles(id),
  assigned_agent_name text,
  assigned_by uuid REFERENCES public.user_profiles(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.mis_no_show_followups ENABLE ROW LEVEL SECURITY;
CREATE POLICY staff_read_mis_no_show_followups ON public.mis_no_show_followups
  FOR SELECT TO authenticated USING ((SELECT public.is_active_staff()));
REVOKE ALL ON public.mis_no_show_followups FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.mis_no_show_followups TO authenticated;

CREATE FUNCTION public.get_mis_no_show_agents()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
DECLARE agents jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.user_profiles WHERE id=auth.uid() AND is_active
      AND role IN ('admin','call_center_agent')
  ) THEN RAISE EXCEPTION 'Active staff access required' USING ERRCODE='42501'; END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'name',coalesce(nullif(full_name,''),email))
                    ORDER BY full_name,id),'[]'::jsonb)
  INTO agents FROM public.user_profiles
  WHERE is_active AND role='call_center_agent';
  RETURN agents;
END;
$$;
REVOKE ALL ON FUNCTION public.get_mis_no_show_agents() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_mis_no_show_agents() TO authenticated;

CREATE FUNCTION public.assign_mis_no_show_followup(p_appointment_id bigint, p_agent_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
DECLARE agent_name text;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.user_profiles WHERE id=auth.uid() AND is_active
      AND role IN ('admin','call_center_agent')
  ) THEN RAISE EXCEPTION 'Active staff access required' USING ERRCODE='42501'; END IF;
  IF NOT public.is_mis_no_show_appointment(p_appointment_id) THEN
    RAISE EXCEPTION 'Appointment is not on the current no-show list' USING ERRCODE='22023';
  END IF;
  IF p_agent_id IS NOT NULL THEN
    SELECT coalesce(nullif(full_name,''),email) INTO agent_name
    FROM public.user_profiles WHERE id=p_agent_id AND is_active AND role='call_center_agent';
    IF NOT FOUND THEN RAISE EXCEPTION 'Choose an active call center agent' USING ERRCODE='22023'; END IF;
  END IF;
  INSERT INTO public.mis_no_show_followups(appointment_id,assigned_agent_id,assigned_agent_name,assigned_by)
  VALUES(p_appointment_id,p_agent_id,agent_name,auth.uid())
  ON CONFLICT(appointment_id) DO UPDATE SET assigned_agent_id=excluded.assigned_agent_id,
    assigned_agent_name=excluded.assigned_agent_name,assigned_by=excluded.assigned_by,updated_at=now();
END;
$$;
REVOKE ALL ON FUNCTION public.assign_mis_no_show_followup(bigint,uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assign_mis_no_show_followup(bigint,uuid) TO authenticated;

-- One row per lead in the intake-date cohort. Appointment states are derived;
-- staff completion without MIS proof is Pending MIS, never Completed.
CREATE FUNCTION public.get_lead_visit_funnel(
  p_start_date date, p_end_date date, p_offset integer DEFAULT 0,
  p_limit integer DEFAULT 50, p_no_show_offset integer DEFAULT 0)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE result jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.user_profiles WHERE id=auth.uid() AND is_active
      AND role IN ('admin','call_center_agent')
  ) THEN RAISE EXCEPTION 'Active staff access required' USING ERRCODE='42501'; END IF;
  IF p_start_date IS NULL OR p_end_date IS NULL OR p_end_date<p_start_date OR p_end_date-p_start_date>365
    OR p_offset IS NULL OR p_offset<0 OR p_no_show_offset IS NULL OR p_no_show_offset<0
    OR p_limit IS NULL OR p_limit<1 OR p_limit>100
  THEN RAISE EXCEPTION 'Choose valid dates and a page size of 1 to 100' USING ERRCODE='22023'; END IF;

  WITH cohort AS MATERIALIZED (
    SELECT id,patient_id,lead_name,phone,created_at,no_appointment_reasons
    FROM public.crm_leads
    WHERE created_at >= p_start_date::timestamp AT TIME ZONE 'Asia/Dhaka'
      AND created_at < (p_end_date+1)::timestamp AT TIME ZONE 'Asia/Dhaka'
  ), outcomes AS MATERIALIZED (
    SELECT l.id lead_id,l.patient_id,l.lead_name,l.phone,l.created_at,
      l.no_appointment_reasons,a.id appointment_id,a.appointment_date,
      a.appointment_time,a.doctor_service,a.appointment_status raw_status,
      a.visit_outcome_reason,coalesce(a.mis_proven,false) mis_proven,
      CASE WHEN a.id IS NULL THEN 'No appointment'
        WHEN a.mis_proven THEN 'Completed'
        WHEN a.mis_no_show THEN 'No-show'
        WHEN a.appointment_status='Rescheduled' THEN 'Rescheduled'
        WHEN a.appointment_status='Cancelled' THEN 'Cancelled'
        WHEN a.appointment_status='Completed' THEN 'Pending MIS'
        ELSE 'Booked' END visit_state
    FROM cohort l
    LEFT JOIN LATERAL (
      SELECT x.id,x.appointment_date,x.appointment_time,x.doctor_service,
        x.appointment_status,x.visit_outcome_reason,x.mis_proven,x.mis_no_show
      FROM (SELECT ca.*,public.has_mis_visit_proof(ca.id) mis_proven,
                   public.is_mis_no_show_appointment(ca.id) mis_no_show
            FROM public.crm_appointments ca WHERE ca.lead_id=l.id) x
      ORDER BY x.mis_proven DESC,x.mis_no_show DESC,x.appointment_date DESC NULLS LAST,x.id DESC
      LIMIT 1
    ) a ON true
  ), summary AS (
    SELECT count(*)::integer total_leads,
      count(*) FILTER (WHERE appointment_id IS NOT NULL)::integer booked_leads,
      count(*) FILTER (WHERE visit_state='Completed')::integer completed_leads,
      count(*) FILTER (WHERE visit_state='No appointment')::integer unbooked_leads,
      count(*) FILTER (WHERE visit_state='No-show')::integer no_show_leads,
      count(*) FILTER (WHERE visit_state='Cancelled')::integer cancelled_leads,
      count(*) FILTER (WHERE visit_state='Rescheduled')::integer rescheduled_leads,
      count(*) FILTER (WHERE visit_state='Pending MIS')::integer pending_mis_leads,
      count(*) FILTER (WHERE visit_state='Booked')::integer booked_awaiting_visit_leads
    FROM outcomes
  ), reasons AS (
    SELECT o.visit_state,
      coalesce(nullif(r.reason,''),'unrecorded') reason_code,count(*)::integer lead_count
    FROM outcomes o
    CROSS JOIN LATERAL unnest(
      CASE WHEN o.visit_state='No appointment' THEN
          CASE WHEN cardinality(o.no_appointment_reasons)>0 THEN o.no_appointment_reasons ELSE ARRAY['unrecorded']::text[] END
        ELSE ARRAY[coalesce(o.visit_outcome_reason,'unrecorded')]::text[] END
    ) r(reason)
    WHERE o.visit_state IN ('No appointment','No-show','Cancelled','Rescheduled')
    GROUP BY o.visit_state,coalesce(nullif(r.reason,''),'unrecorded')
  ), missed_candidates AS MATERIALIZED (
    SELECT a.id appointment_id,a.lead_id,a.patient_id,a.appointment_date,a.appointment_time,
      a.doctor_service,a.appointment_status raw_status,a.visit_outcome_reason,
      coalesce(p.full_name,l.lead_name,'Name not recorded') patient_name,
      coalesce(nullif(p.phone_e164,''),nullif(p.phone,''),l.phone) phone,
      f.assigned_agent_id,f.assigned_agent_name,
      public.mis_no_show_priority_score(a.id) priority_score,
      ((now() AT TIME ZONE 'Asia/Dhaka')::date-a.appointment_date) days_since,
      (lower(coalesce(a.confirmation_status,''))='confirmed' OR
        EXISTS(SELECT 1 FROM public.appointment_confirmation_calls c
               WHERE c.appointment_id=a.id AND c.outcome='confirmed')) previsit_confirmed,
      EXISTS(SELECT 1 FROM public.appointment_confirmation_calls c
             WHERE c.appointment_id=a.id AND c.outcome='wants_reschedule') asked_to_reschedule,
      CASE WHEN a.appointment_status='No-show' THEN 'Staff recorded No-show'
           ELSE 'Published MIS covered the date; no verified visit' END classification_basis,
      row_number() OVER (PARTITION BY coalesce('patient:'||a.patient_id,'lead:'||a.lead_id,'appointment:'||a.id),
        a.appointment_date,coalesce(public.resolve_booking_doctor(a.doctor_service),a.doctor_service,'')
        ORDER BY a.id DESC) duplicate_rank
    FROM public.crm_appointments a
    LEFT JOIN public.crm_leads l ON l.id=a.lead_id
    LEFT JOIN public.patients p ON p.id=a.patient_id
    LEFT JOIN public.mis_no_show_followups f ON f.appointment_id=a.id
    WHERE a.appointment_date BETWEEN p_start_date AND p_end_date
      AND public.is_mis_no_show_appointment(a.id)
  ), missed AS MATERIALIZED (
    SELECT * FROM missed_candidates WHERE duplicate_rank=1
  ), missed_page AS (
    SELECT * FROM missed ORDER BY priority_score DESC,appointment_date DESC,appointment_id DESC
    LIMIT p_limit OFFSET p_no_show_offset
  ), page AS (
    SELECT * FROM outcomes ORDER BY created_at DESC,lead_id DESC LIMIT p_limit OFFSET p_offset
  )
  SELECT jsonb_build_object(
    'version',1,'read_at',now(),'start_date',p_start_date,'end_date',p_end_date,
    'mis_covered_through',public.latest_published_mis_date(),
    'summary',(SELECT to_jsonb(s) FROM summary s),
    'no_show_appointment_count',(SELECT count(*)::integer FROM missed),
    'no_show_rows',coalesce((SELECT jsonb_agg(to_jsonb(m) ORDER BY m.priority_score DESC,m.appointment_date DESC,m.appointment_id DESC) FROM missed_page m),'[]'::jsonb),
    'reasons',coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.visit_state,r.lead_count DESC,r.reason_code) FROM reasons r),'[]'::jsonb),
    'rows',coalesce((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.created_at DESC,p.lead_id DESC) FROM page p),'[]'::jsonb)
  ) INTO result;
  RETURN result;
END;
$$;
REVOKE ALL ON FUNCTION public.get_lead_visit_funnel(date,date,integer,integer,integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_lead_visit_funnel(date,date,integer,integer,integer) TO authenticated;

-- Add the same MIS proof and recorded reason to the call center day sheet.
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
          WHERE ((acc.appointment_id = ca.id) AND (acc.call_type = 'night_before'::text))
          ORDER BY acc.called_at DESC
         LIMIT 1) nb ON (true))
     LEFT JOIN LATERAL ( SELECT acc.outcome,
            acc.agent_name,
            acc.called_at
           FROM appointment_confirmation_calls acc
          WHERE ((acc.appointment_id = ca.id) AND (acc.call_type = 'morning_of'::text))
          ORDER BY acc.called_at DESC
         LIMIT 1) mo ON (true))
     LEFT JOIN LATERAL (
 SELECT CASE WHEN ca.appointment_date >= (now() AT TIME ZONE 'Asia/Dhaka')::date
 AND public.resolve_booking_doctor(ca.doctor_service) IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM public.doctor_booking_slots(ca.doctor_service,ca.appointment_date) slot WHERE slot=ca.appointment_time)
 THEN 'Outside current doctor availability — review or reschedule'::text ELSE NULL::text END AS conflict_reason
 ) dav ON (true));

-- Management report uses the same MIS proof and standardized visit states.
CREATE OR REPLACE FUNCTION public.get_doctor_patient_report_v2(p_start_date date, p_end_date date)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER
SET search_path = public, pg_temp AS $$
DECLARE result jsonb;
BEGIN
  IF auth.uid() IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.user_profiles WHERE id=auth.uid() AND role='admin' AND is_active
  ) THEN RAISE EXCEPTION 'Active administrator access required' USING ERRCODE='42501'; END IF;
  IF p_start_date IS NULL OR p_end_date IS NULL OR p_end_date < p_start_date OR p_end_date-p_start_date > 365
  THEN RAISE EXCEPTION 'Choose a valid period of at most 366 days'; END IF;

  WITH report_crm_appointments AS MATERIALIZED (
    SELECT id,patient_id,lead_id,doctor_service,doctor_id,appointment_date,appointment_time,appointment_type,
      appointment_status,confirmation_status,created_by,created_at,previous_appointment_id,rescheduled_to_appointment_id,visit_verified,matched_invoice_id
    FROM public.crm_appointments
  ), report_crm_leads AS MATERIALIZED (
    SELECT id,patient_id,preferred_doctor,lead_name,phone,lead_status,created_at,agent_name FROM public.crm_leads
  ), report_patients AS MATERIALIZED (
    SELECT id,full_name,phone_e164,phone,hospital_patient_id,hn,area FROM public.patients
  ), mis_invoices AS MATERIALIZED (
    SELECT id,invoice_no,patient_id,invoice_date,consultant_name_raw,source_system,invoice_status,
      reconciliation_status,needs_review,net_bill,total_refund,invoice_type
    FROM public.invoices WHERE source_system='mis_report'
  ), mis_coverage AS (
    SELECT min(invoice_date) first_invoice_date,max(invoice_date) latest_invoice_date,count(*) invoice_count
    FROM mis_invoices
  ), clinical_line_evidence AS MATERIALIZED (
    SELECT DISTINCT li.invoice_id FROM public.invoice_line_items li
    WHERE coalesce(li.needs_review,false)=false
      AND (lower(btrim(coalesce(li.category_name,''))) IN
        ('daycare consultation','opd services','therapeutics','ipd consultation','ot/surgery','ot room charges')
        OR li.item_type='procedure'
        OR li.particulars ~* '(consultation|dressing charge|hbot|vacuarc|wound screening|outpatient procedure|therapy session)')
  ), clinical_invoices AS MATERIALIZED (
    SELECT li.invoice_id FROM clinical_line_evidence li JOIN mis_invoices i ON i.id=li.invoice_id
    WHERE i.invoice_date BETWEEN p_start_date AND p_end_date
  ), appointments AS MATERIALIZED (
    SELECT 'appointment:'||a.id record_id, 'appointment' kind, a.id appointment_id,
      coalesce(a.patient_id,l.patient_id) patient_id, a.lead_id,
      coalesce(nullif(a.doctor_service,''),d.name) raw_doctor,
      a.appointment_date report_date, 'Appointment date' date_basis,
      a.appointment_time, a.created_at recorded_at,
      coalesce(p.full_name,l.lead_name,'Name not recorded') patient_name,
      coalesce(nullif(p.phone_e164,''),nullif(p.phone,''),l.phone) phone,
      p.hospital_patient_id, p.hn, p.area,
      a.appointment_type service_type, a.appointment_status raw_status,
      CASE
        WHEN lower(a.appointment_status) IN ('completed','no-show','rescheduled','cancelled') THEN a.appointment_status
        WHEN lower(a.appointment_status)='confirmed' OR
          (lower(a.appointment_status) IN ('booked','scheduled','pending') AND lower(a.confirmation_status)='confirmed') THEN 'Confirmed'
        WHEN lower(a.appointment_status) IN ('booked','scheduled','pending') THEN 'Booked'
        ELSE 'Other' END status,
      CASE WHEN lower(a.confirmation_status)='confirmed' OR lower(a.appointment_status)='confirmed'
        THEN 'Response recorded' ELSE 'Not recorded' END pre_visit_response,
      (a.patient_id IS NOT NULL AND l.patient_id IS NOT NULL AND a.patient_id<>l.patient_id) identity_conflict,
      coalesce(a.visit_verified,false) legacy_verified_flag,a.matched_invoice_id legacy_invoice_id,a.created_by agent,
      a.previous_appointment_id, a.rescheduled_to_appointment_id,
      replacement.appointment_date replacement_date, replacement.appointment_time replacement_time,
      'CRM appointment' evidence
    FROM report_crm_appointments a
    LEFT JOIN report_crm_leads l ON l.id=a.lead_id
    LEFT JOIN report_patients p ON p.id=coalesce(a.patient_id,l.patient_id)
    LEFT JOIN public.doctors d ON d.id=a.doctor_id
    LEFT JOIN report_crm_appointments replacement ON replacement.id=a.rescheduled_to_appointment_id
    WHERE a.appointment_date BETWEEN p_start_date AND p_end_date
  ), declined AS (
    SELECT 'call:'||c.id record_id, coalesce(c.patient_id,l.patient_id) patient_id,c.lead_id,
      coalesce(nullif(a.doctor_service,''),nullif(l.preferred_doctor,'')) raw_doctor,
      coalesce(c.call_started_at,c.created_at) recorded_at,
      CASE WHEN c.call_started_at IS NULL THEN 'Call record created (call time missing)' ELSE 'Call date' END date_basis,
      coalesce(p.full_name,l.lead_name,'Name not recorded') patient_name,
      coalesce(nullif(p.phone_e164,''),nullif(p.phone,''),l.phone,c.phone_normalized) phone,
      p.hospital_patient_id,p.hn,p.area,c.agent_name agent,'Intake call outcome' evidence
    FROM public.crm_call_interactions c
    LEFT JOIN report_crm_leads l ON l.id=c.lead_id
    LEFT JOIN report_crm_appointments a ON a.id=c.appointment_id
    LEFT JOIN report_patients p ON p.id=coalesce(c.patient_id,l.patient_id)
    WHERE replace(lower(c.call_outcome),' ','_')='not_interested'
    UNION ALL
    SELECT 'outbound:'||c.id,coalesce(q.patient_id,a.patient_id,l.patient_id),l.id,
      coalesce(nullif(q.doctor_service,''),nullif(a.doctor_service,''),nullif(l.preferred_doctor,'')),
      coalesce(c.called_at,c.created_at),
      CASE WHEN c.called_at IS NULL THEN 'Call record created (call time missing)' ELSE 'Call date' END,
      coalesce(p.full_name,q.patient_name,l.lead_name,'Name not recorded'),
      coalesce(nullif(p.phone_e164,''),nullif(p.phone,''),q.phone,l.phone),
      p.hospital_patient_id,p.hn,p.area,c.assigned_agent,'Outbound call outcome'
    FROM public.outgoing_call_attempts c
    JOIN public.outgoing_call_queue q ON q.id=c.queue_id
    LEFT JOIN report_crm_appointments a ON a.id=CASE WHEN q.source_table IN ('validated_appointments','crm_appointments') AND q.source_id ~ '^[0-9]{1,18}$' THEN q.source_id::bigint END
    LEFT JOIN report_crm_leads l ON l.id=coalesce(q.lead_id,a.lead_id,CASE WHEN q.source_table='crm_leads' AND q.source_id ~ '^[0-9]{1,18}$' THEN q.source_id::bigint END)
    LEFT JOIN report_patients p ON p.id=coalesce(q.patient_id,a.patient_id,l.patient_id)
    WHERE replace(lower(coalesce(nullif(c.outcome_code,''),c.outcome)),' ','_')='not_interested'
    UNION ALL
    -- Legacy lead-only outcomes have no reliable outcome timestamp. Keep the date basis visible.
    SELECT 'lead:'||l.id,l.patient_id,l.id,nullif(l.preferred_doctor,''),l.created_at,
      'Lead created (outcome date unavailable)',coalesce(p.full_name,l.lead_name,'Name not recorded'),
      coalesce(nullif(p.phone_e164,''),nullif(p.phone,''),l.phone),p.hospital_patient_id,p.hn,p.area,
      l.agent_name,'Lead status only'
    FROM report_crm_leads l LEFT JOIN report_patients p ON p.id=l.patient_id
    WHERE replace(lower(l.lead_status),' ','_')='not_interested'
      AND NOT EXISTS (SELECT 1 FROM public.crm_call_interactions c WHERE c.lead_id=l.id AND replace(lower(c.call_outcome),' ','_')='not_interested')
      AND NOT EXISTS (SELECT 1 FROM public.outgoing_call_attempts c JOIN public.outgoing_call_queue q ON q.id=c.queue_id
        WHERE (q.lead_id=l.id OR (q.source_table='crm_leads' AND q.source_id=l.id::text))
        AND replace(lower(coalesce(nullif(c.outcome_code,''),c.outcome)),' ','_')='not_interested')
  ), declined_in_range AS MATERIALIZED (
    SELECT * FROM declined WHERE recorded_at >= p_start_date::timestamp AT TIME ZONE 'Asia/Dhaka'
      AND recorded_at < (p_end_date+1)::timestamp AT TIME ZONE 'Asia/Dhaka'
  ), resolved_names AS MATERIALIZED (
    SELECT raw_doctor,public.resolve_booking_doctor(raw_doctor) resolved_doctor
    FROM (SELECT raw_doctor FROM appointments UNION SELECT raw_doctor FROM declined_in_range
      UNION SELECT consultant_name_raw FROM mis_invoices WHERE invoice_date BETWEEN p_start_date AND p_end_date) names
  ), doctor_names AS MATERIALIZED (
    SELECT raw_doctor,coalesce(resolved_doctor,nullif(btrim(raw_doctor),''),'Doctor not recorded') doctor,
      CASE WHEN resolved_doctor NOT IN ('Screening Only','Dressing Change') THEN resolved_doctor END canonical_doctor
    FROM resolved_names
  ), eligible_invoices AS MATERIALIZED (
    SELECT i.*,n.canonical_doctor FROM mis_invoices i
    JOIN clinical_invoices c ON c.invoice_id=i.id
    JOIN doctor_names n ON n.raw_doctor IS NOT DISTINCT FROM i.consultant_name_raw
    WHERE i.invoice_date BETWEEN p_start_date AND p_end_date
      AND i.invoice_date <= (now() AT TIME ZONE 'Asia/Dhaka')::date
      AND i.invoice_status='final' AND i.reconciliation_status='matched' AND i.needs_review IS FALSE
      AND i.net_bill>0 AND coalesce(i.total_refund,0)<i.net_bill
      AND i.invoice_type NOT IN ('refund','pharmacy','pathology') AND n.canonical_doctor IS NOT NULL
  ), invoice_evidence AS MATERIALIZED (
    SELECT patient_id,invoice_date,canonical_doctor,count(*) invoice_count,
      jsonb_agg(jsonb_build_object('id',id,'number',invoice_no,'date',invoice_date,'doctor',canonical_doctor) ORDER BY id) invoices
    FROM eligible_invoices GROUP BY patient_id,invoice_date,canonical_doctor
  ), named_appointments AS MATERIALIZED (
    SELECT a.*,n.doctor,n.canonical_doctor FROM appointments a
    JOIN doctor_names n ON n.raw_doctor IS NOT DISTINCT FROM a.raw_doctor
  ), booking_counts AS (
    SELECT patient_id,report_date,canonical_doctor,count(*) booking_count FROM named_appointments
    WHERE lower(coalesce(raw_status,'')) NOT IN ('cancelled','rescheduled')
    GROUP BY patient_id,report_date,canonical_doctor
  ), visit_matches AS MATERIALIZED (
    SELECT a.*,coalesce(e.invoice_count,0) candidate_invoice_count,e.invoices,
      coalesce(b.booking_count,0) booking_count,
      public.has_mis_visit_proof(a.appointment_id) mis_visit_confirmed,
      CASE WHEN a.identity_conflict THEN 'Patient and lead identity conflict — review required'
        WHEN e.invoice_count>0 AND b.booking_count>1 THEN 'Multiple bookings match the same patient, doctor and day — review required'
        WHEN e.invoice_count>0 AND lower(coalesce(a.raw_status,''))<>'completed' THEN 'MIS evidence conflicts with the recorded appointment outcome — review required'
        WHEN public.has_mis_visit_proof(a.appointment_id) THEN 'Completed visit verified by matching clinical MIS invoice'
        WHEN e.invoice_count>0 THEN 'Clinical MIS invoice candidate exists but this appointment is not verified'
        WHEN a.patient_id IS NULL THEN 'No linked patient ID — MIS visit cannot be verified'
        WHEN a.canonical_doctor IS NULL THEN 'No specific matched doctor — MIS visit cannot be verified'
        WHEN (SELECT latest_invoice_date FROM mis_coverage) IS NULL THEN 'No MIS invoices available'
        WHEN a.report_date>(SELECT latest_invoice_date FROM mis_coverage) THEN 'Awaiting MIS verification — visit is after the latest available invoice date'
        ELSE 'No qualifying clinical MIS invoice for this patient, doctor and visit date' END verification_reason
    FROM named_appointments a
    LEFT JOIN invoice_evidence e ON e.patient_id=a.patient_id AND e.invoice_date=a.report_date AND e.canonical_doctor=a.canonical_doctor
    LEFT JOIN booking_counts b ON b.patient_id=a.patient_id AND b.report_date=a.report_date AND b.canonical_doctor=a.canonical_doctor
  ), verified_appointments AS (
    SELECT a.*,CASE WHEN mis_visit_confirmed THEN 'Completed'
      WHEN lower(raw_status)='rescheduled' THEN 'Rescheduled'
      WHEN public.is_mis_no_show_appointment(a.appointment_id) THEN 'No-show'
      WHEN lower(raw_status)='completed' THEN 'Pending MIS'
      WHEN lower(raw_status) IN ('booked','scheduled','pending','confirmed') THEN 'Booked'
      WHEN lower(raw_status)='cancelled' THEN 'Cancelled'
      ELSE 'Other' END visit_status
    FROM visit_matches a
  ), declined_period AS (
    SELECT d.*,n.doctor,
      coalesce('patient:'||patient_id,'lead:'||lead_id,record_id) identity_key,
      (recorded_at AT TIME ZONE 'Asia/Dhaka')::date report_date
    FROM declined_in_range d JOIN doctor_names n ON n.raw_doctor IS NOT DISTINCT FROM d.raw_doctor
  ), declined_people AS (
    SELECT DISTINCT ON (doctor,identity_key) * FROM declined_period
    ORDER BY doctor,identity_key,recorded_at DESC,record_id
  ), records AS (
    SELECT (to_jsonb(a)-'invoices'-'status'-'visit_status')||jsonb_build_object(
      'status',visit_status,'mis_invoices',CASE WHEN mis_visit_confirmed THEN invoices ELSE '[]'::jsonb END,
      'identity_key',coalesce('patient:'||patient_id,'lead:'||lead_id,record_id)) row
    FROM verified_appointments a
    UNION ALL
    SELECT to_jsonb(d)||jsonb_build_object('kind','not_interested','status','Not interested') FROM declined_people d
  )
  SELECT jsonb_build_object('version',2,'mis_coverage',(SELECT to_jsonb(c) FROM mis_coverage c),'read_at',now(),'start_date',p_start_date,'end_date',p_end_date,
    'records',coalesce(jsonb_agg(row ORDER BY row->>'report_date' DESC,row->>'record_id'),'[]'::jsonb)) INTO result FROM records;
  RETURN result;
END;
$$;
REVOKE ALL ON FUNCTION public.get_doctor_patient_report_v2(date,date) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.get_doctor_patient_report_v2(date,date) TO authenticated;
