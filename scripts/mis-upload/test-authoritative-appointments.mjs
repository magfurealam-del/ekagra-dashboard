import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'

const db = new PGlite()
try {
  await db.exec(`
    CREATE SCHEMA mis_internal;
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE TABLE public.invoices (
      id bigint PRIMARY KEY, patient_id integer, invoice_date date,
      invoice_status text, net_bill numeric, consultant_name_raw text,
      reconciliation_status text, invoice_no text, admission_id bigint
    );
    CREATE TABLE public.invoice_line_items (
      id bigint PRIMARY KEY, invoice_id bigint, category_name text,
      item_type text, particulars text
    );
    CREATE TABLE public.crm_appointments (
      id bigint PRIMARY KEY, patient_id integer, appointment_date date,
      doctor_service text, appointment_status text, visit_verified boolean DEFAULT false,
      matched_invoice_id bigint, lead_id bigint, admission_id bigint,
      visit_verified_by text, visit_verified_at timestamptz, visit_match_confidence numeric,
      original_status_before_invoice text, updated_by text, updated_at timestamptz
    );
    CREATE TABLE public.crm_leads (
      id bigint PRIMARY KEY, patient_id integer, lead_status text,
      conversion_verified boolean DEFAULT false, conversion_verified_at timestamptz,
      first_invoice_id bigint, first_visit_date date, updated_by text,
      updated_at timestamptz, created_at timestamptz
    );
    CREATE TABLE public.appointment_events (
      appointment_id bigint, patient_id integer, event_type text,
      old_value text, new_value text, agent_name text, notes text
    );
    CREATE TABLE mis_internal.downstream_repair_exceptions (
      invoice_id bigint, appointment_id bigint, issue_type text,
      details jsonb, review_status text DEFAULT 'open', resolved_at timestamptz,
      resolution_note text,
      UNIQUE(invoice_id, appointment_id, issue_type)
    );
    CREATE FUNCTION mis_internal.doctor_match_key(value text)
    RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT lower(value) $$;
    CREATE FUNCTION mis_internal.screening_pilot_verification_result(value bigint)
    RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$;
  `)

  const migration = await readFile(new URL('../../supabase/migrations/20261231130000_mis_authoritative_appointment_attendance.sql', import.meta.url), 'utf8')
  await db.exec(migration.slice(0, migration.indexOf('-- Re-run appointment verification')))

  const one = async (sql) => (await db.query(sql)).rows[0]
  await db.exec(`
    INSERT INTO public.invoices VALUES
      (1, 101, '2026-06-01', 'paid', 100, 'Doctor A', 'matched', 'MIS-1', NULL),
      (2, 102, '2026-06-01', 'paid', 100, 'Doctor A', 'matched', 'MIS-2', NULL),
      (3, 103, '2026-06-01', 'paid', 100, 'Doctor A', 'matched', 'MIS-3', NULL);
    INSERT INTO public.invoice_line_items VALUES
      (1, 1, 'opd services', 'consultation', 'Consultation'),
      (2, 2, 'opd services', 'consultation', 'Consultation'),
      (3, 3, 'opd services', 'consultation', 'Consultation');
    INSERT INTO public.crm_appointments(id, patient_id, appointment_date, doctor_service, appointment_status) VALUES
      (1, 101, '2026-06-01', 'Doctor A', 'No-show'),
      (2, 102, '2026-06-01', 'Doctor A', 'Cancelled'),
      (3, 102, '2026-06-01', 'Doctor A', 'Booked'),
      (4, 103, '2026-06-01', 'Doctor A', 'Booked'),
      (5, 103, '2026-06-01', 'Doctor A', 'Booked');
    INSERT INTO mis_internal.downstream_repair_exceptions(invoice_id, appointment_id, issue_type)
    VALUES (1, 1, 'billing_conflicts_with_negative_appointment_status'),
           (2, 2, 'billing_conflicts_with_negative_appointment_status');
  `)

  assert.equal((await one('SELECT mis_internal.gateway_verify_appointment(1, 1) AS result')).result.result, 'verified')
  assert.deepEqual(await one('SELECT appointment_status, visit_verified, matched_invoice_id, original_status_before_invoice FROM public.crm_appointments WHERE id=1'), {
    appointment_status: 'Completed', visit_verified: true, matched_invoice_id: 1,
    original_status_before_invoice: 'No-show'
  })
  assert.equal((await one("SELECT review_status FROM mis_internal.downstream_repair_exceptions WHERE invoice_id=1")).review_status, 'resolved_by_strict_relink')

  assert.equal((await one('SELECT mis_internal.gateway_verify_appointment(2, 2) AS result')).result.result, 'separate_active_booking')
  assert.equal((await one('SELECT mis_internal.gateway_verify_appointment(3, 2) AS result')).result.result, 'verified')
  assert.deepEqual(await one('SELECT appointment_status, visit_verified FROM public.crm_appointments WHERE id=2'), {
    appointment_status: 'Cancelled', visit_verified: false
  })
  assert.equal((await one("SELECT review_status FROM mis_internal.downstream_repair_exceptions WHERE invoice_id=2")).review_status, 'resolved_by_strict_relink')

  assert.equal((await one('SELECT mis_internal.gateway_verify_appointment(4, 3) AS result')).result.result, 'ambiguous_booking')
  assert.equal((await one('SELECT count(*)::integer AS n FROM public.crm_appointments WHERE patient_id=103 AND visit_verified')).n, 0)
  assert.equal((await one("SELECT count(*)::integer AS n FROM mis_internal.downstream_repair_exceptions WHERE invoice_id=3 AND issue_type='duplicate_patient_day_doctor_booking'")).n, 1)

  console.log('MIS appointment authority: unique negative booking, duplicate booking, and ambiguous booking checks passed')
} finally {
  await db.close()
}
