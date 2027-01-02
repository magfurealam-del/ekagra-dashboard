// The patient's original source: their first CRM lead. The outbound sheet shows
// it and puts it in the WhatsApp booking message, so a call never reads as a new
// source. Pure helpers, so node --test can run them.

export type OriginalLead = {
  id: number
  source: string | null
  created_at: string | null
  agent_name: string | null
  lead_bucket: string | null
  ad: string | null
}

function str(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const t = value.trim()
  return t ? t : null
}

/** The earliest lead among rows from the crm_leads table, or null. */
export function pickOriginalLead(rows: unknown): OriginalLead | null {
  if (!Array.isArray(rows)) return null
  const leads = rows
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object' && Number.isFinite(Number((r as Record<string, unknown>).id)))
    .sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')) || Number(a.id) - Number(b.id))
  const first = leads[0]
  if (!first) return null
  return {
    id: Number(first.id),
    source: str(first.source),
    created_at: str(first.created_at),
    agent_name: str(first.agent_name),
    lead_bucket: str(first.lead_bucket),
    ad: str(first.pasted_ad_name) || str(first.validated_meta_ad_id) || str(first.meta_ad_id),
  }
}

/** "Hotline (first contact 25 Jul 2026)" for the WhatsApp booking message. */
export function originalSourceLine(lead: OriginalLead | null, fallback?: string | null): string {
  if (!lead?.source) return str(fallback) ?? '—'
  const d = lead.created_at ? new Date(lead.created_at) : null
  const when = d && !Number.isNaN(d.getTime())
    ? d.toLocaleDateString('en-GB', { timeZone: 'Asia/Dhaka', day: 'numeric', month: 'short', year: 'numeric' })
    : null
  return when ? `${lead.source} (first contact ${when})` : lead.source
}
