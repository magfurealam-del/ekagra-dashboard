-- Messenger chat score (0-100) for the call center. Used only inside the CRM to
-- decide who to call first; nothing here is sent to Meta.
--   Shared a phone number               +35
--   Patient messages: 1 +5, 2 +10, 3-4 +20, 5-9 +25, 10+ +30
--   Asked about price, booking, time or place (Bangla or English)  +15
--   Two-way chat (patient wrote again after the page replied)      +5
--   Came from an ad                                                 +5
--   Last patient message: within 1 day +10, 3 days +5, 7 days +2
-- Grade: hot 60+, warm 30-59, cold under 30.
-- The score lives on the chat, and on the lead and the patient it links to
-- (the patient keeps the best score of their chats).

alter table public.zernio_conversations
  add column if not exists chat_score integer,
  add column if not exists chat_grade text check (chat_grade in ('hot', 'warm', 'cold')),
  add column if not exists chat_score_reasons text[],
  add column if not exists chat_scored_at timestamptz;

alter table public.crm_leads
  add column if not exists chat_score integer,
  add column if not exists chat_grade text check (chat_grade in ('hot', 'warm', 'cold')),
  add column if not exists chat_scored_at timestamptz;

alter table public.patients
  add column if not exists messenger_score integer,
  add column if not exists messenger_grade text check (messenger_grade in ('hot', 'warm', 'cold')),
  add column if not exists messenger_scored_at timestamptz;

create or replace function public.chat_grade_for(p_score integer)
returns text language sql immutable as $$
  select case when p_score is null then null when p_score >= 60 then 'hot' when p_score >= 30 then 'warm' else 'cold' end
$$;

-- Push a chat's score to its lead, and the best score of a patient's chats to the patient.
create or replace function public.propagate_chat_score(p_lead_id bigint)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare v_patient bigint; v_score integer; v_at timestamptz;
begin
  if p_lead_id is null then return; end if;
  select max(c.chat_score), max(c.chat_scored_at) into v_score, v_at
  from public.zernio_conversations c where c.crm_lead_id = p_lead_id;
  update public.crm_leads set chat_score = v_score, chat_grade = public.chat_grade_for(v_score), chat_scored_at = v_at
  where id = p_lead_id and (chat_score is distinct from v_score);
  select patient_id into v_patient from public.crm_leads where id = p_lead_id;
  if v_patient is not null then
    select max(c.chat_score), max(c.chat_scored_at) into v_score, v_at
    from public.zernio_conversations c join public.crm_leads l on l.id = c.crm_lead_id
    where l.patient_id = v_patient;
    update public.patients set messenger_score = v_score, messenger_grade = public.chat_grade_for(v_score), messenger_scored_at = v_at
    where id = v_patient and (messenger_score is distinct from v_score);
  end if;
end; $$;
revoke all on function public.propagate_chat_score(bigint) from public, anon, authenticated;

create or replace function public.score_zernio_conversation(p_conversation_id text)
returns integer
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $$
declare
  v_msgs integer; v_phone boolean; v_intent boolean; v_two_way boolean; v_ad boolean;
  v_last timestamptz; v_score integer := 0; v_reasons text[] := '{}'; v_lead bigint;
begin
  select count(*) filter (where m.direction = 'incoming'),
         coalesce(bool_or(m.direction = 'incoming' and cardinality(coalesce(m.extracted_phones, '{}')) > 0), false),
         coalesce(bool_or(m.direction = 'incoming' and m.message_text ~* '(দাম|খরচ|টাকা|ফি\M|কত|প্যাকেজ|অ্যাপয়েন্টমেন্ট|এপয়েন্টমেন্ট|অ্যাপোয়েন্টমেন্ট|সিরিয়াল|ঠিকানা|লোকেশন|কোথায়|কখন|সময়|আসতে|যোগাযোগ|নাম্বার|নম্বর|price|cost|fee|charge|package|appointment|serial|book|address|location|where|when|visit|contact|number)'), false),
         max(m.sent_at) filter (where m.direction = 'incoming')
    into v_msgs, v_phone, v_intent, v_last
  from public.zernio_messages m where m.zernio_conversation_id = p_conversation_id;

  select exists (
    select 1 from public.zernio_messages i
    where i.zernio_conversation_id = p_conversation_id and i.direction = 'incoming'
      and i.sent_at > (select min(o.sent_at) from public.zernio_messages o
                       where o.zernio_conversation_id = p_conversation_id and o.direction = 'outgoing'))
    into v_two_way;
  select meta_ad_id is not null, crm_lead_id into v_ad, v_lead
  from public.zernio_conversations where zernio_conversation_id = p_conversation_id;

  if v_phone then v_score := v_score + 35; v_reasons := array_append(v_reasons, 'Shared a phone number'); end if;
  if v_msgs >= 1 then
    v_score := v_score + case when v_msgs >= 10 then 30 when v_msgs >= 5 then 25 when v_msgs >= 3 then 20 when v_msgs = 2 then 10 else 5 end;
    v_reasons := array_append(v_reasons, v_msgs || case when v_msgs = 1 then ' message' else ' messages' end);
  end if;
  if v_intent then v_score := v_score + 15; v_reasons := array_append(v_reasons, 'Asked about price, booking, time or place'); end if;
  if v_two_way then v_score := v_score + 5; v_reasons := array_append(v_reasons, 'Kept chatting after our reply'); end if;
  if v_ad then v_score := v_score + 5; v_reasons := array_append(v_reasons, 'Came from an ad'); end if;
  if v_last is not null then
    if v_last > now() - interval '1 day' then v_score := v_score + 10; v_reasons := array_append(v_reasons, 'Messaged in the last day');
    elsif v_last > now() - interval '3 days' then v_score := v_score + 5; v_reasons := array_append(v_reasons, 'Messaged in the last 3 days');
    elsif v_last > now() - interval '7 days' then v_score := v_score + 2; v_reasons := array_append(v_reasons, 'Messaged this week');
    end if;
  end if;
  v_score := least(v_score, 100);

  update public.zernio_conversations
     set chat_score = v_score, chat_grade = public.chat_grade_for(v_score), chat_score_reasons = v_reasons, chat_scored_at = now()
   where zernio_conversation_id = p_conversation_id
     and (chat_score is distinct from v_score or chat_score_reasons is distinct from v_reasons or chat_scored_at is null);
  perform public.propagate_chat_score(v_lead);
  return v_score;
end; $$;
revoke all on function public.score_zernio_conversation(text) from public, anon, authenticated;

create or replace function public.zernio_message_rescore()
returns trigger language plpgsql security definer set search_path to 'public', 'pg_temp' as $$
begin
  perform public.score_zernio_conversation(new.zernio_conversation_id);
  return null;
end; $$;
drop trigger if exists trg_zernio_message_rescore on public.zernio_messages;
create trigger trg_zernio_message_rescore after insert on public.zernio_messages
  for each row execute function public.zernio_message_rescore();

-- When a chat gets linked to a lead (or relinked), carry its score over.
create or replace function public.zernio_conversation_score_link()
returns trigger language plpgsql security definer set search_path to 'public', 'pg_temp' as $$
begin
  perform public.propagate_chat_score(new.crm_lead_id);
  if old.crm_lead_id is not null and old.crm_lead_id is distinct from new.crm_lead_id then
    perform public.propagate_chat_score(old.crm_lead_id);
  end if;
  return null;
end; $$;
drop trigger if exists trg_zernio_conversation_score_link on public.zernio_conversations;
create trigger trg_zernio_conversation_score_link after update of crm_lead_id on public.zernio_conversations
  for each row when (old.crm_lead_id is distinct from new.crm_lead_id)
  execute function public.zernio_conversation_score_link();

-- Daily at 6 AM Dhaka: refresh scores so "recent" points fade as chats go quiet.
create or replace function public.rescore_recent_zernio_conversations()
returns integer language plpgsql security definer set search_path to 'public', 'pg_temp' as $$
declare n integer := 0; r record;
begin
  for r in select zernio_conversation_id from public.zernio_conversations
           where coalesce(last_message_at, synced_at) > now() - interval '30 days' or chat_score is null
  loop perform public.score_zernio_conversation(r.zernio_conversation_id); n := n + 1; end loop;
  return n;
end; $$;
revoke all on function public.rescore_recent_zernio_conversations() from public, anon, authenticated;
select cron.schedule('zernio-chat-rescore', '0 0 * * *', 'select public.rescore_recent_zernio_conversations();');

select public.rescore_recent_zernio_conversations();
