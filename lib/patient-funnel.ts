// Patient funnel: Messenger chats, then CRM people followed to bookings and billed visits.
// The two bands are separate populations and are never divided by each other.

export type FunnelSource = 'all' | 'facebook' | 'hotline' | 'whatsapp' | 'website' | 'other'

export const FUNNEL_SOURCES: { key: FunnelSource; label: string }[] = [
  { key: 'all', label: 'All sources' },
  { key: 'facebook', label: 'Facebook / Messenger' },
  { key: 'hotline', label: 'Hotline' },
  { key: 'whatsapp', label: 'WhatsApp' },
  { key: 'website', label: 'Website' },
  { key: 'other', label: 'Other' },
]

export function sourceLabel(key: string) {
  return FUNNEL_SOURCES.find((item) => item.key === key)?.label ?? key
}

export type FunnelPeople = {
  count: number
  leads: number
  unlinked: number
  traced_to_chat: number
  maturing: number
  booked: number
  verified_visits: number
  billed: number
  billed_by_phone_only: number
  first_revenue: number
  returned: number
  repeat_revenue: number
}

export type FunnelSourceRow = {
  key: FunnelSource
  people: number
  booked: number
  billed: number
  first_revenue: number
  returned: number
  repeat_revenue: number
  verified_visits: number
  // Version 2: split into new (no MIS invoice before the lead) and existing patients.
  new_people?: number
  new_booked?: number
  new_billed?: number
  new_first_revenue?: number
  returning_people?: number
  returning_billed?: number
  returning_revenue?: number
}

export type FunnelNewPeople = {
  count: number
  booked: number
  verified_visits: number
  billed: number
  first_revenue: number
  returned: number
  repeat_revenue: number
}

export type FunnelReturningPeople = {
  count: number
  booked: number
  billed: number
  revenue: number
}

export type PatientFunnelReport = {
  version: 1 | 2
  read_at: string
  start_date: string
  end_date: string
  source: FunnelSource
  latest_invoice_date: string | null
  maturing_after: string
  chats: null | {
    history_starts: string
    started: number
    shared_phone: number
    became_lead: number
  }
  people: FunnelPeople
  sources: FunnelSourceRow[]
  new_people?: FunnelNewPeople
  returning_people?: FunnelReturningPeople
}

export type FunnelStep = {
  key: string
  label: string
  detail: string
  count: number
  /** Share of the first step in the same band; null when the first step is zero. */
  ofTop: number | null
  /** Share of the step above; null for the first step or a zero denominator. */
  ofPrevious: number | null
  revenue?: number
}

function share(numerator: number, denominator: number) {
  return denominator > 0 ? Math.round((1000 * numerator) / denominator) / 10 : null
}

function band(steps: Omit<FunnelStep, 'ofTop' | 'ofPrevious'>[]): FunnelStep[] {
  const top = steps[0]?.count ?? 0
  return steps.map((step, index) => ({
    ...step,
    ofTop: index === 0 ? null : share(step.count, top),
    ofPrevious: index === 0 ? null : share(step.count, steps[index - 1].count),
  }))
}

export function chatSteps(report: PatientFunnelReport): FunnelStep[] | null {
  const chats = report.chats
  if (!chats) return null
  return band([
    { key: 'chats', label: 'Messenger chats started', detail: 'People who messaged the Facebook Page for the first time on record', count: chats.started },
    { key: 'shared_phone', label: 'Shared a phone number', detail: 'Typed a Bangladesh mobile number in the chat', count: chats.shared_phone },
    { key: 'became_lead', label: 'Became a CRM lead', detail: 'A lead with that number was created within 14 days, or the chat was linked to a lead', count: chats.became_lead },
  ])
}

export function peopleSteps(report: PatientFunnelReport): FunnelStep[] {
  const p = report.people
  return band([
    { key: 'people', label: 'People with a new lead', detail: `${p.leads.toLocaleString('en-GB')} leads, counted once per patient`, count: p.count },
    { key: 'booked', label: 'Booked an appointment', detail: 'A linked appointment on or after the lead date, not cancelled or moved', count: p.booked },
    { key: 'billed', label: 'First billed visit', detail: 'First MIS invoice on or after the lead date', count: p.billed, revenue: p.first_revenue },
    { key: 'returned', label: 'Came back and billed again', detail: 'Invoices on a later day than the first billed visit', count: p.returned, revenue: p.repeat_revenue },
  ])
}

/**
 * New patients only: people with no MIS invoice dated before their first lead in the period.
 * Existing patients who get in touch again are shown apart, so they are not counted as first visits.
 */
export function newPeopleSteps(report: PatientFunnelReport): FunnelStep[] | null {
  const p = report.new_people
  if (!p) return null
  return band([
    { key: 'people', label: 'New people with a lead', detail: 'No MIS bill before their first lead in this period, counted once per patient', count: p.count },
    { key: 'booked', label: 'Booked an appointment', detail: 'A linked appointment on or after the lead date, not cancelled or moved', count: p.booked },
    { key: 'billed', label: 'First billed visit', detail: 'First MIS invoice on or after the lead date', count: p.billed, revenue: p.first_revenue },
    { key: 'returned', label: 'Came back and billed again', detail: 'Invoices on a later day than the first billed visit', count: p.returned, revenue: p.repeat_revenue },
  ])
}

export function hasNewReturningSplit(report: PatientFunnelReport) {
  return report.version === 2 && !!report.new_people && !!report.returning_people
}

/** Bar width in percent of the band's top step, with a small floor so tiny steps stay visible. */
export function barWidth(count: number, top: number) {
  if (top <= 0 || count <= 0) return 0
  return Math.max(4, Math.round((1000 * count) / top) / 10)
}

export function perPerson(total: number, people: number) {
  return people > 0 ? total / people : null
}

export function isPatientFunnelReport(value: unknown): value is PatientFunnelReport {
  const v = value as PatientFunnelReport | null
  return !!v && (v.version === 1 || v.version === 2) && typeof v.people?.count === 'number' && Array.isArray(v.sources)
}
