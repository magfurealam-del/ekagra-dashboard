import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  agentTotals, doctorRows, followupTotals, formatMinutes, hourlyAverages, isCallCenterReport, offerRows, reportMonths,
  sourceTotals, summarize, windowDays, type CallCenterReport,
} from './call-center.ts'

const hours = (h: number, n: number) => Array.from({ length: 24 }, (_, i) => (i === h ? n : 0))

const report = {
  version: 1,
  today: '2027-01-03',
  meta: { refreshed_at: null, daily_refreshed_at: null, waiting: 2, waiting_oldest_at: null, waiting_by_source: { Facebook: 2 } },
  days: [
    {
      day: '2027-01-01', leads: 10, leads_by_source: { Hotline: 6, Facebook: 4 }, calls_in: 5, calls_out: 7, bookings: 3,
      chat_turns: 100, chat_auto: 40, chat_human: 60, chat_human_med_min: 30, chat_human_p90_min: 300,
      numbers_shared: 10, numbers_called: 8, numbers_called_1h: 5, callback_med_min: 40,
      followups: { reached: 2, busy: 1, pending: 50 }, hourly: { leads: hours(10, 4), in: hours(10, 2), out: hours(11, 3) },
    },
    {
      day: '2027-01-02', leads: 20, leads_by_source: { Facebook: 20 }, calls_in: 1, calls_out: 1, bookings: 1,
      chat_turns: 100, chat_auto: 60, chat_human: 20, chat_human_med_min: 90, chat_human_p90_min: 600,
      numbers_shared: 10, numbers_called: 2, numbers_called_1h: 1, callback_med_min: 100,
      followups: { reached: 1, booked_appointment: 1 }, hourly: { leads: hours(10, 2), in: hours(10, 0), out: hours(10, 1) },
    },
    {
      day: '2027-01-03', leads: 99, leads_by_source: {}, calls_in: 0, calls_out: 0, bookings: 0,
      chat_turns: null, chat_auto: null, chat_human: null, chat_human_med_min: null, chat_human_p90_min: null,
      numbers_shared: null, numbers_called: null, numbers_called_1h: null, callback_med_min: null, followups: {}, hourly: null,
    },
  ],
  agents: [
    { day: '2027-01-01', agent: 'Fatema', calls_in: 5, calls_out: 4, reached: 2, bookings: 2 },
    { day: '2027-01-02', agent: 'Fatema', calls_in: 1, calls_out: 0, reached: 0, bookings: 0 },
    { day: '2027-01-01', agent: 'Not recorded', calls_in: 0, calls_out: 0, reached: 0, bookings: 9 },
    { day: '2027-01-02', agent: 'Yakub', calls_in: 0, calls_out: 1, reached: 1, bookings: 1 },
    { day: '2027-01-03', agent: 'Yakub', calls_in: 50, calls_out: 50, reached: 0, bookings: 0 },
  ],
  doctors: [
    { month: '2026-12-01', doctor: 'Dr A', bookings: 10, verified_visits: 3, mis_patients: 5, mis_new_patients: 2, mis_revenue: 1000 },
    { month: '2026-12-01', doctor: 'Dr B', bookings: 2, verified_visits: 0, mis_patients: 9, mis_new_patients: 1, mis_revenue: 5000 },
    { month: '2026-12-01', doctor: 'Dr C', bookings: 0, verified_visits: 0, mis_patients: 0, mis_new_patients: 0, mis_revenue: 0 },
  ],
  offers: [
    { month: '2026-11-01', bucket: 'Wound', new_people: 5, new_booked: 2, new_paid: 1, new_revenue: 100, existing_paid: 3, existing_revenue: 900 },
    { month: '2026-12-01', bucket: 'Screening', new_people: 10, new_booked: 4, new_paid: 2, new_revenue: 200, existing_paid: 0, existing_revenue: 0 },
    { month: '2026-12-01', bucket: 'Wound', new_people: 30, new_booked: 9, new_paid: 4, new_revenue: 800, existing_paid: 7, existing_revenue: 7000 },
  ],
} as unknown as CallCenterReport

test('window skips today unless asked', () => {
  assert.equal(isCallCenterReport(report), true)
  assert.deepEqual(windowDays(report, 7).map((d) => d.day), ['2027-01-01', '2027-01-02'])
  assert.deepEqual(windowDays(report, 1, true).map((d) => d.day), ['2027-01-03'])
})

test('summary adds counts and weights daily medians by volume', () => {
  const s = summarize(windowDays(report, 7))
  assert.equal(s.leads, 30)
  assert.equal(s.leadsPerDay, 15)
  assert.equal(s.callsIn + s.callsOut, 14)
  assert.equal(s.chatAutoShare, 50)
  assert.equal(s.chatTypicalMin, 45) // (30*60 + 90*20) / 80
  assert.equal(s.calledShare, 50)
  assert.equal(s.called1hShare, 30)
  assert.equal(s.callbackTypicalMin, 52) // (40*8 + 100*2) / 10
})

test('hourly averages, sources, agents and follow-ups', () => {
  const days = windowDays(report, 7)
  const h = hourlyAverages(days)
  assert.equal(h[10].leads, 3)
  assert.equal(h[10].calls, 1.5)
  assert.equal(h[11].calls, 1.5)
  assert.deepEqual(sourceTotals(days), [['Facebook', 24], ['Hotline', 6]])
  const agents = agentTotals(report, days)
  assert.deepEqual(agents.map((a) => [a.agent, a.callsIn, a.callsOut, a.bookings]), [['Fatema', 6, 4, 2], ['Yakub', 0, 1, 1], ['Not recorded', 0, 0, 9]])
  assert.deepEqual(followupTotals(days).map((f) => [f.code, f.count]), [['booked_appointment', 1], ['reached', 3], ['busy', 1]])
})

test('doctors and offers by month', () => {
  assert.deepEqual(reportMonths(report), ['2026-11-01', '2026-12-01'])
  assert.deepEqual(doctorRows(report, '2026-12-01').map((d) => d.doctor), ['Dr B', 'Dr A'])
  assert.deepEqual(offerRows(report, '2026-12-01').map((o) => o.bucket), ['Wound', 'Screening'])
})

test('minutes read as people say them', () => {
  assert.equal(formatMinutes(null), '—')
  assert.equal(formatMinutes(0.4), 'under 1 min')
  assert.equal(formatMinutes(42.2), '42 min')
  assert.equal(formatMinutes(125), '2 h 5 min')
  assert.equal(formatMinutes(120), '2 h')
  assert.equal(formatMinutes(60 * 36), '1.5 days')
})

test('insights grids group hours into slots and weekdays', async () => {
  const { slotGrid, replyBySlot, numberToCall, callbackSlots, insightsOf } = await import('./call-center.ts')
  const ins = {
    from_60: '2026-11-03', from_90: '2026-10-04', to: '2027-01-01',
    first_reply: {
      total: { k: 0, n: 4, replied: 3, within15: 1, med: 30 },
      by_hour: [{ k: 9, n: 2, replied: 2, within15: 1, med: 10 }, { k: 11, n: 2, replied: 1, within15: 0, med: 40 }, { k: 2, n: 3, replied: 0, within15: 0, med: null }],
      by_dow: [],
    },
    night: { n: 3, by_10am: 1, med: 500 },
    number_to_call: [{ k: 'under_15m', n: 10, booked: 3 }, { k: 'not_called', n: 5, booked: 0 }],
    booking_grid: [[1, 10, 8, 6, 1], [1, 11, 4, 2, 0], [1, 19, 20, 10, 2], [4, 19, 5, 1, 0]],
    call_grid: [[1, 10, 13], [1, 19, 26]],
    chat_grid: [[1, 10, 6], [1, 22, 4]],
    chat_weekday_counts: { 1: 2 },
    weekday_counts: { 1: 13, 2: 13, 3: 13, 4: 13, 5: 13, 6: 12, 7: 13 },
    agents: [],
    callback_hours: [{ h: 18, n: 20, reached: 8, booked: 2 }, { h: 9, n: 4, reached: 1, booked: 0 }],
  }
  const report2 = { ...report, insights: ins } as unknown as CallCenterReport
  const got = insightsOf(report2)!
  const g = slotGrid(got)
  assert.deepEqual([g.at(1, 'morning').leads, g.at(1, 'morning').booked, g.at(1, 'morning').bookedShare], [12, 8, 67])
  assert.equal(g.at(1, 'morning').callsPerDay, 1)
  assert.equal(g.at(1, 'morning').chatsPerDay, 3)
  assert.equal(g.at(2, 'morning').chatsPerDay, null)
  assert.equal(g.at(4, 'evening').bookedShare, null)
  assert.deepEqual(g.byWeekday[0], { d: 1, label: 'Mon', leads: 32, booked: 18, bookedShare: 56 })
  const r = replyBySlot(got)
  assert.deepEqual([r[0].n, r[0].replied, r[0].within15Share, r[0].typicalMin], [4, 3, 25, 20])
  assert.deepEqual(numberToCall(got).map((x) => x.n), [10, 0, 0, 0, 5])
  assert.deepEqual(callbackSlots(got).map((x) => x.reachedShare), [null, null, null, 40, null, null])
})

test('chat funnel steps count hot and warm chats as prospects', async () => {
  const { chatSteps, isChatFunnel } = await import('./call-center.ts')
  const chat = {
    from: '2026-12-26', to: '2027-01-01', matches: { zernio_link: 5 },
    steps: { chats: 100, replied: 80, photo: 9, shared: 10, leads: 6, booked: 2, visited: 1, revenue: 500 },
    by_grade: [
      { k: 'hot', chats: 8, shared: 7, leads: 5, booked: 2, visited: 1, revenue: 500 },
      { k: 'warm', chats: 30, shared: 3, leads: 1, booked: 0, visited: 0, revenue: 0 },
      { k: 'cold', chats: 62, shared: 0, leads: 0, booked: 0, visited: 0, revenue: 0 },
    ],
    by_ad: [], by_agent: [],
  }
  assert.equal(isChatFunnel(chat), true)
  assert.deepEqual(chatSteps(chat).map((s) => s.count), [100, 80, 38, 10, 6, 2, 1])
})
