// Billed visits (MIS) for the agent timeline, and the treatment steps strip.
// Pure helpers, no React, so node:test can run them directly.

export type PatientVisit = {
  date: string
  doctor?: string | null
  admitted?: boolean | null
  kinds?: string[] | null
  items?: string[] | null
}

export type JourneyStep = {
  key: string
  label: string
  when: string
  tone: 'contact' | 'surgery' | 'therapy' | 'wound' | 'screening' | 'visit' | 'gap'
}

export type Warmth = { score: number; reasons: string[] }

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

export function parseVisits(data: unknown): PatientVisit[] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return []
  const root = data as { allowed?: unknown; visits?: unknown }
  if (root.allowed === false || !Array.isArray(root.visits)) return []
  const out: PatientVisit[] = []
  for (const v of root.visits) {
    if (!v || typeof v !== 'object') continue
    const r = v as PatientVisit
    if (typeof r.date !== 'string' || !DATE_ONLY.test(r.date)) continue
    out.push({
      date: r.date,
      doctor: typeof r.doctor === 'string' && r.doctor.trim() ? r.doctor.trim() : null,
      admitted: r.admitted === true,
      kinds: Array.isArray(r.kinds) ? r.kinds.filter((k): k is string => typeof k === 'string') : [],
      items: Array.isArray(r.items) ? r.items.filter((k): k is string => typeof k === 'string' && !!k.trim()) : [],
    })
  }
  return out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
}

const KIND_LABEL: Record<string, string> = {
  surgery: 'Surgery', therapy: 'Therapy', wound_care: 'Dressing', screening: 'Foot check',
  consult: 'Doctor visit', tests: 'Tests', medicines: 'Medicines',
}
const KIND_ORDER = ['surgery', 'therapy', 'wound_care', 'screening', 'consult', 'tests', 'medicines']

/** Main label for one visit, from the most involved care that day. */
export function visitLabel(v: PatientVisit): string {
  const kinds = v.kinds ?? []
  const main = KIND_ORDER.find((k) => kinds.includes(k))
  const base = main ? KIND_LABEL[main] : 'Visit'
  return v.admitted ? `${base} · admitted` : base
}

/** A visit as a timeline item, at midday Dhaka so it sorts within its day. */
export function visitToTimelineItem(v: PatientVisit) {
  return {
    at: `${v.date}T12:00:00+06:00`,
    source: 'mis_visit',
    kind: 'visit',
    direction: null,
    author: v.doctor ?? null,
    body: (v.items ?? []).join(' · ') || null,
    meta: { visit_label: visitLabel(v), kinds: v.kinds ?? [] },
  }
}

function fmt(date: string): string {
  const d = new Date(`${date}T12:00:00+06:00`)
  if (Number.isNaN(d.getTime())) return date
  return d.toLocaleDateString('en-GB', { timeZone: 'Asia/Dhaka', day: 'numeric', month: 'short' })
}

function dayDiff(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000)
}

/**
 * Treatment steps, oldest first: first contact, first visit, surgery, therapy,
 * dressings, screening, last visit, and how long ago that was.
 */
export function buildJourney(visits: PatientVisit[], firstContactAt: string | null | undefined, today: string): JourneyStep[] {
  const asc = [...visits].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))
  const steps: JourneyStep[] = []
  const contactDay = typeof firstContactAt === 'string' ? firstContactAt.slice(0, 10) : null
  if (contactDay && DATE_ONLY.test(contactDay) && (!asc.length || contactDay <= asc[0].date)) {
    steps.push({ key: 'contact', label: 'First contact', when: fmt(contactDay), tone: 'contact' })
  }
  if (!asc.length) return steps
  steps.push({ key: 'first', label: 'First visit', when: fmt(asc[0].date), tone: 'visit' })
  const withKind = (k: string) => asc.filter((v) => (v.kinds ?? []).includes(k))
  const surgery = withKind('surgery')
  if (surgery.length) {
    steps.push({ key: 'surgery', label: surgery.length > 1 ? `Surgery (${surgery.length} days)` : 'Surgery', when: fmt(surgery[surgery.length - 1].date), tone: 'surgery' })
  }
  const admitted = asc.filter((v) => v.admitted)
  if (admitted.length) {
    steps.push({ key: 'admitted', label: `Admitted ${admitted.length} day${admitted.length === 1 ? '' : 's'}`, when: fmt(admitted[0].date), tone: 'surgery' })
  }
  const therapy = withKind('therapy')
  if (therapy.length) {
    steps.push({ key: 'therapy', label: `Therapy ${therapy.length} day${therapy.length === 1 ? '' : 's'}`, when: `to ${fmt(therapy[therapy.length - 1].date)}`, tone: 'therapy' })
  }
  const dressings = withKind('wound_care')
  if (dressings.length) {
    steps.push({ key: 'wound', label: `${dressings.length} dressing${dressings.length === 1 ? '' : 's'}`, when: `to ${fmt(dressings[dressings.length - 1].date)}`, tone: 'wound' })
  }
  const screening = withKind('screening')
  if (screening.length) {
    steps.push({ key: 'screening', label: 'Foot check', when: fmt(screening[screening.length - 1].date), tone: 'screening' })
  }
  const last = asc[asc.length - 1]
  if (asc.length > 1) steps.push({ key: 'last', label: 'Last visit', when: fmt(last.date), tone: 'visit' })
  if (DATE_ONLY.test(today)) {
    const gap = dayDiff(last.date, today)
    if (gap > 0) steps.push({ key: 'gap', label: `${gap} day${gap === 1 ? '' : 's'} since`, when: 'today', tone: 'gap' })
  }
  return steps
}

/** Split "a; b; c" or "a · b" reason text into short chips. */
export function reasonList(value: string | string[] | null | undefined): string[] {
  if (Array.isArray(value)) return value.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
  if (typeof value !== 'string') return []
  return value.split(/\s*(?:;|·|\|)\s*/).map((v) => v.trim()).filter(Boolean)
}

export function warmthBandOf(score: number): 'hot' | 'warm' | 'cool' {
  return score >= 70 ? 'hot' : score >= 45 ? 'warm' : 'cool'
}
