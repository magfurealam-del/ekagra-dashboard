set local lock_timeout = '2s';
set local statement_timeout = '15s';

-- Support the MIS admission ownership check across imports.
create index if not exists mis_reports_normalized_admission_id_idx
    on public.mis_reports (public.normalize_hospital_identifier(admission_id_raw));
