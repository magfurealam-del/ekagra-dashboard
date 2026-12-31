import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'

const db = new PGlite()
try {
  await db.exec(`
    CREATE SCHEMA mis_internal;
    CREATE TABLE mis_internal.mysoft_imports (
      id bigint PRIMARY KEY, report_type text, filename text, status text, expected_rows integer,
      source_date_from date, source_date_to date, completed_at timestamptz
    );
    CREATE TABLE mis_internal.mysoft_import_rows (
      import_id bigint, source_row_number integer, normalized jsonb, validation_error text,
      result text, reason text, patient_id integer, appointment_id bigint, processed_at timestamptz,
      PRIMARY KEY(import_id,source_row_number)
    );
    CREATE TABLE mis_internal.mysoft_appointment_sources (
      external_appointment_id text PRIMARY KEY, patient_id integer NOT NULL,appointment_date date NOT NULL,
      doctor_id integer,doctor_description text,service_key text,start_time time,external_status text,
      crm_appointment_id bigint,import_id bigint,source_row_number integer
    );
    CREATE TABLE mis_internal.mysoft_mpo_directory (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,external_mpo_code text UNIQUE,
      display_name text,doctor_id integer,mpo_type text DEFAULT 'unclassified'
    );
    CREATE TABLE mis_internal.mysoft_referral_events (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,patient_id integer,mpo_id bigint,
      referring_doctor_id integer,appointment_id bigint,referral_type text,source_record_id text,
      referral_event_date date,date_basis text,source_system text DEFAULT 'mysoft',raw_mpo_value text,
      confidence numeric,verification_status text,import_id bigint,source_row_number integer,
      updated_at timestamptz DEFAULT now(),UNIQUE(source_system,referral_type,source_record_id)
    );
    CREATE TABLE mis_internal.mysoft_review(import_id bigint,source_row_number integer,reason text);
    CREATE TABLE mis_internal.marketing_reconciliation_state(singleton boolean,revision integer);
    CREATE TABLE mis_internal.mis_worker_control(singleton boolean,lease_id uuid);
    INSERT INTO mis_internal.marketing_reconciliation_state VALUES(true,0);
    INSERT INTO mis_internal.mis_worker_control VALUES(true,NULL);
    CREATE FUNCTION mis_internal.mysoft_admin() RETURNS uuid LANGUAGE sql AS
      $$ SELECT '00000000-0000-4000-8000-000000000001'::uuid $$;
    CREATE FUNCTION mis_internal.mysoft_apply_row(mis_internal.mysoft_import_rows,text) RETURNS jsonb LANGUAGE sql AS
      $$ SELECT jsonb_build_object('result','review','reason','schedule_change','patient_id',1) $$;
    CREATE FUNCTION mis_internal.mysoft_record_review(mis_internal.mysoft_import_rows,text,integer DEFAULT NULL,bigint DEFAULT NULL,smallint DEFAULT 0)
      RETURNS void LANGUAGE sql AS $$ SELECT $$;
    CREATE FUNCTION mis_internal.mysoft_doctor(text) RETURNS integer LANGUAGE sql AS $$ SELECT NULL::integer $$;
    CREATE FUNCTION mis_internal.mysoft_service_key(text) RETURNS text LANGUAGE sql AS $$ SELECT lower($1) $$;
    CREATE FUNCTION mis_internal.mysoft_start_time(text) RETURNS time LANGUAGE sql AS $$ SELECT $1::time $$;
    CREATE FUNCTION mis_internal.mysoft_mark_acquisition_dirty() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RETURN NEW; END $$;
    CREATE TRIGGER mysoft_mark_acquisition_dirty AFTER INSERT ON mis_internal.mysoft_referral_events
      FOR EACH ROW EXECUTE FUNCTION mis_internal.mysoft_mark_acquisition_dirty();
  `)
  await db.exec(`
    INSERT INTO mis_internal.mysoft_mpo_directory(external_mpo_code,display_name,mpo_type)
      VALUES('FB2002','Facebook','marketing'),('OTHER','Other source','marketing');
    INSERT INTO mis_internal.mysoft_imports VALUES
      (1,'appointment','older.csv','queued',1,'2026-12-01','2026-12-31',NULL),
      (2,'appointment','newer.csv','queued',1,'2026-12-01','2027-01-07',NULL);
    INSERT INTO mis_internal.mysoft_import_rows VALUES
      (1,3,'{"appointment_id":"A-1","appointment_date":"2026-12-20","external_status":"Scheduled","patient_name":"Synthetic","mpo_code":"FB2002","mpo_label":"Facebook","mpo":"FB2002","appointment_type":"Follow up","time_slot":"10:00"}',NULL,'pending',NULL,NULL,NULL,NULL),
      (2,3,'{"appointment_id":"A-1","appointment_date":"2026-12-22","external_status":"Cancelled","patient_name":"Synthetic","mpo_code":"OTHER","mpo_label":"Other source","mpo":"OTHER","appointment_type":"Follow up","time_slot":"11:00"}',NULL,'pending',NULL,NULL,NULL,NULL);
    INSERT INTO mis_internal.mysoft_appointment_sources VALUES
      ('A-1',1,'2026-12-20',NULL,NULL,'follow up','10:00','Scheduled',NULL,1,3);
    INSERT INTO mis_internal.mysoft_referral_events(patient_id,mpo_id,referral_type,source_record_id,
      referral_event_date,date_basis,raw_mpo_value,confidence,verification_status,import_id,source_row_number)
      SELECT 1,id,'appointment','A-1','2026-12-20','appointment_date','FB2002',1,'verified',1,3
      FROM mis_internal.mysoft_mpo_directory WHERE external_mpo_code='FB2002';
  `)
  const migration = await readFile(new URL('../../supabase/migrations/20261231160000_mysoft_latest_upload_wins.sql', import.meta.url), 'utf8')
  await db.exec(migration)
  assert.equal((await db.query('SELECT mis_internal.mysoft_run_tick() AS n')).rows[0].n, 1)
  const current = (await db.query("SELECT appointment_date,external_status,start_time,import_id FROM mis_internal.mysoft_appointment_sources WHERE external_appointment_id='A-1'")).rows[0]
  assert.equal(current.appointment_date.toISOString().slice(0, 10), '2026-12-22')
  assert.equal(current.external_status, 'Cancelled')
  assert.equal(current.start_time, '11:00:00')
  assert.equal(current.import_id, 2)
  const referral = (await db.query("SELECT d.external_mpo_code,e.import_id FROM mis_internal.mysoft_referral_events e JOIN mis_internal.mysoft_mpo_directory d ON d.id=e.mpo_id WHERE e.source_record_id='A-1'")).rows[0]
  assert.deepEqual(referral, { external_mpo_code: 'OTHER', import_id: 2 })
  assert.equal((await db.query('SELECT revision FROM mis_internal.marketing_reconciliation_state')).rows[0].revision, 1)
  assert.equal((await db.query('SELECT mis_internal.mysoft_run_tick() AS n')).rows[0].n, 1)
  const old = (await db.query('SELECT result,reason FROM mis_internal.mysoft_import_rows WHERE import_id=1')).rows[0]
  assert.deepEqual(old, { result: 'rejected', reason: 'superseded_by_newer_upload' })
  assert.equal((await db.query("SELECT import_id FROM mis_internal.mysoft_appointment_sources WHERE external_appointment_id='A-1'")).rows[0].import_id, 2)
  assert.equal((await db.query('SELECT public.mysoft_appointment_import_summary(1) AS summary')).rows[0].summary.supersededRows, 1)
  await db.exec(`
    INSERT INTO mis_internal.mysoft_imports VALUES
      (3,'appointment','latest.csv','queued',1,'2026-12-23','2026-12-23',NULL);
    INSERT INTO mis_internal.mysoft_import_rows VALUES
      (3,3,'{"appointment_id":"A-1","appointment_date":"2026-12-23","external_status":"Scheduled","patient_name":"Synthetic","appointment_type":"Follow up","time_slot":"12:00"}',NULL,'pending',NULL,NULL,NULL,NULL);
  `)
  assert.equal((await db.query('SELECT mis_internal.mysoft_run_tick() AS n')).rows[0].n, 1)
  const latest = (await db.query("SELECT appointment_date,external_status,import_id FROM mis_internal.mysoft_appointment_sources WHERE external_appointment_id='A-1'")).rows[0]
  assert.equal(latest.appointment_date.toISOString().slice(0, 10), '2026-12-23')
  assert.equal(latest.external_status, 'Scheduled')
  assert.equal(latest.import_id, 3)
  assert.equal((await db.query("SELECT count(*)::integer AS n FROM mis_internal.mysoft_referral_events WHERE source_record_id='A-1'")).rows[0].n, 0,
    'a missing MPO in the newest upload removes stale referral evidence')
  console.log('Mysoft latest upload: changed schedule, status, and MPO replace older source; queued older row is skipped')
} finally {
  await db.close()
}
