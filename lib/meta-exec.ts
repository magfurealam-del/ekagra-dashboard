// Meta ads executive view: spend against new paying patients, by source.
// The numbers come from a summary that the database rebuilds once a day; nothing here is read live.
// "New" means no clinic bill before the person's first contact in the period. Returning patients
// are shown beside the ad results and never counted as them.

export type PeriodType = 'week' | 'month'

export type ExecSourceKey = 'facebook' | 'whatsapp' | 'hotline' | 'website' | 'other'

export type ExecSourceRow = {
  key: ExecSourceKey
  people: number
  new_people: number
  new_booked: number
  new_paying: number
  new_first_revenue: number
  new_all_revenue: number
  returning_paying: number
  returning_revenue: number
  leads: number
  leads_with_ad: number
}

export type ExecPeriod = {
  start: string
  end: string
  spend_usd: number
  meta_chats: number
  impressions: number
  link_clicks: number
  fb_chats_started: number | null
  fb_shared_phone: number | null
  fb_became_lead: number | null
  sources: ExecSourceRow[]
}

export type MetaExecReport = {
  version: 1
  period_type: PeriodType
  usd_to_bdt: number
  refreshed_at: string | null
  latest_invoice_date: string | null
  latest_spend_date: string | null
  periods: ExecPeriod[]
}

export const AD_CHAT_SOURCES: ExecSourceKey[] = ['facebook', 'whatsapp']
// Meta ads also drive calls: people see an ad and ring the hotline directly.
export const AD_FUNNEL_SOURCES: ExecSourceKey[] = ['facebook', 'whatsapp', 'hotline']

export const EXEC_SOURCE_LABELS: Record<ExecSourceKey, string> = {
  facebook: 'Facebook chat',
  whatsapp: 'WhatsApp',
  hotline: 'Hotline',
  website: 'Website',
  other: 'Other',
}

export function isMetaExecReport(value: unknown): value is MetaExecReport {
  const v = value as MetaExecReport | null
  return !!v && v.version === 1 && Array.isArray(v.periods) && typeof v.usd_to_bdt === 'number'
}

// Spend history starts on 2026-10-02. A period that starts earlier and has no spend is left out.
export function visiblePeriods(report: MetaExecReport): ExecPeriod[] {
  return report.periods.filter((p) => !(p.start < '2026-10-01' && Number(p.spend_usd) === 0))
}

function num(value: unknown) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function sum(rows: ExecSourceRow[], field: keyof ExecSourceRow, keys?: ExecSourceKey[]) {
  return rows.filter((r) => !keys || keys.includes(r.key)).reduce((total, r) => total + num(r[field]), 0)
}

export function ratio(numerator: number, denominator: number, digits = 2): number | null {
  if (!denominator) return null
  const f = 10 ** digits
  return Math.round((numerator / denominator) * f) / f
}

export function share(part: number, whole: number): number | null {
  if (!whole) return null
  return Math.round((1000 * part) / whole) / 10
}

export type PeriodSummary = {
  start: string
  end: string
  spendUsd: number
  spendBdt: number
  metaChats: number
  adNewPeople: number
  adNewBooked: number
  adNewPaying: number
  adFirstRevenue: number
  adAllRevenue: number
  costPerAdPatient: number | null
  /** Messenger, WhatsApp and hotline together: the channels Meta ads bring people through. */
  adFunnelNewPaying: number
  adFunnelFirstRevenue: number
  adFunnelAllRevenue: number
  costPerAdFunnelPatient: number | null
  adFunnelFirstRevenuePerTaka: number | null
  adFunnelAllRevenuePerTaka: number | null
  firstRevenuePerTaka: number | null
  allRevenuePerTaka: number | null
  hotlineNewPaying: number
  hotlineReturningPaying: number
  otherNewPaying: number
  allNewPaying: number
  spendPerNewPatient: number | null
  returningPaying: number
  leads: number
  leadsWithAd: number
  chatsStarted: number | null
  chatsSharedPhone: number | null
}

export function summarize(period: ExecPeriod, usdToBdt: number): PeriodSummary {
  const rows = period.sources
  const spendUsd = num(period.spend_usd)
  const spendBdt = spendUsd * usdToBdt
  const adNewPaying = sum(rows, 'new_paying', AD_CHAT_SOURCES)
  const adFirstRevenue = sum(rows, 'new_first_revenue', AD_CHAT_SOURCES)
  const adAllRevenue = sum(rows, 'new_all_revenue', AD_CHAT_SOURCES)
  const hotlineNewPaying = sum(rows, 'new_paying', ['hotline'])
  const adFunnelNewPaying = sum(rows, 'new_paying', AD_FUNNEL_SOURCES)
  const adFunnelFirstRevenue = sum(rows, 'new_first_revenue', AD_FUNNEL_SOURCES)
  const adFunnelAllRevenue = sum(rows, 'new_all_revenue', AD_FUNNEL_SOURCES)
  const allNewPaying = sum(rows, 'new_paying')
  return {
    start: period.start,
    end: period.end,
    spendUsd,
    spendBdt,
    metaChats: num(period.meta_chats),
    adNewPeople: sum(rows, 'new_people', AD_CHAT_SOURCES),
    adNewBooked: sum(rows, 'new_booked', AD_CHAT_SOURCES),
    adNewPaying,
    adFirstRevenue,
    adAllRevenue,
    costPerAdPatient: ratio(spendUsd, adNewPaying, 0),
    adFunnelNewPaying,
    adFunnelFirstRevenue,
    adFunnelAllRevenue,
    costPerAdFunnelPatient: ratio(spendUsd, adFunnelNewPaying, 0),
    adFunnelFirstRevenuePerTaka: ratio(adFunnelFirstRevenue, spendBdt),
    adFunnelAllRevenuePerTaka: ratio(adFunnelAllRevenue, spendBdt),
    firstRevenuePerTaka: ratio(adFirstRevenue, spendBdt),
    allRevenuePerTaka: ratio(adAllRevenue, spendBdt),
    hotlineNewPaying,
    hotlineReturningPaying: sum(rows, 'returning_paying', ['hotline']),
    otherNewPaying: allNewPaying - adNewPaying - hotlineNewPaying,
    allNewPaying,
    spendPerNewPatient: ratio(spendUsd, allNewPaying, 1),
    returningPaying: sum(rows, 'returning_paying'),
    leads: sum(rows, 'leads'),
    leadsWithAd: sum(rows, 'leads_with_ad'),
    chatsStarted: period.fb_chats_started,
    chatsSharedPhone: period.fb_shared_phone,
  }
}

// A period is still maturing while people from it can still book, visit or have bills loaded.
export function isMaturing(period: { end: string }, latestInvoiceDate: string | null, today: string) {
  const cutoff = new Date(`${today}T12:00:00Z`)
  cutoff.setUTCDate(cutoff.getUTCDate() - 14)
  const fourteenDaysAgo = cutoff.toISOString().slice(0, 10)
  return period.end > fourteenDaysAgo || !latestInvoiceDate || period.end > latestInvoiceDate
}

export function isCurrent(period: { end: string }, today: string) {
  return period.end >= today
}

export function median(values: number[]): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b)
  if (!v.length) return null
  const mid = Math.floor(v.length / 2)
  return v.length % 2 ? v[mid] : Math.round(((v[mid - 1] + v[mid]) / 2) * 10) / 10
}

export function periodLabel(period: { start: string; end: string }, type: PeriodType) {
  const start = new Date(`${period.start}T12:00:00Z`)
  if (type === 'month') return start.toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })
  return `Week of ${start.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })}`
}

export function formatUsd(value: number | null | undefined) {
  return value == null ? '—' : `$${Math.round(value).toLocaleString('en-GB')}`
}
