-- Dec 31, asked for by Magfur ("Mark the 779 leads"): leads whose phone was typed in a
-- Page Messenger chat shortly before the lead was made. The lead's own source stays as the
-- call center entered it; these columns record that the patient wrote on Messenger first.
alter table public.crm_leads
  add column if not exists messenger_first_chat_id text,
  add column if not exists messenger_first_chat_at timestamptz,
  add column if not exists messenger_first_chat_days_before numeric(6,1);
comment on column public.crm_leads.messenger_first_chat_id is
  'Page Messenger chat (meta_page_inbox_backfill or zernio) where the patient typed this lead''s phone 0 to 14 days before the lead.';
