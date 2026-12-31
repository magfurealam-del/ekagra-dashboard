export type LeadVisitState =
  | 'No appointment' | 'Booked' | 'Pending MIS' | 'Completed'
  | 'No-show' | 'Rescheduled' | 'Cancelled'

export type LeadVisitRow = {
  lead_id: number
  patient_id: number | null
  lead_name: string | null
  phone: string | null
  created_at: string
  no_appointment_reasons: string[] | null
  appointment_id: number | null
  appointment_date: string | null
  appointment_time: string | null
  doctor_service: string | null
  raw_status: string | null
  visit_outcome_reason: string | null
  mis_proven: boolean
  visit_state: LeadVisitState
}

export type LeadVisitFunnel = {
  version: 1
  read_at: string
  start_date: string
  end_date: string
  mis_covered_through: string | null
  no_show_appointment_count: number
  no_show_rows: NoShowAppointment[]
  summary: {
    total_leads: number
    booked_leads: number
    completed_leads: number
    unbooked_leads: number
    no_show_leads: number
    cancelled_leads: number
    rescheduled_leads: number
    pending_mis_leads: number
    booked_awaiting_visit_leads: number
  }
  reasons: { visit_state: LeadVisitState; reason_code: string; lead_count: number }[]
  rows: LeadVisitRow[]
}

export type NoShowAppointment = {
  appointment_id: number
  lead_id: number | null
  patient_id: number | null
  appointment_date: string
  appointment_time: string | null
  doctor_service: string | null
  raw_status: string | null
  visit_outcome_reason: string | null
  patient_name: string
  phone: string | null
  assigned_agent_id: string | null
  assigned_agent_name: string | null
  priority_score: number
  days_since: number
  previsit_confirmed: boolean
  asked_to_reschedule: boolean
  classification_basis: string
  duplicate_rank: number
}

export type CallCenterAgent = { id: string; name: string }

export const VISIT_REASON_OPTIONS = [
  { value: 'cost', label: 'Cost' },
  { value: 'travel', label: 'Travel or weather' },
  { value: 'illness', label: 'Illness' },
  { value: 'schedule_conflict', label: 'Schedule conflict' },
  { value: 'changed_mind', label: 'Changed mind' },
  { value: 'clinic_change', label: 'Clinic change' },
  { value: 'other', label: 'Other' },
] as const

export const REASON_LABELS: Record<string, string> = {
  unrecorded: 'Reason not recorded',
  money: 'Cost', weather: 'Travel or weather', illness: 'Illness', other: 'Other',
  ...Object.fromEntries(VISIT_REASON_OPTIONS.map(option => [option.value, option.label])),
}

export const VISIT_STATE_TONES: Record<LeadVisitState, string> = {
  'No appointment': 'bg-slate-100 text-slate-700',
  Booked: 'bg-sky-100 text-sky-800',
  'Pending MIS': 'bg-amber-100 text-amber-800',
  Completed: 'bg-emerald-100 text-emerald-800',
  'No-show': 'bg-rose-100 text-rose-800',
  Rescheduled: 'bg-violet-100 text-violet-800',
  Cancelled: 'bg-slate-200 text-slate-700',
}
