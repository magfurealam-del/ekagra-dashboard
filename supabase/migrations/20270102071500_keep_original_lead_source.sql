-- Jan 2, Magfur: "Add it tonight" (database check that keeps a caller's original source).
-- A Lead intake save (source_system 'app') for a patient who already has a lead keeps the
-- source of that patient's first lead, whatever the form sent, so one person never gets two
-- attributions. Family members get a new patient record, so they keep their own source.
-- The trigger is attached by a one-time job at 10 PM Dhaka (16:00 UTC), when calls are quiet.
set lock_timeout = '3s';
set statement_timeout = '15s';

create or replace function public.original_lead_source(p_patient_id integer)
returns text language sql stable set search_path = public as $$
  select nullif(trim(l.source), '')
  from public.crm_leads l
  where l.patient_id = p_patient_id and nullif(trim(l.source), '') is not null
  order by l.created_at, l.id
  limit 1
$$;

create or replace function public.trg_ab_keep_original_lead_source()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_first text;
begin
  if new.source_system = 'app' and new.patient_id is not null then
    v_first := public.original_lead_source(new.patient_id);
    if v_first is not null and v_first is distinct from nullif(trim(new.source), '') then
      new.source := v_first;
    end if;
  end if;
  return new;
end $$;
revoke all on function public.trg_ab_keep_original_lead_source() from public, anon, authenticated;

-- Attaches the trigger once, with a short lock wait so a busy table never holds up a save;
-- retried every 5 minutes from 10 PM to 11:55 PM Dhaka, then the job removes itself.
create or replace function public.install_keep_original_lead_source()
returns text language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from pg_trigger where tgrelid = 'public.crm_leads'::regclass
                 and tgname = 'trg_ab_keep_original_lead_source') then
    perform set_config('lock_timeout', '3s', true);
    execute 'create trigger trg_ab_keep_original_lead_source before insert on public.crm_leads
             for each row execute function public.trg_ab_keep_original_lead_source()';
  end if;
  perform cron.unschedule(jobid) from cron.job where jobname = 'install-keep-original-lead-source';
  return 'installed';
exception when lock_not_available then
  return 'retry';
end $$;
revoke all on function public.install_keep_original_lead_source() from public, anon, authenticated;

select cron.schedule('install-keep-original-lead-source', '*/5 16-17 2 1 *',
  $$select public.install_keep_original_lead_source()$$);
