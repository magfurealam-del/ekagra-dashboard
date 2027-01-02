-- Customer list audiences in Meta, uploaded through Zernio (on Magfur's "Upload both lists", Dec 31,
-- plus "add all the leads and appointments made patients from the CRM").
-- Only match keys leave (Zernio hashes them): phone, name, gender, real birth date, city.
-- Nothing about treatment, and list names say nothing about health.

create table if not exists public.meta_customer_audiences (
  list_key text primary key,
  name text not null,
  zernio_audience_id text,
  platform_audience_id text,
  last_upload_at timestamptz,
  rows_sent integer,
  last_result jsonb
);
revoke all on public.meta_customer_audiences from anon, authenticated;
grant select, insert, update, delete on public.meta_customer_audiences to service_role;
alter table public.meta_customer_audiences enable row level security;

insert into public.meta_customer_audiences (list_key, name) values
  ('paying', 'EKH_CRM_Paying_Patients'),
  ('top_spenders', 'EKH_CRM_Top_Spenders_20k'),
  ('booked_or_registered', 'EKH_CRM_Booked_or_Registered')
on conflict (list_key) do nothing;

alter table public.meta_conversion_send_requests drop constraint if exists meta_conversion_send_requests_mode_check;
alter table public.meta_conversion_send_requests add constraint meta_conversion_send_requests_mode_check
  check (mode in ('test','live','audience'));

-- One row per phone for a list, with the best patient details for that phone.
create or replace function public.meta_audience_rows(p_list text)
returns table (phone text, first_name text, last_name text, gender text, city text,
               birth_year int, birth_month int, birth_day int, external_id text)
language sql stable security definer set search_path = public, pg_temp as $$
  with spend as (
    select i.patient_id, sum(i.net_bill) spent
    from public.invoices i
    where i.payment_status in ('paid','partial') and coalesce(i.net_bill,0) > 0 and i.patient_id is not null
    group by 1
  ),
  people as (
    select p.phone_e164 phone, p.id patient_id, p.full_name, p.gender, p.dob, p.area
    from public.patients p
    where p_list in ('paying','top_spenders','booked_or_registered')
      and (p_list = 'booked_or_registered'
           or exists (select 1 from spend s where s.patient_id = p.id
                      and (p_list = 'paying' or s.spent >= 20000)))
    union all
    select l.phone_normalized, l.patient_id, l.lead_name, null, null, null
    from public.crm_leads l
    where p_list = 'booked_or_registered'
      and exists (select 1 from public.crm_appointments a where a.lead_id = l.id)
      and coalesce(l.lead_status,'') <> 'suppressed'
      and not public.is_test_crm_lead(l.lead_name, l.notes)
  ),
  one as (
    select distinct on (pe.phone) pe.*
    from people pe
    where pe.phone ~ '^\+8801[3-9][0-9]{8}$'
      and not exists (select 1 from public.meta_conversion_excluded_phones x where x.phone_e164 = pe.phone)
    order by pe.phone, (pe.gender is null), pe.patient_id nulls last
  )
  select o.phone, n.first_name, n.last_name,
         case lower(trim(o.gender)) when 'male' then 'm' when 'm' then 'm' when 'female' then 'f' when 'f' then 'f' end,
         (select m.city from public.meta_city_map m where m.area_key = lower(regexp_replace(trim(coalesce(o.area,'')), '\s+', ' ', 'g'))),
         case when o.dob is not null and not (extract(month from o.dob) = 1 and extract(day from o.dob) = 1)
               and o.dob between date '1920-01-01' and current_date - 365 then extract(year from o.dob)::int end,
         case when o.dob is not null and not (extract(month from o.dob) = 1 and extract(day from o.dob) = 1)
               and o.dob between date '1920-01-01' and current_date - 365 then extract(month from o.dob)::int end,
         case when o.dob is not null and not (extract(month from o.dob) = 1 and extract(day from o.dob) = 1)
               and o.dob between date '1920-01-01' and current_date - 365 then extract(day from o.dob)::int end,
         case when o.patient_id is not null then 'patient-' || o.patient_id end
  from one o
  left join lateral public.meta_name_parts(o.full_name) n on true
  order by o.phone;
$$;
revoke all on function public.meta_audience_rows(text) from public, anon, authenticated;
grant execute on function public.meta_audience_rows(text) to service_role;
