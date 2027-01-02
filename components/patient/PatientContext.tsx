'use client'

import { useEffect, useMemo, useState } from 'react'
import { PhoneIncoming, PhoneOutgoing, Phone } from 'lucide-react'
import { supabase } from '@/lib/supabase'
import { withTimeout } from '@/lib/withTimeout'
import CareTypeCard from './CareTypeCard'
import { buildKeyFacts, isHiddenTimelineItem, isReminderCall, type KeyFactHints, type KeyFacts } from './keyFacts'
import { buildJourney, parseVisits, visitToTimelineItem, warmthBandOf, type JourneyStep, type PatientVisit, type Warmth } from './patientVisits'
import type {
  PatientContextAd,
  PatientContextConversation,
  PatientContextPayload,
  PatientContextSummary,
  TimelineAttachment,
  TimelineItem,
  TimelineMeta,
} from './patientContextTypes'
import {
  TIMELINE_FILTERS,
  attachmentLabel,
  buildBriefLines,
  conversationSourceLabel,
  countByFilter,
  dedupeAds,
  filterTimeline,
  formatDhakaDate,
  formatDhakaDateTime,
  formatDhakaTime,
  gradeLabel,
  gradeTone,
  dayParts,
  groupByMonth,
  humanize,
  relativeTime,
  safeHttpUrl,
  sortNewestFirst,
  type TimelineFilter,
} from './patientContextFormat'

type Variant = 'panel' | 'page'

type Props = {
  patientId: number | null
  phone: string | null
  variant: Variant
  /** Warmth score and its reasons from the list the agent is working, if any. */
  warmth?: Warmth | null
  /** What the list already knows: the booked problem, doctor and why they are on the list. */
  hints?: KeyFactHints | null
}

type LoadResult = { key: string; data: PatientContextPayload | null; error: string | null }

const RPC_TIMEOUT_MS = 8000
// Small delay so agents clicking quickly through the queue don't fire one RPC per row.
const START_DELAY_MS = 150
const PAGE_SIZE = 60
const ADS_PREVIEW = 3

function normalizePatientId(value: number | null): number | null {
  if (value === null || value === undefined) return null
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

function asPayload(data: unknown): PatientContextPayload | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  return data as PatientContextPayload
}

/** The morning copy from get_daily_patient_context, or null when there is none. */
function asSaved(data: unknown): { context: PatientContextPayload; visits: unknown; builtAt: string | null } | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const d = data as { allowed?: unknown; found?: unknown; context?: unknown; visits?: unknown; built_at?: unknown }
  if (d.allowed === false || d.found !== true) return null
  const context = asPayload(d.context)
  if (!context || context.allowed === false) return null
  return { context, visits: d.visits, builtAt: typeof d.built_at === 'string' ? d.built_at : null }
}

/** Read a meta value as display text, ignoring objects / empty strings. */
function text(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() ? value : null
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function textList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((v) => text(v)).filter((v): v is string => !!v)
}

export default function PatientContext({ patientId, phone, variant, warmth = null, hints = null }: Props) {
  const pid = normalizePatientId(patientId)
  const ph = phone && phone.trim() ? phone.trim() : null
  const enabled = pid !== null || ph !== null
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<LoadResult | null>(null)
  const requestKey = `${pid ?? ''}|${ph ?? ''}|${attempt}`
  const [visitsState, setVisitsState] = useState<{ key: string; visits: PatientVisit[]; savedAt: string | null } | null>(null)

  // Daily pull first: each morning the history and visits of everyone on the
  // day's sheets are saved, so opening a patient is one small read. Only a
  // patient missing from the morning copy (added during the day, or opened
  // from the patient page) falls back to the live lookups.
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    let active = true
    const fail = (err: unknown) => {
      if (!active) return
      setResult({ key: requestKey, data: null, error: err instanceof Error ? err.message : 'Request failed' })
    }
    const live = async () => {
      const [ctx, vis] = await Promise.allSettled([
        withTimeout(
          supabase.rpc('get_patient_context', { p_patient_id: pid, p_phone: ph, p_limit: 250 }).abortSignal(controller.signal),
          RPC_TIMEOUT_MS, 'Conversation history timed out'),
        pid === null
          ? Promise.resolve({ data: null, error: null })
          : withTimeout(supabase.rpc('get_patient_visits', { p_patient_id: pid, p_limit: 60 }), 5000, 'Visits timed out'),
      ])
      if (!active) return
      setVisitsState({
        key: requestKey,
        visits: vis.status === 'fulfilled' && !vis.value.error ? parseVisits(vis.value.data) : [],
        savedAt: null,
      })
      if (ctx.status === 'rejected') { controller.abort(); fail(ctx.reason); return }
      if (ctx.value.error) { fail(new Error(ctx.value.error.message || 'Request failed')); return }
      const payload = asPayload(ctx.value.data)
      setResult(payload ? { key: requestKey, data: payload, error: null } : { key: requestKey, data: null, error: 'Unexpected response' })
    }
    const timer = setTimeout(() => {
      if (pid === null) { void live(); return }
      withTimeout(supabase.rpc('get_daily_patient_context', { p_patient_id: pid }), 3000, 'Saved history timed out')
        .then(({ data, error }) => {
          if (!active) return
          const saved = !error ? asSaved(data) : null
          if (!saved) { void live(); return }
          setVisitsState({ key: requestKey, visits: parseVisits({ allowed: true, visits: saved.visits }), savedAt: saved.builtAt })
          setResult({ key: requestKey, data: saved.context, error: null })
        })
        .catch(() => { if (active) void live() })
    }, START_DELAY_MS)
    return () => {
      active = false
      clearTimeout(timer)
      controller.abort()
    }
  }, [enabled, pid, ph, requestKey])
  const visits = visitsState && visitsState.key === requestKey ? visitsState.visits : []
  const savedAt = visitsState && visitsState.key === requestKey ? visitsState.savedAt : null

  if (!enabled) return null

  const current = result?.key === requestKey ? result : null
  const textSize = variant === 'panel' ? 'text-xs' : 'text-sm'

  if (!current) return <ContextSkeleton variant={variant} />

  if (current.error || !current.data) {
    return (
      <p className="text-xs text-amber-700" role="status">
        Could not load conversation history.{' '}
        <button
          type="button"
          onClick={() => setAttempt((n) => n + 1)}
          className="font-medium underline underline-offset-2 hover:text-amber-900 focus-visible:outline-2 focus-visible:outline-amber-600 rounded-sm"
        >
          Retry
        </button>
      </p>
    )
  }

  if (current.data.allowed === false) {
    return (
      <p className="text-xs text-slate-400">
        Conversation history is only visible to call center agents and admins.
      </p>
    )
  }

  return (
    <div className={textSize}>
      <KeyFactsCard
        facts={buildKeyFacts({ timeline: current.data.timeline ?? [], visits, summary: current.data.summary ?? null, hints })}
        ads={dedupeAds(current.data.ads)}
        firstSource={current.data.summary?.first_source ?? null}
        warmth={warmth}
        variant={variant}
      />
      <div className={variant === 'page' ? 'mb-4' : 'mb-3'}><CareTypeCard patientId={pid} variant={variant} /></div>
      {visits.length > 0 && (
        <JourneyCard visits={visits} firstContactAt={current.data.summary?.first_contact_at ?? null} variant={variant} />
      )}
      {savedAt && (
        <p className="mb-2 text-[11px] text-slate-400">
          History as of {formatDhakaDateTime(savedAt)} (morning update). Calls logged today show from tomorrow.
        </p>
      )}
      {/* Keyed per patient so filters / expanded state reset when the selection changes. */}
      <ContextBody key={`${pid ?? ''}|${ph ?? ''}`} data={current.data} visits={visits} variant={variant} />
    </div>
  )
}

const APPT_TONE: Record<string, string> = {
  no_show: 'bg-red-100 text-red-800',
  cancelled: 'bg-red-100 text-red-800',
  completed: 'bg-green-100 text-green-800',
  visited: 'bg-green-100 text-green-800',
  rescheduled: 'bg-amber-100 text-amber-800',
}

function apptTone(status: string | null): string {
  const key = (status ?? '').toLowerCase().replace(/[\s-]+/g, '_')
  return APPT_TONE[key] ?? 'bg-sky-100 text-sky-800'
}

/**
 * The first thing an agent reads. Left: problem, doctors, appointment, why calling.
 * Right: first and last visit, care done, first and last contact with who made it.
 */
function KeyFactsCard({ facts, warmth, variant, ads = [], firstSource = null }: {
  facts: KeyFacts; warmth: Warmth | null; variant: Variant; ads?: PatientContextAd[]; firstSource?: string | null
}) {
  const [now] = useState(() => Date.now())
  const band = warmth ? warmthBandOf(warmth.score) : null
  const label = 'pt-0.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500'
  const ago = (at: string) => {
    const r = relativeTime(at, now)
    return r ? <span className="text-slate-500"> ({r})</span> : null
  }
  const contact = (c: KeyFacts['lastContact'], empty: string) => c ? (
    <>
      <span className="font-semibold">{formatDhakaDate(c.at)}</span>{ago(c.at)}
      <span className="block text-slate-700">{c.what}{c.agent ? <> · by <span className="font-medium">{c.agent}</span></> : ''}</span>
    </>
  ) : <span className="text-slate-400">{empty}</span>
  const visit = (v: KeyFacts['firstVisit']) => v ? (
    <>
      <span className="font-semibold">{formatDhakaDate(v.date)}</span>{ago(`${v.date}T12:00:00+06:00`)}
      <span className="block text-slate-700">{v.what}{v.doctor ? ` · ${v.doctor}` : ''}</span>
    </>
  ) : null
  // Doctors the bookings were for; fall back to the one doctor we know of.
  const doctors = facts.doctorsBooked.length
    ? facts.doctorsBooked
    : facts.doctor ? [{ name: facts.doctor, count: 0 }] : []
  return (
    <section
      aria-label="Key facts"
      className={`rounded-lg border-2 border-slate-300 bg-white ${variant === 'page' ? 'mb-4 p-4' : 'mb-3 p-3'}`}
    >
      <CameFrom ads={ads} firstSource={firstSource} firstContact={facts.firstContact} />
      <div className="flex items-start gap-3">
        <div className="grid min-w-0 flex-1 gap-x-6 gap-y-3 xl:grid-cols-2">
          <dl className="grid min-w-0 grid-cols-[96px_minmax(0,1fr)] content-start gap-x-3 gap-y-1.5">
            <dt className={label}>Problem</dt>
            <dd className="text-base font-bold leading-snug text-slate-900">{facts.problem ?? <span className="text-sm font-normal text-slate-400">Not recorded</span>}</dd>
            {facts.interest && (
              <>
                <dt className={label}>Asked about</dt>
                <dd className="text-base font-bold leading-snug text-slate-900">{facts.interest}</dd>
              </>
            )}
            <dt className={label}>{facts.doctorsBooked.length > 1 ? 'Doctors booked' : 'Doctor'}</dt>
            <dd className="text-base font-bold leading-snug text-slate-900">
              {doctors.length ? (
                <ul className="space-y-0.5">
                  {doctors.map((d) => (
                    <li key={d.name}>
                      {d.name}
                      {d.count > 1 && <span className="ml-1 text-sm font-normal text-slate-500">{d.count} bookings</span>}
                      {d.count === 0 && <span className="ml-1 text-sm font-normal text-slate-500">asked for, not booked</span>}
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="text-sm font-normal text-slate-400">
                  {facts.appointment ? 'Not recorded' : 'Not picked yet, no appointment booked'}
                </span>
              )}
            </dd>
            <dt className={label}>Appointment</dt>
            <dd className="text-sm text-slate-800">
              {facts.appointment ? (
                <span className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold">{formatDhakaDate(facts.appointment.date)}{facts.appointment.time ? `, ${facts.appointment.time}` : ''}</span>
                  {facts.appointment.status && (
                    <span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${apptTone(facts.appointment.status)}`}>{humanize(facts.appointment.status)}</span>
                  )}
                  {facts.appointment.doctor && <span className="text-slate-500">with {facts.appointment.doctor}</span>}
                </span>
              ) : <span className="text-slate-400">None booked</span>}
            </dd>
            {facts.reason && (
              <>
                <dt className={label}>Why calling</dt>
                <dd className="text-sm text-slate-800">{facts.reason}</dd>
              </>
            )}
          </dl>
          <dl className="grid min-w-0 grid-cols-[96px_minmax(0,1fr)] content-start gap-x-3 gap-y-1.5 border-slate-100 text-sm text-slate-800 xl:border-l xl:pl-6">
            <dt className={label}>First visit</dt>
            <dd>{visit(facts.firstVisit) ?? <span className="text-slate-400">No billed visit yet</span>}</dd>
            {facts.lastVisit && (
              <>
                <dt className={label}>Last visit</dt>
                <dd>{visit(facts.lastVisit)}<span className="block text-xs text-slate-500">{facts.visitCount} visits in all</span></dd>
              </>
            )}
            {facts.careDone.length > 0 && (
              <>
                <dt className={label}>Care done</dt>
                <dd className="flex flex-wrap gap-1">
                  {facts.careDone.map((c) => (
                    <span key={c.key} className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-xs font-medium text-slate-700"
                      title={`Last ${formatDhakaDate(`${c.last}T12:00:00+06:00`)}`}>
                      {c.label}{c.count > 1 ? ` ×${c.count}` : ''}
                    </span>
                  ))}
                </dd>
              </>
            )}
            <dt className={label}>First contact</dt>
            <dd>{contact(facts.firstContact, 'Not recorded')}</dd>
            <dt className={label}>Last contact</dt>
            <dd>{contact(facts.lastContact, 'No calls or messages yet')}</dd>
          </dl>
        </div>
        {warmth && band && (
          <div className={`shrink-0 rounded-md border px-2.5 py-1.5 text-center ${WARMTH_TONE[band]}`} title={warmth.reasons.join(' · ')}>
            <div className="text-2xl font-bold leading-none tabular-nums">{Math.round(warmth.score)}</div>
            <div className="mt-0.5 text-[10px] font-semibold uppercase">{band}</div>
          </div>
        )}
      </div>
      {warmth && warmth.reasons.length > 0 && (
        <p className="mt-2 border-t border-slate-100 pt-1.5 text-[11px] text-slate-500">
          <span className="font-medium text-slate-600">Warmth:</span> {warmth.reasons.slice(0, 5).join(' · ')}
        </p>
      )}
    </section>
  )
}


/**
 * The ad (or channel) that brought the patient, at the top of the card, so the
 * agent can open with what the patient saw: "You messaged us about our free
 * foot check offer...". The full ad list stays further down.
 */
function CameFrom({ ads, firstSource, firstContact }: {
  ads: PatientContextAd[]; firstSource: string | null; firstContact: KeyFacts['firstContact']
}) {
  const [expanded, setExpanded] = useState(false)
  const ad = ads[0]
  if (!ad) {
    const channel = text(firstSource)
    if (!channel) return null
    return (
      <div className="mb-3 flex flex-wrap items-baseline gap-x-2 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Came from</span>
        <span className="font-bold text-slate-900">{channel}</span>
        {firstContact && <span className="text-slate-500">{formatDhakaDate(firstContact.at)}</span>}
        <span className="text-slate-400">· no Facebook ad on record</span>
      </div>
    )
  }
  const image = safeHttpUrl(ad.image_url)
  const body = text(ad.body)
  const headline = text(ad.headline)
  const name = text(ad.ad_name)
  return (
    <div className="mb-3 flex gap-3 rounded-md border-2 border-indigo-200 bg-indigo-50 p-3">
      {image && (
        // eslint-disable-next-line @next/next/no-img-element -- remote Meta CDN thumbnail, not optimisable by next/image
        <img src={image} alt="" loading="lazy" referrerPolicy="no-referrer"
          className="max-h-24 w-auto max-w-24 shrink-0 self-start rounded object-cover"
          onError={(e) => { e.currentTarget.style.display = 'none' }} />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-indigo-700">Came from this ad</span>
          {(ad.first_touch_at || ad.lead_at) && (
            <span className="text-xs text-slate-600">{formatDhakaDate(ad.first_touch_at ?? ad.lead_at)}{text(ad.source) ? ` · ${ad.source}` : ''}</span>
          )}
          {ads.length > 1 && <span className="text-xs text-slate-500">· {ads.length - 1} more ad{ads.length > 2 ? 's' : ''} below</span>}
        </div>
        <p className="mt-0.5 text-base font-bold leading-snug text-slate-900 [overflow-wrap:anywhere]">{headline || name || 'Ad name not recorded'}</p>
        {headline && name && <p className="text-xs text-slate-600 [overflow-wrap:anywhere]">{name}{text(ad.campaign_name) ? ` · ${ad.campaign_name}` : ''}</p>}
        {!headline && text(ad.campaign_name) && <p className="text-xs text-slate-600 [overflow-wrap:anywhere]">{ad.campaign_name}</p>}
        {body && (
          <div className="mt-1.5 border-l-2 border-indigo-300 pl-2">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">The ad said</span>
            <p className={`whitespace-pre-wrap text-sm text-slate-800 [overflow-wrap:anywhere] ${expanded ? '' : 'line-clamp-3'}`}>{body}</p>
            {body.length > 160 && (
              <button type="button" onClick={() => setExpanded((v) => !v)} className="text-xs font-medium text-teal-700 hover:underline">
                {expanded ? 'Show less' : 'Show full ad text'}
              </button>
            )}
          </div>
        )}
        {text(ad.cta) && (
          <span className="mt-1.5 inline-block rounded border border-indigo-200 bg-white px-1.5 py-0.5 text-[11px] font-semibold text-indigo-700">
            Button: {humanize(ad.cta)}
          </span>
        )}
      </div>
    </div>
  )
}


function ContextSkeleton({ variant }: { variant: Variant }) {
  const bar = 'h-3 rounded bg-slate-200 motion-safe:animate-pulse'
  return (
    <div className={variant === 'page' ? 'grid gap-4 lg:grid-cols-2' : 'space-y-3'} aria-busy="true" aria-label="Loading conversation history">
      <div className="space-y-2 rounded-md border border-teal-100 bg-teal-50 p-2.5">
        <div className={`${bar} w-1/3`} />
        <div className={`${bar} w-5/6`} />
        <div className={`${bar} w-2/3`} />
      </div>
      <div className="space-y-2 rounded-md border border-slate-200 p-2.5">
        <div className={`${bar} w-1/4`} />
        <div className={`${bar} w-3/4`} />
        <div className={`${bar} w-1/2`} />
      </div>
    </div>
  )
}

function ContextBody({ data, visits, variant }: { data: PatientContextPayload; visits: PatientVisit[]; variant: Variant }) {
  const [now] = useState(() => Date.now())
  const summary = data.summary ?? null
  const ads = useMemo(() => dedupeAds(data.ads), [data.ads])
  const conversations = data.conversations ?? []
  // Reminder and confirmation calls and system checks stay out; bookings,
  // visits, messages, calls and comments stay in.
  const raw = useMemo(() => (data.timeline ?? []).filter((t) => t && typeof t === 'object'), [data.timeline])
  const remindersHidden = useMemo(() => raw.filter(isReminderCall).length, [raw])
  const timeline = useMemo(
    () => sortNewestFirst([
      ...raw.filter((t) => !isHiddenTimelineItem(t)),
      ...visits.map((v) => visitToTimelineItem(v) as TimelineItem),
    ]),
    [raw, visits],
  )

  const brief = <BriefCard summary={summary} now={now} variant={variant} />
  const adCard = <AdsCard ads={ads} variant={variant} />
  const convCard = <ConversationsCard conversations={conversations} variant={variant} />
  const history = <TimelineCard timeline={timeline} now={now} variant={variant} remindersHidden={remindersHidden} />

  if (variant === 'page') {
    return (
      <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] lg:items-start">
        <div className="space-y-4">
          {brief}
          {adCard}
          {convCard}
        </div>
        {history}
      </div>
    )
  }
  return (
    <div className="space-y-4">
      {brief}
      {history}
      {adCard}
      {convCard}
    </div>
  )
}

const WARMTH_TONE = {
  hot: 'border-rose-200 bg-rose-50 text-rose-800',
  warm: 'border-amber-200 bg-amber-50 text-amber-900',
  cool: 'border-slate-200 bg-slate-50 text-slate-700',
} as const

const STEP_TONE: Record<JourneyStep['tone'], string> = {
  contact: 'bg-blue-100 text-blue-800',
  visit: 'bg-slate-200 text-slate-700',
  surgery: 'bg-rose-100 text-rose-800',
  therapy: 'bg-violet-100 text-violet-800',
  wound: 'bg-amber-100 text-amber-800',
  screening: 'bg-sky-100 text-sky-800',
  gap: 'bg-red-50 text-red-700 border border-red-200',
}

function JourneyCard({ visits, firstContactAt, variant }: { visits: PatientVisit[]; firstContactAt: string | null; variant: Variant }) {
  const [today] = useState(() => dhakaToday())
  const steps = useMemo(() => buildJourney(visits, firstContactAt, today), [visits, firstContactAt, today])
  if (steps.length === 0) return null
  return (
    <section aria-label="Treatment so far" className={`rounded-md border border-slate-200 bg-white ${variant === 'page' ? 'p-3 mb-4' : 'p-2.5 mb-3'}`}>
      <h4 className="mb-2 text-xs font-semibold text-slate-600">Treatment so far</h4>
      <ol className="flex items-start gap-1 overflow-x-auto pb-1">
        {steps.map((st, i) => (
          <li key={st.key} className="flex min-w-[72px] flex-1 items-start">
            {i > 0 && <span aria-hidden="true" className="mt-3 mr-1 h-0.5 w-3 shrink-0 bg-slate-300" />}
            <div className="flex min-w-0 flex-col items-center gap-0.5 text-center">
              <span className={`rounded-full px-2 py-1 text-[11px] font-semibold ${STEP_TONE[st.tone]}`}>{st.label}</span>
              <span className="text-[11px] text-slate-500">{st.when}</span>
            </div>
          </li>
        ))}
      </ol>
    </section>
  )
}

function dhakaToday(): string {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' })
}

function AgentTag({ name, fallback = 'Agent not recorded' }: { name: string | null | undefined; fallback?: string }) {
  const v = typeof name === 'string' && name.trim() ? name.trim() : null
  return (
    <span className={`rounded bg-white px-1.5 py-0.5 text-[11px] font-medium border ${v ? 'border-slate-200 text-slate-700' : 'border-dashed border-slate-200 text-slate-400'}`}>
      {v ? `by ${v}` : fallback}
    </span>
  )
}

function Block({ title, variant, children, right }: { title: string; variant: Variant; children: React.ReactNode; right?: React.ReactNode }) {
  const heading = (
    <div className="mb-1.5 flex items-center justify-between gap-2">
      <h4 className="text-xs font-semibold text-slate-600">{title}</h4>
      {right}
    </div>
  )
  if (variant === 'page') {
    return (
      <section className="rounded-xl border border-slate-200 bg-white p-4">
        {heading}
        {children}
      </section>
    )
  }
  return (
    <section>
      {heading}
      {children}
    </section>
  )
}

function Chip({ children, tone = 'bg-slate-100 text-slate-600' }: { children: React.ReactNode; tone?: string }) {
  return <span className={`inline-block text-[10px] rounded px-1.5 py-0.5 ${tone}`}>{children}</span>
}

function GradeBadge({ grade, score }: { grade?: string | null; score?: number | null }) {
  const label = gradeLabel(grade ?? null, score ?? null)
  if (!label) return null
  return <Chip tone={`${gradeTone(grade)} font-semibold`}>{label}</Chip>
}

// ─── a. Before you call ─────────────────────────────────────────────────────

function BriefCard({ summary, now, variant }: { summary: PatientContextSummary | null; now: number; variant: Variant }) {
  const lines = buildBriefLines(summary, now)
  const topics = textList(summary?.topics)
  const box = (
    <div className="bg-teal-50 border border-teal-100 rounded-md p-2.5 text-xs text-slate-700">
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="font-semibold text-teal-800">Before you call</span>
        <GradeBadge grade={summary?.chat_grade} score={summary?.chat_score} />
      </div>
      {lines.length > 0 ? (
        <ul className="space-y-1">
          {lines.map((line, i) => (
            <li key={i} className="[overflow-wrap:anywhere]">{line}</li>
          ))}
        </ul>
      ) : (
        <p className="text-slate-500">No earlier messages, calls or leads recorded for this patient.</p>
      )}
      {topics.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1">
          <span className="text-slate-500">Topics raised:</span>
          {topics.map((t) => <Chip key={t} tone="bg-white border border-teal-200 text-teal-800">{t}</Chip>)}
        </div>
      )}
    </div>
  )
  if (variant === 'page') return <section className="rounded-xl border border-slate-200 bg-white p-4">{box}</section>
  return box
}

// ─── b. Ad that brought them ────────────────────────────────────────────────

function AdsCard({ ads, variant }: { ads: PatientContextAd[]; variant: Variant }) {
  const [showAll, setShowAll] = useState(false)
  const visible = showAll ? ads : ads.slice(0, ADS_PREVIEW)
  return (
    <Block title="Ad that brought them" variant={variant}>
      {ads.length === 0 ? (
        <p className="text-xs text-slate-400">No Facebook ad recorded for this patient.</p>
      ) : (
        <div className="space-y-2">
          {visible.map((ad) => <AdRow key={ad.ad_id} ad={ad} />)}
          {ads.length > ADS_PREVIEW && (
            <button type="button" onClick={() => setShowAll((v) => !v)} className="text-xs font-medium text-teal-700 hover:underline">
              {showAll ? 'Show fewer' : `Show more (${ads.length - ADS_PREVIEW})`}
            </button>
          )}
        </div>
      )}
    </Block>
  )
}

function AdRow({ ad }: { ad: PatientContextAd }) {
  const [expanded, setExpanded] = useState(false)
  const image = safeHttpUrl(ad.image_url)
  const body = text(ad.body)
  const longBody = !!body && (body.length > 180 || body.split('\n').length > 4)
  const firstTouch = formatDhakaDate(ad.first_touch_at ?? ad.lead_at)
  const basis = text(ad.ad_id_basis)
  const confidence = text(ad.confidence)
  return (
    <div className="flex gap-2.5 bg-indigo-50 border border-indigo-100 rounded-md p-2.5 text-xs text-slate-700">
      {image && (
        // eslint-disable-next-line @next/next/no-img-element -- remote Meta CDN thumbnail, not optimisable by next/image
        <img
          src={image}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          className="max-h-20 w-auto max-w-20 shrink-0 self-start rounded object-cover"
          onError={(e) => { e.currentTarget.style.display = 'none' }}
        />
      )}
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="font-semibold text-slate-800 [overflow-wrap:anywhere]">{text(ad.ad_name) || 'Ad name not recorded'}</div>
        {(ad.adset_name || ad.campaign_name) && (
          <div className="text-[11px] text-slate-500 [overflow-wrap:anywhere]">
            {[text(ad.adset_name), text(ad.campaign_name)].filter(Boolean).join(' · ')}
          </div>
        )}
        {text(ad.headline) && <div className="font-medium text-slate-800 [overflow-wrap:anywhere]">{ad.headline}</div>}
        {body && (
          <div>
            <p className={`whitespace-pre-wrap [overflow-wrap:anywhere] text-slate-600 ${expanded ? '' : 'line-clamp-4'}`}>{body}</p>
            {longBody && (
              <button type="button" onClick={() => setExpanded((v) => !v)} className="text-[11px] font-medium text-teal-700 hover:underline">
                {expanded ? 'Show less' : 'Show full ad text'}
              </button>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-1 pt-0.5">
          {text(ad.cta) && <Chip tone="bg-white border border-indigo-200 text-indigo-700">{humanize(ad.cta)}</Chip>}
          {firstTouch && <span className="text-[11px] text-slate-500">First touch {firstTouch}</span>}
          {text(ad.topic) && <span className="text-[11px] text-slate-500">· {ad.topic}</span>}
        </div>
        <div className="text-[10px] text-slate-400 [overflow-wrap:anywhere]">
          {basis ? `matched by ${basis}${confidence ? `, ${confidence}` : ''} · ` : ''}
          <span className="font-mono">{ad.ad_id}</span>
        </div>
      </div>
    </div>
  )
}

// ─── c. Conversations ───────────────────────────────────────────────────────

function ConversationsCard({ conversations, variant }: { conversations: PatientContextConversation[]; variant: Variant }) {
  return (
    <Block title={`Conversations${conversations.length ? ` (${conversations.length})` : ''}`} variant={variant}>
      {conversations.length === 0 ? (
        <p className="text-xs text-slate-400">No Messenger conversations recorded.</p>
      ) : (
        <ul className="divide-y divide-slate-100 text-xs text-slate-700">
          {conversations.map((c) => {
            const first = formatDhakaDate(c.first_at)
            const last = formatDhakaDate(c.last_at)
            const range = first && last && first !== last ? `${first} – ${last}` : first || last
            const labels = textList(c.labels)
            return (
              <li key={`${c.source}-${c.id}`} className="py-1.5 first:pt-0 last:pb-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Chip tone={c.source === 'page_inbox' && !c.has_text ? 'bg-slate-100 text-slate-500' : 'bg-sky-100 text-sky-800'}>
                    {conversationSourceLabel(c.source, c.has_text)}
                  </Chip>
                  <span className="font-medium [overflow-wrap:anywhere]">{text(c.participant_name) || 'Name not recorded'}</span>
                  <GradeBadge grade={c.chat_grade} score={c.chat_score} />
                  {typeof c.message_count === 'number' && (
                    <span className="ml-auto text-slate-500">{c.message_count} msg{c.message_count === 1 ? '' : 's'}</span>
                  )}
                </div>
                <div className="text-slate-500">{range || 'Dates not recorded'}{text(c.ad_name) ? ` · Ad: ${c.ad_name}` : ''}</div>
                {labels.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {labels.map((l) => <Chip key={l}>{l}</Chip>)}
                  </div>
                )}
                {text(c.agent_note) && (
                  <div className="bg-amber-50 border border-amber-100 rounded-md px-2 py-1 text-amber-900 whitespace-pre-wrap [overflow-wrap:anywhere]">
                    {c.agent_note}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </Block>
  )
}

// ─── d. Full history timeline ───────────────────────────────────────────────

function TimelineCard({ timeline, now, variant, remindersHidden = 0 }: { timeline: TimelineItem[]; now: number; variant: Variant; remindersHidden?: number }) {
  const [filter, setFilter] = useState<TimelineFilter>('all')
  const [limit, setLimit] = useState(PAGE_SIZE)
  const counts = useMemo(() => countByFilter(timeline), [timeline])
  const filtered = useMemo(() => filterTimeline(timeline, filter), [timeline, filter])
  const shown = filtered.slice(0, limit)
  const months = groupByMonth(shown)

  const chips = (
    <div className="flex flex-wrap gap-1" role="group" aria-label="Filter history">
      {TIMELINE_FILTERS.filter((f) => f.key === 'all' || counts[f.key] > 0).map((f) => (
        <button
          key={f.key}
          type="button"
          aria-pressed={filter === f.key}
          onClick={() => { setFilter(f.key); setLimit(PAGE_SIZE) }}
          className={`text-[11px] rounded-full border px-2 py-0.5 ${filter === f.key
            ? 'border-teal-600 bg-teal-600 text-white'
            : 'border-slate-200 bg-white text-slate-600 hover:border-teal-300'}`}
        >
          {f.label} <span className={filter === f.key ? 'text-teal-100' : 'text-slate-400'}>{counts[f.key]}</span>
        </button>
      ))}
    </div>
  )

  const hiddenNote = remindersHidden > 0 ? (
    <p className="mb-1.5 text-[10px] text-slate-400">{remindersHidden} reminder call{remindersHidden === 1 ? '' : 's'} before appointments not shown.</p>
  ) : null

  const list = shown.length === 0 ? (
    <p className="text-xs text-slate-400 py-2">
      {timeline.length === 0 ? 'No messages, calls or notes recorded.' : 'Nothing in this filter.'}
    </p>
  ) : (
    <div className="space-y-3">
      {months.map((m) => (
        <div key={m.month}>
          <div className="sticky top-0 z-10 -mx-1 mb-2 bg-white/95 px-1 py-1 text-xs font-bold uppercase tracking-wide text-slate-600 backdrop-blur">
            {m.label}
          </div>
          <ol className="space-y-3">
            {m.days.map((g) => {
              const parts = dayParts(g.day, now)
              return (
                <li key={g.day} className="grid grid-cols-[64px_minmax(0,1fr)] gap-3">
                  <div className="border-r-2 border-slate-200 pr-2 text-right">
                    <div className="text-sm font-bold leading-tight text-slate-800">{parts.big}</div>
                    {parts.small && <div className="text-[10px] leading-tight text-slate-500">{parts.small}</div>}
                  </div>
                  <div className="min-w-0 space-y-1.5">
                    {g.items.map((item, i) => <TimelineEntry key={`${item.kind}-${item.at}-${i}`} item={item} />)}
                  </div>
                </li>
              )
            })}
          </ol>
        </div>
      ))}
      {filtered.length > limit && (
        <button
          type="button"
          onClick={() => setLimit((n) => n + PAGE_SIZE)}
          className="w-full rounded-md border border-slate-200 py-1.5 text-xs font-medium text-teal-700 hover:bg-slate-50"
        >
          Show older ({Math.min(PAGE_SIZE, filtered.length - limit)} of {filtered.length - limit} more)
        </button>
      )}
    </div>
  )

  if (variant === 'page') {
    return (
      <section className="rounded-xl border border-slate-200 bg-white p-4">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-xs font-semibold text-slate-600">Full history</h4>
          {chips}
        </div>
        {hiddenNote}
        <div className="max-h-[75vh] overflow-y-auto pr-1">{list}</div>
      </section>
    )
  }
  return (
    <section>
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-xs font-semibold text-slate-600">Full history</h4>
        {chips}
      </div>
      {hiddenNote}
      {list}
    </section>
  )
}

function TimelineEntry({ item }: { item: TimelineItem }) {
  const meta: TimelineMeta = item.meta && typeof item.meta === 'object' ? item.meta : {}
  switch (item.kind) {
    case 'message': return <MessageBubble item={item} meta={meta} />
    case 'call': return <CallLine item={item} meta={meta} />
    case 'lead': return <LeadEntry item={item} meta={meta} />
    case 'visit': return <VisitEntry item={item} meta={meta} />
    default: return <NoteEntry item={item} meta={meta} />
  }
}

function Attachments({ list }: { list: unknown }) {
  if (!Array.isArray(list) || list.length === 0) return null
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {(list as TimelineAttachment[]).map((a, i) => {
        const label = `📎 ${attachmentLabel(a?.type)}`
        const url = safeHttpUrl(a?.url)
        return url ? (
          <a key={i} href={url} target="_blank" rel="noopener noreferrer"
            className="text-[10px] rounded px-1.5 py-0.5 bg-white border border-slate-200 text-teal-700 hover:underline">
            {label}
          </a>
        ) : (
          <Chip key={i} tone="bg-white border border-slate-200 text-slate-500">{label}</Chip>
        )
      })}
    </div>
  )
}

function Labels({ list }: { list: unknown }) {
  const labels = textList(list)
  if (labels.length === 0) return null
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {labels.map((l) => <Chip key={l}>{l}</Chip>)}
    </div>
  )
}

function Body({ value }: { value: string | null | undefined }) {
  const v = text(value)
  if (!v) return null
  return <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{v}</div>
}

function MessageBubble({ item, meta }: { item: TimelineItem; meta: TimelineMeta }) {
  const out = item.direction === 'out'
  const who = text(meta.sender) || text(item.author)
  const time = formatDhakaTime(item.at)
  const hasBody = !!text(item.body)
  const hasAttachments = Array.isArray(meta.attachments) && meta.attachments.length > 0
  const channel = text(meta.channel) || conversationSourceLabel(item.source)
  return (
    <div className={`flex ${out ? 'justify-end' : 'justify-start'}`}>
      <div className={`max-w-[85%] rounded-lg px-2.5 py-1.5 text-slate-800 ${out ? 'bg-teal-50 border border-teal-100' : 'bg-slate-100 border border-slate-100'}`}>
        <div className={`mb-0.5 flex flex-wrap items-center gap-1 text-[11px] font-semibold ${out ? 'text-teal-700' : 'text-slate-600'}`}>
          <span>{out ? 'Clinic message' : 'Patient message'}</span>
          {out ? <AgentTag name={who} fallback="Page, agent not recorded" /> : (who ? <span className="font-normal text-slate-500">· {who}</span> : null)}
        </div>
        <Body value={item.body} />
        {!hasBody && !hasAttachments && <div className="italic text-slate-400">No text saved</div>}
        <Attachments list={meta.attachments} />
        <Labels list={meta.labels} />
        <div className="mt-0.5 text-right text-[10px] text-slate-400">
          {[time, channel].filter(Boolean).join(' · ')}
        </div>
      </div>
    </div>
  )
}

function CallLine({ item, meta }: { item: TimelineItem; meta: TimelineMeta }) {
  const outcome = text(meta.outcome) || text(meta.outcome_code) || text(meta.status)
  const recording = safeHttpUrl(text(meta.recording_url))
  const callback = formatDhakaDateTime(text(meta.callback_at))
  const Icon = item.direction === 'out' ? PhoneOutgoing : item.direction === 'in' ? PhoneIncoming : Phone
  const label = item.direction === 'out' ? 'We called' : item.direction === 'in' ? 'They called' : 'Call'
  return (
    <div className="rounded-md border border-slate-200 bg-white p-2 text-slate-700">
      <div className="flex flex-wrap items-center gap-1.5">
        <Icon className="size-3.5 text-slate-500" aria-hidden="true" />
        <span className="font-medium">{label}</span>
        {outcome && <Chip tone="bg-slate-100 text-slate-700">{humanize(outcome)}</Chip>}
        <AgentTag name={text(item.author)} />
        <span className="ml-auto text-[10px] text-slate-400">{formatDhakaTime(item.at)}</span>
      </div>
      {text(item.body) && <div className="mt-1 text-slate-600"><Body value={item.body} /></div>}
      {(callback || recording) && (
        <div className="mt-1 flex flex-wrap gap-x-3 text-[11px]">
          {callback && <span className="text-amber-700">Callback: {callback}</span>}
          {recording && (
            <a href={recording} target="_blank" rel="noopener noreferrer" className="font-medium text-teal-700 hover:underline">▶ recording</a>
          )}
        </div>
      )}
    </div>
  )
}

function LeadEntry({ item, meta }: { item: TimelineItem; meta: TimelineMeta }) {
  const topic = text(meta.main_problem) || text(meta.topic)
  const status = text(meta.lead_status) || text(meta.status)
  const urgency = text(meta.urgency)
  const reasons = textList(meta.no_appointment_reasons)
  const source = text(meta.channel) || text(item.source)
  return (
    <div className="bg-indigo-50 border border-indigo-100 rounded-md p-2.5 text-slate-700">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-semibold text-indigo-800">Lead</span>
        {source && <span className="text-slate-600">· {source}</span>}
        {status && <Chip tone="bg-white border border-indigo-200 text-indigo-700">{humanize(status)}</Chip>}
        {urgency && <Chip tone="bg-amber-100 text-amber-800">Urgency: {urgency}</Chip>}
        <AgentTag name={text(item.author)} />
        <span className="ml-auto text-[10px] text-slate-400">{formatDhakaTime(item.at)}</span>
      </div>
      {topic && <div className="mt-0.5"><span className="font-medium">Problem:</span> {topic}</div>}
      {text(meta.ad_name) && <div className="mt-0.5 text-slate-500">Ad: {text(meta.ad_name)}</div>}
      {text(item.body) && <div className="mt-1"><span className="font-medium">Notes:</span> <Body value={item.body} /></div>}
      {reasons.length > 0 && <div className="mt-1"><span className="font-medium">No-appointment reasons:</span> {reasons.join(', ')}</div>}
      <Labels list={meta.labels} />
    </div>
  )
}

const NOTE_TONE: Record<string, { box: string; title: string; label: string }> = {
  follow_up: { box: 'bg-amber-50 border-amber-100', title: 'text-amber-800', label: 'Follow-up' },
  appointment: { box: 'bg-sky-50 border-sky-100', title: 'text-sky-800', label: 'Appointment' },
  chat_summary: { box: 'bg-violet-50 border-violet-100', title: 'text-violet-800', label: 'Chat summary' },
  note: { box: 'bg-slate-50 border-slate-200', title: 'text-slate-700', label: 'Note' },
}

function NoteEntry({ item, meta }: { item: TimelineItem; meta: TimelineMeta }) {
  const tone = NOTE_TONE[String(item.kind)] ?? { ...NOTE_TONE.note, label: humanize(String(item.kind)) || 'Note' }
  const outcome = text(meta.outcome) || text(meta.outcome_code) || text(meta.status)
  const apptDate = formatDhakaDate(text(meta.appointment_date))
  const callback = formatDhakaDateTime(text(meta.callback_at))
  const doctor = text(meta.doctor)
  const eventType = text(meta.event_type)
  if (item.source === 'crm_appointments') {
    const status = text(meta.status)
    return (
      <div className="rounded-md border-2 border-sky-200 bg-sky-50 p-2.5 text-slate-700">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-semibold text-sky-900">Appointment booked</span>
          {status && <span className={`rounded px-1.5 py-0.5 text-[11px] font-semibold ${apptTone(status)}`}>{humanize(status)}</span>}
          <AgentTag name={text(item.author)} />
          <span className="ml-auto text-[10px] text-slate-400">{formatDhakaTime(item.at)}</span>
        </div>
        <div className="mt-1 text-sm font-semibold text-slate-900">
          {apptDate || 'Date not set'}{text(meta.appointment_time) ? `, ${text(meta.appointment_time)}` : ''}
          {doctor && <span className="font-normal text-slate-700"> with <span className="font-semibold text-slate-900">{doctor}</span></span>}
        </div>
        {text(item.body) && <div className="mt-1"><Body value={item.body} /></div>}
      </div>
    )
  }
  return (
    <div className={`border rounded-md p-2.5 text-slate-700 ${tone.box}`}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={`font-semibold ${tone.title}`}>{tone.label}</span>
        {eventType && <span className="text-slate-600">· {humanize(eventType)}</span>}
        {outcome && <Chip tone="bg-white border border-slate-200 text-slate-700">{humanize(outcome)}</Chip>}
        <AgentTag name={text(item.author)} />
        <span className="ml-auto text-[10px] text-slate-400">{formatDhakaTime(item.at)}</span>
      </div>
      {(apptDate || doctor) && (
        <div className="mt-0.5">
          {apptDate && <><span className="font-medium">Date:</span> {apptDate}</>}
          {apptDate && doctor && ' · '}
          {doctor && <><span className="font-medium">Doctor:</span> {doctor}</>}
        </div>
      )}
      {text(item.body) && <div className="mt-1"><Body value={item.body} /></div>}
      {callback && <div className="mt-1 text-[11px] text-amber-700">Callback: {callback}</div>}
      <Labels list={meta.labels} />
    </div>
  )
}


function VisitEntry({ item, meta }: { item: TimelineItem; meta: TimelineMeta }) {
  const label = text(meta.visit_label) || 'Visit'
  const kinds = textList(meta.kinds)
  const tone = kinds.includes('surgery') ? 'bg-rose-50 border-rose-100 text-rose-800'
    : kinds.includes('therapy') ? 'bg-violet-50 border-violet-100 text-violet-800'
    : kinds.includes('wound_care') ? 'bg-amber-50 border-amber-100 text-amber-900'
    : kinds.includes('screening') ? 'bg-sky-50 border-sky-100 text-sky-800'
    : 'bg-slate-50 border-slate-200 text-slate-700'
  return (
    <div className={`border rounded-md p-2.5 ${tone}`}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-semibold">Visit · {label}</span>
        <AgentTag name={text(item.author)} fallback="Doctor not recorded" />
        <span className="ml-auto text-[10px] text-slate-400">billed</span>
      </div>
      {text(item.body) && <div className="mt-1 text-slate-700"><Body value={item.body} /></div>}
    </div>
  )
}
