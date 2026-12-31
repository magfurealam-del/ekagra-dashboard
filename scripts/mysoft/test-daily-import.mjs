import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'

const db = new PGlite()
try {
  await db.exec(`
    CREATE SCHEMA mis_internal;
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE TABLE mis_internal.mysoft_imports (
      id bigint PRIMARY KEY, report_type text, filename text, status text,
      source_date_from date, source_date_to date, expected_rows integer, completed_at timestamptz
    );
    CREATE TABLE mis_internal.mysoft_import_rows (
      import_id bigint, source_row_number integer, result text, reason text, appointment_id bigint,
      validation_error text
    );
    CREATE TABLE mis_internal.mysoft_appointment_sources (
      import_id bigint, crm_appointment_id bigint
    );
    CREATE TABLE mis_internal.mis_worker_control (singleton boolean, lease_id uuid);
    INSERT INTO mis_internal.mis_worker_control VALUES(true,NULL);
    CREATE FUNCTION mis_internal.mysoft_admin() RETURNS uuid LANGUAGE sql AS
      $$ SELECT '00000000-0000-4000-8000-000000000001'::uuid $$;
    CREATE FUNCTION mis_internal.mysoft_process_import(bigint,integer) RETURNS integer LANGUAGE sql AS
      $$ SELECT 25 $$;
  `)
  const sql = await readFile(new URL('../../supabase/migrations/20261231150000_mysoft_daily_appointment_reconciliation.sql', import.meta.url), 'utf8')
  await db.exec(sql)
  await db.exec(`
    INSERT INTO mis_internal.mysoft_imports VALUES(1,'appointment','synthetic.csv','queued','2026-12-31','2027-01-07',3,NULL);
    INSERT INTO mis_internal.mysoft_import_rows VALUES(1,3,'linked',NULL,10,NULL),(1,4,'review','unmatched_hn',NULL,NULL),(1,5,'pending',NULL,NULL,NULL);
    INSERT INTO mis_internal.mysoft_appointment_sources VALUES(1,NULL);
  `)
  const tick = (await db.query('SELECT mis_internal.mysoft_run_tick() AS processed')).rows[0]
  assert.equal(tick.processed, 25, 'a queued import runs immediately without an overnight window')
  const summary = (await db.query('SELECT public.mysoft_appointment_import_summary(1) AS summary')).rows[0].summary
  assert.equal(summary.expectedRows, 3)
  assert.equal(summary.processedRows, 2)
  assert.equal(summary.crmLinkedRows, 1)
  assert.equal(summary.reviewRows, 1)
  assert.deepEqual(summary.reviewReasons, [{ reason: 'unmatched_hn', count: 1 }])
  assert.equal(summary.sourceOnlyAppointments, 1)
  await db.exec("UPDATE mis_internal.mis_worker_control SET lease_id='00000000-0000-4000-8000-000000000002'")
  assert.equal((await db.query('SELECT mis_internal.mysoft_run_tick() AS processed')).rows[0].processed, 0,
    'MIS lease pauses Mysoft processing')
  console.log('Mysoft daily import: immediate bounded tick, MIS lease pause, and receipt counts passed')
} finally {
  await db.close()
}
