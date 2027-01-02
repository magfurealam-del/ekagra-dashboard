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
  added_to_crm_at: string | null
}

const when = (s: string | null) => s
  ? new Date(s).toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  : '—'

// Same tones as the warmth box on the call screens, so a hot chat looks the same everywhere.
const gradeStyle: Record<string, string> = {
  hot: 'border-rose-200 bg-rose-50 text-rose-800',
  warm: 'border-amber-200 bg-amber-50 text-amber-900',
  cold: 'border-slate-200 bg-slate-50 text-slate-700',
}
const gradeLabel: Record<string, string> = { hot: 'Hot', warm: 'Warm', cold: 'Cold' }

// Same label style as the key facts card on the call screens.
const dt = 'pt-0.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500'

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
        <article key={r.zernio_conversation_id} className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-base font-bold text-slate-900">{r.participant_name || 'Unknown'}</p>
                {(r.in_crm || r.added_to_crm_at) && (
                  <span className="rounded border border-teal-200 bg-teal-50 px-1.5 py-0.5 text-[11px] font-semibold text-teal-800">Added to CRM</span>
                )}
              </div>
              {phone && r.phone && (
                <a className="mt-0.5 inline-block text-sm font-semibold tabular-nums text-teal-700 hover:underline" href={`tel:${r.phone}`}>{r.phone}</a>
              )}
              {!!r.page_labels?.length && (
                <p className="mt-1 flex flex-wrap gap-1">
                  {r.page_labels.filter((l) => !l.startsWith('ad_id.')).map((l) => (
                    <span key={l} className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600">{l}</span>
                  ))}
                </p>
              )}
            </div>
            {r.chat_grade && (
              <div className={`shrink-0 rounded-md border px-2.5 py-1.5 text-center ${gradeStyle[r.chat_grade]}`}
                title={(r.chat_score_reasons ?? []).join(' · ')}>
                <div className="text-2xl font-bold leading-none tabular-nums">{r.chat_score}</div>
                <div className="mt-0.5 text-[10px] font-semibold uppercase">{gradeLabel[r.chat_grade]}</div>
              </div>
            )}
          </div>

          <dl className="mt-3 grid grid-cols-[84px_minmax(0,1fr)] gap-x-3 gap-y-1.5 border-t border-slate-100 pt-3 text-sm">
            <dt className={dt}>Last message</dt>
            <dd className="text-slate-800"><span className="font-semibold">{when(r.last_patient_message_at)}</span>
              <span className="text-slate-500"> · {r.patient_messages} from the patient · first {when(r.first_message_at)}</span></dd>
            <dt className={dt}>Ad</dt>
            {r.meta_ad_id ? (
              <dd className="min-w-0 text-slate-800">
                <span className="font-semibold">{r.meta_ad_name || 'Name not loaded'}</span>
                <span className="ml-1.5 font-mono text-xs text-slate-500">{r.meta_ad_id}</span>
                <button type="button" className="ml-1.5 text-xs font-medium text-teal-700 hover:underline" onClick={() => copy(r.meta_ad_id!)}>Copy</button>
                {(r.meta_adset_name || r.meta_campaign_name) && (
                  <span className="block text-xs text-slate-500">{[r.meta_campaign_name, r.meta_adset_name].filter(Boolean).join(' · ')}</span>
                )}
              </dd>
            ) : (
              <dd className="text-slate-400">Not from an ad</dd>
            )}
          </dl>

          {!!r.recent_messages?.length && (
            <details className="mt-3 border-t border-slate-100 pt-2" open={r.status === 'open'}>
              <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wide text-slate-500">
                Last {r.recent_messages.length} messages
              </summary>
              <ol className="mt-2 space-y-1.5">
                {r.recent_messages.map((m, i) => (
                  <li key={i} className="grid grid-cols-[84px_minmax(0,1fr)] gap-x-3 text-sm">
                    <span className="pt-0.5 text-xs font-bold tabular-nums text-slate-700">{when(m.at)}</span>
                    <span className={m.from === 'incoming' ? 'text-slate-900' : 'text-slate-500'}>
                      <span className="mr-1 text-[11px] font-semibold uppercase text-slate-500">{m.from === 'incoming' ? 'Patient' : 'Page'}</span>
                      {m.text}
                    </span>
                  </li>
                ))}
              </ol>
            </details>
          )}

          <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-slate-100 pt-3">
            <select aria-label="Open or closed" className="input w-auto py-1.5 text-sm" value={r.status}
              onChange={(e) => mark(r.zernio_conversation_id, e.target.value as 'open' | 'closed')}>
              <option value="open">Open</option>
              <option value="closed">Closed</option>
            </select>
            {phone && r.status === 'open' && (
              onAddLead
                ? <button type="button" className="rounded-md bg-teal-600 px-4 py-2 text-sm font-medium text-white hover:bg-teal-700" onClick={() => onAddLead(r)}>Add as lead</button>
                : <a className="rounded-md bg-teal-600 px-4 py-2 text-sm font-medium text-white hover:bg-teal-700" href={leadLink(r)}>Add as lead</a>
            )}
          </div>
        </article>
      ))}
      {!list.length && <p className="rounded-lg border border-slate-200 bg-white px-3 py-6 text-center text-sm text-slate-500">Nothing to call right now.</p>}
    </div>
  )

  return (
    <div className={embedded ? 'space-y-4' : 'mx-auto max-w-6xl space-y-6 p-6'}>
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          {!embedded && <h1 className="text-xl font-semibold text-slate-900">Messenger call list</h1>}
          <p className="text-sm text-slate-500">People who shared a phone number on Messenger, warmest chats first. Saving the lead links the chat and its ad. People already in the CRM close by themselves every 5 minutes.</p>
        </div>
        <div className="flex items-center gap-3 text-sm">
          <label className="flex items-center gap-2 text-slate-600">
            <input type="checkbox" checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} /> Show closed ({addedRows.length})
          </label>
          <button type="button" className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-600 hover:bg-slate-50 disabled:opacity-50" onClick={load} disabled={loading}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        </div>
      </header>
      {error && <p className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p>}
      <section className="space-y-2">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Open ({openRows.length})</h2>
        {cards(openRows, true)}
      </section>
      {showClosed && (
        <section className="space-y-2">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-500">Closed ({addedRows.length})</h2>
          {cards(addedRows, true)}
        </section>
      )}
    </div>
  )
}
