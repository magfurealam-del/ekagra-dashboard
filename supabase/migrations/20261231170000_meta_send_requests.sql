-- Dec 31: a one-time start for a Meta test send. Only the database (service role) can create a
-- request; the sender accepts the call when it names an unused request from the last 15
-- minutes, marks it used, and only ever runs it as a test (Meta's Test Events view).
create table if not exists public.meta_conversion_send_requests (
  id uuid primary key default gen_random_uuid(),
  mode text not null check (mode = 'test'),
  note text,
  created_at timestamptz not null default now(),
  used_at timestamptz,
  result jsonb
);
alter table public.meta_conversion_send_requests enable row level security;
revoke all on public.meta_conversion_send_requests from public, anon, authenticated;
grant select, insert, update on public.meta_conversion_send_requests to service_role;
