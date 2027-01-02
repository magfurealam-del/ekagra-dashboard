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

// ---- Granular insights (rebuilt at 7:02 AM Dhaka) ----

export type ReplyStat = { k: number; n: number; replied: number; within15: number; med: number | null }
export type CallCenterInsights = {
  from_60: string
  from_90: string
  to: string
  refreshed_at?: string | null
  first_reply: { total: ReplyStat | null; by_hour: ReplyStat[]; by_dow: ReplyStat[] }
  night: { n: number; by_10am: number; med: number | null } | null
  number_to_call: { k: string; n: number; booked: number }[]
  booking_grid: [number, number, number, number, number][] // weekday, hour, leads, booked, visited
  call_grid: [number, number, number][] // weekday, hour, calls
  weekday_counts: Record<string, number>
  chat_grid?: [number, number, number][] // weekday, hour, chats with a patient message
  chat_weekday_counts?: Record<string, number>
  agents: { agent: string; booked: number; due: number; visited: number; revenue: number }[]
  callback_hours: { h: number; n: number; reached: number; booked: number }[]
}

export function insightsOf(report: CallCenterReport): CallCenterInsights | null {
  const i = (report as CallCenterReport & { insights?: CallCenterInsights | null }).insights
  return i && Array.isArray(i.booking_grid) && i.first_reply ? i : null
}

export const WEEKDAYS: [number, string][] = [[1, 'Mon'], [2, 'Tue'], [3, 'Wed'], [4, 'Thu'], [5, 'Fri'], [6, 'Sat'], [7, 'Sun']]

// Three-hour slots across the working day, with the night in one slot.
export const SLOTS: { key: string; label: string; hours: number[] }[] = [
  { key: 'morning', label: '9 AM–12 PM', hours: [9, 10, 11] },
  { key: 'midday', label: '12–3 PM', hours: [12, 13, 14] },
  { key: 'afternoon', label: '3–6 PM', hours: [15, 16, 17] },
  { key: 'evening', label: '6–9 PM', hours: [18, 19, 20] },
  { key: 'late', label: '9 PM–12 AM', hours: [21, 22, 23] },
  { key: 'night', label: '12–9 AM', hours: [0, 1, 2, 3, 4, 5, 6, 7, 8] },
]

export type GridCell = { leads: number; booked: number; visited: number; calls: number; chats: number; bookedShare: number | null; leadsPerDay: number; callsPerDay: number; chatsPerDay: number | null }

// Weekday by slot: booking rate of leads created then, and average leads and calls per such day.
export function slotGrid(ins: CallCenterInsights) {
  const cells = new Map<string, GridCell>()
  const key = (d: number, s: string) => `${d}|${s}`
  const slotOf = (h: number) => SLOTS.find((s) => s.hours.includes(h))?.key ?? 'night'
  for (const [d] of WEEKDAYS) for (const s of SLOTS) cells.set(key(d, s.key), { leads: 0, booked: 0, visited: 0, calls: 0, chats: 0, bookedShare: null, leadsPerDay: 0, callsPerDay: 0, chatsPerDay: null })
  for (const [d, h, n, booked, visited] of ins.booking_grid) {
    const c = cells.get(key(d, slotOf(h)))
    if (!c) continue
    c.leads += num(n); c.booked += num(booked); c.visited += num(visited)
  }
  for (const [d, h, n] of ins.call_grid) {
    const c = cells.get(key(d, slotOf(h)))
    if (c) c.calls += num(n)
  }
  for (const [d, h, n] of ins.chat_grid ?? []) {
    const c = cells.get(key(d, slotOf(h)))
    if (c) c.chats += num(n)
  }
  for (const [d] of WEEKDAYS) {
    const days = num(ins.weekday_counts[String(d)]) || 1
    const chatDays = num(ins.chat_weekday_counts?.[String(d)])
    for (const s of SLOTS) {
      const c = cells.get(key(d, s.key))!
      c.bookedShare = c.leads >= 10 ? share(c.booked, c.leads) : null
      c.leadsPerDay = Math.round((c.leads / days) * 10) / 10
      c.callsPerDay = Math.round((c.calls / days) * 10) / 10
      c.chatsPerDay = chatDays ? Math.round((c.chats / chatDays) * 10) / 10 : null
    }
  }
  const at = (d: number, s: string) => cells.get(key(d, s))!
  const byWeekday = WEEKDAYS.map(([d, label]) => {
    const row = SLOTS.map((s) => at(d, s.key))
    const leads = row.reduce((t, c) => t + c.leads, 0)
    const booked = row.reduce((t, c) => t + c.booked, 0)
    return { d, label, leads, booked, bookedShare: share(booked, leads) }
  })
  const bySlot = SLOTS.map((s) => {
    const col = WEEKDAYS.map(([d]) => at(d, s.key))
    const leads = col.reduce((t, c) => t + c.leads, 0)
    const booked = col.reduce((t, c) => t + c.booked, 0)
    const calls = col.reduce((t, c) => t + c.calls, 0)
    return { key: s.key, label: s.label, leads, booked, calls, bookedShare: share(booked, leads) }
  })
  return { at, byWeekday, bySlot }
}

// First reply to new chats grouped into the same slots.
export function replyBySlot(ins: CallCenterInsights) {
  return SLOTS.map((s) => {
    const rows = ins.first_reply.by_hour.filter((r) => s.hours.includes(num(r.k)))
    const n = rows.reduce((t, r) => t + num(r.n), 0)
    const replied = rows.reduce((t, r) => t + num(r.replied), 0)
    const within15 = rows.reduce((t, r) => t + num(r.within15), 0)
    let w = 0
    let total = 0
    for (const r of rows) if (r.med != null && num(r.replied) > 0) { total += num(r.med) * num(r.replied); w += num(r.replied) }
    return { key: s.key, label: s.label, n, replied, within15Share: share(within15, n), typicalMin: w ? Math.round(total / w) : null }
  })
}

export const NUMBER_TO_CALL_LABELS: [string, string][] = [
  ['under_15m', 'Called within 15 min'],
  ['15_60m', '15 to 60 min'],
  ['1_4h', '1 to 4 hours'],
  ['over_4h', 'Over 4 hours'],
  ['not_called', 'No call logged'],
]

export function numberToCall(ins: CallCenterInsights) {
  return NUMBER_TO_CALL_LABELS.map(([k, label]) => {
    const r = ins.number_to_call.find((x) => x.k === k)
    const n = num(r?.n)
    return { k, label, n, booked: num(r?.booked), bookedShare: share(num(r?.booked), n) }
  })
}

export function callbackSlots(ins: CallCenterInsights) {
  return SLOTS.map((s) => {
    const rows = ins.callback_hours.filter((r) => s.hours.includes(num(r.h)))
    const n = rows.reduce((t, r) => t + num(r.n), 0)
    const reached = rows.reduce((t, r) => t + num(r.reached), 0)
    const booked = rows.reduce((t, r) => t + num(r.booked), 0)
    return { key: s.key, label: s.label, n, reached, booked, reachedShare: n >= 10 ? share(reached, n) : null, bookedShare: n >= 10 ? share(booked, n) : null }
  })
}

// ---- Messenger funnel (cc_insights.chat, rebuilt at 7:04 AM Dhaka) ----

export type ChatCounts = { chats: number; shared: number; leads: number; booked: number; visited: number; revenue: number }
export type ChatFunnel = {
  from: string
  to: string
  matches: Record<string, number>
  steps: ChatCounts & { replied: number; photo: number }
  by_grade: (ChatCounts & { k: string })[]
  by_ad: (ChatCounts & { k: string; name: string | null; spend_usd: number | null })[]
  by_agent: { k: string; leads: number; med_min: number | null; within_1h: number; hot: number; warm: number; booked: number; visited: number; revenue: number }[]
}

export function isChatFunnel(value: unknown): value is ChatFunnel {
  const c = value as ChatFunnel | null
  return !!c && typeof c === 'object' && !!c.steps && Array.isArray(c.by_grade) && Array.isArray(c.by_ad) && Array.isArray(c.by_agent)
}

export function chatSteps(c: ChatFunnel) {
  const prospects = c.by_grade.filter((g) => g.k === 'hot' || g.k === 'warm').reduce((t, g) => t + num(g.chats), 0)
  return [
    { label: 'New chats', count: num(c.steps.chats) },
    { label: 'Answered by a person', count: num(c.steps.replied) },
    { label: 'Prospects (hot or warm grade)', count: prospects },
    { label: 'Shared a phone number', count: num(c.steps.shared) },
    { label: 'Became a CRM lead', count: num(c.steps.leads) },
    { label: 'Booked', count: num(c.steps.booked) },
    { label: 'Visit confirmed in MIS', count: num(c.steps.visited) },
  ]
}

export const GRADE_LABELS: Record<string, string> = { hot: 'Hot', warm: 'Warm', cold: 'Cold', 'not graded': 'Not graded' }
