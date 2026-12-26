-- Routine lead saves often write the same name and phone back to patients.
-- The old column-specific trigger fired anyway and synchronously rematched
-- invoices, causing save_lead_intake to exceed its statement timeout.
drop trigger if exists trg_patient_identity_pipeline on public.patients;

create trigger trg_patient_identity_pipeline_insert
  after insert on public.patients
  for each row execute function public.trg_patient_identity_changed();

create trigger trg_patient_identity_pipeline_update
  after update of hn, hospital_patient_id, phone, secondary_phone, full_name on public.patients
  for each row
  when (old.hn is distinct from new.hn
     or old.hospital_patient_id is distinct from new.hospital_patient_id
     or old.phone is distinct from new.phone
     or old.secondary_phone is distinct from new.secondary_phone
     or old.full_name is distinct from new.full_name)
  execute function public.trg_patient_identity_changed();
