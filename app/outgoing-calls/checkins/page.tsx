'use client'
export const dynamic = 'force-dynamic'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { supabase } from '@/lib/supabase'
import { withTimeout } from '@/lib/withTimeout'
import PatientContext from '@/components/patient/PatientContext'
import { CareTypeBadge } from '@/components/patient/CareTypeCard'
import { careTypeStyle } from '@/components/patient/careType'
import {
  CHECKIN_OUTCOMES,
  GROUP_CHIP,
  asCheckinList,
  defaultCallbackLocal,
  dhakaLocalToIso,
  formatDhakaDayTime,
  groupProgress,
  historyLine,
  isoToDhakaLocal,
  markItemDone,
  nextUndoneItem,
  outcomeLabel,
  todayDhakaIso,
  triesLine,
  warmthBand,
  type CheckinGroup,
  type CheckinItem,
  type CheckinList,
  type CheckinOutcome,
} from '@/components/checkins/checkinFormat'

const LIST_TIMEOUT_MS = 9000
const SAVE_TIMEOUT_MS = 9000

function cacheKeyFor(date: string) {
  return `ekagra-checkins:v1:${date}`
}

function readCache(date: string): CheckinList | null {
  try {
    return asCheckinList(JSON.parse(localStorage.getItem(cacheKeyFor(date)) || 'null'))
  } catch {
    return null
  }
}

function writeCache(date: string, list: CheckinList) {
  try {
    localStorage.setItem(cacheKeyFor(date), JSON.stringify(list))
  } catch {
    // The live list stays usable when storage is unavailable or full.
  }
}

function findItem(groups: CheckinGroup[], id: number | null): { item: CheckinItem; group: CheckinGroup } | null {
  if (id == null) return null
  for (const group of groups) {
    const item = group.items.find((i) => i.item_id === id)
    if (item) return { item, group }
  }
  return null
}

type Toast = { tone: 'success' | 'error'; text: string } | null

export default function CheckinsPage() {
  const [date] = useState(() => todayDhakaIso())
  const [list, setList] = useState<CheckinList | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [toast, setToast] = useState<Toast>(null)
  const listRef = useRef<CheckinList | null>(null)
  const loadInFlight = useRef(false)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const load = useCallback(async () => {
    if (loadInFlight.current) return
    loadInFlight.current = true
    if (!listRef.current) {
      // Show the last good list for today at once while the live one loads.
      const cached = readCache(date)
      if (cached) {
        listRef.current = cached
        setList(cached)
      }
    }
    setLoading(true)
    setLoadError('')
    try {
      // One call, no retries: if the database is slow we keep the saved list
      // visible and let the caller retry, rather than adding load.
      const { data, error } = await withTimeout(
        supabase.rpc('get_checkin_list', { p_date: date }),
        LIST_TIMEOUT_MS,
        'The list took too long to load',
      )
      if (error) throw error
      const parsed = asCheckinList(data)
      if (!parsed) throw new Error('The list came back in an unexpected shape')
      listRef.current = parsed
      setList(parsed)
      if (parsed.allowed) writeCache(date, parsed)
    } catch (e) {
      console.error('[checkins] list load failed', e)
      setLoadError(
        listRef.current
          ? 'Live refresh failed. Showing the last saved list; retry when the connection is stable.'
          : 'Could not load today\u2019s list. Retry in a moment.',
      )
    } finally {
      setLoading(false)
      loadInFlight.current = false
    }
  }, [date])

  useEffect(() => {
    // Start on the next tick so the first paint is not blocked and a quick
    // remount (dev strict mode) does not send two requests.
    const timer = setTimeout(() => void load(), 0)
    return () => clearTimeout(timer)
  }, [load])

  useEffect(() => () => {
    if (toastTimer.current) clearTimeout(toastTimer.current)
  }, [])

  function showToast(next: NonNullable<Toast>) {
    if (toastTimer.current) clearTimeout(toastTimer.current)
    setToast(next)
    toastTimer.current = setTimeout(() => setToast(null), 3500)
  }

  const groups = list?.groups ?? []
  const selected = findItem(groups, selectedId)

  function handleSaved(itemId: number, outcome: CheckinOutcome) {
    const current = listRef.current
    if (!current) return
    const next = markItemDone(current, itemId, outcome, new Date().toISOString())
    listRef.current = next
    setList(next)
    writeCache(date, next)
    const group = next.groups.find((g) => g.items.some((i) => i.item_id === itemId))
    const following = group ? nextUndoneItem(group.items, itemId) : null
    setSelectedId(following ? following.item_id : itemId)
    showToast({ tone: 'success', text: `Saved: ${outcomeLabel(outcome)}${following ? '. Next person selected.' : '.'}` })
  }

  const showSkeleton = loading && !list
  const notAllowed = list && !list.allowed

  return (
    <div className="flex min-w-0 w-full flex-col gap-4 lg:h-[calc(100vh-88px)] lg:min-h-[760px]">
      <div className="flex-shrink-0 space-y-4">
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div>
            <h1 className="text-2xl font-semibold">Offers &amp; Check-ins</h1>
            <p className="text-sm text-slate-500">
              Today&apos;s mix of check-in and offer calls · {date}
              {loading && list ? <span className="ml-2 text-xs text-slate-400">Refreshing…</span> : null}
            </p>
          </div>
          <Link
            href="/outgoing-calls"
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-teal-600"
          >
            ← Outbound call sheet
          </Link>
        </div>

        {loadError && (
          <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 flex items-center justify-between gap-3" role="status">
            <span>{loadError}</span>
            <button
              type="button"
              disabled={loading}
              onClick={() => void load()}
              className="shrink-0 rounded border border-amber-300 bg-white px-2.5 py-1 font-medium disabled:opacity-50"
            >
              {loading ? 'Retrying…' : 'Retry'}
            </button>
          </div>
        )}

        {!notAllowed && <SummaryRow groups={groups} loading={showSkeleton} />}
      </div>

      {notAllowed ? (
        <div className="bg-white rounded-xl border border-slate-200 p-6 text-sm text-slate-500">
          This list is only visible to call center staff.
        </div>
      ) : (
        <div className="grid min-w-0 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,2.1fr)_minmax(250px,0.72fr)] gap-4 flex-1 min-h-0 [overflow-wrap:anywhere]">
          <div className="min-h-0 min-w-0 bg-white rounded-xl border border-slate-200 overflow-y-auto max-h-[70vh] lg:max-h-none">
            {showSkeleton ? (
              <div className="p-4 space-y-3" aria-busy="true" aria-label="Loading today's list">
                {[0, 1, 2, 3, 4, 5].map((i) => (
                  <div key={i} className="h-16 rounded-md bg-slate-100 animate-pulse" />
                ))}
              </div>
            ) : groups.length === 0 ? (
              <p className="p-4 text-sm text-slate-400">{list ? 'No one is on today\u2019s list yet.' : 'The list has not loaded yet.'}</p>
            ) : (
              groups.map((g) => (
                <GroupSection key={g.key} group={g} selectedId={selectedId} onSelect={setSelectedId} />
              ))
            )}
          </div>

          <div className="min-h-0 min-w-0 overflow-y-auto">
            {selected ? (
              <div className="bg-white rounded-xl border border-slate-200 p-4">
                <h3 className="text-sm font-semibold text-slate-800">{selected.item.name || 'Unnamed'}</h3>
                <p className="mb-3 text-xs text-slate-500">{[selected.item.phone, selected.item.area, selected.group.label].filter(Boolean).join(' · ')}</p>
                <PatientContext
                  key={selected.item.item_id}
                  patientId={selected.item.patient_id}
                  phone={selected.item.phone}
                  variant="panel"
                  hints={{ problem: selected.item.topic, doctor: null, reason: selected.item.reason }}
                  warmth={typeof selected.item.warmth_score === 'number'
                    ? { score: selected.item.warmth_score, reasons: selected.item.warmth_reasons ?? [] }
                    : null}
                />
              </div>
            ) : (
              <div className="bg-white rounded-xl border border-slate-200 h-full min-h-[240px] flex items-center justify-center text-sm text-slate-400 p-6">
                Pick a person from the list
              </div>
            )}
          </div>

          <div className="min-h-0 min-w-0 overflow-y-auto">
            {selected ? (
              <OutcomeCard key={selected.item.item_id} item={selected.item} group={selected.group} onSaved={handleSaved} onError={(text) => showToast({ tone: 'error', text })} />
            ) : (
              <div className="bg-white rounded-xl border border-slate-200 h-full min-h-[240px] flex items-center justify-center text-sm text-slate-400 p-6">
                Call result
              </div>
            )}
          </div>
        </div>
      )}

      {toast && (
        <div
          role="status"
          aria-live="polite"
          className={`fixed bottom-5 right-5 z-50 rounded-md border px-3 py-2 text-sm shadow-sm ${
            toast.tone === 'success' ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-rose-200 bg-rose-50 text-rose-800'
          }`}
        >
          {toast.text}
        </div>
      )}
    </div>
  )
}

function SummaryRow({ groups, loading }: { groups: CheckinGroup[]; loading: boolean }) {
  if (loading) {
    return (
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="h-[74px] rounded-xl bg-slate-100 animate-pulse" />
        ))}
      </div>
    )
  }
  if (!groups.length) return null
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
      {groups.map((g) => {
        const p = groupProgress(g)
        return (
          <div key={g.key} className="bg-white rounded-xl border border-slate-200 px-3 py-2.5">
            <div className="text-xs text-slate-500 truncate">{g.label}</div>
            <div className="mt-0.5 text-lg font-semibold tabular-nums text-slate-800">
              {p.done}
              <span className="text-sm font-normal text-slate-400"> / {p.target}</span>
              {p.reached && <span className="ml-1.5 text-xs font-medium text-emerald-700">Target met</span>}
            </div>
            <div className="text-[11px] text-slate-400 tabular-nums">{g.available} more available</div>
          </div>
        )
      })}
    </div>
  )
}

function GroupSection({
  group,
  selectedId,
  onSelect,
}: {
  group: CheckinGroup
  selectedId: number | null
  onSelect: (id: number) => void
}) {
  const p = groupProgress(group)
  const chip = GROUP_CHIP[group.key] ?? { label: group.label, tone: 'bg-slate-100 text-slate-700 border-slate-200' }
  return (
    <section aria-label={group.label}>
      <div className="sticky top-0 z-10 bg-white/95 backdrop-blur border-b border-slate-100 px-3 py-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <h2 className="text-sm font-semibold text-slate-700 truncate">{group.label}</h2>
          <span className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium ${chip.tone}`}>{chip.label}</span>
        </div>
        <span className={`shrink-0 text-xs tabular-nums ${p.reached ? 'text-emerald-700 font-medium' : 'text-slate-500'}`}>
          {p.done} / {p.target} done
        </span>
      </div>
      {group.offer && (
        <div className="mx-3 mt-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-900">
          <span className="font-semibold">Offer:</span> {group.offer}
        </div>
      )}
      {group.care_mix && Object.keys(group.care_mix).length > 0 && (
        <div className="mx-3 mt-2 text-[11px] text-slate-500">
          Mix:{' '}
          {Object.entries(group.care_mix)
            .sort((a, b) => b[1] - a[1])
            .map(([type, n]) => `${n} ${(careTypeStyle(type)?.label ?? type).toLowerCase()}`)
            .join(' · ')}
        </div>
      )}
      {group.items.length === 0 ? (
        <p className="px-3 py-3 text-xs text-slate-400">No one in this group today.</p>
      ) : (
        <ul className="divide-y divide-slate-100">
          {group.items.map((item) => (
            <li key={item.item_id}>
              <ItemRow item={item} active={item.item_id === selectedId} onSelect={() => onSelect(item.item_id)} />
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function ItemRow({ item, active, onSelect }: { item: CheckinItem; active: boolean; onSelect: () => void }) {
  const history = historyLine(item)
  const tries = triesLine(item)
  const lastCall = formatDhakaDayTime(item.last_call_at)
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={active}
      className={`w-full text-left px-3 py-2.5 transition-colors focus-visible:outline-2 focus-visible:outline-teal-600 ${
        active ? 'bg-teal-50' : 'hover:bg-slate-50'
      } ${item.done_today && !active ? 'opacity-70' : ''}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-sm font-medium text-slate-800">{item.name || 'Unnamed'}</div>
          <div className="text-xs text-slate-500">
            {[item.phone, item.area].filter(Boolean).join(' · ') || '—'}
          </div>
        </div>
        {!item.done_today && warmthBand(item.warmth_score) && (
          <span
            title={(item.warmth_reasons || []).join(' · ') || undefined}
            className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-semibold ${
              warmthBand(item.warmth_score) === 'hot' ? 'bg-rose-100 text-rose-700'
                : warmthBand(item.warmth_score) === 'warm' ? 'bg-amber-100 text-amber-800' : 'bg-slate-100 text-slate-600'
            }`}
          >
            Warmth {item.warmth_score}
          </span>
        )}
        {item.done_today && (
          <span className="shrink-0 rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-800">
            Done: {outcomeLabel(item.today_outcome) || 'Logged'}
          </span>
        )}
      </div>
      {history && <div className="mt-1 text-xs text-slate-600">{history}</div>}
      {(item.care_type || item.care_summary) && (
        <div className="mt-1 flex items-center gap-1.5 min-w-0">
          <CareTypeBadge type={item.care_type} />
          {item.care_summary && <span className="text-[11px] text-slate-600 truncate">{item.care_summary}</span>}
        </div>
      )}
      {item.reason && <div className="mt-0.5 text-xs text-slate-500">{item.reason}</div>}
      {item.warmth_reasons && item.warmth_reasons.length > 0 && (
        <div className="mt-0.5 text-[11px] text-slate-500">Why warm: {item.warmth_reasons.join(' · ')}</div>
      )}
      {tries && (
        <div className="mt-0.5 text-[11px] text-slate-400">
          {tries}
          {lastCall ? ` · ${lastCall}` : ''}
        </div>
      )}
    </button>
  )
}

function OutcomeCard({
  item,
  group,
  onSaved,
  onError,
}: {
  item: CheckinItem
  group: CheckinGroup
  onSaved: (itemId: number, outcome: CheckinOutcome) => void
  onError: (text: string) => void
}) {
  const [outcome, setOutcome] = useState<CheckinOutcome | null>(null)
  const [notes, setNotes] = useState('')
  const [callbackLocal, setCallbackLocal] = useState(() => defaultCallbackLocal())
  const [saving, setSaving] = useState(false)
  const [errorMsg, setErrorMsg] = useState('')
  const [minLocal] = useState(() => isoToDhakaLocal(Date.now()))

  async function save() {
    if (!outcome || saving) return
    setErrorMsg('')
    let callbackIso: string | null = null
    if (outcome === 'call_back' && callbackLocal) {
      callbackIso = dhakaLocalToIso(callbackLocal)
      if (!callbackIso) {
        setErrorMsg('Enter a valid call-back date and time.')
        return
      }
    }
    setSaving(true)
    try {
      const { data, error } = await withTimeout(
        supabase.rpc('record_checkin_call', {
          p_item_id: item.item_id,
          p_outcome: outcome,
          p_notes: notes.trim() || null,
          p_callback_at: outcome === 'call_back' ? callbackIso : null,
        }),
        SAVE_TIMEOUT_MS,
        'Saving took too long',
      )
      if (error) throw error
      const result = (data ?? {}) as { ok?: boolean; error?: string }
      if (!result.ok) throw new Error(result.error || 'The call could not be saved')
      onSaved(item.item_id, outcome)
    } catch (e) {
      const text = e instanceof Error && e.message ? e.message : 'Save failed. Please try again.'
      setErrorMsg(text)
      onError(`Not saved: ${text}`)
      setSaving(false)
    }
  }

  return (
    <div className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-slate-700">{item.name || 'Unnamed'}</h3>
          <p className="text-xs text-slate-500">
            {[item.phone, group.label].filter(Boolean).join(' · ')}
          </p>
        </div>
        {item.done_today && (
          <span className="shrink-0 rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-800">
            Done: {outcomeLabel(item.today_outcome) || 'Logged'}
          </span>
        )}
      </div>

      {(item.care_type || item.care_summary) && (
        <div className="flex items-center gap-1.5 flex-wrap">
          <CareTypeBadge type={item.care_type} />
          {item.care_summary && <span className="text-xs text-slate-600">{item.care_summary}</span>}
        </div>
      )}
      {(item.offer ?? group.offer) && (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-900">
          <span className="font-semibold">Offer:</span> {item.offer ?? group.offer}
        </div>
      )}
      {item.phone && (
        <a
          href={`tel:${item.phone}`}
          className="inline-flex items-center rounded-md border border-teal-200 bg-teal-50 px-2.5 py-1 text-xs font-medium text-teal-800 hover:bg-teal-100"
        >
          Call {item.phone}
        </a>
      )}

      <fieldset>
        <legend className="text-xs text-slate-500 mb-1.5">Call outcome</legend>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {CHECKIN_OUTCOMES.map((o) => (
            <button
              key={o.code}
              type="button"
              onClick={() => setOutcome(o.code)}
              aria-pressed={outcome === o.code}
              className={`text-xs font-medium rounded-md border px-2.5 py-2 text-left ${o.tone} ${
                outcome === o.code ? 'ring-2 ring-offset-1 ring-teal-500' : ''
              }`}
            >
              {o.label}
            </button>
          ))}
        </div>
      </fieldset>

      {outcome === 'call_back' && (
        <label className="text-xs text-slate-500 block">
          Call back at (Dhaka time)
          <input
            type="datetime-local"
            className="mt-1 w-full border border-slate-300 rounded-md px-2 py-1.5 text-sm"
            value={callbackLocal}
            min={minLocal}
            onChange={(e) => setCallbackLocal(e.target.value)}
          />
        </label>
      )}

      <label className="text-xs text-slate-500 block">
        Notes
        <textarea
          className="mt-1 w-full border border-slate-300 rounded-md px-2 py-1.5 text-sm"
          rows={2}
          maxLength={500}
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
        />
      </label>

      {errorMsg && <p className="text-xs text-rose-600" role="alert">{errorMsg}</p>}

      <button
        type="button"
        onClick={() => void save()}
        disabled={!outcome || saving}
        className="w-full bg-teal-600 hover:bg-teal-700 disabled:opacity-50 text-white text-sm font-medium rounded-md py-2"
      >
        {saving ? 'Saving…' : 'Save outcome'}
      </button>
    </div>
  )
}
