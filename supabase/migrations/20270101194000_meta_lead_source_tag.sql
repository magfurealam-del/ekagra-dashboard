-- Tag each Meta event with where the lead came from (hotline, messenger, whatsapp, website,
-- doctor_referral, other), on Magfur's "Add the tag" (Jan 2), so Ads Manager can count
-- hotline bookings and visits per ad. Source channel only: no health details.

alter table public.meta_offline_conversion_queue add column if not exists lead_source text;

create or replace function public.meta_lead_source_tag(p_source text)
returns text language sql immutable as $$
  select case
    when p_source is null then null
    when p_source ilike '%hotline%' then 'hotline'
    when p_source ilike '%whatsapp%' then 'whatsapp'
    when p_source ilike '%messenger%' or p_source ilike '%facebook%' then 'messenger'
    when p_source ilike '%website%' or p_source ilike '%form%' then 'website'
    when p_source ilike '%doctor%' then 'doctor_referral'
    else 'other' end
$$;

create or replace function public.fill_meta_event_lead_source()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.lead_source is null and new.lead_id is not null then
    begin
      select public.meta_lead_source_tag(l.source) into new.lead_source from public.crm_leads l where l.id = new.lead_id;
    exception when others then null; -- never block a queue insert
    end;
  end if;
  return new;
end $$;

drop trigger if exists trg_fill_meta_event_lead_source on public.meta_offline_conversion_queue;
create trigger trg_fill_meta_event_lead_source before insert on public.meta_offline_conversion_queue
  for each row execute function public.fill_meta_event_lead_source();

update public.meta_offline_conversion_queue q
   set lead_source = public.meta_lead_source_tag(l.source)
  from public.crm_leads l
 where l.id = q.lead_id and q.lead_source is null;
