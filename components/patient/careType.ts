// Patient care type (surgery, therapy, wound care, screening) worked out
// nightly from MIS bills. Pure helpers, no React, so node:test can run them.

export type CareTypeKey = 'surgery' | 'therapy' | 'wound_care' | 'screening' | 'consult' | 'other' | 'lead'

export type CareTypeInfo = {
  care_type: CareTypeKey | string
  label?: string | null
  summary?: string | null
  talk_tips?: string[] | null
  last_surgery_date?: string | null
  last_therapy_date?: string | null
  therapy_sessions?: number | null
  last_screening_date?: string | null
  was_admitted?: boolean | null
}

const STYLE: Record<CareTypeKey, { label: string; tone: string }> = {
  surgery: { label: 'Surgery', tone: 'bg-rose-100 text-rose-800 border-rose-200' },
  therapy: { label: 'Therapy', tone: 'bg-violet-100 text-violet-800 border-violet-200' },
  wound_care: { label: 'Wound care', tone: 'bg-amber-100 text-amber-800 border-amber-200' },
  screening: { label: 'Screening', tone: 'bg-sky-100 text-sky-800 border-sky-200' },
  consult: { label: 'Doctor visit', tone: 'bg-slate-100 text-slate-700 border-slate-200' },
  other: { label: 'Tests or medicines', tone: 'bg-slate-100 text-slate-600 border-slate-200' },
  lead: { label: 'Never visited', tone: 'bg-slate-100 text-slate-600 border-slate-200' },
}

/** Short badge label and colour for a care type; unknown types get a neutral badge. */
export function careTypeStyle(type: string | null | undefined): { label: string; tone: string } | null {
  if (!type) return null
  const known = STYLE[type as CareTypeKey]
  if (known) return known
  const text = type.replace(/_/g, ' ').trim()
  return text ? { label: text.charAt(0).toUpperCase() + text.slice(1), tone: STYLE.other.tone } : null
}

/** Keep only well-formed entries from the get_patient_care_types answer. */
export function parseCareTypes(data: unknown): Map<number, CareTypeInfo> {
  const out = new Map<number, CareTypeInfo>()
  if (!data || typeof data !== 'object' || Array.isArray(data)) return out
  const root = data as { allowed?: unknown; patients?: unknown }
  if (root.allowed === false || !root.patients || typeof root.patients !== 'object') return out
  for (const [key, value] of Object.entries(root.patients as Record<string, unknown>)) {
    const id = Number(key)
    if (!Number.isFinite(id) || id <= 0 || !value || typeof value !== 'object') continue
    const v = value as CareTypeInfo
    if (typeof v.care_type !== 'string' || !v.care_type) continue
    out.set(id, {
      ...v,
      talk_tips: Array.isArray(v.talk_tips) ? v.talk_tips.filter((t): t is string => typeof t === 'string' && !!t.trim()) : [],
    })
  }
  return out
}

/** Distinct positive patient ids, capped so one request stays small. */
export function careTypeIds(ids: Array<number | string | null | undefined>, cap = 400): number[] {
  const seen = new Set<number>()
  for (const raw of ids) {
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) seen.add(n)
    if (seen.size >= cap) break
  }
  return [...seen].sort((a, b) => a - b)
}
