-- Outbound call sheet bookings keep the patient's original lead (and so its
-- source and ad), instead of an appointment with no lead. Magfur, Jan 2 2027:
-- "The original attribution and source should be maintained ... multiple
-- attributions are not made."
-- Original lead = the queue's own lead when the queue came from crm_leads,
-- else the person's first lead by patient or phone. No lead is ever created.

create or replace function public.outbound_original_lead_id(p_queue_id bigint)
returns bigint
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $$
  select coalesce(
    (select q.source_id::bigint from outgoing_call_queue q
      where q.id = p_queue_id and q.source_table = 'crm_leads' and q.source_id ~ '^[0-9]+$'),
    (select l.id from outgoing_call_queue q
       join crm_leads l on (q.patient_id is not null and l.patient_id = q.patient_id)
                        or (q.phone is not null and l.phone_normalized = normalize_bd_phone(q.phone))
      where q.id = p_queue_id
      order by l.created_at, l.id
      limit 1))
$$;
revoke all on function public.outbound_original_lead_id(bigint) from public, anon, authenticated;

CREATE OR REPLACE FUNCTION public.book_appointment_from_call(p_attempt_id bigint, p_appointment_date date, p_appointment_time text, p_doctor_service text, p_branch text, p_notes text DEFAULT NULL::text, p_agent_name text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_queue_id bigint;
  v_patient_id integer;
  v_followup_number smallint;
  v_appointment_id bigint;
  v_lead_id bigint;
  v_agent text := coalesce(public.current_agent_label(), p_agent_name, 'outgoing-call');
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_active_staff() THEN
    RAISE EXCEPTION 'active staff authentication required' USING ERRCODE = '42501';
  END IF;
  SELECT a.queue_id, a.followup_number, q.patient_id
  INTO v_queue_id, v_followup_number, v_patient_id
  FROM public.outgoing_call_attempts AS a
  JOIN public.outgoing_call_queue AS q ON q.id = a.queue_id
  WHERE a.id = p_attempt_id
    AND a.status = 'pending'
  FOR UPDATE OF a;

  IF v_queue_id IS NULL THEN
    RAISE EXCEPTION 'Call attempt not found or already actioned.';
  END IF;

  -- Keep the original lead: its source and ad stay the booking's attribution.
  BEGIN
    v_lead_id := public.outbound_original_lead_id(v_queue_id);
    IF v_patient_id IS NULL AND v_lead_id IS NOT NULL THEN
      SELECT l.patient_id INTO v_patient_id FROM public.crm_leads l WHERE l.id = v_lead_id;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    v_lead_id := NULL;  -- never block a booking over the link
  END;

  INSERT INTO public.crm_appointments
    (patient_id, lead_id, appointment_date, appointment_time, doctor_service, appointment_type,
     appointment_status, confirmation_status, notes, created_by, source_system)
  VALUES
    (v_patient_id, v_lead_id, p_appointment_date, p_appointment_time, p_doctor_service, p_branch,
     'Scheduled', 'Confirmed', p_notes, v_agent, 'outgoing_call_queue')
  RETURNING id INTO v_appointment_id;

  UPDATE public.outgoing_call_attempts
  SET status = 'called',
      outcome = 'Booked appointment',
      outcome_code = 'booked_appointment',
      notes = p_notes,
      called_at = now(),
      booked_appointment_id = v_appointment_id,
      assigned_agent = v_agent
  WHERE id = p_attempt_id;

  UPDATE public.outgoing_call_queue
  SET status = 'resolved',
      followups_done = GREATEST(followups_done, v_followup_number),
      updated_at = now()
  WHERE id = v_queue_id;

  RETURN jsonb_build_object(
    'queue_id', v_queue_id,
    'appointment_id', v_appointment_id,
    'lead_id', v_lead_id
  );
END;
$function$;

-- Earlier outbound bookings (165 on Jan 2) get the same link; only empty fields are filled.
update public.crm_appointments ap
set lead_id = x.lead_id,
    patient_id = coalesce(ap.patient_id, (select l.patient_id from public.crm_leads l where l.id = x.lead_id))
from (
  select a.booked_appointment_id as appointment_id, public.outbound_original_lead_id(a.queue_id) as lead_id
  from public.outgoing_call_attempts a
  where a.booked_appointment_id is not null
) x
where ap.id = x.appointment_id
  and ap.source_system = 'outgoing_call_queue'
  and ap.lead_id is null
  and x.lead_id is not null;
