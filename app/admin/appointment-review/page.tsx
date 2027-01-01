'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useAuth } from '@/lib/AuthContext'
import { supabase } from '@/lib/supabase'
import MatchReview from '@/components/admin/MatchReview'
import NightlyPlan from '@/components/admin/NightlyPlan'

// Read-only review of the shadow appointment outcomes. Nothing on this page
// writes to the CRM, the calendar or the live outbound call list. The data is
// one admin-only RPC call that reads precomputed shadow tables, so the page
// adds no work to the call center's own screens.

type Count = { source?: string; status?: string; reason?: string; method?: string; kind?: string; action?: string; n: number }
type Callback = {
  appointment: string; patient_id: number; name: string | null; hn: string | null; date: string; days: number
  type: string | null; doctor: string | null; source: 'mysoft' | 'crm'; kind: 'no_show' | 'cancelled'
  stage: Stage; last_visit: string | null
  score: number; why: string; chat: number | null; action: string
}
type Stage = 'first_visit_pending' | 'mid_treatment' | 'returning'

// How agents should open the call. Mid-treatment patients get a clinical
// follow-up conversation, not a sales call.
const stageInfo: Record<Stage, { label: string; tone: string; approach: string }> = {
  first_visit_pending: { label: 'New: first visit not done', tone: 'bg-sky-100 text-sky-900', approach: 'Rebook the first consultation' },
  mid_treatment: { label: 'Mid-treatment', tone: 'bg-violet-100 text-violet-900', approach: 'Check on the wound and rebook with the same doctor' },
  returning: { label: 'Returning patient', tone: 'bg-slate-100 text-slate-700', approach: 'Ask how they are and offer the next slot' },
}
type Confirmation = {
  appointment: string; patient_id: number; name: string | null; hn: string | null; date: string; time: string | null
  type: string | null; doctor: string | null; chat: number | null
}
type Summary = {
  computed_at: string | null; rule_version: string | null
  imports: { label: string; file: string; from: string; to: string; expected: number; loaded: number }[] | null
  by_status: Count[] | null; by_reason: Count[] | null; links: Count[] | null; moved: number
  callbacks: Count[] | null; confirmations: number
  callback_rows: Callback[] | null; confirmation_rows: Confirmation[] | null
}

const button = 'rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50'
const th = 'px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-slate-500'
const td = 'px-3 py-2 align-top text-sm text-slate-800'
const dhakaDate = (s: string) => new Date(`${s}T00:00:00+06:00`).toLocaleDateString('en-GB', { timeZone: 'Asia/Dhaka', weekday: 'short', day: 'numeric', month: 'short' })
const stamp = (s: string | null) => s ? new Date(s).toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'Not computed yet'
const statusOrder = ['Completed', 'Booked', 'Awaiting MIS', 'Cancelled', 'No-show', 'Rescheduled', 'Needs review']

function scoreTone(n: number) {
  if (n >= 60) return 'bg-rose-100 text-rose-800'
  if (n >= 40) return 'bg-amber-100 text-amber-800'
  return 'bg-slate-100 text-slate-700'
}

export default function AppointmentReviewPage() {
  const { session, profile, loading } = useAuth()
  const allowed = !!session && profile?.role === 'admin' && profile.is_active
  const [data, setData] = useState<Summary | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [tab, setTab] = useState<'calls' | 'confirm' | 'match' | 'nightly' | 'status'>('calls')
  const [kind, setKind] = useState<'all' | 'no_show' | 'cancelled'>('all')
  const [stage, setStage] = useState<'all' | Stage>('all')
  const [onlyCall, setOnlyCall] = useState(true)
  const [search, setSearch] = useState('')

  const load = useCallback(async () => {
    setBusy(true); setError('')
    try {
      const { data: result, error: rpcError } = await supabase.rpc('appointment_outcome_shadow_summary')
      if (rpcError) throw new Error(rpcError.message)
      setData(result as Summary)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the review data.')
    } finally { setBusy(false) }
  }, [])

  useEffect(() => { if (allowed) load() }, [allowed, load])

  const calls = useMemo(() => {
    const q = search.trim().toLowerCase()
    return (data?.callback_rows || []).filter(r =>
      (!onlyCall || r.action === 'would call') && (kind === 'all' || r.kind === kind) && (stage === 'all' || r.stage === stage) &&
      (!q || `${r.name ?? ''} ${r.hn ?? ''} ${r.appointment}`.toLowerCase().includes(q)))
  }, [data, kind, stage, onlyCall, search])

  const statusRows = useMemo(() => {
    const rows = data?.by_status || []
    return statusOrder.map(s => ({
      status: s,
      mysoft: rows.find(r => r.source === 'mysoft' && r.status === s)?.n || 0,
      crm: rows.find(r => r.source === 'crm' && r.status === s)?.n || 0,
    })).filter(r => r.mysoft || r.crm)
  }, [data])

  if (loading) return <main className="mx-auto max-w-7xl p-8 text-slate-600">Loading administrator access…</main>
  if (!allowed) return <main className="mx-auto max-w-7xl p-8 text-slate-700">Active administrator access required.</main>

  const wouldCall = (data?.callbacks || []).filter(c => c.action === 'would call').reduce((a, c) => a + c.n, 0)
  const highScore = (data?.callback_rows || []).filter(r => r.action === 'would call' && r.score >= 50).length
  const review = (data?.by_status || []).filter(r => r.status === 'Needs review').reduce((a, c) => a + c.n, 0)

  return <main className="mx-auto max-w-[1440px] space-y-6 px-4 py-7 text-slate-900 sm:px-6 lg:px-10">
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div>
        <p className="text-xs font-bold uppercase tracking-[0.18em] text-teal-700">Ekagra · Administration</p>
        <h1 className="mt-2 text-3xl font-bold tracking-tight">Appointment review</h1>
        <p className="mt-2 max-w-3xl text-sm leading-6 text-slate-600">
          How Mysoft, MIS and the CRM would agree on each appointment, and the call list the score would build. This is a preview:
          nothing here changes appointments, the calendar or today&apos;s outbound calls.
        </p>
      </div>
      <button className={button} onClick={load} disabled={busy}>{busy ? 'Loading…' : 'Refresh'}</button>
    </header>

    <section className="rounded-xl border border-amber-200 bg-amber-50 px-5 py-4 text-sm text-amber-900">
      <p className="font-semibold">Preview only</p>
      <p className="mt-1">Last worked out {stamp(data?.computed_at ?? null)} Dhaka time from the Mysoft reports listed below. Calls made today won&apos;t show here until the next run.</p>
    </section>

    {error && <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">{error}</div>}

    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {[
        ['Patients to call', wouldCall, 'Missed or cancelled in the last 30 days, not yet back'],
        ['Score 50 or more', highScore, 'Who to call first'],
        ['Bookings to confirm', data?.confirmations ?? 0, 'In Mysoft but not in the CRM'],
        ['Needs review', review, 'Systems disagree or the patient is unclear'],
      ].map(([label, n, note]) => <div key={label as string} className="rounded-xl border border-slate-200 bg-white p-5">
        <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">{label}</p>
        <p className="mt-2 text-3xl font-bold">{Number(n).toLocaleString()}</p>
        <p className="mt-1 text-sm text-slate-600">{note}</p>
      </div>)}
    </div>

    <div role="tablist" className="flex flex-wrap gap-2">
      {([['calls', 'Call list'], ['confirm', 'Bookings to confirm'], ['match', 'Match review'], ['nightly', 'Nightly plan'], ['status', 'Statuses and checks']] as const).map(([id, label]) =>
        <button key={id} role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
          className={`rounded-lg border px-4 py-2 text-sm font-medium ${tab === id ? 'border-teal-600 bg-teal-50 text-teal-900' : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50'}`}>{label}</button>)}
    </div>

    {tab === 'calls' && <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <select value={kind} onChange={e => setKind(e.target.value as typeof kind)} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
          <option value="all">No-shows and cancellations</option>
          <option value="no_show">No-shows only</option>
          <option value="cancelled">Cancellations only</option>
        </select>
        <select value={stage} onChange={e => setStage(e.target.value as typeof stage)} className="rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
          <option value="all">All patients</option>
          <option value="first_visit_pending">New: first visit not done</option>
          <option value="mid_treatment">Mid-treatment</option>
          <option value="returning">Returning patients</option>
        </select>
        <label className="flex items-center gap-2 text-sm text-slate-700">
          <input type="checkbox" checked={onlyCall} onChange={e => setOnlyCall(e.target.checked)} /> Only patients we would call
        </label>
        <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search name, HN or appointment"
          className="min-w-[16rem] rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm" />
        <span className="text-sm text-slate-500">{calls.length.toLocaleString()} patients</span>
      </div>
      <p className="text-xs leading-5 text-slate-500">
        No-show score: 60 within 3 days, 50 within a week, 35 within 2 weeks, 20 within 30 days, plus 20 if they haven&apos;t had a first visit, 20 if they had confirmed and 10 if they asked to reschedule.
        Mid-treatment means a visit in the 60 days before the missed one; those patients are marked so the agent opens with their treatment.
        Cancellation score: 30 to 10 by recency, plus 25 if they haven&apos;t had a first visit, 15 for a follow-up type or 10 for a first consultation, 10 if confirmed, 15 or 8 for a hot or warm chat, minus 10 for two or more cancellations in 30 days.
      </p>
      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
        <table className="min-w-full divide-y divide-slate-200">
          <thead className="bg-slate-50"><tr>
            <th className={th}>Score</th><th className={th}>Patient</th><th className={th}>Missed</th><th className={th}>Visit</th>
            <th className={th}>Why</th><th className={th}>Shadow action</th>
          </tr></thead>
          <tbody className="divide-y divide-slate-100">
            {calls.map(r => <tr key={`${r.patient_id}-${r.appointment}`}>
              <td className={td}><span className={`rounded-md px-2 py-1 text-sm font-semibold ${scoreTone(r.score)}`}>{r.score}</span></td>
              <td className={td}><Link href={`/patients/${r.patient_id}`} className="font-medium text-teal-800 hover:underline">{r.name || `Patient ${r.patient_id}`}</Link>
                <div className="text-xs text-slate-500">{r.hn || 'No HN'}</div>
                <span className={`mt-1 inline-block rounded px-2 py-0.5 text-xs font-medium ${stageInfo[r.stage].tone}`}>{stageInfo[r.stage].label}</span>
                {r.stage === 'mid_treatment' && r.last_visit && <div className="text-xs text-slate-500">Last visit {dhakaDate(r.last_visit)}</div>}
                <div className="text-xs text-slate-600">{stageInfo[r.stage].approach}</div></td>
              <td className={td}>{r.kind === 'no_show' ? 'No-show' : 'Cancelled'} · {dhakaDate(r.date)}
                <div className="text-xs text-slate-500">{r.source === 'mysoft' ? 'Mysoft booking' : 'CRM booking'}</div></td>
              <td className={td}>{r.type || 'Unknown type'}<div className="text-xs text-slate-500">{r.doctor || ''}</div></td>
              <td className={td}><span className="text-xs text-slate-600">{r.why}</span></td>
              <td className={td}><span className="text-xs">{r.action}</span></td>
            </tr>)}
            {!calls.length && <tr><td className={td} colSpan={6}>{busy ? 'Loading…' : 'No patients match these filters.'}</td></tr>}
          </tbody>
        </table>
      </div>
    </section>}

    {tab === 'confirm' && <section className="space-y-3">
      <p className="text-sm text-slate-600">Upcoming clinic bookings that exist in Mysoft but not in the CRM. Agents would call these to confirm the visit.</p>
      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
        <table className="min-w-full divide-y divide-slate-200">
          <thead className="bg-slate-50"><tr>
            <th className={th}>Date</th><th className={th}>Time</th><th className={th}>Patient</th><th className={th}>Visit</th><th className={th}>Chat score</th>
          </tr></thead>
          <tbody className="divide-y divide-slate-100">
            {(data?.confirmation_rows || []).map(r => <tr key={r.appointment}>
              <td className={td}>{dhakaDate(r.date)}</td>
              <td className={td}>{r.time ? r.time.slice(0, 5) : '—'}</td>
              <td className={td}><Link href={`/patients/${r.patient_id}`} className="font-medium text-teal-800 hover:underline">{r.name || `Patient ${r.patient_id}`}</Link>
                <div className="text-xs text-slate-500">{r.hn || 'No HN'}</div></td>
              <td className={td}>{r.type || 'Unknown type'}<div className="text-xs text-slate-500">{r.doctor || ''}</div></td>
              <td className={td}>{r.chat ?? '—'}</td>
            </tr>)}
            {!data?.confirmation_rows?.length && <tr><td className={td} colSpan={5}>{busy ? 'Loading…' : 'No bookings to confirm.'}</td></tr>}
          </tbody>
        </table>
      </div>
    </section>}

    {tab === 'match' && <MatchReview />}

    {tab === 'nightly' && <NightlyPlan />}

    {tab === 'status' && <section className="grid gap-6 lg:grid-cols-2">
      <div className="rounded-xl border border-slate-200 bg-white p-5">
        <h2 className="text-lg font-semibold">Status of every appointment</h2>
        <p className="mt-1 text-sm text-slate-600">Mysoft bookings, plus CRM bookings since Jun 3 that no Mysoft booking matched.</p>
        <table className="mt-3 min-w-full">
          <thead><tr><th className={th}>Status</th><th className={th}>Mysoft</th><th className={th}>CRM only</th></tr></thead>
          <tbody>{statusRows.map(r => <tr key={r.status}><td className={td}>{r.status}</td><td className={td}>{r.mysoft.toLocaleString()}</td><td className={td}>{r.crm.toLocaleString()}</td></tr>)}</tbody>
        </table>
        <p className="mt-3 text-xs text-slate-500">{data?.moved ?? 0} Mysoft bookings moved to another date between reports. Rules: {data?.rule_version || '—'}.</p>
      </div>
      <div className="rounded-xl border border-slate-200 bg-white p-5">
        <h2 className="text-lg font-semibold">Why bookings need review</h2>
        <table className="mt-3 min-w-full">
          <thead><tr><th className={th}>Reason</th><th className={th}>Count</th></tr></thead>
          <tbody>{(data?.by_reason || []).filter(r => r.status === 'Needs review').map(r =>
            <tr key={`${r.source}-${r.reason}`}><td className={td}>{r.reason}<div className="text-xs text-slate-500">{r.source === 'mysoft' ? 'Mysoft booking' : 'CRM booking'}</div></td><td className={td}>{r.n.toLocaleString()}</td></tr>)}</tbody>
        </table>
      </div>
      <div className="rounded-xl border border-slate-200 bg-white p-5 lg:col-span-2">
        <h2 className="text-lg font-semibold">Reports used</h2>
        <ul className="mt-2 space-y-1 text-sm text-slate-700">
          {(data?.imports || []).map(i => <li key={i.label}>{i.label}: {i.loaded.toLocaleString()} of {i.expected.toLocaleString()} rows loaded</li>)}
        </ul>
      </div>
    </section>}
  </main>
}
