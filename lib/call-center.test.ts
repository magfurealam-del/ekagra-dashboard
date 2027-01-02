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
