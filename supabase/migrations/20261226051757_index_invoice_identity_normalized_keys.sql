-- process_invoice_identity compares normalized identifiers while rematching.
-- The existing raw key_value index cannot serve these lookups.
create index if not exists idx_patient_identity_keys_normalized_hn
  on public.patient_identity_keys (public.normalize_hospital_identifier(key_value))
  where is_active and key_type in ('hn','hospital_hn','hospital_patient_id','external_patient_id');

create index if not exists idx_patients_normalized_hospital_patient_id
  on public.patients (public.normalize_hospital_identifier(hospital_patient_id))
  where public.normalize_hospital_identifier(hospital_patient_id) is not null;
