'use client'

import { useEffect, useMemo, useState } from 'react'
import { PhoneIncoming, PhoneOutgoing, Phone } from 'lucide-react'
import { supabase } from '@/lib/supabase'
import { withTimeout } from '@/lib/withTimeout'
import CareTypeCard from './CareTypeCard'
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
  dayLabel,
  dedupeAds,
  filterTimeline,
  formatDhakaDate,
  formatDhakaDateTime,
  formatDhakaTime,
  gradeLabel,
  gradeTone,
  groupByDay,
  humanize,
  safeHttpUrl,
  sortNewestFirst,
  type TimelineFilter,
} from './patientContextFormat'

type Variant = 'panel' | 'page'

type Props = {
  patientId: number | null
  phone: string | null
  variant: Variant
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

export default function PatientContext({ patientId, phone, variant }: Props) {
  const pid = normalizePatientId(patientId)
  const ph = phone && phone.trim() ? phone.trim() : null
  const enabled = pid !== null || ph !== null
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<LoadResult | null>(null)
  const requestKey = `${pid ?? ''}|${ph ?? ''}|${attempt}`

  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    let active = true
    const timer = setTimeout(() => {
      withTimeout(
        supabase
          .rpc('get_patient_context', { p_patient_id: pid, p_phone: ph, p_limit: 250 })
          .abortSignal(controller.signal),
        RPC_TIMEOUT_MS,
        'Conversation history timed out',
      )
        .then(({ data, error }) => {
          if (!active) return
          if (error) {
            setResult({ key: requestKey, data: null, error: error.message || 'Request failed' })
            return
          }
          const payload = asPayload(data)
          setResult(payload
            ? { key: requestKey, data: payload, error: null }
            : { key: requestKey, data: null, error: 'Unexpected response' })
        })
        .catch((err: unknown) => {
          controller.abort()
          if (!active) return
          setResult({ key: requestKey, data: null, error: err instanceof Error ? err.message : 'Request failed' })
        })
    }, START_DELAY_MS)
    return () => {
      active = false
      clearTimeout(timer)
      controller.abort()
    }
  }, [enabled, pid, ph, requestKey])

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
      <CareTypeCard patientId={pid} variant={variant} />
      {/* Keyed per patient so filters / expanded state reset when the selection changes. */}
      <ContextBody key={`${pid ?? ''}|${ph ?? ''}`} data={current.data} variant={variant} />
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

function ContextBody({ data, variant }: { data: PatientContextPayload; variant: Variant }) {
  const [now] = useState(() => Date.now())
  const summary = data.summary ?? null
  const ads = useMemo(() => dedupeAds(data.ads), [data.ads])
  const conversations = data.conversations ?? []
  const timeline = useMemo(() => sortNewestFirst((data.timeline ?? []).filter((t) => t && typeof t === 'object')), [data.timeline])

  const brief = <BriefCard summary={summary} now={now} variant={variant} />
  const adCard = <AdsCard ads={ads} variant={variant} />
  const convCard = <ConversationsCard conversations={conversations} variant={variant} />
  const history = <TimelineCard timeline={timeline} now={now} variant={variant} />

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
      {adCard}
      {convCard}
      {history}
    </div>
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

function TimelineCard({ timeline, now, variant }: { timeline: TimelineItem[]; now: number; variant: Variant }) {
  const [filter, setFilter] = useState<TimelineFilter>('all')
  const [limit, setLimit] = useState(PAGE_SIZE)
  const counts = useMemo(() => countByFilter(timeline), [timeline])
  const filtered = useMemo(() => filterTimeline(timeline, filter), [timeline, filter])
  const shown = filtered.slice(0, limit)
  const groups = groupByDay(shown)

  const chips = (
    <div className="flex flex-wrap gap-1" role="group" aria-label="Filter history">
      {TIMELINE_FILTERS.map((f) => (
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

  const list = shown.length === 0 ? (
    <p className="text-xs text-slate-400 py-2">
      {timeline.length === 0 ? 'No messages, calls or notes recorded.' : 'Nothing in this filter.'}
    </p>
  ) : (
    <div className="space-y-3">
      {groups.map((g) => (
        <div key={g.day}>
          <div className="sticky top-0 z-10 -mx-1 mb-1.5 bg-white/95 px-1 py-1 text-[11px] font-semibold text-slate-500 backdrop-blur">
            {g.day === 'unknown' ? 'Date not recorded' : dayLabel(g.day, now)}
          </div>
          <div className="space-y-1.5">
            {g.items.map((item, i) => <TimelineEntry key={`${item.kind}-${item.at}-${i}`} item={item} />)}
          </div>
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
        <div className={`mb-0.5 text-[10px] font-medium ${out ? 'text-teal-700' : 'text-slate-500'}`}>
          {out ? (who ? `Clinic · ${who}` : 'Clinic') : (who || (item.direction === 'in' ? 'Patient' : 'Message'))}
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
        <span className="text-slate-500">{text(item.author) || 'Agent not recorded'}</span>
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
        <span className="ml-auto text-[10px] text-slate-400">{formatDhakaTime(item.at)}</span>
      </div>
      {topic && <div className="mt-0.5"><span className="font-medium">Problem:</span> {topic}</div>}
      {text(meta.ad_name) && <div className="mt-0.5 text-slate-500">Ad: {text(meta.ad_name)}</div>}
      {text(item.author) && <div className="mt-0.5 text-slate-500">Agent: {text(item.author)}</div>}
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
  return (
    <div className={`border rounded-md p-2.5 text-slate-700 ${tone.box}`}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={`font-semibold ${tone.title}`}>{tone.label}</span>
        {eventType && <span className="text-slate-600">· {humanize(eventType)}</span>}
        {outcome && <Chip tone="bg-white border border-slate-200 text-slate-700">{humanize(outcome)}</Chip>}
        <span className="ml-auto text-[10px] text-slate-400">{formatDhakaTime(item.at)}</span>
      </div>
      {(apptDate || doctor) && (
        <div className="mt-0.5">
          {apptDate && <><span className="font-medium">Date:</span> {apptDate}</>}
          {apptDate && doctor && ' · '}
          {doctor && <><span className="font-medium">Doctor:</span> {doctor}</>}
        </div>
      )}
      {text(item.author) && <div className="mt-0.5 text-slate-500">By {text(item.author)}</div>}
      {text(item.body) && <div className="mt-1"><Body value={item.body} /></div>}
      {callback && <div className="mt-1 text-[11px] text-amber-700">Callback: {callback}</div>}
      <Labels list={meta.labels} />
    </div>
  )
}

