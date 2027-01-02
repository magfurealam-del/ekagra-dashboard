-- Website bookings carry Facebook's click and browser codes and Zernio's visitor code, so Meta can
-- tie each booking to the ad click behind it (Jan 2, as Magfur asked how to link website clicks).
-- The website fills these three fields when it saves a booking; until then they stay empty.
-- Short lock wait: if agents are busy on the leads table, this stops rather than holding them up.
set lock_timeout = '3s';
alter table public.crm_leads add column if not exists meta_fbc text,
  add column if not exists meta_fbp text,
  add column if not exists zernio_visitor_id text;
alter table public.crm_leads drop constraint if exists crm_leads_meta_click_fields_len;
alter table public.crm_leads add constraint crm_leads_meta_click_fields_len check (
  (meta_fbc is null or length(meta_fbc) <= 300) and (meta_fbp is null or length(meta_fbp) <= 120)
  and (zernio_visitor_id is null or length(zernio_visitor_id) <= 120)) not valid;

alter table public.meta_offline_conversion_queue add column if not exists meta_fbc text,
  add column if not exists meta_fbp text,
  add column if not exists zernio_visitor_id text;

create or replace function public.fill_meta_event_lead_source()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare v_src text; v_fbc text; v_fbp text; v_zid text;
begin
  if new.lead_id is not null then
    begin
      select public.meta_lead_source_tag(l.source), nullif(l.meta_fbc, ''), nullif(l.meta_fbp, ''), nullif(l.zernio_visitor_id, '')
        into v_src, v_fbc, v_fbp, v_zid
        from public.crm_leads l where l.id = new.lead_id;
      new.lead_source := coalesce(new.lead_source, v_src);
      new.meta_fbc := coalesce(new.meta_fbc, v_fbc);
      new.meta_fbp := coalesce(new.meta_fbp, v_fbp);
      new.zernio_visitor_id := coalesce(new.zernio_visitor_id, v_zid);
    exception when others then null; -- never block a queue insert
    end;
  end if;
  return new;
end $$;
