import { test } from 'node:test'
import assert from 'node:assert/strict'
import { barWidth, chatSteps, isPatientFunnelReport, peopleSteps, perPerson, type PatientFunnelReport } from './patient-funnel.ts'

const report: PatientFunnelReport = {
  version: 1,
  read_at: '2027-01-02T00:00:00Z',
  start_date: '2026-12-03',
  end_date: '2027-01-01',
  source: 'all',
  latest_invoice_date: '2026-12-30',
  maturing_after: '2026-12-19',
  chats: { history_starts: '2026-10-01', started: 7000, shared_phone: 350, became_lead: 280 },
  people: {
    count: 1000, leads: 1300, unlinked: 7, traced_to_chat: 300, maturing: 450,
    booked: 440, verified_visits: 44, billed: 190, billed_by_phone_only: 130,
    first_revenue: 700000, returned: 60, repeat_revenue: 940000,
  },
  sources: [],
}

test('each band measures shares against its own top step', () => {
  const chats = chatSteps(report)!
  assert.equal(chats[0].ofTop, null)
  assert.equal(chats[1].ofTop, 5)
  assert.equal(chats[2].ofPrevious, 80)
  const people = peopleSteps(report)
  assert.equal(people[0].count, 1000)
  assert.equal(people[1].ofTop, 44)
  assert.equal(people[2].ofPrevious, 43.2)
  assert.equal(people[3].revenue, 940000)
})

test('the chat band is absent when the source has no chats', () => {
  assert.equal(chatSteps({ ...report, chats: null }), null)
})

test('zero denominators give no share instead of zero or infinity', () => {
  const empty = peopleSteps({ ...report, people: { ...report.people, count: 0, booked: 0, billed: 0, returned: 0 } })
  assert.equal(empty[1].ofTop, null)
  assert.equal(empty[2].ofPrevious, null)
  assert.equal(perPerson(100, 0), null)
})

test('bar widths keep small steps visible and hide empty ones', () => {
  assert.equal(barWidth(0, 100), 0)
  assert.equal(barWidth(1, 1000), 4)
  assert.equal(barWidth(500, 1000), 50)
  assert.equal(barWidth(5, 0), 0)
})

test('the report guard rejects other payloads', () => {
  assert.equal(isPatientFunnelReport(report), true)
  assert.equal(isPatientFunnelReport({ version: 2 }), false)
  assert.equal(isPatientFunnelReport(null), false)
})
