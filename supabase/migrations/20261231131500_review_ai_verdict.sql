-- Dec 31, asked for by Magfur: a reasoned best guess on each lead-to-ad review item,
-- with the steps and the data behind it, shown on the Data review page. Advice only.
alter table public.crm_reconciliation_review
  add column if not exists ai_verdict text check (ai_verdict in ('from_ad', 'not_from_ad', 'cant_tell')),
  add column if not exists ai_ad_id text,
  add column if not exists ai_confidence text check (ai_confidence in ('high', 'medium', 'low')),
  add column if not exists ai_reasoning text,
  add column if not exists ai_evidence jsonb,
  add column if not exists ai_reviewed_at timestamptz;
