'use client'

import { useEffect, useRef, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { CATEGORY_LABEL } from './types'
import { formatWebsiteRequestTime } from '@/lib/website-request-time'
import PatientContext from '@/components/patient/PatientContext'
import { reasonList } from '@/components/patient/patientVisits'
import { cleanProblemText } from '@/components/patient/keyFacts'

function recommendedAction(row: any) {
  switch (row.category) {
    case 'website_appointment_made':
      return 'New website booking request — call to confirm details and lock in a proper appointment.'
    case 'no_show_7':
    case 'no_show_14':
    case 'no_show_28':
      return 'Rebook appointment within 48 hours — timely follow-up increases conversion and patient satisfaction.'
    case 'surgery_no_show':
      return 'Confirm surgery intent and reschedule urgently — this patient was tagged for a scheduled procedure.'
    case 'healing_overdue_4w':
    case 'healing_overdue_8w':
    case 'healing_overdue_old':
      return 'Check on wound healing progress and bring the patient back in for a re-assessment.'
    case 'wound_no_appt':
    case 'screening_no_appt':
      return 'Convert this lead — offer to book a wound care / screening appointment.'
    default:
      return 'Follow up with the patient.'
  }
}

function ageFromDob(dob: string | null) {
  if (!dob) return null
  return Math.floor((Date.now() - new Date(dob).getTime()) / 3.15576e10)
}

function historyDate(attempt: Record<string, unknown>) {
  const value = attempt.relevant_date || attempt.called_at || attempt.attempted_at || attempt.created_at
  if (!value) return 'Date not recorded'
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return String(value)

  const parsed = new Date(String(value))
  return Number.isNaN(parsed.getTime())
    ? String(value)
    : parsed.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
}

export default function PatientDetailPanel({ row }: { row: any | null }) {
  const [patient, setPatient] = useState<any | null>(null)
  const [visitSummaryRaw, setVisitSummary] = useState<any | null>(null)
  const [leadResult, setLeadResult] = useState<{ queueId: string; data: any; failed: boolean } | null>(null)
  const leadLoaded = !!row && leadResult?.queueId === String(row.queue_id)
  const lead = leadLoaded ? leadResult?.data : null
  const [appointmentsRaw, setAppointments] = useState<any[]>([])
  const [originalAppt, setOriginalAppt] = useState<any | null>(null)
  const [history, setHistory] = useState<any[]>([])
  const [activityRaw, setActivity] = useState<any[]>([])
  // Which queue row the slower 'earlier records' were loaded for (they load on open).
  const [detailsFor, setDetailsFor] = useState<string | null>(null)
  const [detailsLoading, setDetailsLoading] = useState(false)
  const currentQueue = useRef<string | null>(null)
  useEffect(() => { currentQueue.current = row ? String(row.queue_id) : null }, [row])

  async function loadEarlierRecords() {
    if (!row) return
    const key = String(row.queue_id)
    if (detailsFor === key || detailsLoading) return
    setDetailsLoading(true)
    const pid = row.patient_id
    const [vs, va, ua] = await Promise.all([
      pid ? supabase.from('patient_visit_summary').select('*').eq('patient_id', pid).maybeSingle() : Promise.resolve({ data: null }),
      pid ? supabase
        .from('validated_appointments')
        .select('appointment_id, appointment_date, appointment_time, doctor_service, appointment_status, confirmation_status, validated_status, invoice_validated, matched_admission_an, matched_admission_date, notes')
        .eq('resolved_patient_id', pid)
        .order('appointment_date', { ascending: false })
        .limit(8) : Promise.resolve({ data: [] }),
      supabase
        .from('v_unified_call_center_activity')
        .select('source_table, source_id, event_date, agent_name, lead_bucket, main_reason, outcome, notes, details, possible_cross_source_duplicate')
        .or(pid ? `patient_id.eq.${pid},phone.eq.${row.phone}` : `phone.eq.${row.phone}`)
        .order('event_date', { ascending: false })
        .limit(12),
    ])
    setDetailsLoading(false)
    // Ignore answers for a patient the agent has already moved away from.
    if (currentQueue.current !== key) return
    setVisitSummary(vs.data ?? null)
    setAppointments((va.data ?? []) as typeof appointmentsRaw)
    setActivity((ua.data ?? []) as typeof activityRaw)
    setDetailsFor(key)
  }

  useEffect(() => {
    if (!row) {
      setPatient(null)
      setVisitSummary(null)
      setLeadResult(null)
      setAppointments([])
      setOriginalAppt(null)
      setHistory([])
      setActivity([])
      return
    }
    let cancelled = false
    async function load() {
      // The sheet view omits source fields. Resolve the selected queue's exact origin.
      let sourceTable = row.source_table
      let sourceId = row.source_id
      let sourceFailed = false
      if ((!sourceTable || !sourceId) && row.queue_id) {
        const { data: queue, error } = await supabase.from('outgoing_call_queue')
          .select('source_table, source_id').eq('id', row.queue_id).maybeSingle()
        sourceTable = queue?.source_table
        sourceId = queue?.source_id
        sourceFailed = !!error
      }
      // Never display the previous selection's timestamp or infer it from queue creation.
      if (sourceTable === 'crm_leads' && sourceId) {
        const { data, error } = await supabase
          .from('crm_leads')
          .select('source, campaign_name, lead_status, main_problem, agent_name, lead_bucket, urgency, notes, referral_name, created_at, no_appointment_reasons, preferred_doctor, preferred_visit_date, lead_name, phone')
          .eq('id', sourceId)
          .maybeSingle()
        if (!cancelled) setLeadResult({ queueId: String(row.queue_id), data, failed: !!error })
      } else if (!cancelled) {
        setLeadResult({ queueId: String(row.queue_id), data: null, failed: sourceFailed })
      }
      if (row.patient_id) {
        // Patient and their earlier booking load together. The visit summary and
        // checked appointments are slow under staff security rules (1-7 s), so they
        // load only when "Patient details and earlier call records" is opened.
        const [{ data: p }, { data: original }] = await Promise.all([
          supabase.from('patients').select('*').eq('id', row.patient_id).single(),
          supabase
            .from('crm_appointments')
            .select('appointment_date, appointment_time, doctor_service, appointment_type, appointment_status, confirmation_status, notes, created_by, created_at')
            .eq('patient_id', row.patient_id)
            .lte('appointment_date', row.relevant_date || new Date().toISOString().slice(0, 10))
            .order('appointment_date', { ascending: false })
            .order('created_at', { ascending: false })
            .limit(1),
        ])
        if (!cancelled) setPatient(p)
        if (!cancelled) setOriginalAppt((original && original[0]) || null)
      } else {
        setPatient(null)
        setOriginalAppt(null)
      }

      const { data: h } = await supabase
        .from('outgoing_call_history_view')
        .select('*')
        .eq('queue_id', row.queue_id)
        .order('followup_number', { ascending: false })
        .limit(5)
      if (!cancelled) setHistory(h || [])
    }
    load()
    return () => {
      cancelled = true
    }
  }, [row?.queue_id, row?.patient_id, row?.source_table, row?.source_id])

  if (!row) {
    return (
      <div className="bg-white rounded-xl border border-slate-200 h-full overflow-y-auto flex items-center justify-center text-sm text-slate-400 p-6">
        Select a patient from the queue to see their details.
      </div>
    )
  }

  // Earlier records count only for the patient they were loaded for.
  const freshDetails = detailsFor === String(row.queue_id)
  const visitSummary = freshDetails ? visitSummaryRaw : null
  const appointments = freshDetails ? appointmentsRaw : []
  const activity = freshDetails ? activityRaw : []
  const age = ageFromDob(patient?.dob)
  const submittedAt = formatWebsiteRequestTime(lead?.created_at)
      const lastReached = history.find((h) => h.called_at || h.outcome || h.status === 'called')

  return (
    <div className="bg-white rounded-xl border border-slate-200 h-full overflow-y-auto p-4 space-y-4">
      <div>
        <div className="flex items-center gap-2">
          <h3 className="font-semibold text-slate-800">{row.patient_name || 'Unknown patient'}</h3>
          {row.category === 'website_appointment_made' && (
            <span className="text-[10px] rounded px-1.5 py-0.5 bg-green-600 text-white font-semibold">🌐 Website Booking</span>
          )}
          {row.category_rank <= 4 && (
            <span className="text-[10px] rounded px-1.5 py-0.5 bg-red-100 text-red-700">High Priority</span>
          )}
        </div>
        {row.category === 'website_appointment_made' && (
          <div className="mt-2 bg-green-50 border border-green-200 rounded-md p-2.5 text-xs text-slate-700 space-y-1">
            <div className="font-semibold text-green-800">Website Appointment Request — call to confirm and schedule</div>
            <div className="my-2 rounded-md border border-green-300 bg-white px-3 py-2.5" aria-live="polite">
              <div className="text-xs font-semibold text-green-800">Submitted on website</div>
              <div className="mt-1 text-base font-bold text-slate-900">
                {submittedAt ? <time dateTime={lead.created_at}>{submittedAt}</time>
                  : !leadLoaded ? 'Loading submission time…'
                  : leadLoaded && leadResult?.failed ? 'Unable to load submission time'
                  : 'Submission time not recorded'}
              </div>
              <div className="mt-1 text-slate-500">Bangladesh time · Original request submission</div>
            </div>
            <div><span className="font-medium">Name:</span> {row.patient_name || lead?.lead_name || 'Not provided'}</div>
            <div><span className="font-medium">Phone:</span> {row.phone || lead?.phone || 'Not provided'}</div>
            <div><span className="font-medium">Problem:</span> {cleanProblemText(row.booking_main_problem || lead?.main_problem) || 'Not provided'}</div>
            <div><span className="font-medium">Requested doctor:</span> {row.doctor_service || lead?.preferred_doctor || 'Not specified'}</div>
            <div><span className="font-medium">Preferred visit day:</span> {row.booking_preferred_visit_date || lead?.preferred_visit_date || 'Not specified'}</div>
          </div>
        )}
        <div className="mt-1 text-xs text-slate-500">
          {[row.phone, row.final_location || patient?.area].filter(Boolean).join(' · ')}
        </div>
      </div>

      {/* Layout D: treatment steps and one timeline of visits, messages, calls and comments.
          It loads on its own and never delays the queries above. */}
      <PatientContext
        patientId={row.patient_id ?? null}
        phone={row.phone ?? null}
        variant="panel"
        hints={{
          problem: row.booking_main_problem || lead?.main_problem || null,
          doctor: row.doctor_service || lead?.preferred_doctor || null,
          reason: CATEGORY_LABEL[row.category] ?? row.reason ?? null,
          interest: lead?.lead_bucket && lead.lead_bucket !== 'Other' ? lead.lead_bucket : null,
        }}
        warmth={row.score_priority && Number.isFinite(Number(row.score_priority.callback_score))
          ? { score: Number(row.score_priority.callback_score), reasons: reasonList(row.score_priority.score_reasons) }
          : null}
      />

      <details className="group rounded-md border border-slate-200"
        key={String(row.queue_id)}
        onToggle={(e) => { if ((e.currentTarget as HTMLDetailsElement).open) void loadEarlierRecords() }}>
        <summary className="cursor-pointer select-none px-3 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-50">
          Patient details and earlier call records
          {detailsLoading && <span className="ml-2 font-normal text-slate-400">Loading…</span>}
        </summary>
        <div className="space-y-4 p-3 pt-1">
      <div>
        <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-slate-500 mt-2">
          <div>Patient ID: {patient?.hospital_patient_id || patient?.hn || row.patient_id || '—'}</div>
          <div>Lead type: {CATEGORY_LABEL[row.category] ?? row.category}</div>
          <div>Phone: {row.phone}</div>
          <div>Location: {row.final_location || patient?.area || '—'}</div>
          <div>
            Age / Sex: {age ?? '—'} / {patient?.gender || '—'}
          </div>
          <div>Patient type: {patient?.patient_type || '—'}</div>
          <div>Diabetes status: {patient?.diabetes_status || '—'}</div>
          <div>Healing status: {patient?.healing_status || 'Not marked'}</div>
          <div className="col-span-2">Initial call reason: {row.reason || lead?.main_problem || 'Not recorded'}</div>
          {patient?.address && <div className="col-span-2">Address: {patient.address}</div>}
          {patient?.created_at && (
            <div className="col-span-2">
              Registered since: {new Date(patient.created_at).toLocaleDateString()}
            </div>
          )}
          {(lead?.source || lead?.campaign_name) && (
            <div className="col-span-2">
              Lead source: {[lead?.source, lead?.campaign_name].filter(Boolean).join(' · ')}
            </div>
          )}
          <div>Lead bucket: {lead?.lead_bucket || 'Not recorded'}</div>
          <div>Urgency: {lead?.urgency || 'Not recorded'}</div>
          {visitSummary && (
            <>
              <div>Total visits: {visitSummary.total_visits ?? 0}</div>
              <div>Last visit: {visitSummary.last_visit_date || '—'}</div>
              {visitSummary.next_appointment_date && (
                <div className="col-span-2 text-teal-700">
                  Next appointment: {visitSummary.next_appointment_date}
                  {visitSummary.next_appointment_doctor ? ` with ${visitSummary.next_appointment_doctor}` : ''}
                </div>
              )}
            </>
          )}
          {row.category.startsWith('surgery') && patient?.surgery_flagged_at && (
            <div className="col-span-2 text-rose-700">
              Tagged for surgery on {patient.surgery_flagged_at}, no admission since
            </div>
          )}
        </div>
        {patient?.crm_notes && (
          <div className="mt-2 text-xs text-slate-500 bg-slate-50 rounded-md p-2">{patient.crm_notes}</div>
        )}
        {lead?.notes && (
          <div className="mt-2 text-xs text-slate-600 bg-amber-50 border border-amber-100 rounded-md p-2">
            <span className="font-medium">Original lead notes:</span> {lead.notes}
          </div>
        )}
        {lead?.no_appointment_reasons?.length > 0 && (
          <div className="mt-2 text-xs text-slate-600 bg-sky-50 border border-sky-100 rounded-md p-2">
            <span className="font-medium">No-appointment reasons:</span> {lead.no_appointment_reasons.join(', ')}
          </div>
        )}
      </div>

      <div>
        <h4 className="text-xs font-semibold text-slate-600 mb-1.5">Original Booking Context</h4>
        {originalAppt ? (
          <div className="bg-indigo-50 border border-indigo-100 rounded-md p-2.5 text-xs text-slate-700 space-y-1">
            <div><span className="font-medium">Booked:</span> {originalAppt.appointment_date} {originalAppt.appointment_time || ''} · {originalAppt.doctor_service || 'Doctor not recorded'}</div>
            <div><span className="font-medium">Status:</span> {originalAppt.appointment_status || 'Not recorded'} · <span className="font-medium">Type:</span> {originalAppt.appointment_type || 'Not recorded'}</div>
            <div><span className="font-medium">Booking comment:</span> {originalAppt.notes || 'No CRM comment recorded'}</div>
            {originalAppt.created_by && <div className="text-slate-500">Booked by {originalAppt.created_by}</div>}
          </div>
        ) : (
          <p className="text-xs text-slate-400">No original CRM booking record found.</p>
        )}
      </div>

      <div>
        <h4 className="text-xs font-semibold text-slate-600 mb-1.5">Last Contact</h4>
        {lastReached ? (
          <div className="bg-amber-50 border border-amber-100 rounded-md p-2.5 text-xs text-slate-700 space-y-1">
            <div><span className="font-medium">Last reached:</span> {lastReached.called_at || lastReached.relevant_date || 'Date not recorded'} · {lastReached.assigned_agent || 'Agent not recorded'}</div>
            <div><span className="font-medium">Outcome/reason:</span> {lastReached.outcome || lastReached.outcome_code || lastReached.status || 'Not recorded'}</div>
            <div><span className="font-medium">Comment:</span> {lastReached.notes || lastReached.attempt_notes || 'No comment recorded'}</div>
          </div>
        ) : (
          <p className="text-xs text-slate-400">No previous reached call recorded.</p>
        )}
      </div>

      <div>
        <h4 className="text-xs font-semibold text-slate-600 mb-1.5">Unified Call & Lead History</h4>
        {activity.length > 0 ? (
          <div className="space-y-1.5">
            {activity.map((item) => (
              <div key={`${item.source_table}-${item.source_id}`} className="bg-slate-50 rounded-md p-2 text-xs text-slate-700">
                <div className="flex justify-between gap-2">
                  <span className="font-medium">{item.event_date || 'Date not recorded'} · {item.source_table === 'crm_leads' ? 'CRM lead' : 'Call log'}</span>
                  <span className="text-slate-500">{item.agent_name || 'Agent not recorded'}</span>
                </div>
                <div>Bucket: {item.lead_bucket || 'Not recorded'} · Reason: {item.main_reason || 'Not recorded'}</div>
                <div>Outcome: {item.outcome || 'Not recorded'} · Comment: {item.notes || 'No comment recorded'}</div>
                {item.possible_cross_source_duplicate && <div className="text-amber-700 mt-0.5">Possible matching record in the other source — review before treating as a new interaction.</div>}
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-slate-400">No unified call or lead history found.</p>
        )}
      </div>

      <div>
        <h4 className="text-xs font-semibold text-slate-600 mb-1.5">① Appointment History</h4>
        {appointments.length > 0 ? (
          <div className="space-y-1.5">
            {appointments.map((appointment) => (
              <div key={appointment.appointment_id} className="bg-slate-50 rounded-md p-2.5 text-xs flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-slate-700 font-medium">{appointment.appointment_date} {appointment.appointment_time || ''} · {appointment.doctor_service || 'Service not specified'}</div>
                  <div className="text-slate-500">{appointment.notes || appointment.confirmation_status || 'No appointment comment'}</div>
                  {appointment.invoice_validated && (
                    <div className="text-emerald-700 mt-0.5">Attended — invoice matched{appointment.matched_admission_an ? ` · AN ${appointment.matched_admission_an}` : ''}{appointment.matched_admission_date ? ` · ${new Date(appointment.matched_admission_date).toLocaleDateString('en-GB')}` : ''}</div>
                  )}
                </div>
                <span className={`shrink-0 text-[10px] rounded px-1.5 py-0.5 ${appointment.invoice_validated ? 'bg-emerald-100 text-emerald-700' : appointment.validated_status === 'No-show' ? 'bg-amber-100 text-amber-700' : 'bg-slate-200 text-slate-600'}`}>
                  {appointment.invoice_validated ? 'Attended' : appointment.validated_status || appointment.appointment_status || 'Scheduled'}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-slate-400">No prior appointment on record.</p>
        )}
      </div>

      <div>
        <h4 className="text-xs font-semibold text-slate-600 mb-1.5">② Call History (last 5 attempts)</h4>
        {history.length === 0 ? (
          <p className="text-xs text-slate-400">No previous attempts yet.</p>
        ) : (
          <ul className="text-xs text-slate-600 space-y-1.5">
            {history.map((h) => (
              <li key={h.attempt_id} className="border-b border-slate-100 pb-1.5 last:border-0">
                <div className="flex justify-between">
                  <span>{historyDate(h)} · {h.assigned_agent || 'Agent not recorded'}</span>
                  <span className="hidden">
                    {h.relevant_date} · {h.assigned_agent}
                  </span>
                  <span className="text-slate-500">{h.outcome || h.status}</span>
                </div>
                {h.notes && <div className="text-slate-400 mt-0.5">{h.notes}</div>}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <h4 className="text-xs font-semibold text-slate-600 mb-1.5">③ Recommended Next Action</h4>
        <div className="bg-emerald-50 border border-emerald-100 rounded-md p-2.5 text-xs text-emerald-800">
          {recommendedAction(row)}
        </div>
      </div>
        </div>
      </details>
    </div>
  )
}
