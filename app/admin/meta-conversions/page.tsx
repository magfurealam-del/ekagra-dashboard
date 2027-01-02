'use client'

import { useCallback, useEffect, useState } from 'react'
import { useAuth } from '@/lib/AuthContext'
import { supabase } from '@/lib/supabase'

type EventSummary = {
  event: string
  waiting: number
  sent: number
  delivered: number
  failed: number
  tooOld: number
  tested: number
  newest: string | null
}
type Summary = { events: EventSummary[]; errors: { reason: string; count: number }[]; lastSent: string | null }
type RunResult = Record<string, unknown>

const labels: Record<string, string> = {
  Lead: 'Lead (call center reached a real person)',
  Schedule: 'Schedule (first appointment booked)',
  Purchase: 'Purchase (first paid visit, with bill amount)',
}
const when = (s: string | null) => s
  ? new Date(s).toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  : 'Never'
const button = 'rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50'

export default function MetaConversionsPage() {
  const { session, profile, loading } = useAuth()
  const allowed = !!session && profile?.role === 'admin' && profile.is_active
  const [summary, setSummary] = useState<Summary | null>(null)
  const [result, setResult] = useState<RunResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const api = useCallback(async <T,>(options?: RequestInit): Promise<T> => {
    const { data: { session: current } } = await supabase.auth.getSession()
    if (!current) throw new Error('Your session expired. Sign in again.')
    const response = await fetch('/api/admin/meta-conversions', {
      ...options, cache: 'no-store',
      headers: { Authorization: `Bearer ${current.access_token}`, 'Content-Type': 'application/json' },
    })
    const body = await response.json()
    if (!response.ok) throw new Error(body.error || body.reason || 'The request failed.')
    return body as T
  }, [])

  const refresh = useCallback(() => api<Summary>().then(setSummary).catch((e) => setError(e.message)), [api])
  useEffect(() => { if (allowed) { const t = window.setTimeout(refresh, 0); return () => window.clearTimeout(t) } }, [allowed, refresh])

  async function run(mode: 'dry_run' | 'test') {
    if (mode === 'test' && !window.confirm('Send up to 10 events to Meta with the test code? They show only in Meta\u2019s Test Events tab and are not counted.')) return
    setBusy(true); setError(''); setResult(null)
    try {
      setResult(await api<RunResult>({ method: 'POST', body: JSON.stringify({ mode }) }))
      await refresh()
    } catch (e) { setError((e as Error).message) } finally { setBusy(false) }
  }

  if (loading) return <main className="mx-auto max-w-5xl p-8 text-slate-600">Loading administrator access…</main>
  if (!allowed) return <main className="mx-auto max-w-5xl p-8 text-slate-700">Active administrator access required.</main>

  return <main className="mx-auto max-w-5xl space-y-6 px-4 py-7 text-slate-900 sm:px-6">
    <header className="space-y-1">
      <h1 className="text-2xl font-semibold">Meta conversions</h1>
      <p className="text-sm text-slate-600">
        Each morning the CRM queues who was reached, who booked and who paid. Zernio sends them to Meta,
        matched by phone number in scrambled form. No problem, doctor or service details are sent.
      </p>
    </header>

    {error && <p className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800">{error}</p>}

    <section className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
      <table className="w-full text-sm">
        <thead className="bg-slate-50 text-left text-slate-600">
          <tr><th className="p-3">Event</th><th className="p-3">Waiting</th><th className="p-3">Sent</th><th className="p-3">Meta confirmed</th><th className="p-3">Failed</th><th className="p-3">Too old</th><th className="p-3">Newest</th></tr>
        </thead>
        <tbody>
          {(summary?.events ?? []).map((e) => <tr key={e.event} className="border-t border-slate-100">
            <td className="p-3">{labels[e.event] ?? e.event}</td>
            <td className="p-3">{e.waiting}</td><td className="p-3">{e.sent}</td><td className="p-3">{e.delivered}</td>
            <td className="p-3">{e.failed}</td><td className="p-3">{e.tooOld}</td><td className="p-3">{when(e.newest)}</td>
          </tr>)}
        </tbody>
      </table>
      <p className="border-t border-slate-100 p-3 text-xs text-slate-500">Last live send: {when(summary?.lastSent ?? null)}</p>
    </section>

    {!!summary?.errors.length && <section className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm">
      <h2 className="font-semibold">Why some failed</h2>
      <ul className="mt-2 list-disc pl-5">{summary.errors.map((e) => <li key={e.reason}>{e.reason}: {e.count}</li>)}</ul>
    </section>}

    <section className="flex flex-wrap gap-3">
      <button className={button} disabled={busy} onClick={() => run('dry_run')}>Preview what would be sent</button>
      <button className={button} disabled={busy} onClick={() => run('test')}>Send 10 test events</button>
      <button className={button} disabled={busy} onClick={refresh}>Refresh</button>
    </section>

    {result && <pre className="overflow-x-auto rounded-xl bg-slate-900 p-4 text-xs text-slate-100">{JSON.stringify(result, null, 2)}</pre>}
  </main>
}
