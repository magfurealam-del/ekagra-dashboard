'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { supabase } from '@/lib/supabase'

// Patients who share a phone number (patient_duplicate_review, filled Dec 31).
// An admin approves a proposed merge or keeps the records apart. Approving only marks the
// group; the merge itself runs separately, on approved groups only.

type Group = {
  id: number; phone_e164: string; patient_ids: number[]; verdict: string; keep_patient_id: number | null
  merge_patient_ids: number[] | null; evidence: string | null; status: string
}
type Patient = { id: number; hn: string | null; full_name: string | null; dob: string | null; gender: string | null; created_at: string }

const verdictLabel: Record<string, string> = { same_person: 'Same person', household: 'Family, keep apart', unsure: 'Unclear', mixed: 'Mixed' }
const verdictStyle: Record<string, string> = {
  same_person: 'bg-teal-50 text-teal-800', household: 'bg-slate-100 text-slate-700', unsure: 'bg-amber-50 text-amber-800', mixed: 'bg-amber-50 text-amber-800',
}
const statusLabel: Record<string, string> = { approved: 'Merge approved', rejected: 'Kept apart', merged: 'Merged' }
const day = (s?: string | null) => s ? new Date(s.length === 10 ? `${s}T00:00:00+06:00` : s).toLocaleDateString('en-GB', { timeZone: 'Asia/Dhaka', day: 'numeric', month: 'short', year: 'numeric' }) : 'not recorded'
const button = 'rounded-lg border px-3 py-1.5 text-sm font-medium disabled:opacity-50'

export function DuplicatePatientsReview({ showDecided }: { showDecided: boolean }) {
  const [groups, setGroups] = useState<Group[]>([])
  const [patients, setPatients] = useState<Record<number, Patient>>({})
  const [visits, setVisits] = useState<Record<number, number>>({})
  const [verdict, setVerdict] = useState('same_person')
  const [limit, setLimit] = useState(50)
  const [busy, setBusy] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [loaded, setLoaded] = useState(false)

  const load = useCallback(async () => {
    const { data, error: e } = await supabase.from('patient_duplicate_review')
      .select('id,phone_e164,patient_ids,verdict,keep_patient_id,merge_patient_ids,evidence,status').order('id')
    if (e) { setError(`The list could not be read: ${e.message}`); setLoaded(true); return }
    const list = (data ?? []) as Group[]
    setGroups(list)
    const ids = [...new Set(list.flatMap((g) => g.patient_ids))]
    const pm: Record<number, Patient> = {}, vm: Record<number, number> = {}
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200)
      const [{ data: ps }, { data: inv }] = await Promise.all([
        supabase.from('patients').select('id,hn,full_name,dob,gender,created_at').in('id', chunk),
        supabase.from('invoices').select('patient_id').in('patient_id', chunk),
      ])
      for (const p of (ps ?? []) as Patient[]) pm[p.id] = p
      for (const r of (inv ?? []) as { patient_id: number }[]) vm[r.patient_id] = (vm[r.patient_id] ?? 0) + 1
    }
    setPatients(pm); setVisits(vm); setLoaded(true)
  }, [])
  useEffect(() => { const t = window.setTimeout(load, 0); return () => window.clearTimeout(t) }, [load])

  const shown = useMemo(() => groups.filter((g) => g.verdict === verdict && (showDecided || g.status === 'open')), [groups, verdict, showDecided])
  const counts = useMemo(() => Object.fromEntries(Object.keys(verdictLabel).map((v) => [v, groups.filter((g) => g.verdict === v && g.status === 'open').length])), [groups])

  async function decide(g: Group, status: 'approved' | 'rejected') {
    setBusy(g.id); setError('')
    const { data: { user } } = await supabase.auth.getUser()
    const { error: e } = await supabase.from('patient_duplicate_review')
      .update({ status, decided_at: new Date().toISOString(), decided_by: user?.id ?? null }).eq('id', g.id).eq('status', 'open')
    setBusy(null)
    if (e) { setError(e.message); return }
    setGroups((all) => all.map((x) => (x.id === g.id ? { ...x, status } : x)))
  }

  return <section className="space-y-3">
    <p className="text-sm text-slate-600">
      Records that share a phone number. Approving a merge only marks it; nothing is merged until the merge is run on the approved groups.
      The kept record is shown first.
    </p>
    <div className="flex flex-wrap gap-2">
      {Object.entries(verdictLabel).filter(([v]) => v !== 'mixed' || counts[v]).map(([v, label]) => <button key={v} onClick={() => { setVerdict(v); setLimit(50) }}
        className={`${button} ${verdict === v ? 'border-teal-600 bg-teal-50 text-teal-800' : 'border-slate-300 bg-white text-slate-700'}`}>{label} ({counts[v] ?? 0})</button>)}
    </div>
    {error && <p className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800" role="alert">{error}</p>}
    {!loaded && <p className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-600" role="status">Loading patient records…</p>}
    {loaded && !shown.length && <p className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-600">Nothing left to check here.</p>}
    <ul className="space-y-3">
      {shown.slice(0, limit).map((g) => {
        const order = g.keep_patient_id ? [g.keep_patient_id, ...g.patient_ids.filter((id) => id !== g.keep_patient_id)] : g.patient_ids
        const done = g.status !== 'open'
        return <li key={g.id} className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <p className="font-medium">{g.phone_e164} · {g.patient_ids.length} records</p>
            <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${done ? 'bg-slate-100 text-slate-700' : verdictStyle[g.verdict] ?? ''}`}>
              {done ? statusLabel[g.status] ?? g.status : verdictLabel[g.verdict] ?? g.verdict}
            </span>
          </div>
          <table className="mt-2 w-full text-sm">
            <thead className="text-left text-slate-500"><tr><th className="py-1 pr-3 font-normal">Name</th><th className="py-1 pr-3 font-normal">HN</th><th className="py-1 pr-3 font-normal">Born</th><th className="py-1 pr-3 font-normal">Gender</th><th className="py-1 pr-3 font-normal">Visits</th><th className="py-1 font-normal">Record made</th></tr></thead>
            <tbody>{order.map((id) => {
              const p = patients[id]
              const keep = id === g.keep_patient_id
              return <tr key={id} className={keep ? 'font-medium text-teal-900' : ''}>
                <td className="py-1 pr-3">{p?.full_name || `Patient ${id}`}{keep ? ' (keep)' : ''}</td>
                <td className="py-1 pr-3">{p?.hn || '—'}</td>
                <td className="py-1 pr-3">{p?.dob ? day(p.dob) : '—'}</td>
                <td className="py-1 pr-3">{p?.gender || '—'}</td>
                <td className="py-1 pr-3">{visits[id] ?? 0}</td>
                <td className="py-1">{day(p?.created_at)}</td>
              </tr>
            })}</tbody>
          </table>
          {g.evidence && <p className="mt-2 text-sm text-slate-700">{g.evidence}</p>}
          {!done && <div className="mt-3 flex gap-2">
            {g.verdict === 'same_person' && <button onClick={() => decide(g, 'approved')} disabled={busy === g.id}
              className={`${button} border-teal-600 bg-teal-600 text-white hover:bg-teal-700`}>Approve merge</button>}
            <button onClick={() => decide(g, 'rejected')} disabled={busy === g.id}
              className={`${button} border-slate-300 bg-white text-slate-700 hover:bg-slate-50`}>Keep apart</button>
          </div>}
        </li>
      })}
    </ul>
    {shown.length > limit && <button onClick={() => setLimit((n) => n + 50)} className={`${button} border-slate-300 bg-white text-slate-700`}>Show 50 more</button>}
  </section>
}
