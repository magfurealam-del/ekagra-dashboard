-- Keep all visits for report-period leads while materializing only period appointments
-- and revenue for other report metrics. The executive view still checks duplicate
-- invoice evidence across the full appointment table before the outer filter.
-- Reuse each reporting population once per read; avoid correlated evidence scans.
CREATE OR REPLACE FUNCTION mis_internal.executive_overview(p_start_date date, p_end_date date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'mis_internal'
 SET jit=off
AS $function$
DECLARE
  v_result jsonb;
BEGIN
  -- Allow the nightly refresh_dashboard_metric_snapshot_cron job to call this via the
  -- service_role key (no auth.uid() context in that case) in addition to real admins.
  IF NOT (is_admin() OR auth.role() = 'service_role') THEN
    RAISE EXCEPTION 'Admin access required.';
  END IF;

  WITH report_leads AS MATERIALIZED (SELECT * FROM mis_internal.executive_leads),
  report_appointments AS MATERIALIZED (SELECT * FROM mis_internal.executive_appointments WHERE appointment_date BETWEEN p_start_date AND p_end_date OR lead_id IN (SELECT id FROM report_leads WHERE lead_date BETWEEN p_start_date AND p_end_date)),
  report_revenue AS MATERIALIZED (SELECT * FROM mis_internal.executive_revenue WHERE invoice_date BETWEEN p_start_date AND p_end_date)
  SELECT jsonb_build_object(
    'period_start', p_start_date,
    'period_end', p_end_date,

    'total_leads', (SELECT count(*) FROM report_leads WHERE lead_date BETWEEN p_start_date AND p_end_date),
    'booked_leads', (SELECT count(*) FROM report_leads WHERE lead_date BETWEEN p_start_date AND p_end_date AND lower(coalesce(lead_status,'')) IN ('appointment_booked','appointment done','appointment_done')),
    'suppressed_leads', (SELECT count(*) FROM report_leads WHERE lead_date BETWEEN p_start_date AND p_end_date AND lead_status = 'suppressed'),

    'by_patient_type', (
      SELECT coalesce(jsonb_agg(jsonb_build_object('type', t, 'count', cnt) ORDER BY cnt DESC), '[]'::jsonb)
      FROM (
        SELECT public.call_kpi_patient_type_label(patient_type) AS t, count(*) AS cnt
        FROM report_leads WHERE lead_date BETWEEN p_start_date AND p_end_date
        GROUP BY 1
      ) x
    ),

    'by_source',(SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY count DESC),'[]') FROM (
 SELECT source_name source,count(*) count FROM report_leads WHERE lead_date BETWEEN p_start_date AND p_end_date GROUP BY 1)s),
    'by_intake_outcome', (
      SELECT coalesce(jsonb_agg(jsonb_build_object('outcome', o, 'count', cnt) ORDER BY cnt DESC), '[]'::jsonb)
      FROM (
        SELECT
          CASE
            WHEN lower(coalesce(lead_status,'')) IN ('appointment_booked','appointment done','appointment_done') THEN 'Appointment Booked'
            WHEN lower(coalesce(lead_status,'')) LIKE '%no appointment%' OR lower(coalesce(lead_status,'')) = 'no_appointment_follow_up' THEN 'No Appointment Yet'
            WHEN lower(coalesce(lead_status,'')) LIKE '%no show%' THEN 'No-show'
            WHEN lower(coalesce(lead_status,'')) LIKE '%not interested%' THEN 'Not Interested'
            WHEN lower(coalesce(lead_status,'')) LIKE '%general inquiry%' THEN 'General Inquiry'
            WHEN lower(coalesce(lead_status,'')) = 'callback_scheduled' THEN 'Call Back Later'
            WHEN lower(coalesce(lead_status,'')) = 'suppressed' THEN 'Suppressed'
            ELSE initcap(coalesce(lead_status, 'Unspecified'))
          END AS o,
          count(*) AS cnt
        FROM report_leads WHERE lead_date BETWEEN p_start_date AND p_end_date
        GROUP BY 1
      ) x
    ),

    'by_agent', (
      SELECT coalesce(jsonb_agg(jsonb_build_object(
        'agent', agent_name, 'leads', cnt,
        'booked', booked_cnt,
        'booking_rate', round(100.0 * booked_cnt / NULLIF(cnt,0), 1)
      ) ORDER BY cnt DESC), '[]'::jsonb)
      FROM (
        SELECT agent_name, count(*) AS cnt,
               count(*) FILTER (WHERE lower(coalesce(lead_status,'')) IN ('appointment_booked','appointment done','appointment_done')) AS booked_cnt
        FROM report_leads
        WHERE lead_date BETWEEN p_start_date AND p_end_date AND agent_name IS NOT NULL
        GROUP BY agent_name
      ) x
    ),

    'by_location', (
      SELECT coalesce(jsonb_agg(jsonb_build_object('area', a, 'count', cnt) ORDER BY cnt DESC), '[]'::jsonb)
      FROM (
        SELECT coalesce(NULLIF(trim(p.area), ''), 'Unspecified') AS a, count(*) AS cnt
        FROM report_leads l
        LEFT JOIN patients p ON p.id = l.patient_id
        WHERE l.lead_date BETWEEN p_start_date AND p_end_date
        GROUP BY 1
        ORDER BY 2 DESC
        LIMIT 8
      ) x
    ),

    'total_appointments', (SELECT count(*) FROM crm_appointments WHERE appointment_date BETWEEN p_start_date AND p_end_date),

    'attended', (SELECT count(*) FROM report_appointments WHERE attended AND appointment_date BETWEEN p_start_date AND p_end_date),
    'no_shows', (SELECT count(*) FROM report_appointments WHERE explicit_no_show AND appointment_date BETWEEN p_start_date AND p_end_date),
    'cancelled', (SELECT count(*) FROM crm_appointments WHERE appointment_status='Cancelled' AND appointment_date BETWEEN p_start_date AND p_end_date),
    'show_rate', (SELECT round(100.0*count(*) FILTER(WHERE attended)/nullif(count(*) FILTER(WHERE eligible),0),1) FROM report_appointments WHERE appointment_date BETWEEN p_start_date AND p_end_date),
    'by_doctor', (
      SELECT coalesce(jsonb_agg(jsonb_build_object('doctor', doctor_service, 'count', cnt) ORDER BY cnt DESC), '[]'::jsonb)
      FROM (
        SELECT doctor_service, count(*) AS cnt
        FROM crm_appointments
        WHERE appointment_date BETWEEN p_start_date AND p_end_date AND doctor_service IS NOT NULL AND doctor_service <> ''
        GROUP BY doctor_service
        ORDER BY 2 DESC LIMIT 8
      ) x
    ),

    'by_doctor_performance', '[]'::jsonb,
    'by_service_type', (
      SELECT coalesce(jsonb_agg(jsonb_build_object('type', t, 'count', cnt) ORDER BY cnt DESC), '[]'::jsonb)
      FROM (
        SELECT coalesce(NULLIF(appointment_type,''), 'Unspecified') AS t, count(*) AS cnt
        FROM crm_appointments
        WHERE appointment_date BETWEEN p_start_date AND p_end_date
        GROUP BY 1
      ) x
    ),

    'pending_callbacks', (SELECT count(*) FROM outgoing_call_queue WHERE status = 'open'),

    'daily_trend', (
      SELECT coalesce(jsonb_agg(jsonb_build_object('date', d, 'leads', leads_cnt, 'appointments', appt_cnt) ORDER BY d), '[]'::jsonb)
      FROM (
        SELECT gs::date AS d,
          (SELECT count(*) FROM report_leads WHERE lead_date = gs::date) AS leads_cnt,
          (SELECT count(*) FROM crm_appointments WHERE appointment_date = gs::date) AS appt_cnt
        FROM generate_series(p_start_date, p_end_date, interval '1 day') gs
      ) x
    ),

    'total_revenue',(SELECT coalesce(sum(revenue),0) FROM report_revenue WHERE invoice_date BETWEEN p_start_date AND p_end_date),
    'revenue_by_source',(SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY revenue DESC),'[]') FROM (
      SELECT l.source_name source,sum(b.revenue) revenue FROM report_revenue b
      JOIN report_leads l ON l.id::text=b.lead_id
      WHERE b.invoice_date BETWEEN p_start_date AND p_end_date GROUP BY 1)r),
    'follow_up_funnel', (
      SELECT jsonb_build_object(
        'logged', count(*),
        'reached', count(*) FILTER (WHERE NOT (
          lower(outcome) LIKE '%no response%' OR lower(outcome) LIKE '%not reach%' OR
          lower(outcome) LIKE '%switched off%' OR lower(outcome) LIKE '%call not received%' OR
          lower(outcome) LIKE '%number off%'
        )),
        'positive', count(*) FILTER (WHERE
          lower(outcome) LIKE '%appoint%' OR lower(outcome) LIKE '%problem solved%' OR
          lower(outcome) LIKE '%valo ache%' OR lower(outcome) LIKE '%ashben%' OR lower(outcome) LIKE '%aste chan%'
        )
      )
      FROM crm_follow_ups WHERE call_date BETWEEN p_start_date AND p_end_date
    ),

    'field_confirmations', (
      SELECT jsonb_build_object(
        'total', count(*),
        'by_field', coalesce((
          SELECT jsonb_agg(jsonb_build_object('field', f, 'count', cnt) ORDER BY cnt DESC)
          FROM (
            SELECT CASE operation
                     WHEN 'update_status' THEN 'Appointment Status'
                     WHEN 'update_hn' THEN 'Hospital ID'
                     WHEN 'update_hospital_id' THEN 'Hospital ID'
                     WHEN 'update_contact_info' THEN 'Patient Name / Phone'
                     ELSE operation
                   END AS f,
                   count(*) AS cnt
            FROM sync_audit_log
            WHERE source_system = 'app'
              AND table_name IN ('crm_appointments','patients')
              AND operation IN ('update_status','update_hn','update_hospital_id','update_contact_info')
              AND (created_at AT TIME ZONE 'Asia/Dhaka')::date BETWEEN p_start_date AND p_end_date
            GROUP BY 1
          ) fx
        ), '[]'::jsonb),
        'by_agent', coalesce((
          SELECT jsonb_agg(jsonb_build_object('agent', a, 'count', cnt) ORDER BY cnt DESC)
          FROM (
            SELECT coalesce(NULLIF(payload->>'changed_by',''), 'Unknown') AS a, count(*) AS cnt
            FROM sync_audit_log
            WHERE source_system = 'app'
              AND table_name IN ('crm_appointments','patients')
              AND operation IN ('update_status','update_hn','update_hospital_id','update_contact_info')
              AND (created_at AT TIME ZONE 'Asia/Dhaka')::date BETWEEN p_start_date AND p_end_date
            GROUP BY 1
          ) ax
        ), '[]'::jsonb)
      )
      FROM sync_audit_log
      WHERE source_system = 'app'
        AND table_name IN ('crm_appointments','patients')
        AND operation IN ('update_status','update_hn','update_hospital_id','update_contact_info')
        AND (created_at AT TIME ZONE 'Asia/Dhaka')::date BETWEEN p_start_date AND p_end_date
    )
  ) || jsonb_build_object(
    'contract_version',2,'timezone','Asia/Dhaka',
    'mis_verified_attended',(SELECT count(*) FROM report_appointments WHERE attended AND appointment_date BETWEEN p_start_date AND p_end_date),
    'explicit_crm_no_shows',(SELECT count(*) FROM report_appointments WHERE explicit_no_show AND appointment_date BETWEEN p_start_date AND p_end_date),
    'completed_appointments_without_mis_visit_proof',(SELECT count(*) FROM report_appointments WHERE eligible AND appointment_status='Completed' AND NOT verified AND appointment_date BETWEEN p_start_date AND p_end_date),
    'attendance',(SELECT jsonb_build_object(
      'eligible',count(*) FILTER(WHERE eligible),'verified',count(*) FILTER(WHERE attended),
      'explicit_no_show',count(*) FILTER(WHERE explicit_no_show),
      'unresolved',count(*) FILTER(WHERE eligible AND NOT attended AND NOT explicit_no_show),
      'excluded',count(*) FILTER(WHERE coalesce(appointment_status,'') IN ('Cancelled','Rescheduled')),
      'awaiting_maturity',count(*) FILTER(WHERE NOT eligible AND coalesce(appointment_status,'') NOT IN ('Cancelled','Rescheduled')),
      'evidence_conflicts',count(*) FILTER(WHERE evidence_conflict),
      'eligible_through',(statement_timestamp() AT TIME ZONE 'Asia/Dhaka')::date-2,
      'grace_full_days',1,'no_charge_evidence_available',false)
      FROM report_appointments WHERE appointment_date BETWEEN p_start_date AND p_end_date),
    'lead_cohort',(SELECT jsonb_build_object('leads',count(*),
      'with_appointment',count(*) FILTER(WHERE EXISTS(SELECT 1 FROM crm_appointments a WHERE a.lead_id=l.id AND a.appointment_status NOT IN ('Cancelled','Rescheduled'))),
      'with_verified_visit',count(*) FILTER(WHERE EXISTS(SELECT 1 FROM report_appointments a WHERE a.lead_id=l.id AND a.attended)))
      FROM report_leads l WHERE lead_date BETWEEN p_start_date AND p_end_date),
    'validation',jsonb_build_object(
      'attributed_invoice_count',(SELECT count(*) FROM report_revenue WHERE invoice_date BETWEEN p_start_date AND p_end_date),
      'attributed_leads',(SELECT count(*) FROM report_leads WHERE lead_date BETWEEN p_start_date AND p_end_date AND source_name<>'Unknown'),
      'approved_invoice_matches',(SELECT count(*) FROM public.crm_invoice_reconciliation WHERE match_status IN ('matched','approved_auto') AND invoice_date BETWEEN p_start_date AND p_end_date),
      'invoice_matches_needing_review',(SELECT count(*) FROM public.crm_invoice_reconciliation WHERE match_status LIKE 'needs_review%' AND invoice_date BETWEEN p_start_date AND p_end_date))
  ) INTO v_result;
  RETURN v_result;
END;
$function$

;

-- Additive, aggregate-only reporting. Existing v2 remains available for rollback.
CREATE OR REPLACE FUNCTION mis_internal.decision_insights(p_start date,p_end date)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' SET jit='off' AS $fn$
WITH
clock AS (SELECT (statement_timestamp() AT TIME ZONE 'Asia/Dhaka')::date today),
l AS MATERIALIZED (SELECT * FROM mis_internal.executive_leads WHERE lead_date BETWEEN p_start AND p_end),
a AS MATERIALIZED (SELECT * FROM mis_internal.executive_appointments WHERE appointment_date BETWEEN p_start AND p_end OR lead_id IN (SELECT id FROM l)),
pa AS MATERIALIZED (SELECT * FROM a WHERE appointment_date BETWEEN p_start AND p_end),
r AS MATERIALIZED (SELECT * FROM mis_internal.executive_revenue WHERE invoice_date BETWEEN p_start AND p_end),
q AS MATERIALIZED (SELECT *, (created_at AT TIME ZONE 'Asia/Dhaka')::date created_date FROM public.outgoing_call_queue WHERE status='open'),
ages AS (SELECT * FROM (VALUES (0,'0–7 days'),(1,'8–14 days'),(2,'15–30 days'),(3,'31+ days'),(4,'Unknown date')) t(rank,label)),
queue_age AS (SELECT CASE WHEN created_date IS NULL OR created_date>today THEN 4 WHEN today-created_date<=7 THEN 0 WHEN today-created_date<=14 THEN 1 WHEN today-created_date<=30 THEN 2 ELSE 3 END bucket,count(*) n FROM q CROSS JOIN clock GROUP BY 1),
quality_age AS (SELECT CASE WHEN today-appointment_date<=7 THEN 0 WHEN today-appointment_date<=14 THEN 1 WHEN today-appointment_date<=30 THEN 2 ELSE 3 END bucket,count(*) n FROM pa CROSS JOIN clock WHERE eligible AND NOT attended AND NOT explicit_no_show GROUP BY 1),
daily_revenue AS (SELECT invoice_date d,sum(revenue) revenue,count(*) invoices FROM r GROUP BY 1),
daily_visits AS (SELECT appointment_date d,count(*) FILTER(WHERE attended) verified,count(*) FILTER(WHERE eligible) eligible FROM pa GROUP BY 1),
first_visit AS MATERIALIZED (
 SELECT l.id,l.source_name,l.lead_date,min(a.appointment_date) FILTER(WHERE a.appointment_status NOT IN ('Cancelled','Rescheduled') AND a.appointment_date>=l.lead_date) first_date, min(a.appointment_date) FILTER(WHERE a.attended AND a.appointment_date>=l.lead_date) first_verified_date
 FROM l LEFT JOIN a ON a.lead_id=l.id GROUP BY l.id,l.source_name,l.lead_date
),
cohort_rows AS MATERIALIZED (
 SELECT h.horizon,l.id,l.source_name,la.meta_campaign_id campaign_id,coalesce(nullif(la.meta_campaign_name,''),la.meta_campaign_id) campaign_name,
 l.lead_date+h.horizon<=clock.today-2 mature,
 coalesce(f.first_date<=l.lead_date+h.horizon,false) scheduled,
 coalesce(f.first_verified_date<=l.lead_date+h.horizon,false) verified
 FROM l JOIN first_visit f ON f.id=l.id CROSS JOIN (VALUES(7),(14),(30)) h(horizon) CROSS JOIN clock
 LEFT JOIN LATERAL (SELECT meta_campaign_id,meta_campaign_name FROM public.lead_attribution WHERE lead_id=l.id ORDER BY created_at,id LIMIT 1) la ON true
),
source_cohorts AS (SELECT horizon,source_name,count(*) FILTER(WHERE mature) contacts,count(*) FILTER(WHERE NOT mature) immature,count(*) FILTER(WHERE mature AND scheduled) scheduled,count(*) FILTER(WHERE mature AND verified) verified FROM cohort_rows GROUP BY 1,2),
campaign_cohorts AS (SELECT horizon,campaign_id,max(campaign_name) name,count(*) FILTER(WHERE mature) contacts,count(*) FILTER(WHERE NOT mature) immature,count(*) FILTER(WHERE mature AND scheduled) scheduled,count(*) FILTER(WHERE mature AND verified) verified FROM cohort_rows WHERE campaign_id IS NOT NULL GROUP BY 1,2),
cohort_totals AS (SELECT h.horizon,count(c.id) FILTER(WHERE mature) contacts,count(c.id) FILTER(WHERE NOT mature) immature,count(c.id) FILTER(WHERE mature AND scheduled) scheduled,count(c.id) FILTER(WHERE mature AND verified) verified FROM (VALUES(7),(14),(30))h(horizon) LEFT JOIN cohort_rows c USING(horizon) GROUP BY 1),
delays AS (SELECT source_name,count(*) contacts,count(first_date) scheduled,percentile_cont(0.5) WITHIN GROUP(ORDER BY first_date-lead_date) median_days,percentile_cont(0.75) WITHIN GROUP(ORDER BY first_date-lead_date) p75_days FROM first_visit GROUP BY 1),
ad_eligible AS (SELECT la.meta_campaign_id campaign_id,la.meta_ad_id ad_id,count(*) FILTER(WHERE pa.eligible) eligible,count(*) FILTER(WHERE pa.eligible AND NOT pa.attended AND NOT pa.explicit_no_show) unresolved FROM pa JOIN public.lead_attribution la ON la.lead_id=pa.lead_id WHERE la.meta_campaign_id IS NOT NULL GROUP BY 1,2)
SELECT jsonb_build_object(
 'daily',coalesce((SELECT jsonb_agg(jsonb_build_object('date',g.day::date,'revenue',coalesce(dr.revenue,0),'invoices',coalesce(dr.invoices,0),'verified',CASE WHEN g.day::date<=clock.today-2 THEN coalesce(dv.verified,0) END,'eligible',CASE WHEN g.day::date<=clock.today-2 THEN coalesce(dv.eligible,0) END) ORDER BY g.day) FROM generate_series(p_start::timestamp,p_end::timestamp,interval '1 day')g(day) CROSS JOIN clock LEFT JOIN daily_revenue dr ON dr.d=g.day::date LEFT JOIN daily_visits dv ON dv.d=g.day::date),'[]'::jsonb),
 'cohorts',(SELECT jsonb_agg(jsonb_build_object('horizon',ct.horizon,'contacts',ct.contacts,'immature',ct.immature,'scheduled',ct.scheduled,'verified',ct.verified,
 'sources',coalesce((SELECT jsonb_agg(jsonb_build_object('name',source_name,'contacts',contacts,'immature',immature,'scheduled',scheduled,'verified',verified) ORDER BY contacts DESC,source_name) FROM source_cohorts sc WHERE sc.horizon=ct.horizon),'[]'::jsonb),
 'campaigns',coalesce((SELECT jsonb_agg(jsonb_build_object('id',campaign_id,'name',name,'contacts',contacts,'immature',immature,'scheduled',scheduled,'verified',verified) ORDER BY contacts DESC,campaign_id) FROM campaign_cohorts cc WHERE cc.horizon=ct.horizon),'[]'::jsonb)) ORDER BY ct.horizon) FROM cohort_totals ct),
 'delays',coalesce((SELECT jsonb_agg(jsonb_build_object('name',source_name,'contacts',contacts,'scheduled',scheduled,'median_days',median_days,'p75_days',p75_days) ORDER BY contacts DESC,source_name) FROM delays),'[]'::jsonb),
 'queue',jsonb_build_object('total',(SELECT count(*) FROM q),'age',(SELECT jsonb_agg(jsonb_build_object('label',ages.label,'count',coalesce(qa.n,0)) ORDER BY ages.rank) FROM ages LEFT JOIN queue_age qa ON qa.bucket=ages.rank),
 'categories',coalesce((SELECT jsonb_agg(jsonb_build_object('label',category,'count',n) ORDER BY n DESC,category) FROM (SELECT coalesce(nullif(category,''),'Unknown') category,count(*) n FROM q GROUP BY 1)t),'[]'::jsonb)),
 'attempt_outcomes',coalesce((SELECT jsonb_agg(jsonb_build_object('label',label,'count',n) ORDER BY n DESC,label) FROM (SELECT coalesce(nullif(outcome_code,''),'Unspecified') label,count(*) n FROM public.outgoing_call_attempts WHERE (called_at AT TIME ZONE 'Asia/Dhaka')::date BETWEEN p_start AND p_end AND status<>'pending' GROUP BY 1)t),'[]'::jsonb),
 'quality',jsonb_build_object('age',(SELECT jsonb_agg(jsonb_build_object('label',ages.label,'count',coalesce(qa.n,0)) ORDER BY ages.rank) FROM ages LEFT JOIN quality_age qa ON qa.bucket=ages.rank WHERE ages.rank<4),
 'reasons',coalesce((SELECT jsonb_agg(jsonb_build_object('label',label,'count',n) ORDER BY n DESC,label) FROM (SELECT CASE WHEN evidence_conflict THEN 'Conflicting invoice evidence' WHEN appointment_status='Completed' THEN 'Completed without qualifying evidence' WHEN appointment_status='No-show' THEN 'No-show with conflicting visit evidence' ELSE 'Outcome not finalized' END label,count(*) n FROM pa WHERE eligible AND NOT attended AND NOT explicit_no_show GROUP BY 1)t),'[]'::jsonb)),
 'attribution',jsonb_build_object('known_source',(SELECT count(*) FROM l WHERE source_name<>'Unknown'),'unknown_source',(SELECT count(*) FROM l WHERE source_name='Unknown'),
 'review_reasons',coalesce((SELECT jsonb_agg(jsonb_build_object('label',match_status,'count',n) ORDER BY n DESC,match_status) FROM (SELECT match_status,count(*) n FROM public.crm_invoice_reconciliation WHERE invoice_date BETWEEN p_start AND p_end AND match_status LIKE 'needs_review%' GROUP BY 1)t),'[]'::jsonb),
 'fields',jsonb_build_array(jsonb_build_object('label','Source recorded','count',(SELECT count(*) FROM l WHERE source_name<>'Unknown')),
 jsonb_build_object('label','Patient type recorded','count',(SELECT count(*) FROM l WHERE public.call_kpi_patient_type_label(patient_type) IN('New','Old'))),
 jsonb_build_object('label','Agent recorded','count',(SELECT count(*) FROM l WHERE nullif(trim(agent_name),'') IS NOT NULL)))),
 'ad_eligible',coalesce((SELECT jsonb_agg(to_jsonb(ad_eligible)) FROM ad_eligible),'[]'::jsonb)
);
$fn$;
