'use client'

import Link from 'next/link'
import { useEffect, useMemo, useState } from 'react'
import { supabase } from '@/lib/supabase'

// Shadow preview of the automatic overnight flow: what it would add to the
// calendar, which statuses it would settle, and what it would add to patient
// records. One admin-only RPC over precomputed shadow tables; nothing here
// writes to the live CRM.

type Count = { action: string; crm?: string; n: number }
type Sample = {
  appointment: string; date: string; mysoft: string | null; patient_id: number | null; name: string | null; hn: string | null
  patient_action: string; calendar: string; crm_status: string | null; status: string; new_status: string | null
  doctor: string | null; referral: string | null
}
type Plan = {
  computed_at: string | null; rule_version: string | null
  patient: Count[] | null; calendar: Count[] | null; status: Count[] | null
  enrichment: { patients: number; new_patients: number; add_hn: number; add_phone: number; with_referral: number; fill_acquisition: number; next_booking: number } | null
  referral_types: Array<{ type: string; n: number }> | null
  samples: Sample[] | null
}

const th = 'px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-slate-500'
const td = 'px-3 py-2 align-top text-sm text-slate-800'
const dhakaDate = (d?: string | null) => d ? new Date(`${d}T00:00:00+06:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Asia/Dhaka' }) : '—'
const patientLabels: Record<string, string> = {
  HN: 'Found by HN', rubric: 'Found by the rubric', 'rubric auto': 'Found by the rubric, unsure but clear lead',
  'agent confirmed': 'Confirmed by an agent', 'new patient': 'New patient to create', retry: 'Retry next night',
}
const calendarLabels: Record<string, string> = {
  'already linked': 'Already on the calendar', 'link appointment': 'Link to an existing CRM appointment',
  'create appointment': 'Add to the calendar', 'cancel appointment': 'Cancel the CRM appointment',
  'reschedule appointment': 'Move the CRM appointment', 'history only': 'Older than 30 days, kept as history',
  'wait for patient match': 'Wait for the patient match',
}
const cap = (s: string) => s[0].toUpperCase() + s.slice(1)

export default function NightlyPlan() {
  const [data, setData] = useState<Plan | null>(null)
  const [error, setError] = useState('')
  const [calendarFilter, setCalendarFilter] = useState('all')

  useEffect(() => {
    let live = true
    void supabase.rpc('nightly_plan_shadow_summary').then(({ data: result, error: rpcError }) => {
      if (!live) return
      if (rpcError) setError('The nightly plan could not be loaded. Try again in a moment.')
      else setData(result as Plan)
    })
    return () => { live = false }
  }, [])

  // Status changes that would touch an appointment the CRM already has, grouped as "from -> to".
  const changes = useMemo(() => {
    const map = new Map<string, number>()
    for (const s of data?.status || []) {
      if (!s.crm || s.crm === 'not in CRM') continue
      const to = s.action
      if (['future', 'wait for MIS'].includes(to)) continue
      const key = `${s.crm}|${to}`
      map.set(key, (map.get(key) || 0) + s.n)
    }
    return [...map.entries()].map(([key, n]) => { const [from, to] = key.split('|'); return { from, to, n } })
      .filter(c => !(c.from === 'Completed' && c.to === 'mark completed') && !(c.from === 'No-show' && c.to === 'mark no-show') && !(c.from === 'Cancelled' && c.to === 'mark cancelled'))
      .sort((a, b) => b.n - a.n)
  }, [data])
  const samples = useMemo(() => (data?.samples || []).filter(s => calendarFilter === 'all' || s.calendar === calendarFilter), [data, calendarFilter])

  if (error) return <p className="rounded-lg bg-rose-50 p-4 text-sm text-rose-800">{error}</p>
  if (!data) return <p className="text-sm text-slate-600">Loading the nightly plan…</p>
  const e = data.enrichment

  return <section className="space-y-5">
    <p className="text-sm text-slate-600">
      What the automatic overnight flow would do with the two Mysoft reports. Nothing here has changed the live CRM. Rules: {data.rule_version || '—'}.
    </p>
    <div className="grid gap-5 lg:grid-cols-2">
      <div className="rounded-xl border border-slate-200 bg-white p-5">
        <h2 className="text-lg font-semibold">1. Finding the patient</h2>
        <table className="mt-3 min-w-full"><tbody>{(data.patient || []).map(r =>
          <tr key={r.action}><td className={td}>{patientLabels[r.action] || r.action}</td><td className={td}>{r.n.toLocaleString()}</td></tr>)}</tbody></table>
      </div>
      <div className="rounded-xl border border-slate-200 bg-white p-5">
        <h2 className="text-lg font-semibold">2. The call center calendar</h2>
        <table className="mt-3 min-w-full"><tbody>{(data.calendar || []).map(r =>
          <tr key={r.action}><td className={td}>{calendarLabels[r.action] || r.action}</td><td className={td}>{r.n.toLocaleString()}</td></tr>)}</tbody></table>
      </div>
      <div className="rounded-xl border border-slate-200 bg-white p-5">
        <h2 className="text-lg font-semibold">3. Status changes on CRM appointments</h2>
        <p className="mt-1 text-sm text-slate-600">A CRM appointment already marked Completed or Rescheduled is never changed to a no-show or a cancellation.</p>
        <table className="mt-3 min-w-full">
          <thead><tr><th className={th}>CRM says now</th><th className={th}>Nightly flow would</th><th className={th}>Appointments</th></tr></thead>
          <tbody>{changes.map(c => <tr key={`${c.from}-${c.to}`}><td className={td}>{c.from}</td><td className={td}>{cap(c.to)}</td><td className={td}>{c.n.toLocaleString()}</td></tr>)}</tbody>
        </table>
      </div>
      <div className="rounded-xl border border-slate-200 bg-white p-5">
        <h2 className="text-lg font-semibold">4. Patient details added</h2>
        {e && <ul className="mt-3 space-y-1 text-sm text-slate-800">
          <li>{e.patients.toLocaleString()} patients get booking history: usual doctor, last visit, next booking, visits, no-shows and cancellations</li>
          <li>{e.with_referral.toLocaleString()} get a referral source from the MPO</li>
          <li>{e.fill_acquisition.toLocaleString()} have an empty lead source that the MPO would fill</li>
          <li>{e.add_hn.toLocaleString()} get an HN they didn&apos;t have, and {e.add_phone.toLocaleString()} a second phone</li>
          <li>{e.new_patients.toLocaleString()} new patients would be created</li>
        </ul>}
        <table className="mt-3 min-w-full">
          <thead><tr><th className={th}>Referral source</th><th className={th}>Patients</th></tr></thead>
          <tbody>{(data.referral_types || []).map(r => <tr key={r.type}><td className={td}>{r.type}</td><td className={td}>{r.n.toLocaleString()}</td></tr>)}</tbody>
        </table>
      </div>
    </div>

    <div className="rounded-xl border border-slate-200 bg-white p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Examples</h2>
        <select value={calendarFilter} onChange={ev => setCalendarFilter(ev.target.value)} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
          <option value="all">All calendar actions</option>
          {(data.calendar || []).map(c => <option key={c.action} value={c.action}>{calendarLabels[c.action] || c.action}</option>)}
        </select>
      </div>
      <div className="mt-3 overflow-x-auto">
        <table className="min-w-full divide-y divide-slate-200">
          <thead><tr><th className={th}>Patient</th><th className={th}>Booking</th><th className={th}>Calendar</th><th className={th}>Status</th><th className={th}>Referral</th></tr></thead>
          <tbody className="divide-y divide-slate-100">{samples.map(s => <tr key={s.appointment}>
            <td className={td}>{s.patient_id
              ? <Link href={`/patients/${s.patient_id}`} className="font-medium text-teal-800 hover:underline">{s.name || `Patient ${s.patient_id}`}</Link>
              : <span className="font-medium">{s.name || 'Unknown'}</span>}
              <div className="text-xs text-slate-500">{s.hn || 'No HN'} · {patientLabels[s.patient_action] || s.patient_action}</div></td>
            <td className={td}>{dhakaDate(s.date)} · {s.doctor || 'No doctor'}<div className="text-xs text-slate-500">Mysoft {s.mysoft || '—'}</div></td>
            <td className={td}>{calendarLabels[s.calendar] || s.calendar}</td>
            <td className={td}>{cap(s.status)}<div className="text-xs text-slate-500">CRM now: {s.crm_status || 'not in CRM'}</div></td>
            <td className={td}>{s.referral || '—'}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </div>
  </section>
}
