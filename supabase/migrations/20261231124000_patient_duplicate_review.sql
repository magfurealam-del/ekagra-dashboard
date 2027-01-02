-- Dec 31, asked for by Magfur: review patients who share a phone number. Same person entered
-- twice -> proposed merge; different people in one household -> kept apart. Nothing merges here.
create table if not exists public.patient_duplicate_review (
  id bigserial primary key,
  phone_e164 text not null,
  patient_ids integer[] not null,
  verdict text not null check (verdict in ('same_person', 'household', 'unsure', 'mixed')),
  keep_patient_id integer,
  merge_patient_ids integer[],
  evidence text,
  status text not null default 'open' check (status in ('open', 'approved', 'rejected', 'merged')),
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by uuid
);
create index if not exists patient_duplicate_review_phone on public.patient_duplicate_review (phone_e164);
alter table public.patient_duplicate_review enable row level security;
grant select, insert, update on public.patient_duplicate_review to service_role;
create policy "admins manage duplicate review" on public.patient_duplicate_review for all to authenticated
  using (exists (select 1 from public.user_profiles u where u.id = (select auth.uid()) and u.role = 'admin' and u.is_active))
  with check (exists (select 1 from public.user_profiles u where u.id = (select auth.uid()) and u.role = 'admin' and u.is_active));
