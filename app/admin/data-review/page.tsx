'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useAuth } from '@/lib/AuthContext'
import { supabase } from '@/lib/supabase'
import { DuplicatePatientsReview } from '@/components/DuplicatePatientsReview'

// Doubtful matches from the Dec 30 data review (crm_reconciliation_review).
// An admin picks the right ad or patient for each lead, or rejects the item.
// Accepting calls decide_reconciliation_review, which applies the value and logs the old one.

type Json = Record<string, unknown>
type Review = {
  id: number; kind: string; lead_id: number | null; confidence: string; status: string; evidence: string | null; proposed: Json
  ai_verdict: string | null; ai_ad_id: string | null; ai_confidence: string | null; ai_reasoning: string | null; ai_evidence: Json | null
}
type Lead = { id: number; lead_name: string | null; phone: string | null; source: string | null; created_at: string; meta_ad_id: string | null; patient_id: number | null; agent_name: string | null }
type Patient = { id: number; hn: string | null; full_name: string | null; phone: string | null; created_at: string }
type Choice = { value: string; title: string; detail: string }

const kinds = [
  { key: 'lead_ad_match', label: 'Which ad brought the lead' },
  { key: 'lead_patient_link', label: 'Which patient the lead belongs to' },
  { key: 'duplicates', label: 'Patients sharing a phone' },
]
const confidenceLabel: Record<string, string> = { likely: 'Likely', unsure: 'Unsure', conflict: 'Conflicting' }
const confidenceStyle: Record<string, string> = {
  likely: 'bg-teal-50 text-teal-800', unsure: 'bg-amber-50 text-amber-800', conflict: 'bg-rose-50 text-rose-800',
}
const day = (s?: string | null) => s
  ? new Date(s.length === 10 ? `${s}T00:00:00+06:00` : s).toLocaleDateString('en-GB', { timeZone: 'Asia/Dhaka', day: 'numeric', month: 'short', year: 'numeric' })
  : 'Not recorded'
const arr = (v: unknown) => (Array.isArray(v) ? v : []) as Json[]
const str = (v: unknown) => (v === null || v === undefined ? '' : String(v))
const button = 'rounded-lg border px-3 py-1.5 text-sm font-medium disabled:opacity-50'
const verdictText: Record<string, string> = { from_ad: 'Came from this ad', not_from_ad: 'Not from these ads', cant_tell: 'Can\u2019t tell' }
const verdictBox: Record<string, string> = { from_ad: 'border-teal-200 bg-teal-50', not_from_ad: 'border-slate-200 bg-slate-50', cant_tell: 'border-amber-200 bg-amber-50' }
const evidenceLabel = (k: string) => k.replaceAll('_', ' ')
const evidenceValue = (v: unknown) => Array.isArray(v) ? (v.length ? v.join(', ') : 'none') : v === true ? 'yes' : v === false ? 'no' : v === null ? 'unknown' : String(v)

function adChoices(r: Review): Choice[] {
  const p = r.proposed
  const out = new Map<string, Choice>()
  for (const c of [...arr(p.candidates), ...arr(p.chat_candidates)]) {
    const id = str(c.ad_id)
    if (!id || out.has(id)) continue
    const bits = [str(c.campaign_name)]
    if (c.days_apart !== undefined && c.days_apart !== null) bits.push(`chat ${str(c.days_apart)} days before the lead`)
    if (Number(c.leads_for_phone) > 1) bits.push(`phone on ${str(c.leads_for_phone)} leads`)
    if (c.source) bits.push(`from ${str(c.source).replaceAll('_', ' ')}`)
    out.set(id, { value: id, title: str(c.ad_name) || `Ad ${id}`, detail: bits.filter(Boolean).join(' · ') })
  }
  for (const [key, label] of [['comment_meta_ad_id', 'typed in the lead notes'], ['validated_meta_ad_id', 'checked against the ad list'], ['current_meta_ad_id', 'on the lead now']] as const) {
    const id = str(p[key])
    if (!id) continue
    const nameKey = key.replace('meta_ad_id', 'ad_name')
    if (out.has(id)) { const c = out.get(id)!; c.detail = [c.detail, label].filter(Boolean).join(' · '); continue }
    out.set(id, { value: id, title: str(p[nameKey]) || `Ad ${id}`, detail: label })
  }
  return [...out.values()]
}

function patientIds(r: Review): number[] {
  const p = r.proposed
  const ids = [
    ...arr(p.candidates).map((c) => Number(c.patient_id)),
    ...((Array.isArray(p.other_patients_with_lead_phone) ? p.other_patients_with_lead_phone : []) as unknown[]).map(Number),
    Number(p.current_patient_id),
  ]
  return [...new Set(ids.filter((n) => Number.isFinite(n) && n > 0))]
}

export default function DataReviewPage() {
  const { session, profile, loading } = useAuth()
  const allowed = !!session && profile?.role === 'admin' && profile.is_active
  const [rows, setRows] = useState<Review[]>([])
  const [leads, setLeads] = useState<Record<number, Lead>>({})
  const [patients, setPatients] = useState<Record<number, Patient>>({})
  const [kind, setKind] = useState('lead_ad_match')
  const [conf, setConf] = useState('all')
  const [verdictFilter, setVerdictFilter] = useState('all')
  const [adNames, setAdNames] = useState<Record<string, string>>({})
  const [showDecided, setShowDecided] = useState(false)
  const [picked, setPicked] = useState<Record<number, string>>({})
  const [busy, setBusy] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [loaded, setLoaded] = useState(false)

  const load = useCallback(async () => {
    setError('')
    const { data, error: e1 } = await supabase.from('crm_reconciliation_review')
      .select('id,kind,lead_id,confidence,status,evidence,proposed,ai_verdict,ai_ad_id,ai_confidence,ai_reasoning,ai_evidence').order('id')
    if (e1) { setError(`The review list could not be read: ${e1.message}`); setLoaded(true); return }
    const list = (data ?? []) as Review[]
    setRows(list)
    setPicked((p) => ({ ...Object.fromEntries(list.filter((r) => r.ai_verdict === 'from_ad' && r.ai_ad_id).map((r) => [r.id, String(r.ai_ad_id)])), ...p }))
    const aiAds = [...new Set(list.map((r) => r.ai_ad_id).filter((x): x is string => !!x))]
    if (aiAds.length) {
      const { data: ads } = await supabase.from('meta_ad_options').select('ad_id,ad_name').in('ad_id', aiAds)
      setAdNames(Object.fromEntries(((ads ?? []) as { ad_id: string; ad_name: string | null }[]).map((a) => [a.ad_id, a.ad_name || `Ad ${a.ad_id}`])))
    }
    const leadIds = [...new Set(list.map((r) => r.lead_id).filter((n): n is number => !!n))]
    const pIds = [...new Set(list.flatMap(patientIds))]
    const leadMap: Record<number, Lead> = {}
    for (let i = 0; i < leadIds.length; i += 200) {
      const { data: ls } = await supabase.from('crm_leads')
        .select('id,lead_name,phone,source,created_at,meta_ad_id,patient_id,agent_name').in('id', leadIds.slice(i, i + 200))
      for (const l of (ls ?? []) as Lead[]) leadMap[l.id] = l
    }
    const linked = Object.values(leadMap).map((l) => l.patient_id).filter((n): n is number => !!n)
    const allP = [...new Set([...pIds, ...linked])]
    const pMap: Record<number, Patient> = {}
    for (let i = 0; i < allP.length; i += 200) {
      const { data: ps } = await supabase.from('patients').select('id,hn,full_name,phone,created_at').in('id', allP.slice(i, i + 200))
      for (const p of (ps ?? []) as Patient[]) pMap[p.id] = p
    }
    setLeads(leadMap); setPatients(pMap); setLoaded(true)
  }, [])

  useEffect(() => { if (allowed) { const t = window.setTimeout(load, 0); return () => window.clearTimeout(t) } }, [allowed, load])

  const shown = useMemo(() => rows.filter((r) => r.kind === kind && (showDecided || r.status === 'open') && (conf === 'all' || r.confidence === conf) && (verdictFilter === 'all' || r.ai_verdict === verdictFilter)), [rows, kind, conf, showDecided, verdictFilter])
  const counts = useMemo(() => Object.fromEntries(kinds.map((k) => [k.key, rows.filter((r) => r.kind === k.key && r.status === 'open').length])), [rows])

  async function decide(r: Review, decision: 'accepted' | 'rejected') {
    const value = picked[r.id] ?? null
    if (decision === 'accepted' && !value) { setError('Pick one of the options first, then accept it.'); return }
    setBusy(r.id); setError('')
    const { error: e } = await supabase.rpc('decide_reconciliation_review', { p_id: r.id, p_decision: decision, p_value: decision === 'accepted' ? value : null })
    setBusy(null)
    if (e) { setError(e.message); return }
    setRows((all) => all.map((x) => (x.id === r.id ? { ...x, status: decision, proposed: { ...x.proposed, decided_value: value } } : x)))
  }

  function choicesFor(r: Review): Choice[] {
    if (r.kind === 'lead_ad_match') {
      const list = adChoices(r)
      if (r.ai_ad_id && !list.some((c) => c.value === r.ai_ad_id))
        list.unshift({ value: r.ai_ad_id, title: adNames[r.ai_ad_id] || `Ad ${r.ai_ad_id}`, detail: 'picked by the review from the patient\u2019s ad clicks' })
      return list
    }
    return patientIds(r).map((id) => {
      const p = patients[id]
      const current = Number(r.proposed.current_patient_id) === id
      return {
        value: String(id),
        title: `${p?.full_name || 'Patient'} · HN ${p?.hn || id}`,
        detail: [p?.phone, p ? `record made ${day(p.created_at)}` : '', current ? 'linked now' : ''].filter(Boolean).join(' · '),
      }
    })
  }

  if (loading) return <main className="mx-auto max-w-5xl p-8 text-slate-600">Loading administrator access…</main>
  if (!allowed) return <main className="mx-auto max-w-5xl p-8 text-slate-700">Active administrator access required.</main>

  return <main className="mx-auto max-w-5xl space-y-5 px-4 py-7 text-slate-900 sm:px-6">
    <header className="space-y-1">
      <h1 className="text-2xl font-semibold">Data review</h1>
      <p className="text-sm text-slate-600">
        Matches the data review was not sure about. For leads, pick the right ad or patient and accept it, or reject the item;
        accepting changes the lead and keeps the old value in the change log. For patients sharing a phone, approve a merge or keep them apart.
      </p>
    </header>

    <div className="flex flex-wrap items-center gap-2">
      {kinds.map((k) => <button key={k.key} onClick={() => setKind(k.key)}
        className={`${button} ${kind === k.key ? 'border-teal-600 bg-teal-50 text-teal-800' : 'border-slate-300 bg-white text-slate-700'}`}>
        {k.label}{k.key === 'duplicates' ? '' : ` (${counts[k.key] ?? 0})`}
      </button>)}
      {kind !== 'duplicates' && <select value={conf} onChange={(e) => setConf(e.target.value)} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm">
        <option value="all">All</option><option value="likely">Likely</option><option value="unsure">Unsure</option><option value="conflict">Conflicting</option>
      </select>}
      {kind === 'lead_ad_match' && <select value={verdictFilter} onChange={(e) => setVerdictFilter(e.target.value)} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm" aria-label="Review verdict">
        <option value="all">Any verdict</option><option value="from_ad">Came from the ad</option><option value="not_from_ad">Not from the ads</option><option value="cant_tell">Can\u2019t tell</option>
      </select>}
      <label className="flex items-center gap-2 text-sm text-slate-600">
        <input type="checkbox" checked={showDecided} onChange={(e) => setShowDecided(e.target.checked)} /> Show decided
      </label>
    </div>

    {error && <p className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800" role="alert">{error}</p>}
    {kind === 'duplicates' && <DuplicatePatientsReview showDecided={showDecided} />}
    {kind !== 'duplicates' && !loaded && <p className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-600" role="status">Loading the review list…</p>}
    {kind !== 'duplicates' && loaded && !shown.length && <p className="rounded-xl border border-slate-200 bg-white p-6 text-sm text-slate-600">Nothing left to check here.</p>}

    {kind !== 'duplicates' && <ul className="space-y-3">
      {shown.map((r) => {
        const lead = r.lead_id ? leads[r.lead_id] : undefined
        const linked = lead?.patient_id ? patients[lead.patient_id] : undefined
        const choices = choicesFor(r)
        const done = r.status !== 'open'
        return <li key={r.id} className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <p className="font-medium">Lead #{r.lead_id} · {lead?.lead_name || 'No name'} · {lead?.phone || 'No phone'}</p>
              <p className="text-sm text-slate-600">
                {day(lead?.created_at)} · {lead?.source || 'No source'}{lead?.agent_name ? ` · ${lead.agent_name}` : ''}
                {linked ? ` · linked to ${linked.full_name || 'patient'} (HN ${linked.hn || linked.id})` : ''}
              </p>
            </div>
            <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${confidenceStyle[r.confidence] ?? 'bg-slate-100 text-slate-700'}`}>
              {done ? (r.status === 'accepted' ? 'Accepted' : 'Rejected') : confidenceLabel[r.confidence] ?? r.confidence}
            </span>
          </div>
          {r.ai_verdict && <div className={`mt-3 rounded-lg border p-3 text-sm ${verdictBox[r.ai_verdict] ?? ''}`}>
            <p className="font-medium">
              Review: {verdictText[r.ai_verdict] ?? r.ai_verdict}{r.ai_verdict === 'from_ad' && r.ai_ad_id ? ` \u2014 ${adNames[r.ai_ad_id] || r.ai_ad_id}` : ''}
              {r.ai_confidence ? <span className="font-normal text-slate-600"> · {r.ai_confidence} confidence</span> : null}
            </p>
            {r.ai_reasoning && <ol className="mt-1 list-decimal space-y-0.5 pl-5 text-slate-700">
              {r.ai_reasoning.split(/\s*\d+\.\s+/).filter(Boolean).map((step, i) => <li key={i}>{step}</li>)}
            </ol>}
            {r.ai_evidence && <details className="mt-1 text-slate-600"><summary className="cursor-pointer">Data used</summary>
              <dl className="mt-1 grid grid-cols-1 gap-x-4 sm:grid-cols-2">{Object.entries(r.ai_evidence).map(([k, v]) =>
                <div key={k} className="flex gap-2"><dt className="text-slate-500">{evidenceLabel(k)}:</dt><dd>{evidenceValue(v)}</dd></div>)}</dl>
            </details>}
            {r.ai_verdict !== 'from_ad' && <p className="mt-1 text-slate-600">Suggested: press Reject, so no ad is added to this lead.</p>}
          </div>}
          {r.evidence && <p className="mt-2 text-sm text-slate-500">First pass: {r.evidence}</p>}
          <fieldset className="mt-3 space-y-1.5" disabled={done || busy === r.id}>
            <legend className="sr-only">Options for lead {r.lead_id}</legend>
            {choices.map((c) => <label key={c.value} className="flex cursor-pointer items-start gap-2 rounded-lg border border-slate-200 p-2 text-sm hover:bg-slate-50">
              <input type="radio" name={`pick-${r.id}`} value={c.value}
                checked={(picked[r.id] ?? str(r.proposed.decided_value)) === c.value}
                onChange={() => setPicked((p) => ({ ...p, [r.id]: c.value }))} className="mt-0.5" />
              <span><span className="font-medium">{c.title}</span>{c.detail && <span className="block text-slate-600">{c.detail}</span>}</span>
            </label>)}
            {!choices.length && <p className="text-sm text-slate-600">No option to pick. Reject it if it needs no change.</p>}
          </fieldset>
          {!done && <div className="mt-3 flex gap-2">
            <button onClick={() => decide(r, 'accepted')} disabled={busy === r.id || !picked[r.id]}
              className={`${button} border-teal-600 bg-teal-600 text-white hover:bg-teal-700`}>Accept</button>
            <button onClick={() => decide(r, 'rejected')} disabled={busy === r.id}
              className={`${button} border-slate-300 bg-white text-slate-700 hover:bg-slate-50`}>Reject</button>
          </div>}
        </li>
      })}
    </ul>}
  </main>
}
