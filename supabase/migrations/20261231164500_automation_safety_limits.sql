-- Dec 31, from Magfur: checks and automations must never slow down or block the call center CRM.
-- 1. Every background job gets a time limit and gives up quickly instead of waiting on locks.
-- 2. The checks that run when a lead is saved can never make the save fail: on any error they
--    are skipped and the lead is saved as before.

select cron.alter_job((select jobid from cron.job where jobname = 'close-messenger-people-in-crm'),
  command := $c$set statement_timeout = '20s'; set lock_timeout = '2s'; select public.close_messenger_people_in_crm();$c$);
select cron.alter_job((select jobid from cron.job where jobname = 'daily-lead-ad-attribution'),
  command := $c$set statement_timeout = '120s'; set lock_timeout = '2s'; select public.daily_lead_ad_attribution(14);$c$);
select cron.alter_job((select jobid from cron.job where jobname = 'build-call-center-meta-events'),
  command := $c$set statement_timeout = '120s'; set lock_timeout = '2s'; select public.build_call_center_meta_events(7);$c$);
select cron.alter_job((select jobid from cron.job where jobname = 'zernio-chat-rescore'),
  command := $c$set statement_timeout = '120s'; set lock_timeout = '2s'; select public.rescore_recent_zernio_conversations();$c$);

create or replace function public.trg_crm_lead_chat_link_check()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.zernio_conversation_id is not null and new.zernio_conversation_id is distinct from old.zernio_conversation_id then
    begin
      perform public.check_lead_chat_link(new.id);
    exception when others then
      raise warning 'chat link check skipped for lead %: %', new.id, sqlerrm;
    end;
  end if;
  return null;
end $$;

create or replace function public.trg_crm_lead_intake_checks()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_first bigint;
begin
  begin
    if new.phone_normalized ~ '^\+8801[3-9][0-9]{8}$' and new.household_check is distinct from 'family_member' then
      select l.id into v_first from public.crm_leads l
      where l.phone_normalized = new.phone_normalized
        and l.created_at >= coalesce(new.created_at, now()) - interval '30 days'
        and l.created_at < coalesce(new.created_at, now())
        and coalesce(l.household_check, '') <> 'family_member'
      order by l.created_at, l.id limit 1;
      if v_first is not null then
        new.is_repeat_contact := true;
        new.repeat_of_lead_id := (select coalesce(l.repeat_of_lead_id, l.id) from public.crm_leads l where l.id = v_first);
      end if;
    end if;
    if nullif(trim(new.pasted_ad_name), '') is not null then
      new.pasted_ad_id := public.resolve_meta_ad_name(new.pasted_ad_name);
      if nullif(trim(new.meta_ad_id), '') is null and new.pasted_ad_id is not null then
        new.meta_ad_id := new.pasted_ad_id;
        new.meta_ad_id_source := 'pasted_ad_name';
      end if;
    end if;
  exception when others then
    raise warning 'lead intake checks skipped: %', sqlerrm;
  end;
  return new;
end $$;

create or replace function public.trg_zz_crm_lead_ad_check()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  l public.crm_leads;
  v_chat_ad text;
  v_status text;
  v_name text;
begin
  begin
    select * into l from public.crm_leads where id = new.id;
    select c.meta_ad_id into v_chat_ad from public.zernio_conversations c where c.zernio_conversation_id = l.zernio_conversation_id;
    v_status := case
      when nullif(trim(l.pasted_ad_name), '') is null then 'not_pasted'
      when l.pasted_ad_id is null then 'name_not_found'
      when v_chat_ad is null and (l.meta_ad_id is null or l.meta_ad_id_source = 'pasted_ad_name') then 'pasted_only'
      when l.pasted_ad_id = coalesce(v_chat_ad, l.meta_ad_id) then 'match'
      else 'mismatch' end;
    update public.crm_leads set chat_ad_id = v_chat_ad, ad_check_status = v_status where id = new.id;
    if v_status in ('mismatch', 'name_not_found') then
      select o.ad_name into v_name from public.meta_ad_options o where o.ad_id = coalesce(v_chat_ad, l.meta_ad_id) limit 1;
      insert into public.crm_reconciliation_review (run_label, kind, lead_id, patient_id, proposed, evidence, confidence)
      values ('lead-intake-check', 'lead_ad_match', new.id, l.patient_id,
        jsonb_build_object('candidates',
            case when coalesce(v_chat_ad, l.meta_ad_id) is null then '[]'::jsonb
                 else jsonb_build_array(jsonb_build_object('ad_id', coalesce(v_chat_ad, l.meta_ad_id), 'ad_name', v_name,
                        'source', case when v_chat_ad is not null then 'zernio_chat' else 'lead_form' end)) end
            || case when l.pasted_ad_id is null then '[]'::jsonb
                 else jsonb_build_array(jsonb_build_object('ad_id', l.pasted_ad_id, 'ad_name', l.pasted_ad_name, 'source', 'pasted_ad_name')) end,
          'pasted_ad_name', l.pasted_ad_name, 'current_meta_ad_id', l.meta_ad_id),
        case when v_status = 'mismatch' then 'The ad name pasted from Zernio is a different ad from the one on the lead.'
             else 'The ad name pasted from Zernio matches no ad in the ad list.' end,
        'conflict');
    end if;
  exception when others then
    raise warning 'lead ad check skipped for lead %: %', new.id, sqlerrm;
  end;
  return null;
end $$;
