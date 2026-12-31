'use client'

import { useCallback, useEffect, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { useAuth } from '@/lib/AuthContext'

// Messenger chats that look like real leads but have no CRM lead yet: the patient
// typed a phone number, or replied 3 times or more. Agents call, then save the lead
// in Lead intake (the chat and its ad link to it by phone), or mark the outcome here.

export type MessengerCallRow = {
  zernio_conversation_id: string
  participant_name: string | null
  platform: string | null
  phone: string | null
  meta_ad_id: string | null
  meta_ad_name: string | null
  meta_adset_id: string | null
  meta_adset_name: string | null
  meta_campaign_id: string | null
  meta_campaign_name: string | null
  page_labels: string[] | null
  last_patient_message: string | null
  recent_messages: { from: 'incoming' | 'outgoing'; at: string; text: string }[] | null
  patient_messages: number
  first_message_at: string | null
  last_patient_message_at: string | null
  chat_score: number
  chat_grade: 'hot' | 'warm' | 'cold' | null
  chat_score_reasons: string[] | null
  reason: 'shared_phone' | 'replied_3_plus'
  status: string
  note: string | null
  in_crm: boolean
  crm_lead_id: number | null
  status_set_by_hand: boolean
}

const when = (s: string | null) => s
  ? new Date(s).toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  : '—'

const gradeStyle: Record<string, string> = {
  hot: 'bg-rose-100 text-rose-800 border-rose-200',
  warm: 'bg-amber-100 text-amber-800 border-amber-200',
  cold: 'bg-slate-100 text-slate-600 border-slate-200',
}

// onAddLead: when given (Lead intake), "Add as lead" fills the form on the same
// page; otherwise it opens Lead intake with the details in the address.
export default function MessengerCallList({ onAddLead, onCount, embedded = false }: { onAddLead?: (r: MessengerCallRow) => void; onCount?: (n: number) => void; embedded?: boolean }) {
  const { session, profile } = useAuth()
  const allowed = !!session && !!profile?.is_active && (profile.role === 'admin' || profile.role === 'call_center_agent')
  const [rows, setRows] = useState<MessengerCallRow[]>([])
  const [showClosed, setShowClosed] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    setLoading(true)
    const { data, error: e } = await supabase
      .from('vw_messenger_call_list')
      .select('*')
      .order('chat_score', { ascending: false })
      .order('last_patient_message_at', { ascending: false, nullsFirst: false })
      .limit(300)
    if (e) setError(e.message)
    else { setError(''); setRows((data ?? []) as MessengerCallRow[]) }
    setLoading(false)
  }, [])

  useEffect(() => {
    if (!allowed) return
    const t = window.setTimeout(load, 0)
    const every5 = window.setInterval(load, 5 * 60 * 1000)
    // Lead intake fires this after a save, so the saved person moves to "Added to CRM" at once.
    window.addEventListener('ekagra:lead-saved', load)
    return () => { window.clearTimeout(t); window.clearInterval(every5); window.removeEventListener('ekagra:lead-saved', load) }
  }, [allowed, load])


  // Agents can close or reopen a person by hand; that choice wins over the automatic one.
  async function mark(id: string, status: 'open' | 'closed') {
    setRows((all) => all.map((r) => r.zernio_conversation_id === id ? { ...r, status, status_set_by_hand: true } : r))
    const { error: e } = await supabase.from('messenger_call_list_status')
      .upsert({ zernio_conversation_id: id, status, updated_at: new Date().toISOString() }, { onConflict: 'zernio_conversation_id' })
    if (e) { setError(e.message); void load() }
  }

  function leadLink(r: MessengerCallRow) {
    const q = new URLSearchParams({ from: 'messenger' })
    if (r.phone) q.set('phone', r.phone)
    if (r.participant_name) q.set('name', r.participant_name)
    if (r.meta_ad_id) q.set('meta_ad_id', r.meta_ad_id)
    return `/?${q}`
  }

  // Lets Lead intake show how many people are waiting on its "Messenger leads" button.
  useEffect(() => {
    onCount?.(rows.filter((r) => r.status === 'open').length)
  }, [rows, onCount])

  if (!allowed) return embedded ? null : <main className="p-6 text-sm text-slate-600">The call list is for call center staff.</main>

  // Open chats (not in the CRM yet) always come first; the ones already added are hidden
  // unless "Show added to CRM" is ticked.
  const openRows = rows.filter((r) => r.status === 'open')
  const addedRows = rows.filter((r) => r.status !== 'open')
    .sort((a, b) => (b.last_patient_message_at ?? '').localeCompare(a.last_patient_message_at ?? ''))

  const copy = (text: string) => { void navigator.clipboard?.writeText(text) }

  const cards = (list: MessengerCallRow[], phone: boolean) => (
    <div className="space-y-3">
      {list.map((r) => (
        <article key={r.zernio_conversation_id} className="rounded-xl border border-slate-200 bg-white p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="flex items-center gap-2 text-base font-semibold text-slate-900">
                {r.participant_name || 'Unknown'}
                {r.chat_grade && (
                  <span className={`rounded-full border px-2 py-0.5 text-xs font-semibold ${gradeStyle[r.chat_grade]}`}
                    title={(r.chat_score_reasons ?? []).join(' · ')}>
                    {r.chat_grade === 'hot' ? 'Hot' : r.chat_grade === 'warm' ? 'Warm' : 'Cold'} {r.chat_score}
                  </span>
                )}
              </p>

              <p className="text-xs text-slate-500">
                {r.patient_messages} messages from the patient · last {when(r.last_patient_message_at)} · first {when(r.first_message_at)}
              </p>
              {!!r.page_labels?.length && (
                <p className="mt-1 flex flex-wrap gap-1">
                  {r.page_labels.filter((l) => !l.startsWith('ad_id.')).map((l) => (
                    <span key={l} className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-600">{l}</span>
                  ))}
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {phone && r.phone && (
                <a className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-sm font-semibold text-sky-800" href={`tel:${r.phone}`}>{r.phone}</a>
              )}
              {r.in_crm && <span className="rounded-full bg-teal-100 px-2.5 py-1 text-xs font-semibold text-teal-800">In CRM</span>}
              <div className="inline-flex overflow-hidden rounded-lg border border-slate-300 text-xs font-medium" role="group" aria-label="Open or closed">
                {(['open', 'closed'] as const).map((v) => (
                  <button key={v} type="button" onClick={() => r.status !== v && mark(r.zernio_conversation_id, v)}
                    className={`px-3 py-1.5 ${r.status === v ? (v === 'open' ? 'bg-sky-600 text-white' : 'bg-slate-700 text-white') : 'bg-white text-slate-600 hover:bg-slate-50'}`}>
                    {v === 'open' ? 'Open' : 'Closed'}
                  </button>
                ))}
              </div>
              {phone && r.status === 'open' && (
                onAddLead
                  ? <button type="button" className="rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-700" onClick={() => onAddLead(r)}>Add as lead</button>
                  : <a className="rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-700" href={leadLink(r)}>Add as lead</a>
              )}
            </div>
          </div>

          <dl className="mt-3 grid gap-x-4 gap-y-1 rounded-lg bg-slate-50 p-3 text-xs sm:grid-cols-3">
            {r.meta_ad_id ? (
              <>
                <div><dt className="text-slate-500">Ad</dt><dd className="font-medium text-slate-800">{r.meta_ad_name || '—'}</dd>
                  <dd className="font-mono text-slate-600">{r.meta_ad_id} <button className="text-sky-700 underline" onClick={() => copy(r.meta_ad_id!)}>copy</button></dd></div>
                <div><dt className="text-slate-500">Ad set</dt><dd className="font-medium text-slate-800">{r.meta_adset_name || '—'}</dd>
                  <dd className="font-mono text-slate-600">{r.meta_adset_id || ''}</dd></div>
                <div><dt className="text-slate-500">Campaign</dt><dd className="font-medium text-slate-800">{r.meta_campaign_name || '—'}</dd>
                  <dd className="font-mono text-slate-600">{r.meta_campaign_id || ''}</dd></div>
              </>
            ) : (
              <div className="text-slate-600">Not from an ad</div>
            )}
          </dl>

          {!!r.recent_messages?.length && (
            <details className="mt-3" open={r.status === 'open'}>
              <summary className="cursor-pointer text-xs font-medium text-slate-600">
                Last messages{r.last_patient_message ? `: “${r.last_patient_message.slice(0, 90)}${r.last_patient_message.length > 90 ? '…' : ''}”` : ''}
              </summary>
              <ul className="mt-2 space-y-1.5">
                {r.recent_messages.map((m, i) => (
                  <li key={i} className={`max-w-[85%] rounded-lg px-3 py-1.5 text-sm ${m.from === 'incoming' ? 'bg-slate-100 text-slate-800' : 'ml-auto bg-sky-50 text-sky-900'}`}>
                    <span className="block text-[10px] uppercase tracking-wide text-slate-500">{m.from === 'incoming' ? 'Patient' : 'Page'} · {when(m.at)}</span>
                    {m.text}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </article>
      ))}
      {!list.length && <p className="rounded-xl border border-slate-200 bg-white px-3 py-6 text-center text-sm text-slate-500">Nothing to call right now.</p>}
    </div>
  )

  return (
    <div className={embedded ? 'space-y-4' : 'mx-auto max-w-6xl space-y-6 p-6'}>
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          {!embedded && <h1 className="text-xl font-semibold text-slate-900">Messenger call list</h1>}
          <p className="text-sm text-slate-600">People who shared a phone number on Messenger, best chats first. A person closes by itself once they are in the CRM, or an agent can close or reopen them here. It refreshes every 5 minutes. Saving the lead links the chat and its ad automatically.</p>
        </div>
        <div className="flex items-center gap-3 text-sm">
          <label className="flex items-center gap-2 text-slate-600">
            <input type="checkbox" checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} /> Show closed ({addedRows.length})
          </label>
          <button className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-medium text-slate-700 hover:bg-slate-50" onClick={load} disabled={loading}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
      </header>
      {error && <p className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p>}
      <section className="space-y-2">
        <h2 className="text-base font-semibold text-slate-800">Open ({openRows.length})</h2>
        {cards(openRows, true)}
      </section>
      {showClosed && (
        <section className="space-y-2">
          <h2 className="text-base font-semibold text-slate-800">Closed ({addedRows.length})</h2>
          {cards(addedRows, true)}
        </section>
      )}
    </div>
  )
}
