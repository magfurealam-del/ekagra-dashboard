// What an agent needs in the first seconds after opening a patient: the
// problem, the doctor, the latest appointment, why they are being called and
// the last contact. Pure helpers, so node --test can run them.
import type { PatientContextSummary, TimelineItem } from './patientContextTypes.ts'
import { visitLabel, type PatientVisit } from './patientVisits.ts'

/** Appointment log lines that are reminder calls or system checks, not news. */
const HIDDEN_EVENTS = new Set([
  'night_before_call',
  'morning_of_call',
  'call_reversed:night_before',
  'call_reversed:morning_of',
  'invoice_visit_verified',
  'mis_exact_visit_verified',
  'mis_strict_legacy_relink',
  'created',
])

function str(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const t = value.trim()
  return t ? t : null
}

/** True for reminder or confirmation calls and system checks the timeline leaves out. */
export function isHiddenTimelineItem(item: Pick<TimelineItem, 'kind' | 'source' | 'meta'>): boolean {
  if (item.kind !== 'appointment' || item.source !== 'appointment_events') return false
  const type = str((item.meta as Record<string, unknown> | null | undefined)?.event_type)
  return type !== null && (HIDDEN_EVENTS.has(type) || type.startsWith('call_reversed'))
}

/** True for reminder or confirmation calls (for the "hidden" count shown to agents). */
export function isReminderCall(item: Pick<TimelineItem, 'kind' | 'source' | 'meta'>): boolean {
  if (!isHiddenTimelineItem(item)) return false
  const type = str((item.meta as Record<string, unknown> | null | undefined)?.event_type) ?? ''
  return type.endsWith('_call') || type.startsWith('call_reversed')
}

export type KeyFactHints = {
  problem?: string | null
  doctor?: string | null
  reason?: string | null
  /** What they asked about at Lead intake: the lead bucket, like Neuropathy or Wound. */
  interest?: string | null
}

export type Contact = { at: string; what: string; agent: string | null }
export type VisitFact = { date: string; doctor: string | null; what: string }
export type CareDone = { key: string; label: string; count: number; last: string }

export type KeyFacts = {
  problem: string | null
  interest: string | null
  doctor: string | null
  /** Every doctor or service the bookings were for, most booked first. */
  doctorsBooked: { name: string; count: number }[]
  appointment: { date: string; time: string | null; status: string | null; doctor: string | null } | null
  reason: string | null
  firstVisit: VisitFact | null
  lastVisit: VisitFact | null
  visitCount: number
  /** Screening, dressing, surgery, therapy and the rest, from billed visits. */
  careDone: CareDone[]
  firstContact: Contact | null
  lastContact: Contact | null
}

/**
 * Website form problems arrive as one line with the preferred time glued on,
 * and a lost newline that shows as a stray "n": "Wound in feet Diabetic
 * patientnPreferred time: Saturday ...". Keep only the problem.
 */
export function cleanProblemText(value: string | null | undefined): string | null {
  const t = str(value)
  if (!t) return null
  // The form joins the two with a newline; when the backslash is lost only the "n" is left.
  const cut = t.split(/(?:\\n|\n|\r|n(?=Preferred))?\s*Preferred (?:time|visit day|date)\s*:/)[0]
  return str(cut.replace(/\\n/g, ' ').replace(/\s+/g, ' '))
}

const CARE_ORDER: { key: string; label: string }[] = [
  { key: 'surgery', label: 'Surgery' },
  { key: 'admitted', label: 'Admitted' },
  { key: 'therapy', label: 'Therapy' },
  { key: 'wound_care', label: 'Dressing' },
  { key: 'screening', label: 'Screening' },
  { key: 'consult', label: 'Doctor visit' },
  { key: 'tests', label: 'Tests' },
]

function humanize(value: string): string {
  const t = value.replace(/[_:]+/g, ' ').trim()
  return t ? t.charAt(0).toUpperCase() + t.slice(1) : value
}

/** What a contact was, in a few words: "Hotline lead", "Call: not reached", "Patient message". */
function contactLabel(t: TimelineItem): string {
  const m = (t.meta ?? {}) as Record<string, unknown>
  if (t.kind === 'lead') {
    const channel = str(m.channel)
    return channel ? `${channel} lead` : 'Lead'
  }
  if (t.kind === 'message') return t.direction === 'out' ? 'Page reply' : 'Patient message'
  if (t.kind === 'chat_summary') return 'Messenger chat'
  const outcome = str(m.outcome)
  const base = t.kind === 'follow_up' ? 'Follow-up call' : t.direction === 'in' ? 'Incoming call' : 'Call'
  return outcome ? `${base}: ${humanize(outcome).toLowerCase()}` : base
}

const CONTACT_KINDS = new Set(['lead', 'call', 'follow_up', 'message', 'chat_summary'])

function time(value: string | null | undefined): number {
  const n = value ? Date.parse(value) : NaN
  return Number.isNaN(n) ? 0 : n
}

export function buildKeyFacts(input: {
  timeline: TimelineItem[]
  visits: PatientVisit[]
  summary: PatientContextSummary | null
  hints?: KeyFactHints | null
}): KeyFacts {
  const { timeline, visits, summary, hints } = input
  const byNewest = [...timeline].sort((a, b) => time(b.at) - time(a.at))
  const meta = (t: TimelineItem) => (t.meta ?? {}) as Record<string, unknown>

  const bookings = timeline
    .filter((t) => t.source === 'crm_appointments' && str(meta(t).appointment_date))
    .sort((a, b) => String(meta(b).appointment_date).localeCompare(String(meta(a).appointment_date)))
  const latest = bookings[0]
  const appointment = latest
    ? {
        date: String(meta(latest).appointment_date),
        time: str(meta(latest).appointment_time),
        status: str(meta(latest).status),
        doctor: str(meta(latest).doctor),
      }
    : null

  const lead = byNewest.find((t) => t.kind === 'lead' && (str(meta(t).main_problem) || str(meta(t).topic)))
  const problem =
    str(hints?.problem) ||
    (lead ? str(meta(lead).main_problem) || str(meta(lead).topic) : null) ||
    str(summary?.first_topic)

  const lastVisitDoctor = [...visits].sort((a, b) => b.date.localeCompare(a.date)).find((v) => str(v.doctor))?.doctor ?? null
  const leadDoctor = byNewest.find((t) => t.kind === 'lead' && str(meta(t).doctor))
  const doctor = str(hints?.doctor) || appointment?.doctor || (leadDoctor ? str(meta(leadDoctor).doctor) : null) || str(lastVisitDoctor)

  // Contacts: leads, calls, follow-ups and messages, oldest and newest.
  const contacts = timeline.filter((t) => CONTACT_KINDS.has(String(t.kind)) && time(t.at) > 0)
    .sort((a, b) => time(a.at) - time(b.at))
  const asContact = (t: TimelineItem): Contact => ({ at: t.at, what: contactLabel(t), agent: str(t.author) })
  let firstContact: Contact | null = contacts.length ? asContact(contacts[0]) : null
  const firstAt = str(summary?.first_contact_at)
  if (firstAt && (!firstContact || time(firstAt) < time(firstContact.at))) {
    firstContact = { at: firstAt, what: str(summary?.first_source) ? `${summary?.first_source} lead` : 'First contact', agent: null }
  }
  let lastContact: Contact | null = contacts.length ? asContact(contacts[contacts.length - 1]) : null
  const callAt = str(summary?.last_call_at)
  const msgAt = str(summary?.last_patient_message_at)
  if (callAt && time(callAt) > time(lastContact?.at) && time(callAt) >= time(msgAt)) {
    lastContact = { at: callAt, what: str(summary?.last_call_outcome) ?? 'Call', agent: str(summary?.last_call_agent) }
  } else if (msgAt && time(msgAt) > time(lastContact?.at)) {
    lastContact = { at: msgAt, what: 'Patient message', agent: null }
  }

  // Doctors the bookings were for, most booked first, then the newest.
  const booked = new Map<string, { name: string; count: number; last: string }>()
  for (const b of bookings) {
    const name = str(meta(b).doctor)
    if (!name) continue
    const k = name.toLowerCase()
    const d = String(meta(b).appointment_date)
    const cur = booked.get(k)
    if (cur) { cur.count += 1; if (d > cur.last) cur.last = d } else booked.set(k, { name, count: 1, last: d })
  }
  const doctorsBooked = [...booked.values()]
    .sort((a, b) => b.count - a.count || b.last.localeCompare(a.last))
    .map(({ name, count }) => ({ name, count }))

  // Visits and care from MIS bills.
  const asc = [...visits].sort((a, b) => a.date.localeCompare(b.date))
  const asVisit = (v: PatientVisit): VisitFact => ({ date: v.date, doctor: str(v.doctor), what: visitLabel(v) })
  const care: CareDone[] = []
  for (const c of CARE_ORDER) {
    const hits = c.key === 'admitted' ? asc.filter((v) => v.admitted) : asc.filter((v) => (v.kinds ?? []).includes(c.key))
    if (hits.length) care.push({ key: c.key, label: c.label, count: hits.length, last: hits[hits.length - 1].date })
  }

  return {
    problem: cleanProblemText(problem),
    interest: str(hints?.interest),
    doctor,
    doctorsBooked,
    appointment,
    reason: str(hints?.reason),
    firstVisit: asc.length ? asVisit(asc[0]) : null,
    lastVisit: asc.length > 1 ? asVisit(asc[asc.length - 1]) : null,
    visitCount: asc.length,
    careDone: care,
    firstContact,
    lastContact,
  }
}
