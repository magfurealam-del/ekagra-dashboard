-- Shared log for the Dec 30 data review (patients, CRM leads, ads), asked for by Magfur.
-- Every automatic change is written here with its old and new value so it can be undone;
-- matches that are not certain go to crm_reconciliation_review instead of the tables.
create table if not exists public.crm_reconciliation_log (
  id bigserial primary key,
  run_label text not null,
  table_name text not null,
  row_id text not null,
  column_name text not null,
  old_value text,
  new_value text,
  evidence text,
  confidence text check (confidence in ('sure', 'likely')),
  changed_at timestamptz not null default now(),
  undone_at timestamptz
);
create index if not exists crm_reconciliation_log_row on public.crm_reconciliation_log (table_name, row_id);
alter table public.crm_reconciliation_log enable row level security;
grant select, insert, update on public.crm_reconciliation_log to service_role;
create policy "admins read reconciliation log" on public.crm_reconciliation_log for select to authenticated
  using (exists (select 1 from public.user_profiles u where u.id = (select auth.uid()) and u.role = 'admin' and u.is_active));

create table if not exists public.crm_reconciliation_review (
  id bigserial primary key,
  run_label text not null,
  kind text not null,
  lead_id bigint,
  patient_id bigint,
  proposed jsonb not null,
  evidence text,
  confidence text check (confidence in ('likely', 'unsure', 'conflict')),
  status text not null default 'open' check (status in ('open', 'accepted', 'rejected')),
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by uuid
);
alter table public.crm_reconciliation_review enable row level security;
grant select, insert, update on public.crm_reconciliation_review to service_role;
create policy "admins manage reconciliation review" on public.crm_reconciliation_review for all to authenticated
  using (exists (select 1 from public.user_profiles u where u.id = (select auth.uid()) and u.role = 'admin' and u.is_active))
  with check (exists (select 1 from public.user_profiles u where u.id = (select auth.uid()) and u.role = 'admin' and u.is_active));

-- Lead-level summary of how its ad was found (filled by the review).
alter table public.crm_leads
  add column if not exists ad_match_method text,
  add column if not exists ad_match_confidence text check (ad_match_confidence in ('sure', 'likely', 'unsure')),
  add column if not exists ad_match_checked_at timestamptz;

-- Patient-level view of where each patient first came from, filled from their earliest lead.
alter table public.patients
  add column if not exists first_lead_id bigint,
  add column if not exists first_lead_at timestamptz,
  add column if not exists acquisition_source text,
  add column if not exists acquisition_meta_ad_id text,
  add column if not exists acquisition_set_at timestamptz;
