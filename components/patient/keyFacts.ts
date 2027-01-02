// What an agent needs in the first seconds after opening a patient: the
// problem, the doctor, the latest appointment, why they are being called and
// the last contact. Pure helpers, so node --test can run them.
import type { PatientContextSummary, TimelineItem } from './patientContextTypes.ts'
import type { PatientVisit } from './patientVisits.ts'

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

export type KeyFacts = {
  problem: string | null
  interest: string | null
  doctor: string | null
  appointment: { date: string; time: string | null; status: string | null; doctor: string | null } | null
  reason: string | null
  lastContact: { at: string; what: string; agent: string | null } | null
}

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

  let lastContact: KeyFacts['lastContact'] = null
  const callAt = str(summary?.last_call_at)
  const msgAt = str(summary?.last_patient_message_at)
  if (callAt && time(callAt) >= time(msgAt)) {
    lastContact = { at: callAt, what: str(summary?.last_call_outcome) ?? 'Call', agent: str(summary?.last_call_agent) }
  } else if (msgAt) {
    lastContact = { at: msgAt, what: 'Patient message', agent: null }
  }

  return { problem, interest: str(hints?.interest), doctor, appointment, reason: str(hints?.reason), lastContact }
}
