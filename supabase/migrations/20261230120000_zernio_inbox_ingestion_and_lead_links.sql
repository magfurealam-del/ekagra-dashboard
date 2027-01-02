-- Zernio inbox ingestion: conversations and messages tagged with their Meta ad,
-- phones the patient typed, and a lasting link to the CRM lead.
-- Rule: when a lead is added, the chat that holds its phone gives the lead its
-- ad id. Once linked, the lead keeps that conversation and ad from then on.

-- Numbers that belong to the clinic, never a patient's.
create table if not exists public.clinic_own_phone_numbers (
  phone_e164 text primary key check (phone_e164 ~ '^\+8801[3-9][0-9]{8}$'),
  label text not null,
  created_at timestamptz not null default now()
);
alter table public.clinic_own_phone_numbers enable row level security;
insert into public.clinic_own_phone_numbers (phone_e164, label)
values ('+8801898488192', 'Ekagra WhatsApp line')
on conflict do nothing;

alter table public.zernio_conversations
  add column if not exists entry_source text,
  add column if not exists meta_ad_id text,
  add column if not exists meta_ad_name text,
  add column if not exists meta_campaign_id text,
  add column if not exists meta_campaign_name text,
  add column if not exists meta_adset_id text,
  add column if not exists meta_adset_name text,
  add column if not exists meta_ad_account_id text,
  add column if not exists meta_ad_post_id text,
  add column if not exists ad_captured_at timestamptz,
  add column if not exists tags text[] not null default '{}',
  add column if not exists crm_lead_id bigint references public.crm_leads(id),
  add column if not exists lead_linked_at timestamptz,
  add column if not exists lead_link_method text,
  add column if not exists raw jsonb;

alter table public.zernio_messages
  add column if not exists meta_ad_id text,
  add column if not exists extracted_phones text[] not null default '{}',
  add column if not exists crm_lead_id bigint,
  add column if not exists tags text[] not null default '{}',
  add column if not exists raw jsonb;

alter table public.crm_leads
  add column if not exists zernio_conversation_id text references public.zernio_conversations(zernio_conversation_id),
  add column if not exists zernio_linked_at timestamptz;

create index if not exists idx_zernio_messages_phones on public.zernio_messages using gin (extracted_phones);
create index if not exists idx_zernio_messages_conv_sent on public.zernio_messages (zernio_conversation_id, sent_at desc);
create index if not exists idx_zernio_conversations_lead on public.zernio_conversations (crm_lead_id);
create index if not exists idx_zernio_conversations_ad on public.zernio_conversations (meta_ad_id);
create index if not exists idx_crm_leads_zernio_conversation on public.crm_leads (zernio_conversation_id);

comment on column public.zernio_conversations.tags is
  'Derived tags: source:ad or source:organic, platform:<name>, ad:<id>, campaign:<id>, adset:<id>, lead:linked.';
comment on column public.crm_leads.zernio_conversation_id is
  'The Zernio chat this lead came from. Set once, when the lead is added or the patient first types this phone; never overwritten.';

-- Conversation tags, kept in step with its ad and lead link.
create or replace function public.zernio_conversation_tags()
returns trigger
language plpgsql
set search_path to 'public', 'pg_temp'
as $function$
begin
  new.entry_source := case when new.meta_ad_id is not null then 'ad' else coalesce(new.entry_source, 'organic') end;
  new.tags := array_remove(array[
    'source:' || new.entry_source,
    'platform:' || coalesce(new.platform, 'unknown'),
    case when new.meta_ad_id is not null then 'ad:' || new.meta_ad_id end,
    case when new.meta_campaign_id is not null then 'campaign:' || new.meta_campaign_id end,
    case when new.meta_adset_id is not null then 'adset:' || new.meta_adset_id end,
    case when new.crm_lead_id is not null then 'lead:linked' end
  ], null);
  return new;
end;
$function$;

drop trigger if exists trg_zernio_conversation_tags on public.zernio_conversations;
create trigger trg_zernio_conversation_tags
  before insert or update on public.zernio_conversations
  for each row execute function public.zernio_conversation_tags();

-- Message tags and phone capture (patient messages only, clinic numbers left out).
create or replace function public.zernio_message_tags()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_ad text;
  v_lead bigint;
begin
  select c.meta_ad_id, c.crm_lead_id into v_ad, v_lead
  from public.zernio_conversations c where c.zernio_conversation_id = new.zernio_conversation_id;

  new.meta_ad_id := coalesce(new.meta_ad_id, v_ad);
  new.crm_lead_id := coalesce(new.crm_lead_id, v_lead);
  if new.direction = 'incoming' then
    select coalesce(array_agg(p.phone_e164 order by p.phone_e164), '{}')
      into new.extracted_phones
    from public.extract_bd_phone_numbers(new.message_text) p
    where p.phone_e164 not in (select o.phone_e164 from public.clinic_own_phone_numbers o);
  else
    new.extracted_phones := '{}';
  end if;
  new.tags := array_remove(array[
    'direction:' || coalesce(new.direction, 'unknown'),
    case when cardinality(new.extracted_phones) > 0 then 'has_phone' end,
    case when new.meta_ad_id is not null then 'ad:' || new.meta_ad_id end,
    case when new.crm_lead_id is not null then 'lead:linked' end
  ], null);
  return new;
end;
$function$;

drop trigger if exists trg_zernio_message_tags on public.zernio_messages;
create trigger trg_zernio_message_tags
  before insert or update of message_text, direction, zernio_conversation_id, crm_lead_id on public.zernio_messages
  for each row execute function public.zernio_message_tags();

-- Link one conversation and one lead, once. Gives the lead the chat's ad id
-- only when the lead has none. Returns true when a new link was made.
create or replace function public.link_zernio_conversation_to_lead(p_conversation_id text, p_lead_id bigint, p_method text)
returns boolean
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_ad text;
  v_linked boolean := false;
begin
  select c.meta_ad_id into v_ad from public.zernio_conversations c
  where c.zernio_conversation_id = p_conversation_id;

  update public.zernio_conversations
     set crm_lead_id = p_lead_id, lead_linked_at = now(), lead_link_method = p_method
   where zernio_conversation_id = p_conversation_id and crm_lead_id is null;
  v_linked := found;

  update public.crm_leads l
     set zernio_conversation_id = p_conversation_id,
         zernio_linked_at = now(),
         meta_ad_id = case when nullif(trim(l.meta_ad_id), '') is null and v_ad is not null then v_ad else l.meta_ad_id end,
         meta_ad_id_source = case when nullif(trim(l.meta_ad_id), '') is null and v_ad is not null then 'zernio_conversation' else l.meta_ad_id_source end,
         meta_ad_id_resolution_status = case when nullif(trim(l.meta_ad_id), '') is null and v_ad is not null then 'zernio_phone_match' else l.meta_ad_id_resolution_status end
   where l.id = p_lead_id and l.zernio_conversation_id is null;
  v_linked := v_linked or found;

  update public.zernio_messages set crm_lead_id = p_lead_id
   where zernio_conversation_id = p_conversation_id and crm_lead_id is null;
  return v_linked;
end;
$function$;
revoke all on function public.link_zernio_conversation_to_lead(text, bigint, text) from public, anon, authenticated;

-- When a lead is added (or its phone first set), find the chat where the
-- patient typed that phone in the 30 days before, and link it.
create or replace function public.trg_link_zernio_on_lead()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_conv text;
begin
  if new.zernio_conversation_id is not null or nullif(trim(new.phone_normalized), '') is null then
    return null;
  end if;
  select m.zernio_conversation_id into v_conv
  from public.zernio_messages m
  join public.zernio_conversations c on c.zernio_conversation_id = m.zernio_conversation_id
  where m.extracted_phones @> array[new.phone_normalized]
    and m.sent_at >= coalesce(new.created_at, now()) - interval '30 days'
    and (c.crm_lead_id is null or c.crm_lead_id = new.id)
  order by m.sent_at desc
  limit 1;
  if v_conv is not null then
    perform public.link_zernio_conversation_to_lead(v_conv, new.id, 'lead_added_phone_in_chat');
  end if;
  return null;
end;
$function$;

drop trigger if exists trg_link_zernio_on_lead on public.crm_leads;
create trigger trg_link_zernio_on_lead
  after insert or update of phone_normalized on public.crm_leads
  for each row execute function public.trg_link_zernio_on_lead();

-- When a patient types a phone in a chat that has no lead yet, link the newest
-- lead with that phone added within 7 days either side of the message.
create or replace function public.trg_link_zernio_on_message()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $function$
declare
  v_lead bigint;
begin
  if cardinality(new.extracted_phones) = 0 then return null; end if;
  if exists (select 1 from public.zernio_conversations c
             where c.zernio_conversation_id = new.zernio_conversation_id and c.crm_lead_id is not null) then
    return null;
  end if;
  select l.id into v_lead
  from public.crm_leads l
  where l.phone_normalized = any (new.extracted_phones)
    and l.zernio_conversation_id is null
    and l.created_at between coalesce(new.sent_at, now()) - interval '7 days' and coalesce(new.sent_at, now()) + interval '7 days'
  order by l.created_at desc
  limit 1;
  if v_lead is not null then
    perform public.link_zernio_conversation_to_lead(new.zernio_conversation_id, v_lead, 'phone_typed_in_chat');
  end if;
  return null;
end;
$function$;

drop trigger if exists trg_link_zernio_on_message on public.zernio_messages;
create trigger trg_link_zernio_on_message
  after insert on public.zernio_messages
  for each row execute function public.trg_link_zernio_on_message();

-- One row per chat with its ad, lead and outcome, for dashboards.
create or replace view public.vw_zernio_conversation_leads
with (security_invoker = true) as
select c.zernio_conversation_id,
       c.platform,
       c.participant_name,
       c.entry_source,
       c.meta_ad_id, c.meta_ad_name,
       c.meta_campaign_id, c.meta_campaign_name,
       c.meta_adset_id, c.meta_adset_name,
       c.tags,
       c.last_message_at,
       c.crm_lead_id,
       c.lead_link_method,
       l.created_at as lead_created_at,
       l.lead_status,
       l.source as lead_source,
       exists (select 1 from public.crm_appointments a where a.lead_id = l.id) as booked,
       l.first_invoice_id is not null as paid
from public.zernio_conversations c
left join public.crm_leads l on l.id = c.crm_lead_id;
