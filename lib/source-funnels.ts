// Source funnels: every lead source side by side for one date range, and the website steps.
// New means no MIS bill before the person's first lead in the period (same rule as the Meta ads
// and Patient funnel tabs). Meta ad spend pays for Messenger and WhatsApp chats together.

export type SourceFunnelRow = {
  key: 'facebook' | 'hotline' | 'whatsapp' | 'website' | 'other'
  leads: number
  leads_with_ad: number
  people: number
  new_people: number
  new_booked: number
  new_paying: number
  new_first_revenue: number
  new_all_revenue: number
  returning_paying: number
  returning_revenue: number
}

export type SourceFunnelsReport = {
  version: 1
  read_at: string
  start_date: string
  end_date: string
  usd_to_bdt: number
  latest_invoice_date: string | null
  latest_spend_date: string | null
  spend_usd: number
  meta_chats: number
  sources: SourceFunnelRow[]
  website: { form_leads: number; with_visitor_id: number; with_ad_click: number }
}

export const SOURCE_ORDER: SourceFunnelRow['key'][] = ['hotline', 'facebook', 'whatsapp', 'website', 'other']

export const SOURCE_NAMES: Record<SourceFunnelRow['key'], string> = {
  hotline: 'Hotline',
  facebook: 'Messenger',
  whatsapp: 'WhatsApp',
  website: 'Website',
  other: 'Referral and other',
}

export function isSourceFunnelsReport(value: unknown): value is SourceFunnelsReport {
  const v = value as SourceFunnelsReport | null
  return !!v && v.version === 1 && Array.isArray(v.sources) && typeof v.website?.form_leads === 'number'
}

const EMPTY = (key: SourceFunnelRow['key']): SourceFunnelRow => ({
  key, leads: 0, leads_with_ad: 0, people: 0, new_people: 0, new_booked: 0, new_paying: 0,
  new_first_revenue: 0, new_all_revenue: 0, returning_paying: 0, returning_revenue: 0,
})

/** Every source in a fixed order, with zero rows for sources that had no leads in the range. */
export function orderedSources(report: SourceFunnelsReport): SourceFunnelRow[] {
  return SOURCE_ORDER.map((key) => report.sources.find((s) => s.key === key) ?? EMPTY(key))
}

export function rate(numerator: number, denominator: number) {
  return denominator > 0 ? Math.round((1000 * numerator) / denominator) / 10 : null
}

/**
 * The ad funnel: Messenger, WhatsApp and the hotline together, since people often call straight
 * from a Meta ad. Chats-only figures leave the hotline out; the true cost sits between the two.
 */
export function adFunnel(report: SourceFunnelsReport) {
  const rows = orderedSources(report)
  const pick = (keys: string[]) => rows.filter((s) => keys.includes(s.key))
  const total = (list: SourceFunnelRow[], k: 'new_paying' | 'new_all_revenue') => list.reduce((t, s) => t + s[k], 0)
  const funnel = pick(['facebook', 'whatsapp', 'hotline'])
  const chats = pick(['facebook', 'whatsapp'])
  const spendBdt = report.spend_usd * report.usd_to_bdt
  const newPaying = total(funnel, 'new_paying')
  const chatPaying = total(chats, 'new_paying')
  const revenue = total(funnel, 'new_all_revenue')
  return {
    newPaying,
    chatPaying,
    hotlinePaying: newPaying - chatPaying,
    revenue,
    spendUsd: report.spend_usd,
    costPerNewPayingUsd: newPaying > 0 ? report.spend_usd / newPaying : null,
    chatsOnlyCostUsd: chatPaying > 0 ? report.spend_usd / chatPaying : null,
    revenuePerTaka: spendBdt > 0 ? revenue / spendBdt : null,
  }
}

export type WebsiteStep = { key: string; label: string; detail: string; count: number | null; note?: string }

export function websiteSteps(report: SourceFunnelsReport): WebsiteStep[] {
  const w = orderedSources(report).find((s) => s.key === 'website')!
  const tagSeen = report.website.with_visitor_id > 0
  return [
    {
      key: 'visits', label: 'Site visits', detail: 'People who opened ekagrahospital.com', count: null,
      note: tagSeen ? 'Visit counts are not loaded into the CRM yet.' : 'Starts once the website team adds the Zernio tag to the site.',
    },
    { key: 'forms', label: 'Booking forms sent', detail: 'Website form leads in this period', count: report.website.form_leads },
    { key: 'new', label: 'New people', detail: 'Counted once per patient, with no MIS bill before the form', count: w.new_people },
    { key: 'booked', label: 'Booked an appointment', detail: 'New people with a linked appointment', count: w.new_booked },
    { key: 'paid', label: 'First paid visit', detail: 'New people with an MIS bill on or after the form date', count: w.new_paying },
  ]
}
