// Pure formatting helpers for the patient context view. Relative imports only,
// so `node --experimental-strip-types --test` can run the tests without aliases.
import type {
  PatientContextAd,
  PatientContextSummary,
  TimelineItem,
} from './patientContextTypes.ts'

export const CLINIC_TZ = 'Asia/Dhaka'

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

/** Parse an ISO timestamp. Date-only values are taken as midnight in Dhaka. */
export function parseWhen(value: string | null | undefined): Date | null {
  if (!value) return null
  const text = String(value).trim()
  const date = DATE_ONLY.test(text) ? new Date(`${text}T00:00:00+06:00`) : new Date(text)
  return Number.isNaN(date.getTime()) ? null : date
}

/** YYYY-MM-DD of the clinic (Dhaka) calendar day. */
export function dhakaDayKey(value: string | Date | null | undefined): string | null {
  const date = value instanceof Date ? value : parseWhen(value)
  if (!date || Number.isNaN(date.getTime())) return null
  return date.toLocaleDateString('en-CA', { timeZone: CLINIC_TZ })
}

/** "07 Nov 2026" in Dhaka time; '' when unknown. */
export function formatDhakaDate(value: string | null | undefined): string {
  const date = parseWhen(value)
  if (!date) return ''
  return date.toLocaleDateString('en-GB', { timeZone: CLINIC_TZ, day: '2-digit', month: 'short', year: 'numeric' })
}

/** "2:05 pm" in Dhaka time; '' when unknown or a date-only value. */
export function formatDhakaTime(value: string | null | undefined): string {
  if (!value || DATE_ONLY.test(String(value).trim())) return ''
  const date = parseWhen(value)
  if (!date) return ''
  return date
    .toLocaleTimeString('en-GB', { timeZone: CLINIC_TZ, hour: 'numeric', minute: '2-digit', hour12: true })
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

/** "07 Nov 2026, 2:05 pm" in Dhaka time; '' when unknown. */
export function formatDhakaDateTime(value: string | null | undefined): string {
  const day = formatDhakaDate(value)
  if (!day) return ''
  const time = formatDhakaTime(value)
  return time ? `${day}, ${time}` : day
}

function plural(n: number, unit: string) {
  return `${n} ${unit}${n === 1 ? '' : 's'}`
}

/**
 * Human relative time: "just now", "15 min ago", "3 hours ago" for the last
 * 24 hours, then clinic calendar days ("yesterday", "2 days ago"), then weeks,
 * months and years. Future values read "in 3 days" / "tomorrow". '' when unknown.
 */
export function relativeTime(value: string | null | undefined, now: number = Date.now()): string {
  const date = parseWhen(value)
  if (!date) return ''
  const isDateOnly = DATE_ONLY.test(String(value).trim())
  const diffMs = now - date.getTime()
  if (!isDateOnly && diffMs >= 0 && diffMs < 24 * 3600 * 1000) {
    const minutes = Math.floor(diffMs / 60000)
    if (minutes < 1) return 'just now'
    if (minutes < 60) return `${minutes} min ago`
    return `${plural(Math.floor(minutes / 60), 'hour')} ago`
  }
  const nowKey = dhakaDayKey(new Date(now))
  const thenKey = dhakaDayKey(date)
  if (!nowKey || !thenKey) return ''
  const days = Math.round((Date.parse(`${nowKey}T00:00:00Z`) - Date.parse(`${thenKey}T00:00:00Z`)) / 86400000)
  if (days === 0) return 'today'
  if (days === 1) return 'yesterday'
  if (days === -1) return 'tomorrow'
  if (days < 0) return `in ${plural(-days, 'day')}`
  if (days < 14) return `${days} days ago`
  if (days < 60) return `${Math.floor(days / 7)} weeks ago`
  if (days < 365) return `${plural(Math.floor(days / 30), 'month')} ago`
  return `${plural(Math.floor(days / 365), 'year')} ago`
}

/** Day header label: "Today", "Yesterday" or "Mon, 07 Nov 2026" (Dhaka). */
export function dayLabel(dayKey: string, now: number = Date.now()): string {
  const todayKey = dhakaDayKey(new Date(now))
  if (dayKey === todayKey) return 'Today'
  const yesterday = dhakaDayKey(new Date(now - 86400000))
  if (dayKey === yesterday) return 'Yesterday'
  const date = new Date(`${dayKey}T12:00:00+06:00`)
  if (Number.isNaN(date.getTime())) return dayKey
  return date.toLocaleDateString('en-GB', { timeZone: CLINIC_TZ, weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' })
}

export type DayGroup<T> = { day: string; items: T[] }

/** Group items (already sorted) into consecutive clinic days, keeping order. */
export function groupByDay<T extends { at?: string | null }>(items: T[]): DayGroup<T>[] {
  const groups: DayGroup<T>[] = []
  for (const item of items) {
    const day = dhakaDayKey(item.at) ?? 'unknown'
    const last = groups[groups.length - 1]
    if (last && last.day === day) last.items.push(item)
    else groups.push({ day, items: [item] })
  }
  return groups
}

export type TimelineFilter = 'all' | 'visits' | 'messages' | 'calls' | 'notes'

export const TIMELINE_FILTERS: { key: TimelineFilter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'visits', label: 'Visits' },
  { key: 'messages', label: 'Messages' },
  { key: 'calls', label: 'Calls' },
  { key: 'notes', label: 'Notes' },
]

const NOTE_KINDS = new Set(['lead', 'follow_up', 'appointment', 'note', 'chat_summary'])

export function matchesFilter(item: Pick<TimelineItem, 'kind'>, filter: TimelineFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'visits') return item.kind === 'visit'
  if (filter === 'messages') return item.kind === 'message'
  if (filter === 'calls') return item.kind === 'call'
  return NOTE_KINDS.has(String(item.kind))
}

export function filterTimeline<T extends Pick<TimelineItem, 'kind'>>(items: T[], filter: TimelineFilter): T[] {
  return items.filter((item) => matchesFilter(item, filter))
}

export function countByFilter(items: Pick<TimelineItem, 'kind'>[]): Record<TimelineFilter, number> {
  const counts: Record<TimelineFilter, number> = { all: items.length, visits: 0, messages: 0, calls: 0, notes: 0 }
  for (const item of items) {
    if (matchesFilter(item, 'visits')) counts.visits += 1
    else if (matchesFilter(item, 'messages')) counts.messages += 1
    else if (matchesFilter(item, 'calls')) counts.calls += 1
    else if (matchesFilter(item, 'notes')) counts.notes += 1
  }
  return counts
}

/** Sort newest first; items without a valid time go last, original order kept. */
export function sortNewestFirst<T extends { at?: string | null }>(items: T[]): T[] {
  return items
    .map((item, index) => ({ item, index, t: parseWhen(item.at)?.getTime() ?? Number.NEGATIVE_INFINITY }))
    .sort((a, b) => (b.t - a.t) || (a.index - b.index))
    .map((entry) => entry.item)
}

/** One entry per ad_id, newest touch first. */
export function dedupeAds(ads: PatientContextAd[] | null | undefined): PatientContextAd[] {
  const when = (ad: PatientContextAd) => parseWhen(ad.first_touch_at ?? ad.lead_at)?.getTime() ?? Number.NEGATIVE_INFINITY
  const sorted = [...(ads ?? [])].filter((ad) => ad && ad.ad_id).sort((a, b) => when(b) - when(a))
  const seen = new Set<string>()
  return sorted.filter((ad) => {
    const key = String(ad.ad_id)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function conversationSourceLabel(source: string | null | undefined, hasText?: boolean | null): string {
  if (source === 'zernio') return 'Messenger'
  if (source === 'messenger_webhook') return 'Messenger (older webhook copy)'
  if (source === 'page_inbox') return hasText ? 'Page inbox' : 'Page inbox (no text saved)'
  return source ? String(source) : 'Unknown source'
}

export function gradeTone(grade: string | null | undefined): string {
  switch ((grade ?? '').toLowerCase()) {
    case 'hot': return 'bg-red-100 text-red-700'
    case 'warm': return 'bg-amber-100 text-amber-800'
    case 'cold': return 'bg-slate-200 text-slate-700'
    default: return 'bg-slate-100 text-slate-600'
  }
}

/** "Hot · 82" / "Warm" / ''. */
export function gradeLabel(grade: string | null | undefined, score: number | null | undefined): string {
  const g = grade ? grade.charAt(0).toUpperCase() + grade.slice(1).toLowerCase() : ''
  const s = typeof score === 'number' && Number.isFinite(score) ? String(Math.round(score)) : ''
  if (g && s) return `${g} · ${s}`
  return g || (s ? `Score ${s}` : '')
}

export function truncate(text: string | null | undefined, max: number): string {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  return `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

/** Only http(s) links are rendered as anchors. */
export function safeHttpUrl(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    const parsed = new URL(String(url))
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : null
  } catch {
    return null
  }
}

export function attachmentLabel(type: string | null | undefined): string {
  const t = (type ?? '').toLowerCase()
  if (!t) return 'attachment'
  if (t.includes('image') || t === 'photo' || t === 'sticker') return t === 'sticker' ? 'sticker' : 'image'
  if (t.includes('video')) return 'video'
  if (t.includes('audio') || t.includes('voice')) return 'voice note'
  if (t === 'file' || t.includes('pdf') || t.includes('document')) return 'file'
  return t.replace(/_/g, ' ')
}

/** "follow_up" -> "Follow up". */
export function humanize(value: string | null | undefined): string {
  if (!value) return ''
  const text = String(value).replace(/_/g, ' ').trim()
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function isKnownCount(n: number | null | undefined): n is number {
  return typeof n === 'number' && Number.isFinite(n)
}

/**
 * Short plain-language lines for the "Before you call" card. Only facts present
 * in the summary are used; unknown values are left out rather than shown as 0.
 */
export function buildBriefLines(summary: PatientContextSummary | null | undefined, now: number = Date.now()): string[] {
  if (!summary) return []
  const lines: string[] = []

  const firstDate = formatDhakaDate(summary.first_contact_at)
  if (firstDate || summary.first_source || summary.first_topic) {
    let line = 'First reached us'
    if (firstDate) {
      const rel = relativeTime(summary.first_contact_at, now)
      line += ` on ${firstDate}${rel ? ` (${rel})` : ''}`
    }
    if (summary.first_source) line += ` via ${summary.first_source}`
    if (summary.first_topic) line += ` about ${summary.first_topic}`
    lines.push(`${line}.`)
  }

  if (summary.ad_name || summary.campaign_name) {
    const parts = [summary.ad_name ? `“${summary.ad_name}”` : null, summary.campaign_name ? `campaign ${summary.campaign_name}` : null]
    lines.push(`Came from Facebook ad ${parts.filter(Boolean).join(' · ')}.`)
  }

  if (summary.last_patient_message || summary.last_patient_message_at) {
    const rel = relativeTime(summary.last_patient_message_at, now)
    const when = rel ? ` ${rel}` : ''
    lines.push(summary.last_patient_message
      ? `Last wrote${when}: “${truncate(summary.last_patient_message, 140)}”`
      : `Last messaged${when} (text not saved).`)
  }

  if (summary.last_call_at || summary.last_call_outcome || summary.last_call_note) {
    const rel = relativeTime(summary.last_call_at, now)
    let line = `Last call${rel ? ` ${rel}` : ''}: ${summary.last_call_outcome || 'outcome not recorded'}`
    if (summary.last_call_note) line += ` — “${truncate(summary.last_call_note, 140)}”`
    if (summary.last_call_agent) line += ` (${summary.last_call_agent})`
    lines.push(line)
  }

  const counts: string[] = []
  if (isKnownCount(summary.message_count)) {
    let msg = plural(summary.message_count, 'message')
    if (isKnownCount(summary.patient_message_count)) msg += ` (${summary.patient_message_count} from patient)`
    counts.push(msg)
  }
  if (isKnownCount(summary.call_count)) counts.push(plural(summary.call_count, 'call'))
  if (isKnownCount(summary.lead_count)) counts.push(plural(summary.lead_count, 'lead'))
  if (counts.length) lines.push(counts.join(' · '))

  if (isKnownCount(summary.chats_without_text) && summary.chats_without_text > 0) {
    lines.push(`${summary.chats_without_text} chat${summary.chats_without_text === 1 ? '' : 's'} happened before we saved text.`)
  }

  return lines
}

export type MonthGroup<T> = { month: string; label: string; days: DayGroup<T>[] }

/** Group already-sorted items by clinic month, then by day inside each month. */
export function groupByMonth<T extends { at?: string | null }>(items: T[]): MonthGroup<T>[] {
  const months: MonthGroup<T>[] = []
  for (const day of groupByDay(items)) {
    const month = day.day === 'unknown' ? 'unknown' : day.day.slice(0, 7)
    let last = months[months.length - 1]
    if (!last || last.month !== month) {
      const label = month === 'unknown'
        ? 'Date not recorded'
        : new Date(`${month}-15T12:00:00+06:00`).toLocaleDateString('en-GB', { timeZone: CLINIC_TZ, month: 'long', year: 'numeric' })
      last = { month, label, days: [] }
      months.push(last)
    }
    last.days.push(day)
  }
  return months
}

/** Big and small parts of a day's date for the timeline's date column. */
export function dayParts(dayKey: string, now: number = Date.now()): { big: string; small: string } {
  if (dayKey === 'unknown') return { big: 'No date', small: '' }
  const date = new Date(`${dayKey}T12:00:00+06:00`)
  if (Number.isNaN(date.getTime())) return { big: dayKey, small: '' }
  const big = date.toLocaleDateString('en-GB', { timeZone: CLINIC_TZ, day: 'numeric', month: 'short' })
  const label = dayLabel(dayKey, now)
  const small = label === 'Today' || label === 'Yesterday'
    ? label
    : date.toLocaleDateString('en-GB', { timeZone: CLINIC_TZ, weekday: 'short' }) + ' · ' + relativeTime(`${dayKey}T12:00:00+06:00`, now)
  return { big, small }
}
