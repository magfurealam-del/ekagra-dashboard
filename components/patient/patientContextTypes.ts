// Shape of the jsonb returned by the `get_patient_context` RPC.
// Every field is treated as optional / nullable on the client: the RPC is
// built separately and older rows may be missing data.

export type ChatGrade = 'hot' | 'warm' | 'cold'

export type PatientContextSummary = {
  first_contact_at?: string | null
  first_source?: string | null
  first_topic?: string | null
  ad_name?: string | null
  adset_name?: string | null
  campaign_name?: string | null
  headline?: string | null
  last_patient_message_at?: string | null
  last_patient_message?: string | null
  last_call_at?: string | null
  last_call_outcome?: string | null
  last_call_note?: string | null
  last_call_agent?: string | null
  message_count?: number | null
  patient_message_count?: number | null
  call_count?: number | null
  lead_count?: number | null
  chat_score?: number | null
  chat_grade?: ChatGrade | string | null
  topics?: string[] | null
  chats_without_text?: number | null
}

export type PatientContextAd = {
  lead_id?: number | null
  lead_at?: string | null
  first_touch_at?: string | null
  source?: string | null
  topic?: string | null
  ad_id: string
  ad_id_basis?: string | null
  confidence?: string | null
  ad_name?: string | null
  adset_name?: string | null
  campaign_name?: string | null
  headline?: string | null
  body?: string | null
  cta?: string | null
  image_url?: string | null
}

export type ConversationSource = 'zernio' | 'messenger_webhook' | 'page_inbox'

export type PatientContextConversation = {
  id: string
  source: ConversationSource | string
  participant_name?: string | null
  first_at?: string | null
  last_at?: string | null
  message_count?: number | null
  has_text?: boolean | null
  labels?: string[] | null
  ad_name?: string | null
  chat_score?: number | null
  chat_grade?: ChatGrade | string | null
  agent_note?: string | null
}

export type TimelineKind = 'message' | 'lead' | 'call' | 'follow_up' | 'appointment' | 'note' | 'chat_summary'

export type TimelineAttachment = { type?: string | null; url?: string | null }

export type TimelineMeta = {
  outcome?: string | null
  outcome_code?: string | null
  status?: string | null
  channel?: string | null
  attachments?: TimelineAttachment[] | null
  recording_url?: string | null
  event_type?: string | null
  doctor?: string | null
  appointment_date?: string | null
  callback_at?: string | null
  labels?: string[] | null
  ad_name?: string | null
  lead_status?: string | null
  urgency?: string | null
  no_appointment_reasons?: string[] | null
  sender?: string | null
  topic?: string | null
  main_problem?: string | null
  [key: string]: unknown
}

export type TimelineItem = {
  at: string
  source: string
  kind: TimelineKind | string
  direction?: 'in' | 'out' | null
  author?: string | null
  body?: string | null
  meta?: TimelineMeta | null
}

export type PatientContextPayload = {
  allowed: boolean
  patient_id?: number | null
  phones?: string[] | null
  summary?: PatientContextSummary | null
  ads?: PatientContextAd[] | null
  conversations?: PatientContextConversation[] | null
  timeline?: TimelineItem[] | null
}
