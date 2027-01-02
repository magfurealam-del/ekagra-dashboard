'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { supabase } from '@/lib/supabase'

// Shadow review of the patient matching rubric. It reads one admin-only RPC
// over precomputed shadow tables, and a decision only writes to the shadow
// decisions table, so nothing here changes live patients, appointments or leads.

type Signals = { hn: number; new_hn: number; phone: number; name: number; date: number; doctor: number }
type Booking = { hn: string | null; name: string | null; phone: string | null; doctor: string | null; type: string | null; status: string | null; has_hn: boolean }
type Candidate = {
  invoice_id?: number; patient_id?: number; hn: string | null; name: string | null; phone: string | null
  date?: string; doctor?: string | null; first_bill?: string | null; crm_appointment?: string | null; shared_phone: boolean
}
type Row = {
  id: number; kind: 'mis_visit' | 'crm_patient'; appointment: string; date: string; booking: Booking; candidate: Candidate
  signals: Signals; score: number; rank: number; band: 'sure' | 'check' | 'none'; decision: 'confirmed' | 'rejected' | null
}
type Band = { kind: string; has_hn: boolean; band: string; n: number }
type Attribution = { status: string; came: boolean; n: number; net: number | null }
type Review = { computed_at: string | null; rule_version: string | null; bands: Band[] | null; attribution: Attribution[] | null; rows: Row[] | null }

const signalLabels: Array<[keyof Signals, string]> = [
  ['hn', 'HN'], ['new_hn', 'New HN at visit'], ['phone', 'Phone'], ['name', 'Name'], ['date', 'Date'], ['doctor', 'Doctor'],
]
const attributionOrder = ['visit attributed to a lead', 'visit, patient has no lead', 'visit, patient not found in CRM',
  'lead, no MIS visit', 'patient, no lead and no visit', 'not linked']
const th = 'px-3 py-2 text-left text-xs font-semibold uppercase tracking-wide text-slate-500'
const td = 'px-3 py-2 align-top text-sm text-slate-800'
const dhakaDate = (d?: string | null) => d ? new Date(`${d}T00:00:00+06:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Asia/Dhaka' }) : '—'
const taka = (n: number) => `৳${Math.round(n).toLocaleString('en-IN')}`

export default function MatchReview() {
  const [data, setData] = useState<Review | null>(null)
  const [error, setError] = useState('')
  const [kind, setKind] = useState<'mis_visit' | 'crm_patient'>('mis_visit')
  const [saving, setSaving] = useState<number | null>(null)

  const load = useCallback(async () => {
    setError('')
    const { data: result, error: rpcError } = await supabase.rpc('identity_match_review_shadow')
    if (rpcError) { setError('The match review could not be loaded. Try again in a moment.'); return }
    setData(result as Review)
  }, [])
  useEffect(() => { void load() }, [load])

  async function decide(row: Row, decision: 'confirmed' | 'rejected' | 'clear') {
    setSaving(row.id)
    const { error: rpcError } = await supabase.rpc('decide_identity_match_shadow', { p_id: row.id, p_decision: decision })
    setSaving(null)
    if (rpcError) { setError('That decision was not saved. Try again.'); return }
    setData(current => current && {
      ...current,
      rows: (current.rows || []).map(r => {
        if (r.kind !== row.kind || r.appointment !== row.appointment) return r
        if (r.id === row.id) return { ...r, decision: decision === 'clear' ? null : decision }
        return decision === 'confirmed' && r.decision === 'confirmed' ? { ...r, decision: null } : r
      }),
    })
  }

  const groups = useMemo(() => {
    const map = new Map<string, Row[]>()
    for (const r of data?.rows || []) {
      if (r.kind !== kind) continue
      const list = map.get(r.appointment) || []
      list.push(r)
      map.set(r.appointment, list)
    }
    return [...map.values()]
  }, [data, kind])

  const bandCount = (k: string, hasHn: boolean, band: string) =>
    (data?.bands || []).find(b => b.kind === k && b.has_hn === hasHn && b.band === band)?.n ?? 0
  const attribution = useMemo(() => attributionOrder.map(status => {
    const rows = (data?.attribution || []).filter(a => a.status === status)
    return { status, n: rows.reduce((s, a) => s + a.n, 0), net: rows.reduce((s, a) => s + (a.net || 0), 0) }
  }), [data])
  const visits = attribution.filter(a => a.status.startsWith('visit')).reduce((s, a) => s + a.n, 0)
  const toLead = attribution[0]

  if (error && !data) return <p className="rounded-lg bg-rose-50 p-4 text-sm text-rose-800">{error}</p>
  if (!data) return <p className="text-sm text-slate-600">Loading matches…</p>

  return <section className="space-y-5">
    <div className="rounded-xl border border-slate-200 bg-white p-5">
      <h2 className="text-lg font-semibold">How each Mysoft booking is matched</h2>
      <p className="mt-1 text-sm text-slate-600">
        Points: same HN 50, a new HN issued at this visit 15 (only for bookings without an HN), same phone 25 (10 if 3 or more patients share it),
        same name 20 exact, 12 close or 6 partly alike, the date 15 same day, 8 one day off or 4 two or three days off, and the same doctor 10.
        Bookings with an HN link by themselves at 75 and go to an agent at 50. New patients without an HN link by themselves at 60 and go to an agent at 40.
      </p>
      <table className="mt-3 min-w-full">
        <thead><tr><th className={th}>Match</th><th className={th}>Booking</th><th className={th}>Links by itself</th><th className={th}>Agent checks</th><th className={th}>No match</th></tr></thead>
        <tbody>{(['mis_visit', 'crm_patient'] as const).flatMap(k => [true, false].map(hasHn =>
          <tr key={`${k}-${hasHn}`}>
            <td className={td}>{k === 'mis_visit' ? 'Booking to MIS bill' : 'Booking to CRM patient'}</td>
            <td className={td}>{hasHn ? 'Has an HN' : 'No HN (new patient)'}</td>
            <td className={td}>{bandCount(k, hasHn, 'sure').toLocaleString()}</td>
            <td className={td}>{bandCount(k, hasHn, 'check').toLocaleString()}</td>
            <td className={td}>{bandCount(k, hasHn, 'none').toLocaleString()}</td>
          </tr>))}</tbody>
      </table>
      <p className="mt-2 text-xs text-slate-500">Booking to CRM patient only runs when the HN doesn&apos;t already find a CRM patient. Rules: {data.rule_version || '—'}.</p>
    </div>

    <div className="rounded-xl border border-slate-200 bg-white p-5">
      <h2 className="text-lg font-semibold">Lead attribution</h2>
      <p className="mt-1 text-sm text-slate-600">
        {toLead.n.toLocaleString()} of {visits.toLocaleString()} paid MIS visits trace back to a lead, worth {taka(toLead.net)}.
        Each bill credits one booking. The lead comes from the CRM appointment, or else the patient&apos;s first lead.
      </p>
      <table className="mt-3 min-w-full">
        <thead><tr><th className={th}>Result</th><th className={th}>Bookings</th><th className={th}>Net billed</th></tr></thead>
        <tbody>{attribution.map(a => <tr key={a.status}><td className={td}>{a.status[0].toUpperCase() + a.status.slice(1)}</td>
          <td className={td}>{a.n.toLocaleString()}</td><td className={td}>{a.net ? taka(a.net) : '—'}</td></tr>)}</tbody>
      </table>
    </div>

    <div className="flex flex-wrap items-center gap-2">
      {([['mis_visit', 'Booking to MIS bill'], ['crm_patient', 'Booking to CRM patient']] as const).map(([id, label]) =>
        <button key={id} onClick={() => setKind(id)}
          className={`rounded-lg border px-3 py-2 text-sm ${kind === id ? 'border-teal-600 bg-teal-50 text-teal-900' : 'border-slate-300 bg-white text-slate-700'}`}>{label}</button>)}
      <span className="text-sm text-slate-600">{groups.length.toLocaleString()} bookings for an agent to check</span>
      {error && <span className="text-sm text-rose-700">{error}</span>}
    </div>

    <div className="space-y-3">
      {groups.map(list => {
        const b = list[0]
        return <div key={b.appointment} className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="font-medium">{b.booking.name || 'No name'} · {b.booking.hn || 'No HN'} · {b.booking.phone || 'No phone'}</p>
            <p className="text-sm text-slate-600">Mysoft {b.appointment} · {dhakaDate(b.date)} · {b.booking.doctor || 'No doctor'} · {b.booking.status || 'No status'}</p>
          </div>
          <table className="mt-2 min-w-full">
            <thead><tr><th className={th}>{kind === 'mis_visit' ? 'MIS bill' : 'CRM patient'}</th><th className={th}>Points</th><th className={th}>Score</th><th className={th}></th></tr></thead>
            <tbody>{list.map(r => <tr key={r.id} className={r.decision === 'confirmed' ? 'bg-emerald-50' : r.decision === 'rejected' ? 'bg-slate-50 text-slate-500' : ''}>
              <td className={td}>
                {r.candidate.patient_id
                  ? <Link href={`/patients/${r.candidate.patient_id}`} className="font-medium text-teal-800 hover:underline">{r.candidate.name || `Patient ${r.candidate.patient_id}`}</Link>
                  : <span className="font-medium">{r.candidate.name || 'No name'}</span>}
                <div className="text-xs text-slate-500">{r.candidate.hn || 'No HN'} · {r.candidate.phone || 'No phone'}{r.candidate.shared_phone ? ' (shared phone)' : ''}</div>
                <div className="text-xs text-slate-500">
                  {kind === 'mis_visit'
                    ? <>Bill {dhakaDate(r.candidate.date)} · {r.candidate.doctor || 'No doctor'}{r.candidate.first_bill === r.candidate.date ? ' · first bill under this HN' : ''}</>
                    : <>CRM appointment {r.candidate.crm_appointment ? dhakaDate(r.candidate.crm_appointment) : 'none within 3 days'}</>}
                </div>
              </td>
              <td className={td}><div className="flex flex-wrap gap-1">{signalLabels.filter(([k]) => r.signals[k] > 0).map(([k, label]) =>
                <span key={k} className="rounded bg-slate-100 px-2 py-0.5 text-xs">{label} +{r.signals[k]}</span>)}</div></td>
              <td className={td}><span className="font-semibold">{r.score}</span></td>
              <td className={`${td} whitespace-nowrap`}>
                {r.decision
                  ? <button disabled={saving === r.id} onClick={() => void decide(r, 'clear')} className="text-xs text-slate-600 underline">
                      {r.decision === 'confirmed' ? 'Confirmed' : 'Rejected'} · undo</button>
                  : <div className="flex gap-2">
                      <button disabled={saving === r.id} onClick={() => void decide(r, 'confirmed')} className="rounded-md bg-teal-700 px-3 py-1 text-xs font-semibold text-white hover:bg-teal-800">Same patient</button>
                      <button disabled={saving === r.id} onClick={() => void decide(r, 'rejected')} className="rounded-md border border-slate-300 px-3 py-1 text-xs">Not them</button>
                    </div>}
              </td>
            </tr>)}</tbody>
          </table>
        </div>
      })}
    </div>
  </section>
}
