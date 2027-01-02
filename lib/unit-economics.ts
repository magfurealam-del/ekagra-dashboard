// Unit economics: funnels by channel, lead bucket and main concern; cohorts by first paid month;
// revenue LTV against ad CAC. Rubric agreed with Magfur on Jan 2, 2027:
//   * one person per patient record (else per lead); existing patients (an MIS bill before the
//     lead) are shown apart and never count as new;
//   * one channel per person; a doctor recommendation on or before the lead wins over a later
//     hotline, Messenger or WhatsApp lead;
//   * revenue is the MIS net bill, with no margin; CAC is Meta ad spend over new paying patients
//     from Messenger, WhatsApp and hotline (doctor recommendations excluded).

export type Channel = 'hotline' | 'messenger' | 'whatsapp' | 'doctor_rec' | 'website' | 'other' | 'walk_in'
export type Dimension = 'channel' | 'bucket' | 'concern' | 'bucket_concern'

export const CHANNEL_LABELS: Record<Channel, string> = {
  hotline: 'Hotline',
  messenger: 'Messenger',
  whatsapp: 'WhatsApp',
  doctor_rec: 'Doctor recommendation',
  website: 'Website',
  other: 'Other source',
  walk_in: 'No CRM lead',
}

export const AD_CHANNELS: Channel[] = ['messenger', 'whatsapp', 'hotline']

export const CONCERN_LABELS: Record<string, string> = {
  written_or_rare: 'Written on the website form or rare',
  '(none)': 'Not filled in',
}

export function dimensionLabel(dim: Dimension, key: string): string {
  if (dim === 'channel') return CHANNEL_LABELS[key as Channel] ?? key
  if (dim === 'concern') return CONCERN_LABELS[key] ?? key
  if (dim === 'bucket_concern') {
    const [bucket, concern] = key.split('|')
    return `${dimensionLabel('bucket', bucket)} · ${dimensionLabel('concern', concern ?? '')}`
  }
  return key === '(none)' ? 'Not filled in' : key
}

// [month, channel, bucket, concern, new_people, new_booked, new_paid, new_came_back,
//  new_first_revenue, new_revenue, existing_people, existing_paid, existing_revenue]
export type FunnelTuple = [string, Channel, string, string, number, number, number, number, number, number, number, number, number]
// [cohort_month, channel, month_offset, active, revenue]
export type CohortMonthTuple = [string, Channel, number, number, number]

export type CohortRow = {
  month: string
  channel: Channel
  patients: number
  rev_90: number
  rev_180: number
  rev_to_date: number
  observed_90: number
  observed_180: number
}

export type UnitEconomicsReport = {
  version: 1
  refreshed_at: string | null
  latest_invoice_date: string | null
  latest_spend_date: string | null
  usd_to_bdt: number
  spend_usd: Record<string, number>
  funnel: FunnelTuple[]
  cohorts: CohortRow[]
  cohort_months: CohortMonthTuple[]
}

export function isUnitEconomicsReport(value: unknown): value is UnitEconomicsReport {
  const v = value as UnitEconomicsReport | null
  return !!v && v.version === 1 && Array.isArray(v.funnel) && Array.isArray(v.cohorts) && Array.isArray(v.cohort_months)
}

export function share(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((1000 * part) / whole) / 10 : null
}

export function perPerson(total: number, people: number): number | null {
  return people > 0 ? Math.round(total / people) : null
}

export function months(report: UnitEconomicsReport): string[] {
  const set = new Set<string>()
  report.funnel.forEach((r) => set.add(r[0]))
  report.cohorts.forEach((r) => set.add(r.month))
  return [...set].sort()
}

export type ChannelFilter = 'all' | 'ads' | Channel

function channelMatches(filter: ChannelFilter, channel: Channel) {
  if (filter === 'all') return true
  if (filter === 'ads') return AD_CHANNELS.includes(channel)
  return channel === filter
}

export type FunnelGroup = {
  key: string
  newPeople: number
  booked: number
  paid: number
  cameBack: number
  firstRevenue: number
  revenue: number
  existingPeople: number
  existingPaid: number
  existingRevenue: number
}

/** Sums funnel rows in [from, to] by the chosen dimension, filtered by channel. */
export function funnelGroups(report: UnitEconomicsReport, from: string, to: string, dim: Dimension, filter: ChannelFilter): FunnelGroup[] {
  const map = new Map<string, FunnelGroup>()
  for (const r of report.funnel) {
    if (r[0] < from || r[0] > to || !channelMatches(filter, r[1])) continue
    const key = dim === 'channel' ? r[1] : dim === 'bucket' ? r[2] : dim === 'concern' ? r[3] : `${r[2]}|${r[3]}`
    const g = map.get(key) ?? { key, newPeople: 0, booked: 0, paid: 0, cameBack: 0, firstRevenue: 0, revenue: 0, existingPeople: 0, existingPaid: 0, existingRevenue: 0 }
    g.newPeople += r[4]; g.booked += r[5]; g.paid += r[6]; g.cameBack += r[7]
    g.firstRevenue += r[8]; g.revenue += r[9]; g.existingPeople += r[10]; g.existingPaid += r[11]; g.existingRevenue += r[12]
    map.set(key, g)
  }
  return [...map.values()].sort((a, b) => b.newPeople - a.newPeople || a.key.localeCompare(b.key))
}

export function totalGroup(groups: FunnelGroup[]): FunnelGroup {
  return groups.reduce(
    (t, g) => ({
      key: 'total', newPeople: t.newPeople + g.newPeople, booked: t.booked + g.booked, paid: t.paid + g.paid,
      cameBack: t.cameBack + g.cameBack, firstRevenue: t.firstRevenue + g.firstRevenue, revenue: t.revenue + g.revenue,
      existingPeople: t.existingPeople + g.existingPeople, existingPaid: t.existingPaid + g.existingPaid,
      existingRevenue: t.existingRevenue + g.existingRevenue,
    }),
    { key: 'total', newPeople: 0, booked: 0, paid: 0, cameBack: 0, firstRevenue: 0, revenue: 0, existingPeople: 0, existingPaid: 0, existingRevenue: 0 },
  )
}

/** The step that loses the largest share of the people who reached the step before it. */
export function biggestDrop(g: FunnelGroup): 'booking' | 'payment' | 'return' | null {
  const steps: { key: 'booking' | 'payment' | 'return'; rate: number | null }[] = [
    { key: 'booking', rate: share(g.booked, g.newPeople) },
    { key: 'payment', rate: share(g.paid, g.booked) },
    { key: 'return', rate: share(g.cameBack, g.paid) },
  ]
  const known = steps.filter((s) => s.rate != null) as { key: 'booking' | 'payment' | 'return'; rate: number }[]
  if (!known.length || g.newPeople < 10) return null
  return known.reduce((a, b) => (b.rate < a.rate ? b : a)).key
}

export type MonthEconomics = {
  month: string
  spendUsd: number | null
  spendBdt: number | null
  adPatients: number
  cacBdt: number | null
  ltv90: number | null
  ltv180: number | null
  ltvToDate: number | null
  complete90: boolean
  complete180: boolean
  ratio90: number | null
  allNewPatients: number
  walkIns: number
}

/** Per cohort month: ad spend, new paying patients from ad channels, CAC and revenue LTV. */
export function monthEconomics(report: UnitEconomicsReport): MonthEconomics[] {
  const byMonth = new Map<string, CohortRow[]>()
  report.cohorts.forEach((c) => byMonth.set(c.month, [...(byMonth.get(c.month) ?? []), c]))
  return [...byMonth.keys()].sort().map((month) => {
    const rows = byMonth.get(month)!
    const ad = rows.filter((c) => AD_CHANNELS.includes(c.channel))
    const adPatients = ad.reduce((t, c) => t + c.patients, 0)
    const sum = (k: 'rev_90' | 'rev_180' | 'rev_to_date' | 'observed_90' | 'observed_180') => ad.reduce((t, c) => t + c[k], 0)
    const spendUsd = report.spend_usd[month] ?? null
    const spendBdt = spendUsd == null ? null : spendUsd * report.usd_to_bdt
    const cacBdt = spendBdt != null && adPatients > 0 ? Math.round(spendBdt / adPatients) : null
    const ltv90 = perPerson(sum('rev_90'), adPatients)
    return {
      month,
      spendUsd,
      spendBdt,
      adPatients,
      cacBdt,
      ltv90,
      ltv180: perPerson(sum('rev_180'), adPatients),
      ltvToDate: perPerson(sum('rev_to_date'), adPatients),
      complete90: adPatients > 0 && sum('observed_90') === adPatients,
      complete180: adPatients > 0 && sum('observed_180') === adPatients,
      ratio90: cacBdt && ltv90 != null ? Math.round((10 * ltv90) / cacBdt) / 10 : null,
      allNewPatients: rows.reduce((t, c) => t + c.patients, 0),
      walkIns: rows.filter((c) => c.channel === 'walk_in').reduce((t, c) => t + c.patients, 0),
    }
  })
}

export type CohortGridRow = { month: string; patients: number; cells: { active: number; cumulativePerPatient: number; activeShare: number | null }[] }

/** Cohort grid for a channel filter: cumulative revenue per starting patient and share active each month. */
export function cohortGrid(report: UnitEconomicsReport, filter: ChannelFilter): CohortGridRow[] {
  const sizes = new Map<string, number>()
  report.cohorts.filter((c) => channelMatches(filter, c.channel)).forEach((c) => sizes.set(c.month, (sizes.get(c.month) ?? 0) + c.patients))
  const cells = new Map<string, Map<number, { active: number; revenue: number }>>()
  for (const [m, ch, k, active, revenue] of report.cohort_months) {
    if (!channelMatches(filter, ch)) continue
    const row = cells.get(m) ?? new Map()
    const cell = row.get(k) ?? { active: 0, revenue: 0 }
    cell.active += active; cell.revenue += revenue
    row.set(k, cell)
    cells.set(m, row)
  }
  return [...sizes.keys()].sort().map((month) => {
    const patients = sizes.get(month)!
    const row = cells.get(month) ?? new Map()
    const last = Math.max(-1, ...row.keys())
    let cumulative = 0
    const out = []
    for (let k = 0; k <= last; k++) {
      const c = row.get(k) ?? { active: 0, revenue: 0 }
      cumulative += c.revenue
      out.push({ active: c.active, cumulativePerPatient: patients ? Math.round(cumulative / patients) : 0, activeShare: share(c.active, patients) })
    }
    return { month, patients, cells: out }
  })
}

export function monthLabel(month: string) {
  return new Date(`${month}T12:00:00Z`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' })
}

/** The last three full months before the current one that have funnel rows. */
export function defaultRange(all: string[], today: string): [string, string] {
  const current = `${today.slice(0, 7)}-01`
  const full = all.filter((m) => m < current)
  if (!full.length) return [all[0] ?? current, all[all.length - 1] ?? current]
  return [full[Math.max(0, full.length - 3)], full[full.length - 1]]
}
