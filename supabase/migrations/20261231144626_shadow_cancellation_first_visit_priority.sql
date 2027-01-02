-- Cancellations: patients with no first visit get +25 (was +25 for in treatment), same priority as no-shows.
-- Every row carries a patient stage so agents can tell new, mid-treatment and returning patients apart.
create or replace view mis_internal.vw_shadow_callback_list as
with today as (select (now() at time zone 'Asia/Dhaka')::date d),
base as (
  select o.*, t.d - o.appointment_date days_since,
    case when o.effective_status='No-show' then 'no_show' else 'cancelled' end callback_kind
  from mis_internal.appointment_outcomes_shadow o cross join today t
  where o.patient_id is not null and o.appointment_date < t.d and o.appointment_date >= t.d - 30
    and (o.effective_status='No-show' or (o.effective_status='Cancelled' and o.reason not like 'cancelled and rebooked%'))
), f as (
  select b.*,
    lower(coalesce(b.evidence->>'confirmation',''))='confirmed'
      or exists(select 1 from public.appointment_confirmation_calls c where c.appointment_id=b.crm_appointment_id and c.outcome='confirmed') confirmed,
    exists(select 1 from public.appointment_confirmation_calls c where c.appointment_id=b.crm_appointment_id and c.outcome='wants_reschedule') wants_reschedule,
    greatest(
      (select max(i.invoice_date) from public.invoices i where i.patient_id=b.patient_id and i.source_system='mis_report' and i.net_bill>0
        and i.invoice_status='final' and i.invoice_type in ('daycare','ipd') and i.invoice_date < b.appointment_date),
      (select max(x.appointment_date) from mis_internal.appointment_outcomes_shadow x where x.patient_id=b.patient_id
        and x.effective_status='Completed' and x.appointment_date < b.appointment_date)) last_visit_date,
    (select count(*) from mis_internal.appointment_outcomes_shadow x where x.patient_id=b.patient_id and x.effective_status='Cancelled'
      and x.appointment_date between b.appointment_date-30 and b.appointment_date) cancels_30d,
    coalesce(b.evidence->>'appointment_type','') atype,
    p.messenger_score chat_score, p.messenger_grade chat_grade
  from base b left join public.patients p on p.id=b.patient_id
), staged as (
  select f.*,
    f.last_visit_date >= f.appointment_date-60 in_treatment,
    case when f.last_visit_date is null and f.atype !~* '(dressing|follow|therapy|surgery|vacuarc|report)' then 'first_visit_pending'
         when f.last_visit_date is null then 'returning'
         when f.last_visit_date >= f.appointment_date-60 then 'mid_treatment'
         else 'returning' end patient_stage
  from f
), scored as (
  select s.*,
    case when callback_kind='no_show' then
      (case when days_since<=3 then 60 when days_since<=7 then 50 when days_since<=14 then 35 when days_since<=30 then 20 else 10 end
       + case when patient_stage='first_visit_pending' then 20 else 0 end
       + case when confirmed then 20 else 0 end + case when wants_reschedule then 10 else 0 end)
    else least(100, greatest(0,
       (case when days_since<=3 then 30 when days_since<=7 then 25 when days_since<=14 then 18 else 10 end)
       + case when patient_stage='first_visit_pending' then 25 else 0 end
       + case when atype ~* '(dressing|follow|therapy|surgery|vacuarc)' then 15 when atype ~* 'consult' then 10 else 0 end
       + case when confirmed then 10 else 0 end
       + case when chat_score>=60 then 15 when chat_score>=30 then 8 else 0 end
       - case when cancels_30d>=2 then 10 else 0 end)) end callback_score,
    concat_ws('; ', days_since||' days ago',
      case when patient_stage='first_visit_pending' then 'first visit not done yet'
           when patient_stage='mid_treatment' then 'in treatment' end,
      case when confirmed then 'had confirmed' end,
      case when wants_reschedule then 'asked to reschedule' end,
      case when chat_score is not null then 'chat '||chat_score end,
      case when callback_kind='cancelled' and cancels_30d>=2 then 'cancelled '||cancels_30d||' times in 30 days' end) score_reasons,
    exists(select 1 from mis_internal.appointment_outcomes_shadow l where l.patient_id=s.patient_id and l.appointment_date>s.appointment_date
      and l.effective_status in ('Completed','Booked','Awaiting MIS')) has_later_visit_or_booking,
    exists(select 1 from public.outgoing_call_queue q where q.patient_id=s.patient_id and q.status='open') already_on_call_list
  from staged s
)
select distinct on (patient_id) outcome_key, source, external_appointment_id, crm_appointment_id, patient_id, appointment_date,
  days_since, callback_kind, atype appointment_type, evidence->>'doctor' doctor, callback_score, score_reasons, chat_score, chat_grade,
  has_later_visit_or_booking, already_on_call_list,
  case when has_later_visit_or_booking then 'closed: later visit or booking'
       when already_on_call_list then 'held: already on the call list'
       else 'would call' end shadow_action,
  patient_stage, last_visit_date
from scored
order by patient_id, callback_score desc, appointment_date desc;
revoke all on mis_internal.vw_shadow_callback_list from public, anon, authenticated;
