-- More match details on Meta events (scrambled by Zernio before they leave) and paid return visits.
-- Nothing about health goes in: only name, gender, real birth date, city, phone and amounts.

alter table public.meta_offline_conversion_queue
  add column if not exists gender text,
  add column if not exists dob date;

-- Patient "area" is a local place name; Meta's city is the town on a person's profile.
-- Only mapped areas are sent, so a misspelling never goes out as a city.
create table if not exists public.meta_city_map (
  area_key text primary key,
  city text not null
);
revoke all on public.meta_city_map from anon, authenticated;
grant select, insert, update, delete on public.meta_city_map to service_role;
alter table public.meta_city_map enable row level security;

insert into public.meta_city_map (area_key, city) values
 -- Dhaka city neighbourhoods
 ('dhaka','dhaka'),('old dhaka','dhaka'),('mirpur','dhaka'),('dhanmondi','dhaka'),('mohammadpur','dhaka'),
 ('mohammodpur','dhaka'),('uttara','dhaka'),('uttora','dhaka'),('jatrabari','dhaka'),('badda','dhaka'),
 ('banasree','dhaka'),('gulshan','dhaka'),('rampura','dhaka'),('khilgaon','dhaka'),('khilgao','dhaka'),
 ('demra','dhaka'),('bashundhara','dhaka'),('cantonment','dhaka'),('azimpur','dhaka'),('moghbazar','dhaka'),
 ('hazaribag','dhaka'),('basabo','dhaka'),('bashabo','dhaka'),('lalbag','dhaka'),('mohakhali','dhaka'),
 ('banani','dhaka'),('tejgaon','dhaka'),('motijheel','dhaka'),('shyamoli','dhaka'),('farmgate','dhaka'),
 ('malibagh','dhaka'),('wari','dhaka'),('kallyanpur','dhaka'),('mugda','dhaka'),('shantinagar','dhaka'),
 -- towns, with spelling variants folded
 ('gazipur','gazipur'),('tongi','tongi'),('savar','savar'),('keranigonj','keraniganj'),('keraniganj','keraniganj'),
 ('narayangonj','narayanganj'),('narayanganj','narayanganj'),('cumilla','comilla'),('comilla','comilla'),
 ('chittagong','chittagong'),('chottogram','chittagong'),('chattogram','chittagong'),
 ('sylhet','sylhet'),('shylet','sylhet'),('mymensingh','mymensingh'),('noakhali','noakhali'),('khulna','khulna'),
 ('tangail','tangail'),('rajshahi','rajshahi'),('bogura','bogra'),('bogra','bogra'),('chandpur','chandpur'),
 ('chadpur','chandpur'),('pabna','pabna'),('bramonbariya','brahmanbaria'),('brahmanbaria','brahmanbaria'),
 ('faridpur','faridpur'),('barisal','barisal'),('barishal','barisal'),('feni','feni'),
 ('kishoregonj','kishoreganj'),('kishorgonj','kishoreganj'),('kishoreganj','kishoreganj'),
 ('jessore','jessore'),('jossore','jessore'),('jashore','jessore'),('kustia','kushtia'),('kushtia','kushtia'),
 ('cox bazar','coxsbazar'),('cox''s bazar','coxsbazar'),('coxs bazar','coxsbazar'),('dinajpur','dinajpur'),
 ('gopalgonj','gopalganj'),('gopalganj','gopalganj'),('rangpur','rangpur'),('norshingdi','narsingdi'),
 ('narsingdi','narsingdi'),('narshingdi','narsingdi'),('magura','magura'),('madaripur','madaripur'),
 ('natore','natore'),('gaibandha','gaibandha'),('munshigonj','munshiganj'),('munshiganj','munshiganj'),
 ('manikgonj','manikganj'),('manikganj','manikganj'),('nilphamari','nilphamari'),('shirajgonj','sirajganj'),
 ('sirajganj','sirajganj'),('jamalpur','jamalpur'),('kurigram','kurigram'),('bhola','bhola'),
 ('naogaon','naogaon'),('shoriotpur','shariatpur'),('shariatpur','shariatpur'),('meherpur','meherpur')
on conflict (area_key) do nothing;

-- Split a full name into Meta-style first and last name: lower case, letters only, titles dropped.
create or replace function public.meta_name_parts(p_name text, out first_name text, out last_name text)
language plpgsql immutable set search_path = public, pg_temp as $$
declare t text[];
begin
  t := array_remove(regexp_split_to_array(
         lower(regexp_replace(coalesce(p_name,''), '[^[:alpha:][:space:]]', ' ', 'g')), '\s+'), '');
  while array_length(t,1) > 1 and t[1] = any (array['md','mr','mrs','ms','miss','dr','mst','mosammat','mossammat','master','late','baby','prof','engr']) loop
    t := t[2:];
  end loop;
  if array_length(t,1) >= 1 and length(t[1]) >= 2 then first_name := t[1]; end if;
  if array_length(t,1) >= 2 and length(t[array_length(t,1)]) >= 2 then last_name := t[array_length(t,1)]; end if;
end $$;

-- Fill the match details on each new queue row. Never blocks the insert.
create or replace function public.fill_meta_event_match_details()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare p record; v_name text; np record;
begin
  begin
    select pt.full_name, pt.gender, pt.dob, pt.area into p from public.patients pt where pt.id = new.patient_id;
    v_name := coalesce(nullif(trim(p.full_name),''),
                       (select l.lead_name from public.crm_leads l where l.id = coalesce(new.lead_id, new.source_lead_id)));
    select * into np from public.meta_name_parts(v_name);
    new.first_name := coalesce(new.first_name, np.first_name);
    new.last_name  := coalesce(new.last_name, np.last_name);
    new.gender := coalesce(new.gender, case lower(trim(p.gender)) when 'male' then 'm' when 'm' then 'm'
                                                               when 'female' then 'f' when 'f' then 'f' end);
    -- Most stored birth dates are worked out from age (set to Jan 1); only real dates are sent.
    if new.dob is null and p.dob is not null and not (extract(month from p.dob) = 1 and extract(day from p.dob) = 1)
       and p.dob between date '1920-01-01' and current_date - 365 then
      new.dob := p.dob;
    end if;
    new.city := coalesce(new.city, (select m.city from public.meta_city_map m
                                    where m.area_key = lower(regexp_replace(trim(coalesce(p.area,'')), '\s+', ' ', 'g'))));
  exception when others then
    null;
  end;
  return new;
end $$;

drop trigger if exists trg_fill_meta_event_match_details on public.meta_offline_conversion_queue;
create trigger trg_fill_meta_event_match_details
  before insert on public.meta_offline_conversion_queue
  for each row execute function public.fill_meta_event_match_details();

-- Paid return visits: each later visit day within 60 days of the first paid visit, one event per day,
-- with that day's paid amount. Sent as the custom event ReturnVisit so first-visit figures stay clean.
create or replace function public.build_return_visit_events()
returns integer language plpgsql set search_path = public, pg_temp as $$
declare v int := 0;
begin
  insert into public.meta_offline_conversion_queue (
    lead_id, source_lead_id, patient_id, source_path, meta_route, destination_route,
    event_name, event_time, event_id, action_source, normalized_phone, country, value, currency, status)
  select f.lead_id, f.lead_id::int, f.patient_id, 'call_center', 'route_a', 'crm',
         'ReturnVisit', least(now(), (d.visit_day + time '12:00') at time zone 'Asia/Dhaka'),
         'return-' || f.patient_id || '-' || to_char(d.visit_day, 'YYYYMMDD'),
         'offline', f.normalized_phone, 'bd', d.paid, 'BDT', 'pending'
  from (
    select distinct on (q.patient_id) q.patient_id, q.lead_id, q.normalized_phone,
           (q.event_time at time zone 'Asia/Dhaka')::date first_day
    from public.meta_offline_conversion_queue q
    where q.event_name = 'Purchase' and q.source_path = 'call_center' and q.patient_id is not null
      and q.status in ('pending','sent')
    order by q.patient_id, q.event_time
  ) f
  join lateral (
    select i.invoice_date::date visit_day, sum(i.net_bill) paid
    from public.invoices i
    where i.patient_id = f.patient_id
      and i.invoice_date::date > f.first_day and i.invoice_date::date <= f.first_day + 60
      and i.invoice_date::date >= current_date - 58
      and i.payment_status in ('paid','partial') and coalesce(i.net_bill,0) > 0
    group by 1
  ) d on true
  where not exists (select 1 from public.meta_conversion_excluded_phones x where x.phone_e164 = f.normalized_phone)
  on conflict (event_id) do nothing;
  get diagnostics v = row_count;
  return v;
end $$;
revoke all on function public.build_return_visit_events() from public, anon, authenticated;

-- Run return visits right after the daily build (5:30 AM Dhaka), before the 6 AM send.
select cron.alter_job(jobid, command := $c$set statement_timeout = '120s'; set lock_timeout = '2s'; select public.build_call_center_meta_events(7); select public.build_return_visit_events();$c$)
from cron.job where jobname = 'build-call-center-meta-events';
