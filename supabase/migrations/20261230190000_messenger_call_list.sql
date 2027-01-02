-- Call list: Messenger chats that look like real leads but have no CRM lead yet.
-- A chat qualifies when the patient typed a phone number, or replied 3 times or more.
-- Agents call, then save the lead in Lead intake (the chat and its ad link by phone),
-- or mark the outcome here. Nothing is turned into a lead automatically.
create table if not exists public.messenger_call_list_status (
  zernio_conversation_id text primary key references public.zernio_conversations (zernio_conversation_id) on delete cascade,
  status text not null check (status in ('no_answer', 'call_back', 'not_interested', 'wrong_number', 'lead_saved', 'skip')),
  note text,
  updated_by uuid default auth.uid(),
  updated_at timestamptz not null default now()
);
alter table public.messenger_call_list_status enable row level security;
grant select, insert, update on public.messenger_call_list_status to authenticated;
grant select, insert, update, delete on public.messenger_call_list_status to service_role;
create policy "staff manage messenger call list status" on public.messenger_call_list_status
  for all to authenticated
  using (exists (select 1 from public.user_profiles
    where user_profiles.id = (select auth.uid())
      and user_profiles.role = any (array['admin', 'call_center_agent']) and user_profiles.is_active = true))
  with check (exists (select 1 from public.user_profiles
    where user_profiles.id = (select auth.uid())
      and user_profiles.role = any (array['admin', 'call_center_agent']) and user_profiles.is_active = true));

create or replace view public.vw_messenger_call_list
with (security_invoker = true) as
with chats as (
  select c.zernio_conversation_id, c.participant_name, c.platform, c.meta_ad_id, c.meta_ad_name, c.meta_campaign_name,
         c.crm_lead_id,
         count(m.*) filter (where m.direction = 'incoming') as patient_messages,
         min(m.sent_at) as first_message_at,
         max(m.sent_at) filter (where m.direction = 'incoming') as last_patient_message_at
  from public.zernio_conversations c
  join public.zernio_messages m on m.zernio_conversation_id = c.zernio_conversation_id
  group by c.zernio_conversation_id
)
select ch.zernio_conversation_id, ch.participant_name, ch.platform, p.phone,
       ch.meta_ad_id, ch.meta_ad_name, ch.meta_campaign_name,
       ch.patient_messages, ch.first_message_at, ch.last_patient_message_at,
       case when p.phone is not null then 'shared_phone' else 'replied_3_plus' end as reason,
       coalesce(s.status, 'open') as status, s.note, s.updated_at as status_updated_at
from chats ch
left join lateral (
  select ph as phone
  from public.zernio_messages m, unnest(m.extracted_phones) ph
  where m.zernio_conversation_id = ch.zernio_conversation_id and m.direction = 'incoming'
  order by m.sent_at desc limit 1
) p on true
left join public.messenger_call_list_status s on s.zernio_conversation_id = ch.zernio_conversation_id
where ch.crm_lead_id is null
  and (p.phone is not null or ch.patient_messages >= 3)
  and not exists (
    select 1 from public.crm_leads l
    where p.phone is not null and l.phone_normalized = p.phone and l.created_at > now() - interval '60 days');
grant select on public.vw_messenger_call_list to authenticated, service_role;
