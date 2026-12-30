'use client'
export const dynamic = 'force-dynamic'

import { useCallback, useEffect, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { useAuth } from '@/lib/AuthContext'

// Messenger chats that look like real leads but have no CRM lead yet: the patient
// typed a phone number, or replied 3 times or more. Agents call, then save the lead
// in Lead intake (the chat and its ad link to it by phone), or mark the outcome here.

type Row = {
  zernio_conversation_id: string
  participant_name: string | null
  platform: string | null
  phone: string | null
  meta_ad_id: string | null
  meta_ad_name: string | null
  meta_campaign_name: string | null
  patient_messages: number
  first_message_at: string | null
  last_patient_message_at: string | null
  reason: 'shared_phone' | 'replied_3_plus'
  status: string
  note: string | null
}

const outcomes: { value: string; label: string }[] = [
  { value: 'no_answer', label: 'No answer' },
  { value: 'call_back', label: 'Call back' },
  { value: 'not_interested', label: 'Not interested' },
  { value: 'wrong_number', label: 'Wrong number' },
  { value: 'skip', label: 'Skip' },
]
const closed = new Set(['not_interested', 'wrong_number', 'lead_saved', 'skip'])
const when = (s: string | null) => s
  ? new Date(s).toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  : '—'

export default function CallListPage() {
  const { session, profile } = useAuth()
  const allowed = !!session && !!profile?.is_active && (profile.role === 'admin' || profile.role === 'call_center_agent')
  const [rows, setRows] = useState<Row[]>([])
  const [showClosed, setShowClosed] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    const { data, error: e } = await supabase
      .from('vw_messenger_call_list')
      .select('*')
      .order('last_patient_message_at', { ascending: false, nullsFirst: false })
      .limit(300)
    if (e) setError(e.message)
    else { setError(''); setRows((data ?? []) as Row[]) }
    setLoading(false)
  }, [])

  useEffect(() => { if (allowed) { const t = window.setTimeout(load, 0); return () => window.clearTimeout(t) } }, [allowed, load])

  async function mark(id: string, status: string) {
    const { error: e } = await supabase.from('messenger_call_list_status')
      .upsert({ zernio_conversation_id: id, status, updated_at: new Date().toISOString() }, { onConflict: 'zernio_conversation_id' })
    if (e) setError(e.message)
    else setRows((all) => all.map((r) => r.zernio_conversation_id === id ? { ...r, status } : r))
  }

  function leadLink(r: Row) {
    const q = new URLSearchParams({ from: 'messenger' })
    if (r.phone) q.set('phone', r.phone)
    if (r.participant_name) q.set('name', r.participant_name)
    if (r.meta_ad_id) q.set('meta_ad_id', r.meta_ad_id)
    return `/?${q}`
  }

  if (!allowed) return <main className="p-6 text-sm text-slate-600">The call list is for call center staff.</main>

  const visible = rows.filter((r) => showClosed || !closed.has(r.status))
  const withPhone = visible.filter((r) => r.reason === 'shared_phone')
  const noPhone = visible.filter((r) => r.reason === 'replied_3_plus')

  const table = (list: Row[], phone: boolean) => (
    <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
      <table className="w-full text-sm">
        <thead className="bg-slate-50 text-left text-xs uppercase tracking-wide text-slate-500">
          <tr>
            <th className="px-3 py-2">Patient</th>
            {phone && <th className="px-3 py-2">Phone</th>}
            <th className="px-3 py-2">Ad</th>
            <th className="px-3 py-2">Messages</th>
            <th className="px-3 py-2">Last message</th>
            <th className="px-3 py-2">Outcome</th>
            {phone && <th className="px-3 py-2"></th>}
          </tr>
        </thead>
        <tbody>
          {list.map((r) => (
            <tr key={r.zernio_conversation_id} className="border-t border-slate-100 align-top">
              <td className="px-3 py-2 font-medium text-slate-800">{r.participant_name || 'Unknown'}</td>
              {phone && <td className="px-3 py-2"><a className="text-sky-700 underline" href={`tel:${r.phone}`}>{r.phone}</a></td>}
              <td className="px-3 py-2 text-slate-600">{r.meta_ad_name || (r.meta_ad_id ? r.meta_ad_id : 'Not from an ad')}</td>
              <td className="px-3 py-2 text-slate-600">{r.patient_messages}</td>
              <td className="px-3 py-2 text-slate-600">{when(r.last_patient_message_at)}</td>
              <td className="px-3 py-2">
                <select className="input" value={outcomes.some((o) => o.value === r.status) ? r.status : ''}
                  onChange={(e) => e.target.value && mark(r.zernio_conversation_id, e.target.value)}>
                  <option value="">Open</option>
                  {outcomes.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </td>
              {phone && (
                <td className="px-3 py-2">
                  <a className="rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-700" href={leadLink(r)}>Add as lead</a>
                </td>
              )}
            </tr>
          ))}
          {!list.length && (
            <tr><td colSpan={7} className="px-3 py-6 text-center text-slate-500">Nothing to call right now.</td></tr>
          )}
        </tbody>
      </table>
    </div>
  )

  return (
    <main className="mx-auto max-w-6xl space-y-6 p-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-slate-900">Messenger call list</h1>
          <p className="text-sm text-slate-600">Chats with no CRM lead yet. Saving the lead in Lead intake links the chat and its ad automatically.</p>
        </div>
        <div className="flex items-center gap-3 text-sm">
          <label className="flex items-center gap-2 text-slate-600">
            <input type="checkbox" checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} /> Show closed
          </label>
          <button className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-medium text-slate-700 hover:bg-slate-50" onClick={load} disabled={loading}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
      </header>
      {error && <p className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p>}
      <section className="space-y-2">
        <h2 className="text-base font-semibold text-slate-800">Shared a phone number ({withPhone.length})</h2>
        {table(withPhone, true)}
      </section>
      <section className="space-y-2">
        <h2 className="text-base font-semibold text-slate-800">Replied 3 times or more, no phone yet ({noPhone.length})</h2>
        <p className="text-sm text-slate-600">Reply in the Zernio inbox and ask for their number.</p>
        {table(noPhone, false)}
      </section>
    </main>
  )
}
