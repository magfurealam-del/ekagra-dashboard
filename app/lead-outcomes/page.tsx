'use client'

import { useCallback, useEffect, useState } from 'react'
import { useAuth } from '@/lib/AuthContext'
import { clinicDate } from '@/lib/dashboard-presentation'
import { supabase } from '@/lib/supabase'
import { REASON_LABELS, VISIT_REASON_OPTIONS, VISIT_STATE_TONES, type CallCenterAgent, type LeadVisitFunnel, type LeadVisitRow, type NoShowAppointment } from '@/lib/lead-visit-funnel'

const PAGE_SIZE = 50
const dateLabel = (date: string | null) => date ? new Date(`${date}T12:00:00+06:00`).toLocaleDateString('en-GB', { timeZone: 'Asia/Dhaka' }) : '—'
const intakeDateLabel = (timestamp: string) => new Date(timestamp).toLocaleDateString('en-GB', { timeZone: 'Asia/Dhaka' })
const percent = (part: number, total: number) => total ? `${(100 * part / total).toFixed(1)}%` : '—'

function Reason({ row }: { row: LeadVisitRow }) {
  if (row.visit_state === 'No appointment') {
    return <>{row.no_appointment_reasons?.length ? row.no_appointment_reasons.map(code => REASON_LABELS[code] ?? code).join(', ') : 'Reason not recorded'}</>
  }
  if (['No-show', 'Cancelled', 'Rescheduled'].includes(row.visit_state)) {
    return <>{row.visit_outcome_reason ? REASON_LABELS[row.visit_outcome_reason] ?? row.visit_outcome_reason : 'Reason not recorded'}</>
  }
  return <>—</>
}

export default function LeadOutcomesPage() {
  const { profile, loading: authLoading } = useAuth()
  const today = clinicDate()
  const [start, setStart] = useState(`${today.slice(0, 7)}-01`)
  const [end, setEnd] = useState(today)
  const [page, setPage] = useState(0)
  const [noShowPage, setNoShowPage] = useState(0)
  const [reload, setReload] = useState(0)
  const [report, setReport] = useState<LeadVisitFunnel | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [savingReason, setSavingReason] = useState<number | null>(null)
  const [savingAssignment, setSavingAssignment] = useState<number | null>(null)
  const [agents, setAgents] = useState<CallCenterAgent[]>([])
  const canRead = profile?.is_active && ['admin', 'call_center_agent'].includes(profile.role)
  const validDates = !!start && !!end && end >= start &&
    (Date.parse(`${end}T12:00:00Z`) - Date.parse(`${start}T12:00:00Z`)) / 86400000 <= 365

  const refresh = useCallback(() => setReload(value => value + 1), [])
  useEffect(() => {
    if (!canRead) return
    supabase.rpc('get_mis_no_show_agents').then(({ data, error: rpcError }) => {
      if (!rpcError && Array.isArray(data)) setAgents(data as CallCenterAgent[])
    })
  }, [canRead])
  useEffect(() => {
    if (!canRead || !validDates) return
    let active = true
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), 30000)
    setLoading(true)
    setError('')
    Promise.resolve(supabase.rpc('get_lead_visit_funnel', {
      p_start_date: start, p_end_date: end, p_offset: page * PAGE_SIZE,
      p_limit: PAGE_SIZE, p_no_show_offset: noShowPage * PAGE_SIZE,
    }).abortSignal(controller.signal))
      .then(({ data, error: rpcError }) => {
        if (!active) return
        if (rpcError) throw rpcError
        if (!data || data.version !== 1 || !Array.isArray(data.rows)) throw new Error('The lead to visit report is unavailable.')
        setReport(data as LeadVisitFunnel)
      })
      .catch((cause: { message?: string }) => { if (active) setError(cause.message ?? 'Could not load lead outcomes.') })
      .finally(() => { window.clearTimeout(timer); if (active) setLoading(false) })
    return () => { active = false; controller.abort(); window.clearTimeout(timer) }
  }, [canRead, validDates, start, end, page, noShowPage, reload])

  async function saveReason(row: LeadVisitRow, reason: string) {
    if (!row.appointment_id) return
    setSavingReason(row.appointment_id)
    setError('')
    const { error: rpcError } = await supabase.rpc('set_appointment_visit_outcome_reason', {
      p_appointment_id: row.appointment_id, p_reason: reason || null,
    })
    setSavingReason(null)
    if (rpcError) { setError(rpcError.message); return }
    refresh()
  }

  async function saveMissedReason(row: NoShowAppointment, reason: string) {
    setSavingReason(row.appointment_id)
    setError('')
    const { error: rpcError } = await supabase.rpc('set_appointment_visit_outcome_reason', {
      p_appointment_id: row.appointment_id, p_reason: reason || null,
    })
    setSavingReason(null)
    if (rpcError) { setError(rpcError.message); return }
    refresh()
  }

  async function assignMissedVisit(row: NoShowAppointment, agentId: string) {
    setSavingAssignment(row.appointment_id)
    setError('')
    const { error: rpcError } = await supabase.rpc('assign_mis_no_show_followup', {
      p_appointment_id: row.appointment_id, p_agent_id: agentId || null,
    })
    setSavingAssignment(null)
    if (rpcError) { setError(rpcError.message); return }
    refresh()
  }

  if (authLoading) return <p className="p-6 text-slate-600">Loading access…</p>
  if (!canRead) return <p className="p-6 text-slate-600">Active staff access is required.</p>

  const summary = report?.summary
  const cards = summary ? [
    { label: 'Leads', value: summary.total_leads, note: 'Intake date in selected period' },
    { label: 'Booked', value: summary.booked_leads, note: `${percent(summary.booked_leads, summary.total_leads)} of leads` },
    { label: 'Completed · MIS', value: summary.completed_leads, note: `${percent(summary.completed_leads, summary.booked_leads)} of booked leads` },
    { label: 'No appointment', value: summary.unbooked_leads, note: 'No linked CRM booking' },
    { label: 'No-show list', value: report?.no_show_appointment_count ?? 0, note: `${summary.no_show_leads} leads from this intake cohort` },
    { label: 'Pending MIS', value: summary.pending_mis_leads, note: 'Completion reported; proof pending' },
    { label: 'Booked / awaiting visit', value: summary.booked_awaiting_visit_leads, note: 'No completed outcome yet' },
    { label: 'Cancelled / rescheduled', value: summary.cancelled_leads + summary.rescheduled_leads, note: `${summary.cancelled_leads} cancelled · ${summary.rescheduled_leads} rescheduled` },
  ] : []

  return <main className="space-y-5 pb-16">
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-2xl font-semibold text-slate-950">Lead to visit outcomes</h1>
        <p className="mt-1 text-sm text-slate-600">One shared view for management and the call center. Completed requires exact clinical MIS proof.</p>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs font-medium text-slate-600">From<input type="date" value={start} onChange={event => { setStart(event.target.value); setPage(0); setNoShowPage(0) }} className="mt-1 block rounded-md border px-2 py-2 text-sm" /></label>
        <label className="text-xs font-medium text-slate-600">Through<input type="date" value={end} onChange={event => { setEnd(event.target.value); setPage(0); setNoShowPage(0) }} className="mt-1 block rounded-md border px-2 py-2 text-sm" /></label>
        <button type="button" onClick={refresh} className="rounded-md border px-3 py-2 text-sm font-medium text-teal-800 hover:bg-teal-50">Refresh</button>
      </div>
    </div>
    <p className="rounded-lg border border-sky-200 bg-sky-50 p-3 text-sm text-sky-950">
      Lead totals use intake dates; the no-show list uses appointment dates. A lead with no linked booking stays No appointment. A past booking enters the no-show list when staff recorded No-show, or when a published MIS report covers the date without a verified completion or reschedule. A verified same-day booking prevents a duplicate no-show. Reasons are staff-recorded and otherwise shown as unrecorded.
    </p>
    {!validDates && <p role="alert" className="text-sm text-rose-700">Choose a valid range of at most 366 days.</p>}
    {error && <p role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">{error}</p>}
    {loading && <p role="status" className="text-sm text-slate-600">Loading outcomes…</p>}
    {!loading && summary && <>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {cards.map(card => <div key={card.label} className="rounded-xl border bg-white p-4"><p className="text-sm text-slate-600">{card.label}</p><p className="mt-1 text-3xl font-semibold tabular-nums">{card.value.toLocaleString()}</p><p className="mt-1 text-xs text-slate-500">{card.note}</p></div>)}
      </div>
      <section className="overflow-hidden rounded-xl border bg-white">
        <div className="border-b p-4">
          <h2 className="font-semibold">Priority no-show callback list</h2>
          <p className="mt-1 text-xs text-slate-600">Appointments dated in the selected period · MIS published through {dateLabel(report?.mis_covered_through ?? null)}. Score = recency (10–60) + pre-visit confirmation (20) + reschedule request (10). This ranks callback work; it is not a prediction of patient behavior.</p>
        </div>
        <div className="overflow-x-auto"><table className="w-full text-left text-sm">
          <thead className="bg-slate-50 text-xs uppercase text-slate-600"><tr><th className="p-3">Priority</th><th className="p-3">Patient / lead</th><th className="p-3">Missed visit</th><th className="p-3">Basis</th><th className="p-3">Reason</th><th className="p-3">Assign callback</th></tr></thead>
          <tbody>{report?.no_show_rows.map(row => <tr key={row.appointment_id} className="border-t align-top">
            <td className="p-3"><span className="rounded-full bg-rose-100 px-2 py-1 font-semibold text-rose-800">{row.priority_score}</span><p className="mt-1 text-xs text-slate-500">{row.days_since} days ago{row.previsit_confirmed ? ' · confirmed' : ''}{row.asked_to_reschedule ? ' · asked to reschedule' : ''}</p></td>
            <td className="p-3"><p className="font-medium">{row.patient_id ? <a className="text-teal-800 underline" href={`/patients/${row.patient_id}`}>{row.patient_name}</a> : row.patient_name}</p><p className="mt-1 text-xs text-slate-600">{row.phone ? <a className="text-teal-800 underline" href={`tel:${row.phone}`}>{row.phone}</a> : 'No phone'}{row.lead_id ? ` · Lead #${row.lead_id}` : ''}</p></td>
            <td className="p-3 whitespace-nowrap">{dateLabel(row.appointment_date)}{row.appointment_time ? ` · ${row.appointment_time}` : ''}<p className="text-xs text-slate-500">{row.doctor_service || 'Doctor not recorded'}</p></td>
            <td className="p-3 text-xs"><p>{row.classification_basis}</p><p className="mt-1 text-slate-500">CRM outcome: {row.raw_status || 'Not recorded'}</p></td>
            <td className="p-3"><p className="text-xs">{row.visit_outcome_reason ? REASON_LABELS[row.visit_outcome_reason] ?? row.visit_outcome_reason : 'Reason not recorded'}</p><select aria-label={`Reason for missed appointment ${row.appointment_id}`} value={row.visit_outcome_reason || ''} disabled={savingReason === row.appointment_id} onChange={event => saveMissedReason(row, event.target.value)} className="mt-2 w-full min-w-36 rounded border bg-white px-2 py-1.5 text-xs"><option value="">Not recorded</option>{VISIT_REASON_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select></td>
            <td className="p-3"><select aria-label={`Assign missed appointment ${row.appointment_id}`} value={row.assigned_agent_id || ''} disabled={savingAssignment === row.appointment_id} onChange={event => assignMissedVisit(row, event.target.value)} className="w-full min-w-36 rounded border bg-white px-2 py-1.5 text-xs"><option value="">Shared / unassigned</option>{agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}</select><p className="mt-1 text-xs text-slate-500">{row.assigned_agent_name ? `Assigned to ${row.assigned_agent_name}` : 'Ready for callback'}</p></td>
          </tr>)}</tbody>
        </table></div>
        {!report?.no_show_rows.length && <p className="p-5 text-sm text-slate-600">No missed appointments in this period after applying MIS coverage and recorded outcomes.</p>}
        <div className="flex items-center justify-between border-t p-4 text-sm"><span>Page {noShowPage + 1} · {report?.no_show_appointment_count.toLocaleString()} missed appointments</span><div className="flex gap-2"><button type="button" disabled={noShowPage === 0} onClick={() => setNoShowPage(value => value - 1)} className="rounded border px-3 py-1.5 disabled:opacity-40">Previous</button><button type="button" disabled={(noShowPage + 1) * PAGE_SIZE >= (report?.no_show_appointment_count ?? 0)} onClick={() => setNoShowPage(value => value + 1)} className="rounded border px-3 py-1.5 disabled:opacity-40">Next</button></div></div>
      </section>
      <section className="rounded-xl border bg-white p-4">
        <h2 className="font-semibold">Recorded reasons</h2>
        <p className="mt-1 text-xs text-slate-600">Reasons for leads without a booking and for the latest no-show, cancellation, or reschedule. A lead can have multiple intake reasons.</p>
        <div className="mt-3 flex flex-wrap gap-2 text-sm">
          {report?.reasons.length ? report.reasons.map(item => <span key={`${item.visit_state}:${item.reason_code}`} className="rounded-full bg-slate-100 px-3 py-1">{item.visit_state}: {REASON_LABELS[item.reason_code] ?? item.reason_code} · {item.lead_count}</span>) : <span className="text-slate-500">No reasons in this period.</span>}
        </div>
      </section>
      <section className="overflow-hidden rounded-xl border bg-white">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b p-4">
          <div><h2 className="font-semibold">Leads and visit outcomes</h2><p className="text-xs text-slate-600">MIS verified completion takes precedence, then a missed visit, then the latest booking.</p></div>
          <span className="text-xs text-slate-600">Read {new Date(report!.read_at).toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' })} BDT</span>
        </div>
        <div className="overflow-x-auto"><table className="w-full text-left text-sm">
          <thead className="bg-slate-50 text-xs uppercase text-slate-600"><tr><th className="p-3">Lead</th><th className="p-3">Intake</th><th className="p-3">Appointment</th><th className="p-3">Doctor</th><th className="p-3">Outcome</th><th className="p-3">Why / reason</th></tr></thead>
          <tbody>{report?.rows.map(row => <tr key={row.lead_id} className="border-t align-top">
            <td className="p-3"><div className="font-medium">{row.patient_id ? <a className="text-teal-800 underline" href={`/patients/${row.patient_id}`}>{row.lead_name || `Lead ${row.lead_id}`}</a> : row.lead_name || `Lead ${row.lead_id}`}</div><div className="text-xs text-slate-600">{row.phone || 'No phone'} · Lead #{row.lead_id}</div></td>
            <td className="p-3 whitespace-nowrap">{intakeDateLabel(row.created_at)}</td>
            <td className="p-3 whitespace-nowrap">{dateLabel(row.appointment_date)}{row.appointment_time ? ` · ${row.appointment_time}` : ''}</td>
            <td className="p-3">{row.doctor_service || '—'}</td>
            <td className="p-3"><span className={`rounded-full px-2 py-1 text-xs font-medium ${VISIT_STATE_TONES[row.visit_state]}`}>{row.visit_state}</span></td>
            <td className="p-3"><Reason row={row} />{row.appointment_id && ['No-show', 'Cancelled', 'Rescheduled'].includes(row.visit_state) && <label className="mt-2 block text-xs text-slate-600">Record reason<select aria-label={`Reason for lead ${row.lead_id}`} value={row.visit_outcome_reason || ''} disabled={savingReason === row.appointment_id} onChange={event => saveReason(row, event.target.value)} className="mt-1 block w-full min-w-40 rounded border bg-white px-2 py-1.5 text-sm"><option value="">Not recorded</option>{VISIT_REASON_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>}</td>
          </tr>)}</tbody>
        </table></div>
        {!report?.rows.length && <p className="p-5 text-sm text-slate-600">No leads in this period.</p>}
        <div className="flex items-center justify-between border-t p-4 text-sm"><span>Page {page + 1} · {summary.total_leads.toLocaleString()} leads</span><div className="flex gap-2"><button type="button" disabled={page === 0} onClick={() => setPage(value => value - 1)} className="rounded border px-3 py-1.5 disabled:opacity-40">Previous</button><button type="button" disabled={(page + 1) * PAGE_SIZE >= summary.total_leads} onClick={() => setPage(value => value + 1)} className="rounded border px-3 py-1.5 disabled:opacity-40">Next</button></div></div>
      </section>
    </>}
  </main>
}
