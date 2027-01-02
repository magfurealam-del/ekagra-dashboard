// Call center tab: shapes the one precomputed summary (public.get_call_center_dashboard) for display.
// The summary is rebuilt hourly from 9:05 AM to 11:05 PM Dhaka (today only) and fully at 7 AM.

export type CallCenterDay = {
  day: string
  leads: number
  leads_by_source: Record<string, number>
  calls_in: number
  calls_out: number
  bookings: number
  chat_turns: number | null
  chat_auto: number | null
  chat_human: number | null
  chat_human_med_min: number | null
  chat_human_p90_min: number | null
  numbers_shared: number | null
  numbers_called: number | null
  numbers_called_1h: number | null
  callback_med_min: number | null
  followups: Record<string, number>
  hourly: { leads?: number[]; in?: number[]; out?: number[] } | null
}

export type CallCenterAgentDay = { day: string; agent: string; calls_in: number; calls_out: number; reached: number; bookings: number }
export type CallCenterDoctorMonth = {
  month: string; doctor: string; bookings: number; verified_visits: number; mis_patients: number; mis_new_patients: number; mis_revenue: number
}
export type CallCenterOffer = {
  month: string; bucket: string; new_people: number; new_booked: number; new_paid: number; new_revenue: number; existing_paid: number; existing_revenue: number
}
export type CallCenterReport = {
  version: number
  today: string
  meta: {
    refreshed_at: string | null
    daily_refreshed_at: string | null
    waiting: number
    waiting_oldest_at: string | null
    waiting_by_source: Record<string, number>
  } | null
  days: CallCenterDay[]
  agents: CallCenterAgentDay[]
  doctors: CallCenterDoctorMonth[]
  offers: CallCenterOffer[]
}

export function isCallCenterReport(value: unknown): value is CallCenterReport {
  const r = value as CallCenterReport | null
  return !!r && typeof r === 'object' && r.version === 1 && Array.isArray(r.days) && Array.isArray(r.agents)
    && Array.isArray(r.doctors) && Array.isArray(r.offers) && typeof r.today === 'string'
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0)

export function addDays(day: string, n: number) {
  const d = new Date(`${day}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

// Days in the window ending yesterday (complete days), or ending today when includeToday is true.
export function windowDays(report: CallCenterReport, length: number, includeToday = false) {
  const end = includeToday ? report.today : addDays(report.today, -1)
  const start = addDays(end, -(length - 1))
  return report.days.filter((d) => d.day >= start && d.day <= end)
}

// Weighted average of daily medians: a fair "typical" figure when only daily medians are kept.
function typical(days: CallCenterDay[], value: (d: CallCenterDay) => number | null, weight: (d: CallCenterDay) => number | null) {
  let total = 0
  let w = 0
  for (const d of days) {
    const v = value(d)
    const k = num(weight(d))
    if (v == null || k <= 0) continue
    total += num(v) * k
    w += k
  }
  return w ? Math.round((total / w) * 10) / 10 : null
}

export type Summary = {
  days: number
  leads: number
  leadsPerDay: number | null
  callsIn: number
  callsOut: number
  bookings: number
  chatTurns: number
  chatAutoShare: number | null
  chatTypicalMin: number | null
  chatSlowMin: number | null
  shared: number
  called: number
  calledShare: number | null
  called1hShare: number | null
  callbackTypicalMin: number | null
}

export function share(part: number, whole: number) {
  return whole > 0 ? Math.round((100 * part) / whole) : null
}

export function summarize(days: CallCenterDay[]): Summary {
  const sum = (f: (d: CallCenterDay) => number | null) => days.reduce((t, d) => t + num(f(d)), 0)
  const leads = sum((d) => d.leads)
  const turns = sum((d) => d.chat_turns)
  const shared = sum((d) => d.numbers_shared)
  const called = sum((d) => d.numbers_called)
  return {
    days: days.length,
    leads,
    leadsPerDay: days.length ? Math.round(leads / days.length) : null,
    callsIn: sum((d) => d.calls_in),
    callsOut: sum((d) => d.calls_out),
    bookings: sum((d) => d.bookings),
    chatTurns: turns,
    chatAutoShare: share(sum((d) => d.chat_auto), turns),
    chatTypicalMin: typical(days, (d) => d.chat_human_med_min, (d) => d.chat_human),
    chatSlowMin: typical(days, (d) => d.chat_human_p90_min, (d) => d.chat_human),
    shared,
    called,
    calledShare: share(called, shared),
    called1hShare: share(sum((d) => d.numbers_called_1h), shared),
    callbackTypicalMin: typical(days, (d) => d.callback_med_min, (d) => d.numbers_called),
  }
}

export function formatMinutes(min: number | null | undefined) {
  if (min == null) return '—'
  if (min < 1) return 'under 1 min'
  if (min < 60) return `${Math.round(min)} min`
  const h = Math.floor(min / 60)
  const m = Math.round(min - h * 60)
  if (h >= 24) return `${Math.round(min / 60 / 24 * 10) / 10} days`
  return m ? `${h} h ${m} min` : `${h} h`
}

// Average per hour of day across the given days (Dhaka clock), for leads arriving and calls logged.
export function hourlyAverages(days: CallCenterDay[]) {
  const rows = Array.from({ length: 24 }, (_, h) => ({ hour: h, leads: 0, calls: 0 }))
  const n = days.filter((d) => d.hourly).length
  for (const d of days) {
    if (!d.hourly) continue
    for (let h = 0; h < 24; h++) {
      rows[h].leads += num(d.hourly.leads?.[h])
      rows[h].calls += num(d.hourly.in?.[h]) + num(d.hourly.out?.[h])
    }
  }
  return rows.map((r) => ({
    hour: r.hour,
    leads: n ? Math.round((r.leads / n) * 10) / 10 : 0,
    calls: n ? Math.round((r.calls / n) * 10) / 10 : 0,
  }))
}

export function hourLabel(h: number) {
  const suffix = h < 12 ? 'AM' : 'PM'
  const clock = h % 12 === 0 ? 12 : h % 12
  return `${clock} ${suffix}`
}

export function sourceTotals(days: CallCenterDay[]) {
  const totals = new Map<string, number>()
  for (const d of days) for (const [k, v] of Object.entries(d.leads_by_source ?? {})) totals.set(k, (totals.get(k) ?? 0) + num(v))
  return [...totals.entries()].sort((a, b) => b[1] - a[1])
}

export function agentTotals(report: CallCenterReport, days: CallCenterDay[]) {
  const set = new Set(days.map((d) => d.day))
  const totals = new Map<string, { agent: string; callsIn: number; callsOut: number; reached: number; bookings: number }>()
  for (const a of report.agents) {
    if (!set.has(a.day)) continue
    const row = totals.get(a.agent) ?? { agent: a.agent, callsIn: 0, callsOut: 0, reached: 0, bookings: 0 }
    row.callsIn += num(a.calls_in)
    row.callsOut += num(a.calls_out)
    row.reached += num(a.reached)
    row.bookings += num(a.bookings)
    totals.set(a.agent, row)
  }
  return [...totals.values()].sort((a, b) =>
    (a.agent === 'Not recorded' ? 1 : 0) - (b.agent === 'Not recorded' ? 1 : 0) || (b.callsIn + b.callsOut + b.bookings) - (a.callsIn + a.callsOut + a.bookings))
}

export const FOLLOWUP_LABELS: Record<string, string> = {
  booked_appointment: 'Booked',
  reached: 'Reached, no booking yet',
  already_visited: 'Already visited',
  not_interested: 'Not interested',
  busy: 'Busy',
  not_reached: 'Not reached',
  wrong_number: 'Wrong number',
  switched_off: 'Phone off',
  call_back_later: 'Call back later',
  pending: 'Not called yet',
}

export function followupTotals(days: CallCenterDay[]) {
  const totals = new Map<string, number>()
  for (const d of days) for (const [k, v] of Object.entries(d.followups ?? {})) totals.set(k, (totals.get(k) ?? 0) + num(v))
  const order = Object.keys(FOLLOWUP_LABELS)
  return [...totals.entries()]
    .filter(([k]) => k !== 'pending')
    .sort((a, b) => {
      const ia = order.indexOf(a[0])
      const ib = order.indexOf(b[0])
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || b[1] - a[1]
    })
    .map(([code, count]) => ({ code, label: FOLLOWUP_LABELS[code] ?? code.replace(/_/g, ' '), count }))
}

export function reportMonths(report: CallCenterReport) {
  return [...new Set([...report.doctors.map((d) => d.month), ...report.offers.map((o) => o.month)])].sort()
}

export function doctorRows(report: CallCenterReport, month: string, limit = 12) {
  return report.doctors
    .filter((d) => d.month === month && (num(d.mis_revenue) > 0 || num(d.bookings) > 0))
    .sort((a, b) => num(b.mis_revenue) - num(a.mis_revenue))
    .slice(0, limit)
}

export function offerRows(report: CallCenterReport, month: string) {
  return report.offers
    .filter((o) => o.month === month && num(o.new_people) + num(o.existing_paid) > 0)
    .sort((a, b) => num(b.new_people) - num(a.new_people))
}

export function monthLabel(month: string) {
  return new Date(`${month}T12:00:00Z`).toLocaleDateString('en-GB', { month: 'short', year: 'numeric', timeZone: 'UTC' })
}

export function dayLabel(day: string) {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
}
