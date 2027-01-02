-- Results for each Meta ad, day by day: Meta's spend and chats (pulled daily from Zernio at
-- 4:30 AM), joined with the CRM's leads, bookings, first paid visits and revenue for leads that
-- carry that ad's id. On Magfur's "Build it" (Jan 2). Counts and money only, no patient details.

create table if not exists public.meta_ad_results_daily (
  result_date date not null,
  platform_ad_id text not null,
  spend numeric not null default 0,
  impressions bigint not null default 0,
  clicks bigint not null default 0,
  meta_chats numeric not null default 0,
  crm_chats int not null default 0,
  leads int not null default 0,
  booked int not null default 0,
  first_visits int not null default 0,
  first_revenue numeric not null default 0,
  repeat_revenue numeric not null default 0,
  meta_reported jsonb not null default '{}'::jsonb,
  refreshed_at timestamptz not null default now(),
  primary key (result_date, platform_ad_id)
);
alter table public.meta_ad_results_daily enable row level security;
revoke all on public.meta_ad_results_daily from public, anon;
grant select on public.meta_ad_results_daily to authenticated;
drop policy if exists meta_ad_results_admin_read on public.meta_ad_results_daily;
create policy meta_ad_results_admin_read on public.meta_ad_results_daily for select to authenticated using (public.is_admin());

create or replace function public.refresh_meta_ad_results(p_days int default 90)
returns int language plpgsql security definer
set search_path = public, pg_temp set statement_timeout = '60s' set lock_timeout = '2s'
as $$
declare v_from date := (now() at time zone 'Asia/Dhaka')::date - greatest(1, least(p_days, 180)); v_n int;
begin
  create temp table _ad_leads on commit drop as
  select l.id, l.patient_id, l.phone_normalized, (l.created_at at time zone 'Asia/Dhaka')::date as d,
         coalesce(l.validated_meta_ad_id, l.meta_ad_id, l.chat_ad_id, l.pasted_ad_id, zc.first_meta_ad_id) as ad
    from crm_leads l
    left join lateral (select c.first_meta_ad_id from zernio_conversations c
                        where c.crm_lead_id = l.id and c.first_meta_ad_id is not null
                        order by c.first_ad_seen_at nulls last limit 1) zc on true
   where l.created_at >= v_from::timestamp at time zone 'Asia/Dhaka'
     and coalesce(l.lead_status, '') <> 'suppressed'
     and not coalesce(public.is_test_crm_lead(l.lead_name, l.notes), false);
  delete from _ad_leads where ad is null or ad !~ '^[0-9]{6,}$';

  create temp table _ad_inv on commit drop as
  with m as (
    select t.id as lead_id, t.d, i.id as inv_id, i.invoice_date, coalesce(i.net_bill, 0) as net_bill, 1 as rnk
      from _ad_leads t join invoices i on i.patient_id = t.patient_id and i.invoice_date >= t.d
     where t.patient_id is not null and i.reconciliation_status = 'matched' and coalesce(i.invoice_status, '') not in ('void', 'cancelled')
    union all
    select t.id, t.d, i.id, i.invoice_date, coalesce(i.net_bill, 0), 2
      from _ad_leads t join invoices i on i.patient_phone = '0' || substr(t.phone_normalized, 5) and i.invoice_date >= t.d
     where t.phone_normalized ~ '^\+8801[0-9]{9}$'
       and not exists (select 1 from meta_conversion_excluded_phones x where x.phone_e164 = t.phone_normalized)
       and i.reconciliation_status = 'matched' and coalesce(i.invoice_status, '') not in ('void', 'cancelled')
  )
  select distinct on (inv_id) lead_id, invoice_date, net_bill from m order by inv_id, rnk, d desc, lead_id;

  delete from public.meta_ad_results_daily where result_date >= v_from;

  insert into public.meta_ad_results_daily (result_date, platform_ad_id, spend, impressions, clicks, meta_chats,
    crm_chats, leads, booked, first_visits, first_revenue, repeat_revenue, meta_reported, refreshed_at)
  with meta as (
    select d.metric_date as dt, a.platform_ad_id as ad, sum(coalesce(d.spend, 0)) as spend,
           sum(coalesce(d.impressions, 0))::bigint as impressions, sum(coalesce(d.clicks, 0))::bigint as clicks,
           sum(coalesce(d.messaging_conversations_started, 0)) as meta_chats
      from zernio_ad_metrics_daily d join zernio_ads a on a.zernio_ad_id = d.zernio_ad_id
     where d.metric_date >= v_from and a.platform_ad_id is not null
     group by 1, 2
  ),
  reported as (
    -- What Meta credits to the ad from our events: leads, bookings, paid visits, the hotline counts.
    select dt, ad, jsonb_object_agg(k, v) as rep from (
      select d.metric_date as dt, a.platform_ad_id as ad, e.key as k, sum((e.value)::numeric) as v
        from zernio_ad_metrics_daily d join zernio_ads a on a.zernio_ad_id = d.zernio_ad_id
        cross join lateral jsonb_each_text(coalesce(d.conversions_by_type, '{}'::jsonb)) e
       where d.metric_date >= v_from and e.value ~ '^[0-9.]+$'
         and e.key not like 'onsite_conversion.messaging%'
         and (e.key ~ '(lead|schedule|purchase|offline|custom)')
       group by 1, 2, 3) r
     group by 1, 2
  ),
  chats as (
    select (c.first_ad_seen_at at time zone 'Asia/Dhaka')::date as dt, c.first_meta_ad_id as ad, count(*)::int as n
      from zernio_conversations c
     where c.platform = 'facebook' and c.first_meta_ad_id is not null and c.first_ad_seen_at >= v_from::timestamp at time zone 'Asia/Dhaka'
     group by 1, 2
  ),
  per_lead as (
    select t.id, t.d, t.ad,
           exists (select 1 from crm_appointments ap where ap.lead_id = t.id and coalesce(ap.appointment_status, '') not in ('Cancelled', 'Rescheduled')) as booked,
           f.first_date, f.first_rev, f.repeat_rev
      from _ad_leads t
      left join lateral (
        select min(invoice_date) as first_date,
               sum(net_bill) filter (where invoice_date = (select min(invoice_date) from _ad_inv z where z.lead_id = t.id)) as first_rev,
               sum(net_bill) filter (where invoice_date > (select min(invoice_date) from _ad_inv z where z.lead_id = t.id)) as repeat_rev
          from _ad_inv v where v.lead_id = t.id) f on true
  ),
  crm as (
    select d as dt, ad, count(*)::int as leads, count(*) filter (where booked)::int as booked,
           count(*) filter (where first_date is not null)::int as first_visits,
           coalesce(sum(first_rev), 0) as first_revenue, coalesce(sum(repeat_rev), 0) as repeat_revenue
      from per_lead group by 1, 2
  ),
  keys as (
    select dt, ad from meta union select dt, ad from chats union select dt, ad from crm
  )
  select k.dt, k.ad, coalesce(m.spend, 0), coalesce(m.impressions, 0), coalesce(m.clicks, 0), coalesce(m.meta_chats, 0),
         coalesce(ch.n, 0), coalesce(c.leads, 0), coalesce(c.booked, 0), coalesce(c.first_visits, 0),
         coalesce(c.first_revenue, 0), coalesce(c.repeat_revenue, 0), coalesce(r.rep, '{}'::jsonb), now()
    from keys k
    left join meta m on m.dt = k.dt and m.ad = k.ad
    left join reported r on r.dt = k.dt and r.ad = k.ad
    left join chats ch on ch.dt = k.dt and ch.ad = k.ad
    left join crm c on c.dt = k.dt and c.ad = k.ad;
  get diagnostics v_n = row_count;
  return v_n;
end $$;
revoke all on function public.refresh_meta_ad_results(int) from public, anon, authenticated;

-- One call for the dashboard or a question in chat: each ad's totals for a date range, with how
-- many of the period's leads carry an ad at all (so the per-ad numbers are read with that in mind).
drop function if exists public.get_meta_ad_results(date, date);
create or replace function public.get_meta_ad_results(p_start date, p_end date, p_ad_account text default 'act_700609876173906')
returns jsonb language plpgsql stable security definer
set search_path = public, pg_temp set statement_timeout = '8s'
as $$
declare v_out jsonb;
begin
  if not public.is_admin() then return jsonb_build_object('error', 'admins_only'); end if;
  with r as (
    select platform_ad_id, sum(spend) spend, sum(impressions) impressions, sum(clicks) clicks, sum(meta_chats) meta_chats,
           sum(crm_chats) crm_chats, sum(leads) leads, sum(booked) booked, sum(first_visits) first_visits,
           sum(first_revenue) first_revenue, sum(repeat_revenue) repeat_revenue, max(refreshed_at) refreshed_at
      from public.meta_ad_results_daily where result_date between p_start and p_end group by 1
  ),
  rep as (
    select platform_ad_id, jsonb_object_agg(k, v) rep from (
      select platform_ad_id, e.key k, sum(e.value::numeric) v
        from public.meta_ad_results_daily, jsonb_each_text(meta_reported) e
       where result_date between p_start and p_end group by 1, 2) x group by 1
  ),
  named as (
    select distinct on (a.platform_ad_id) a.platform_ad_id, a.platform_ad_account_id, a.ad_name, a.adset_name, a.campaign_name, a.ad_status
      from zernio_ads a order by a.platform_ad_id, a.synced_at desc nulls last
  ),
  cov as (
    select count(*) total,
           count(*) filter (where coalesce(l.validated_meta_ad_id, l.meta_ad_id, l.chat_ad_id, l.pasted_ad_id) is not null
                             or exists (select 1 from zernio_conversations c where c.crm_lead_id = l.id and c.first_meta_ad_id is not null)) with_ad
      from crm_leads l
     where (l.created_at at time zone 'Asia/Dhaka')::date between p_start and p_end
       and coalesce(l.lead_status, '') <> 'suppressed'
  )
  select jsonb_build_object(
    'start_date', p_start, 'end_date', p_end, 'ad_account', p_ad_account, 'currency_spend', 'USD', 'currency_revenue', 'BDT',
    'refreshed_at', (select max(refreshed_at) from r),
    'leads_total', (select total from cov), 'leads_with_ad', (select with_ad from cov),
    'ads', coalesce(jsonb_agg(jsonb_build_object(
        'ad_id', r.platform_ad_id, 'ad_name', n.ad_name, 'adset_name', n.adset_name, 'campaign_name', n.campaign_name,
        'status', n.ad_status, 'spend', round(r.spend, 2), 'impressions', r.impressions, 'clicks', r.clicks,
        'meta_chats', r.meta_chats, 'crm_chats', r.crm_chats, 'leads', r.leads, 'booked', r.booked,
        'first_visits', r.first_visits, 'first_revenue', r.first_revenue, 'repeat_revenue', r.repeat_revenue,
        'cost_per_lead', case when r.leads > 0 then round(r.spend / r.leads, 2) end,
        'cost_per_first_visit', case when r.first_visits > 0 then round(r.spend / r.first_visits, 2) end,
        'meta_reported', coalesce(rp.rep, '{}'::jsonb))
      order by r.spend desc), '[]'::jsonb))
  into v_out
  from r left join named n on n.platform_ad_id = r.platform_ad_id left join rep rp on rp.platform_ad_id = r.platform_ad_id
  where p_ad_account is null or n.platform_ad_account_id = p_ad_account or n.platform_ad_id is null;
  return v_out;
end $$;
revoke all on function public.get_meta_ad_results(date, date, text) from public, anon;
grant execute on function public.get_meta_ad_results(date, date, text) to authenticated;

-- Refresh: the last 14 days every 3 hours (20 past), and the full 92 days at 5:00 AM Dhaka,
-- after Zernio's 4:30 AM pull of Meta's ad results. About 5 seconds for the full run.
select cron.schedule('refresh-meta-ad-results', '20 */3 * * *',
  $c$set statement_timeout = '60s'; set lock_timeout = '2s'; select public.refresh_meta_ad_results(14);$c$);
select cron.schedule('refresh-meta-ad-results-full', '0 23 * * *',
  $c$set statement_timeout = '90s'; set lock_timeout = '2s'; select public.refresh_meta_ad_results(92);$c$);
