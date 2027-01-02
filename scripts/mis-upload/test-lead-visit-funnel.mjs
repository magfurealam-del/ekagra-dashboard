import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'

const db = new PGlite()
try {
  await db.exec(`
    CREATE SCHEMA auth;
    CREATE SCHEMA mis_internal;
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '00000000-0000-4000-8000-000000000001'::uuid $$;
    CREATE FUNCTION public.resolve_booking_doctor(name text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT lower(name) $$;
    CREATE FUNCTION public.is_active_staff() RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
    CREATE TABLE mis_internal.mis_reconciliation_batches(phase text, data_through date);
    CREATE TABLE public.user_profiles(id uuid PRIMARY KEY, full_name text, email text, role text, is_active boolean);
    CREATE TABLE public.crm_leads(id bigint PRIMARY KEY, patient_id integer, lead_name text, phone text, created_at timestamptz, no_appointment_reasons text[]);
    CREATE TABLE public.patients(id integer PRIMARY KEY, full_name text, phone_e164 text, phone text);
    CREATE TABLE public.crm_appointments(id bigint PRIMARY KEY, patient_id integer, lead_id bigint, appointment_date date,
      appointment_time text, doctor_service text, appointment_status text, visit_verified boolean, matched_invoice_id bigint,
      confirmation_status text, updated_by text, updated_at timestamptz);
    CREATE TABLE public.appointment_confirmation_calls(appointment_id bigint, outcome text);
    CREATE TABLE public.invoices(id bigint PRIMARY KEY, source_system text, patient_id integer, invoice_date date,
      invoice_status text, reconciliation_status text, needs_review boolean, net_bill numeric, total_refund numeric,
      invoice_type text, consultant_name_raw text);
    CREATE TABLE public.invoice_line_items(id bigint PRIMARY KEY, invoice_id bigint, needs_review boolean,
      category_name text, item_type text, particulars text);
    CREATE TABLE public.appointment_events(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, appointment_id bigint,
      patient_id integer, event_type text, old_value text, new_value text, agent_name text, notes text);
  `)
  const migration = await readFile(new URL('../../supabase/migrations/20261231140000_standardized_lead_visit_outcomes.sql', import.meta.url), 'utf8')
  await db.exec(migration.slice(0, migration.indexOf('-- Add the same MIS proof')))

  await db.exec(`
    INSERT INTO public.user_profiles VALUES('00000000-0000-4000-8000-000000000001','Synthetic agent','agent@example.test','call_center_agent',true);
    INSERT INTO mis_internal.mis_reconciliation_batches VALUES('published','2026-06-30');
    INSERT INTO public.patients VALUES(103,'Synthetic MIS patient',NULL,'01003');
    INSERT INTO public.crm_leads VALUES
      (1,101,'Unbooked','01001','2026-06-01 09:00+06',ARRAY['money']),
      (2,102,'Reported completion','01002','2026-06-02 09:00+06',NULL),
      (3,103,'MIS visit','01003','2026-06-03 09:00+06',NULL),
      (4,104,'No show','01004','2026-06-04 09:00+06',NULL),
      (5,105,'Unverified booking','01005','2026-06-05 09:00+06',NULL);
    INSERT INTO public.crm_appointments(id,patient_id,lead_id,appointment_date,doctor_service,appointment_status,visit_verified,matched_invoice_id) VALUES
      (2,102,2,'2026-07-01','Doctor A','Completed',false,NULL),
      (3,103,3,'2026-06-06','Doctor A','Completed',true,3),
      (4,104,4,'2026-06-07','Doctor A','No-show',false,NULL),
      (5,105,5,'2026-06-08','Doctor A','Booked',false,NULL),
      (7,103,NULL,'2026-06-06','Doctor A','Cancelled',false,NULL);
    UPDATE public.crm_appointments SET confirmation_status='Confirmed' WHERE id=5;
    INSERT INTO public.invoices VALUES(3,'mis_report',103,'2026-06-06','final','matched',false,100,0,'consultation','Doctor A');
    INSERT INTO public.invoice_line_items VALUES(3,3,false,'opd services','procedure','Consultation');
  `)
  const result = (await db.query("SELECT public.get_lead_visit_funnel('2026-06-01','2026-06-30',0,50) AS report")).rows[0].report
  assert.deepEqual(result.summary, {
    total_leads: 5, booked_leads: 4, completed_leads: 1, unbooked_leads: 1,
    no_show_leads: 2, cancelled_leads: 0, rescheduled_leads: 0,
    pending_mis_leads: 1, booked_awaiting_visit_leads: 0,
  })
  assert.equal(result.rows.find(row => row.lead_id === 2).visit_state, 'Pending MIS')
  assert.equal(result.rows.find(row => row.lead_id === 3).visit_state, 'Completed')
  assert.equal(result.rows.find(row => row.lead_id === 4).visit_state, 'No-show')
  assert.equal(result.rows.find(row => row.lead_id === 5).visit_state, 'No-show')
  assert.equal(result.no_show_appointment_count, 2)
  assert.equal(result.no_show_rows[0].appointment_id, 5)
  assert.equal(result.no_show_rows[0].priority_score, 30)
  assert.equal(result.reasons.find(row => row.visit_state === 'No appointment').reason_code, 'money')

  await db.query("SELECT public.set_appointment_visit_outcome_reason(5,'travel')")
  const withReason = (await db.query("SELECT public.get_lead_visit_funnel('2026-06-01','2026-06-30',0,50) AS report")).rows[0].report
  assert.equal(withReason.rows.find(row => row.lead_id === 5).visit_outcome_reason, 'travel')
  assert.equal(withReason.reasons.find(row => row.visit_state === 'No-show').reason_code, 'travel')
  assert.equal((await db.query("SELECT count(*)::integer AS n FROM public.appointment_events WHERE event_type='visit_outcome_reason_changed'")).rows[0].n, 1)
  await assert.rejects(db.query("SELECT public.set_appointment_visit_outcome_reason(3,'travel')"))

  await db.query("SELECT public.assign_mis_no_show_followup(5,'00000000-0000-4000-8000-000000000001')")
  assert.equal((await db.query('SELECT assigned_agent_name FROM public.mis_no_show_followups WHERE appointment_id=5')).rows[0].assigned_agent_name, 'Synthetic agent')
  await db.exec("UPDATE public.crm_appointments SET appointment_status='Rescheduled' WHERE id=5")
  assert.equal((await db.query('SELECT visit_outcome_reason FROM public.crm_appointments WHERE id=5')).rows[0].visit_outcome_reason, null)
  assert.equal((await db.query('SELECT public.is_mis_no_show_appointment(5) AS missed')).rows[0].missed, false)
  console.log('Lead to visit funnel: MIS proof, pending completion, no-show reasons, and correction checks passed')
} finally {
  await db.close()
}
