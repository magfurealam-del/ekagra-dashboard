// Pure helpers for the Offers & Check-ins page. No React, no Supabase, and only
// relative imports so node:test can run this file directly.

export type CheckinGroupKey = 'in_treatment' | 'missed_next' | 'reminder' | 'one_visit' | 'old_leads'

export type CheckinOutcome =
  | 'reached'
  | 'not_reached'
  | 'busy'
  | 'booked_appointment'
  | 'not_interested'
  | 'call_back'
  | 'wrong_number'

export type CheckinItem = {
  item_id: number
  patient_id: number | null
  lead_id: number | null
  name: string | null
  phone: string | null
  area: string | null
  last_visit_date: string | null
  visits: number | null
  lead_date: string | null
  topic: string | null
  reason: string | null
  warmth_score?: number | null
  warmth_reasons?: string[] | null
  care_type?: string | null
  care_label?: string | null
  care_summary?: string | null
  talk_tips?: string[] | null
  /** Opening line and offer fitted to this person's group and care type. */
  opening_line?: string | null
  offer?: string | null
  tries: number
  last_call_at: string | null
  last_outcome: string | null
  done_today: boolean
  today_outcome: string | null
}

export type CheckinGroup = {
  key: CheckinGroupKey
  label: string
  target: number
  opening_line: string
  offer?: string | null
  care_mix?: Record<string, number> | null
  available: number
  items: CheckinItem[]
}

export type CheckinList = {
  allowed: boolean
  date: string
  groups: CheckinGroup[]
}

export const CHECKIN_OUTCOMES: { code: CheckinOutcome; label: string; tone: string }[] = [
  { code: 'reached', label: 'Reached', tone: 'border-emerald-200 bg-emerald-50 text-emerald-800' },
  { code: 'not_reached', label: 'Not reached', tone: 'border-slate-200 bg-slate-50 text-slate-700' },
  { code: 'busy', label: 'Busy', tone: 'border-amber-200 bg-amber-50 text-amber-800' },
  { code: 'booked_appointment', label: 'Booked appointment', tone: 'border-teal-200 bg-teal-50 text-teal-800' },
  { code: 'not_interested', label: 'Not interested', tone: 'border-rose-200 bg-rose-50 text-rose-800' },
  { code: 'call_back', label: 'Call back later', tone: 'border-sky-200 bg-sky-50 text-sky-800' },
  { code: 'wrong_number', label: 'Wrong number', tone: 'border-rose-200 bg-rose-50 text-rose-800' },
]

export const GROUP_CHIP: Record<CheckinGroupKey, { label: string; tone: string }> = {
  in_treatment: { label: 'Check-in', tone: 'bg-teal-50 text-teal-800 border-teal-200' },
  missed_next: { label: 'Missed visit', tone: 'bg-amber-50 text-amber-800 border-amber-200' },
  reminder: { label: 'Reminder', tone: 'bg-sky-50 text-sky-800 border-sky-200' },
  one_visit: { label: 'Offer', tone: 'bg-violet-50 text-violet-800 border-violet-200' },
  old_leads: { label: 'Old lead', tone: 'bg-slate-100 text-slate-700 border-slate-200' },
}

const DHAKA = 'Asia/Dhaka'
const DHAKA_OFFSET_HOURS = 6 // Bangladesh has no daylight saving time.
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/

/** Readable label for an outcome code; unknown codes are humanized. */
export function outcomeLabel(code: string | null | undefined): string {
  if (!code) return ''
  const known = CHECKIN_OUTCOMES.find((o) => o.code === code)
  if (known) return known.label
  const text = code.replace(/_/g, ' ').trim()
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : ''
}

/** Today's calendar date in Dhaka as 'YYYY-MM-DD'. */
export function todayDhakaIso(now: number = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: DHAKA, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now))
}

function parseInstant(value: string): { date: Date; dateOnly: boolean } | null {
  const m = DATE_ONLY.exec(value)
  if (m) {
    const date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
    return Number.isNaN(date.getTime()) ? null : { date, dateOnly: true }
  }
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : { date, dateOnly: false }
}

/**
 * "12 Nov" in Dhaka; the year is added when it is not the current Dhaka year.
 * Date-only strings ('2026-11-12') are calendar dates and never shift.
 */
export function formatDhakaDay(value: string | null | undefined, now: number = Date.now()): string {
  if (!value) return ''
  const parsed = parseInstant(value)
  if (!parsed) return ''
  const timeZone = parsed.dateOnly ? 'UTC' : DHAKA
  const year = new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric' }).format(parsed.date)
  const thisYear = todayDhakaIso(now).slice(0, 4)
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    day: 'numeric',
    month: 'short',
    ...(year !== thisYear ? { year: 'numeric' } : {}),
  }).format(parsed.date)
}

/** "12 Nov, 3:40 pm" in Dhaka for timestamps (date-only values show the day alone). */
export function formatDhakaDayTime(value: string | null | undefined, now: number = Date.now()): string {
  if (!value) return ''
  const parsed = parseInstant(value)
  if (!parsed) return ''
  const day = formatDhakaDay(value, now)
  if (parsed.dateOnly) return day
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: DHAKA, hour: 'numeric', minute: '2-digit', hour12: true }).format(parsed.date)
  return `${day}, ${time}`
}

/** A datetime-local value ('YYYY-MM-DDTHH:mm'), read as Dhaka time, to an ISO instant. */
export function dhakaLocalToIso(value: string | null | undefined): string | null {
  if (!value) return null
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim())
  if (!m) return null
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? '0'].map(Number)
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null
  const ms = Date.UTC(y, mo - 1, d, h - DHAKA_OFFSET_HOURS, mi, s)
  const check = new Date(ms + DHAKA_OFFSET_HOURS * 3600 * 1000)
  // Reject impossible days such as 31 Feb instead of rolling them over.
  if (check.getUTCDate() !== d || check.getUTCMonth() !== mo - 1) return null
  return new Date(ms).toISOString()
}

/** An instant as a Dhaka datetime-local value, e.g. for the input's default or min. */
export function isoToDhakaLocal(ms: number): string {
  const d = new Date(ms + DHAKA_OFFSET_HOURS * 3600 * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
}

/** Default call-back time: tomorrow 11:00 in Dhaka. */
export function defaultCallbackLocal(now: number = Date.now()): string {
  const today = todayDhakaIso(now)
  const [y, m, d] = today.split('-').map(Number)
  const tomorrow = new Date(Date.UTC(y, m - 1, d + 1))
  return `${tomorrow.toISOString().slice(0, 10)}T11:00`
}

/**
 * The next item not done today after `currentId`, wrapping to the top of the
 * group. Returns null when every item is done.
 */
export function nextUndoneItem(items: CheckinItem[], currentId: number | null): CheckinItem | null {
  if (!items.length) return null
  const start = currentId == null ? -1 : items.findIndex((i) => i.item_id === currentId)
  for (let step = 1; step <= items.length; step += 1) {
    const item = items[(start + step + items.length) % items.length]
    if (item && !item.done_today && item.item_id !== currentId) return item
  }
  return null
}

export function groupProgress(group: Pick<CheckinGroup, 'items' | 'target'>): { done: number; target: number; reached: boolean } {
  const done = group.items.filter((i) => i.done_today).length
  const target = Math.max(0, Number(group.target) || 0)
  return { done, target, reached: target > 0 && done >= target }
}

/** Apply a saved outcome to the list without a reload. */
export function markItemDone(list: CheckinList, itemId: number, outcome: string, at: string): CheckinList {
  return {
    ...list,
    groups: list.groups.map((g) => ({
      ...g,
      items: g.items.map((i) =>
        i.item_id === itemId
          ? { ...i, done_today: true, today_outcome: outcome, last_outcome: outcome, last_call_at: at, tries: (Number(i.tries) || 0) + 1 }
          : i,
      ),
    })),
  }
}

/** "Last visit 12 Nov (3 visits)" for patients, "Asked 3 Nov · topic" for leads. */
export function historyLine(item: CheckinItem, now: number = Date.now()): string {
  if (item.last_visit_date || (item.patient_id != null && item.lead_date == null)) {
    const day = formatDhakaDay(item.last_visit_date, now)
    const count = item.visits != null ? `${item.visits} ${item.visits === 1 ? 'visit' : 'visits'}` : ''
    if (day) return count ? `Last visit ${day} (${count})` : `Last visit ${day}`
    return count
  }
  const day = formatDhakaDay(item.lead_date, now)
  const parts = [day ? `Asked ${day}` : '', item.topic?.trim() || ''].filter(Boolean)
  return parts.join(' · ')
}

/** "2 tries · last: Not reached" or '' when never called. */
export function triesLine(item: Pick<CheckinItem, 'tries' | 'last_outcome'>): string {
  const tries = Number(item.tries) || 0
  if (!tries && !item.last_outcome) return ''
  const parts = [`${tries} ${tries === 1 ? 'try' : 'tries'}`]
  if (item.last_outcome) parts.push(`last: ${outcomeLabel(item.last_outcome)}`)
  return parts.join(' · ')
}

/** Accept only a well-formed list payload. */
export function asCheckinList(data: unknown): CheckinList | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const d = data as Partial<CheckinList>
  if (typeof d.allowed !== 'boolean') return null
  return {
    allowed: d.allowed,
    date: typeof d.date === 'string' ? d.date : '',
    groups: Array.isArray(d.groups)
      ? d.groups.map((g) => ({ ...g, items: Array.isArray(g?.items) ? g.items : [] }))
      : [],
  }
}

/** Warmth band for the badge: 70+ hot, 45-69 warm, below that cool. */
export function warmthBand(score: number | null | undefined): 'hot' | 'warm' | 'cool' | null {
  if (score == null || Number.isNaN(Number(score))) return null
  const n = Number(score)
  if (n >= 70) return 'hot'
  if (n >= 45) return 'warm'
  return 'cool'
}
