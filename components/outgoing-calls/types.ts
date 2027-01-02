export type OutcomeCode =
  | 'reached' | 'not_reached' | 'busy'
  | 'booked_appointment' | 'already_visited' | 'not_interested'

export type OutcomeDef = {
  code: OutcomeCode
  label: string
  resolve: boolean
  tone: string
}

export const OUTCOMES: OutcomeDef[] = [
  { code: 'reached',            label: 'Reached',            resolve: false, tone: 'border-emerald-300 bg-emerald-50 text-emerald-700' },
  { code: 'not_reached',        label: 'Not Reached',        resolve: false, tone: 'border-slate-300 bg-slate-50 text-slate-600' },
  { code: 'busy',               label: 'Busy',               resolve: false, tone: 'border-amber-300 bg-amber-50 text-amber-700' },
  { code: 'booked_appointment', label: 'Booked Appointment', resolve: true,  tone: 'border-teal-400 bg-teal-50 text-teal-700' },
  { code: 'already_visited',    label: 'Already Visited',    resolve: true,  tone: 'border-slate-300 bg-slate-50 text-slate-600' },
  { code: 'not_interested',     label: 'Not Interested',     resolve: true,  tone: 'border-slate-300 bg-slate-50 text-slate-600' },
]

// ─── Priority bucket metadata ──────────────────────────────────────────────
// 15 explicit buckets in rank order. Rank is the sort key for the queue;
// lower = higher priority.
export type CategoryKey =
  | 'no_show_7' | 'no_show_14' | 'no_show_28'
  | 'surgery_no_show'
  | 'missed_followup_7' | 'missed_followup_14' | 'missed_followup_28'
  | 'healing_overdue_4w' | 'healing_overdue_8w' | 'healing_overdue_old'
  | 'wound_no_appt_7' | 'wound_no_appt_14' | 'wound_no_appt_28' | 'wound_no_appt_old'
  | 'screening_no_appt_7' | 'screening_no_appt_14' | 'screening_no_appt_28' | 'screening_no_appt_old'
  | 'general_no_appt'
  | 'website_appointment_made'
  | 'cancelled_callback'

export const CATEGORY_LABEL: Record<string, string> = {
  website_appointment_made: 'Website Appointment Request',
  no_show_7:            'No-show — never visited, last 7 days',
  no_show_14:           'No-show — never visited, 8–14 days ago',
  no_show_28:           'No-show — never visited, 15–28 days ago',
  surgery_no_show:      'Surgery scheduled — no-show',
  missed_followup_7:    'Missed follow-up — visited before, last 7 days',
  missed_followup_14:   'Missed follow-up — visited before, 8–14 days ago',
  missed_followup_28:   'Missed follow-up — visited before, 15–28 days ago',
  healing_overdue_4w:   'Not healed — 2–4 weeks overdue',
  healing_overdue_8w:   'Not healed — 4–8 weeks overdue',
  healing_overdue_old:  'Not healed — 8+ weeks overdue',
  wound_no_appt_7:      'Wound Care lead — called this week',
  wound_no_appt_14:     'Wound Care lead — called 8–14 days ago',
  wound_no_appt_28:     'Wound Care lead — called 15–28 days ago',
  wound_no_appt_old:    'Wound Care lead — called 28+ days ago',
  screening_no_appt_7:  'Screening lead — called this week',
  screening_no_appt_14: 'Screening lead — called 8–14 days ago',
  screening_no_appt_28: 'Screening lead — called 15–28 days ago',
  screening_no_appt_old:'Screening lead — called 28+ days ago',
  general_no_appt:     'General lead — no appointment yet',
  cancelled_callback:  'Cancelled booking — call back to rebook',
}

export const CATEGORY_BADGE_LABEL: Record<string, string> = {
  website_appointment_made: 'Website Booking',
  no_show_7:            'No-show (7d)',
  no_show_14:           'No-show (14d)',
  no_show_28:           'No-show (28d)',
  surgery_no_show:      'Surgery missed',
  missed_followup_7:    'Missed follow-up (7d)',
  missed_followup_14:   'Missed follow-up (14d)',
  missed_followup_28:   'Missed follow-up (28d)',
  healing_overdue_4w:   'Healing 2–4w',
  healing_overdue_8w:   'Healing 4–8w',
  healing_overdue_old:  'Healing 8w+',
  wound_no_appt_7:      'Wound (7d)',
  wound_no_appt_14:     'Wound (14d)',
  wound_no_appt_28:     'Wound (28d)',
  wound_no_appt_old:    'Wound (28d+)',
  screening_no_appt_7:  'Screening (7d)',
  screening_no_appt_14: 'Screening (14d)',
  screening_no_appt_28: 'Screening (28d)',
  screening_no_appt_old:'Screening (28d+)',
  general_no_appt:     'General (no appointment)',
  cancelled_callback:  'Cancelled booking',
}

// ─── Call type: lead generation vs. patient recovery/no-show ──────────────
// Wound/screening leads never had an appointment — the agent is chasing a
// new booking. Everything else (no-show, surgery no-show, healing overdue)
// is about recovering a patient who already has a relationship with us.
export type CallType = 'lead_gen' | 'patient_recovery'

export const CALL_TYPE_FOR_CATEGORY: Record<string, CallType> = {
  website_appointment_made: 'lead_gen',
  no_show_7: 'patient_recovery',
  no_show_14: 'patient_recovery',
  no_show_28: 'patient_recovery',
  surgery_no_show: 'patient_recovery',
  missed_followup_7: 'patient_recovery',
  missed_followup_14: 'patient_recovery',
  missed_followup_28: 'patient_recovery',
  healing_overdue_4w: 'patient_recovery',
  healing_overdue_8w: 'patient_recovery',
  healing_overdue_old: 'patient_recovery',
  wound_no_appt_7: 'lead_gen',
  wound_no_appt_14: 'lead_gen',
  wound_no_appt_28: 'lead_gen',
  wound_no_appt_old: 'lead_gen',
  screening_no_appt_7: 'lead_gen',
  screening_no_appt_14: 'lead_gen',
  screening_no_appt_28: 'lead_gen',
  screening_no_appt_old: 'lead_gen',
  general_no_appt: 'lead_gen',
  cancelled_callback: 'patient_recovery',
}

export const CALL_TYPE_LABEL: Record<CallType, string> = {
  lead_gen: 'Lead Gen',
  patient_recovery: 'Patient Recovery',
}

export const CALL_TYPE_TONE: Record<CallType, string> = {
  lead_gen: 'bg-violet-100 text-violet-700',
  patient_recovery: 'bg-cyan-100 text-cyan-700',
}

export function callTypeForCategory(category: string): CallType {
  return CALL_TYPE_FOR_CATEGORY[category] ?? 'patient_recovery'
}

export function isProspectCategory(category: string): boolean {
  return callTypeForCategory(category) === 'lead_gen'
}

export const CATEGORY_BADGE_TONE: Record<string, string> = {
  website_appointment_made: 'bg-green-600 text-white',
  no_show_7:            'bg-rose-100 text-rose-700',
  no_show_14:           'bg-amber-100 text-amber-700',
  no_show_28:           'bg-amber-50 text-amber-600',
  surgery_no_show:      'bg-rose-100 text-rose-700',
  missed_followup_7:    'bg-pink-100 text-pink-700',
  missed_followup_14:   'bg-pink-50 text-pink-600',
  missed_followup_28:   'bg-pink-50 text-pink-500',
  healing_overdue_4w:   'bg-orange-100 text-orange-700',
  healing_overdue_8w:   'bg-orange-50 text-orange-600',
  healing_overdue_old:  'bg-slate-100 text-slate-500',
  wound_no_appt_7:      'bg-sky-100 text-sky-700',
  wound_no_appt_14:     'bg-sky-50 text-sky-600',
  wound_no_appt_28:     'bg-sky-50 text-sky-500',
  wound_no_appt_old:    'bg-slate-100 text-slate-500',
  screening_no_appt_7:  'bg-indigo-100 text-indigo-700',
  screening_no_appt_14: 'bg-indigo-50 text-indigo-600',
  screening_no_appt_28: 'bg-indigo-50 text-indigo-500',
  screening_no_appt_old:'bg-slate-100 text-slate-500',
  general_no_appt:     'bg-violet-100 text-violet-700',
  cancelled_callback:  'bg-fuchsia-100 text-fuchsia-700',
}

// ─── Quick-filter chips ────────────────────────────────────────────────────
// Each filter maps to one or more categories. `undefined` categories = show all.
// Queue filters, in two rows: why we are calling, and what care the patient has had.
// Agreed Dec 31 - Jan 2: score-first 100 a day; first-visit no-shows before
// mid-treatment ones (clearly marked); cancellations follow the same rule; care
// type (surgery, therapy, wound care, screening) from MIS bills. Healing and
// surgery no-show lists are switched off upstream, so they have no chip.
export type QuickFilter = {
  key: string
  label: string
  group: 'why' | 'care'
  categories?: string[]
  stage?: string
  careType?: string
}
const NO_SHOW = ['no_show_7', 'no_show_14', 'no_show_28', 'surgery_no_show']
export const QUICK_FILTERS: QuickFilter[] = [
  { key: 'all',             label: 'All',                 group: 'why' },
  { key: 'score_first',     label: 'Score first',         group: 'why' },
  { key: 'website',         label: 'Website bookings',    group: 'why', categories: ['website_appointment_made'] },
  { key: 'first_visit',     label: 'First visit not done', group: 'why', stage: 'first_visit_pending' },
  { key: 'mid_treatment',   label: 'Mid-treatment',       group: 'why', stage: 'mid_treatment' },
  { key: 'no_show',         label: 'No-shows',            group: 'why', categories: NO_SHOW },
  { key: 'cancelled',       label: 'Cancelled bookings',  group: 'why', categories: ['cancelled_callback'] },
  { key: 'missed_followup', label: 'Missed follow-up',    group: 'why', categories: ['missed_followup_7', 'missed_followup_14', 'missed_followup_28'] },
  { key: 'leads',           label: 'Leads, no booking',   group: 'why', categories: ['general_no_appt', 'wound_no_appt_7', 'wound_no_appt_14', 'wound_no_appt_28', 'wound_no_appt_old', 'screening_no_appt_7', 'screening_no_appt_14', 'screening_no_appt_28', 'screening_no_appt_old'] },
  { key: 'care_surgery',    label: 'Surgery',             group: 'care', careType: 'surgery' },
  { key: 'care_therapy',    label: 'Therapy',             group: 'care', careType: 'therapy' },
  { key: 'care_wound',      label: 'Wound care',          group: 'care', careType: 'wound_care' },
  { key: 'care_screening',  label: 'Screening',           group: 'care', careType: 'screening' },
  { key: 'care_never',      label: 'Never visited',       group: 'care', careType: 'lead' },
]

/** True when a queue row belongs under a quick filter chip. */
export function matchesQuickFilter(
  key: string,
  row: { category?: string | null; score_priority?: { patient_stage?: string | null } | null },
  careType?: string | null,
): boolean {
  const f = QUICK_FILTERS.find((q) => q.key === key)
  if (!f || f.key === 'all') return true
  if (f.key === 'score_first') return !!row.score_priority
  if (f.categories && !f.categories.includes(String(row.category ?? ''))) return false
  if (f.stage && row.score_priority?.patient_stage !== f.stage) return false
  // careType: null = no billed visit on file; undefined = care types not loaded yet.
  if (f.careType && (careType === undefined || (careType ?? 'lead') !== f.careType)) return false
  return true
}

export function priorityBadges(row: any): { label: string; tone: string }[] {
  const badges: { label: string; tone: string }[] = []
  if (row.category === 'website_appointment_made') {
    badges.push({ label: '🌐 Call to Schedule', tone: 'bg-green-600 text-white font-semibold' })
  }
  const callType = callTypeForCategory(row.category)
  badges.push({ label: CALL_TYPE_LABEL[callType], tone: CALL_TYPE_TONE[callType] })
  badges.push({
    label: CATEGORY_BADGE_LABEL[row.category] ?? row.category,
    tone:  CATEGORY_BADGE_TONE[row.category]  ?? 'bg-slate-100 text-slate-500',
  })
  if (row.max_followups > 1) {
    badges.push({ label: `Follow-up ${row.followup_number}/${row.max_followups}`, tone: 'bg-slate-100 text-slate-500' })
  }
  if (row.category_rank <= 4) {
    badges.push({ label: 'High Priority', tone: 'bg-red-100 text-red-700' })
  }
  return badges
}

// ─── Score-first calls (no-shows and cancellations, scored daily) ───────────
export type ScorePriority = {
  queue_id: number
  priority_rank: number
  callback_score: number
  callback_kind: string
  patient_stage: string | null
  last_visit_date: string | null
  appointment_date: string | null
  score_reasons: string | null
}

export const PATIENT_STAGE_LABEL: Record<string, { label: string; tone: string }> = {
  first_visit_pending: { label: 'New patient · first visit not done', tone: 'bg-rose-100 text-rose-700' },
  mid_treatment:       { label: 'Mid-treatment', tone: 'bg-amber-100 text-amber-800 ring-1 ring-amber-300' },
  returning:           { label: 'Returning patient', tone: 'bg-slate-100 text-slate-600' },
}

// Website bookings stay pinned on top, then today's score-first calls by
// rank (highest score first), then the usual balanced sheet fills the rest.
export function orderWithScorePriority<T extends { queue_id: number; category_rank: number | string }>(
  rows: T[],
  priority: Map<number, ScorePriority>,
  balance: (rest: T[], limit: number) => T[],
  limit = 250,
): (T & { score_priority?: ScorePriority })[] {
  const pinned = rows.filter((r) => Number(r.category_rank) === 0)
  const scored = rows
    .filter((r) => Number(r.category_rank) !== 0 && priority.has(Number(r.queue_id)))
    .map((r) => ({ ...r, score_priority: priority.get(Number(r.queue_id)) }))
    .sort((a, b) => (a.score_priority!.priority_rank - b.score_priority!.priority_rank))
  const scoredIds = new Set(scored.map((r) => Number(r.queue_id)))
  const rest = rows.filter((r) => Number(r.category_rank) !== 0 && !scoredIds.has(Number(r.queue_id)))
  const restLimit = Math.max(0, limit - pinned.length - scored.length)
  const balanced = balance(rest, restLimit).filter((r) => Number(r.category_rank) !== 0)
  return [...pinned, ...scored, ...balanced].slice(0, Math.max(limit, pinned.length + scored.length))
}

export const BRANCHES = ['Ekagra Health, Dhanmondi']

// ─── Helpers ───────────────────────────────────────────────────────────────
export function formatQueueDate(iso: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleDateString('en-GB', { timeZone: 'Asia/Dhaka', day: '2-digit', month: 'short', year: 'numeric' })
}

export function daysAgoLabel(iso: string | null, now = Date.now()): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const clinicDay = (value: Date) => Date.parse(`${value.toLocaleDateString('en-CA', { timeZone: 'Asia/Dhaka' })}T00:00:00Z`)
  const days = Math.round((clinicDay(new Date(now)) - clinicDay(date)) / 86400000)
  if (days === 0) return 'today'
  if (days === 1) return '1 day ago'
  if (days === -1) return 'tomorrow'
  if (days < 0) return `in ${-days} days`
  return `${days} days ago`
}
