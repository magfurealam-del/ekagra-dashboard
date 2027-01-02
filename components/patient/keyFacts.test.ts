import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildKeyFacts, isHiddenTimelineItem, isReminderCall } from './keyFacts.ts'
import type { TimelineItem } from './patientContextTypes.ts'

const ev = (event_type: string): TimelineItem =>
  ({ at: '2026-12-20T10:00:00Z', source: 'appointment_events', kind: 'appointment', meta: { event_type } }) as TimelineItem

test('reminder calls and system checks are hidden, changes are kept', () => {
  assert.equal(isHiddenTimelineItem(ev('night_before_call')), true)
  assert.equal(isHiddenTimelineItem(ev('morning_of_call')), true)
  assert.equal(isHiddenTimelineItem(ev('call_reversed:night_before')), true)
  assert.equal(isHiddenTimelineItem(ev('invoice_visit_verified')), true)
  assert.equal(isHiddenTimelineItem(ev('visit_outcome_reason_changed')), false)
  assert.equal(isReminderCall(ev('night_before_call')), true)
  assert.equal(isReminderCall(ev('invoice_visit_verified')), false)
  const booking = { at: '2026-12-20T10:00:00Z', source: 'crm_appointments', kind: 'appointment', meta: {} } as TimelineItem
  assert.equal(isHiddenTimelineItem(booking), false)
})

test('hints win, then the newest lead, booking and visit', () => {
  const timeline = [
    { at: '2026-11-01T10:00:00Z', source: 'crm_leads', kind: 'lead', meta: { main_problem: 'Old wound' } },
    { at: '2026-12-01T10:00:00Z', source: 'crm_leads', kind: 'lead', meta: { main_problem: 'Foot ulcer' } },
    { at: '2026-12-02T10:00:00Z', source: 'crm_appointments', kind: 'appointment', meta: { appointment_date: '2026-12-10', doctor: 'Dr. A', status: 'no_show' } },
    { at: '2026-11-02T10:00:00Z', source: 'crm_appointments', kind: 'appointment', meta: { appointment_date: '2026-11-05', doctor: 'Dr. B' } },
  ] as TimelineItem[]
  const visits = [{ date: '2026-11-05', doctor: 'Dr. C', admitted: false, kinds: [], items: [] }]
  const summary = { last_call_at: '2026-12-20T10:00:00Z', last_call_outcome: 'not_reached', last_call_agent: 'Mitu', last_patient_message_at: '2026-12-19T10:00:00Z' }
  const f = buildKeyFacts({ timeline, visits, summary, hints: null })
  assert.equal(f.problem, 'Foot ulcer')
  assert.equal(f.doctor, 'Dr. A')
  assert.deepEqual(f.appointment, { date: '2026-12-10', time: null, status: 'no_show', doctor: 'Dr. A' })
  assert.deepEqual(f.lastContact, { at: '2026-12-20T10:00:00Z', what: 'not_reached', agent: 'Mitu' })
  const h = buildKeyFacts({ timeline, visits, summary, hints: { problem: 'Leg pain', doctor: 'Dr. Z', reason: 'No-show', interest: 'Neuropathy' } })
  assert.equal(h.problem, 'Leg pain')
  assert.equal(h.doctor, 'Dr. Z')
  assert.equal(h.reason, 'No-show')
  assert.equal(h.interest, 'Neuropathy')
  assert.equal(f.interest, null)
})

test('falls back to visit doctor and first topic', () => {
  const f = buildKeyFacts({
    timeline: [],
    visits: [{ date: '2026-10-01', doctor: 'Dr. V', admitted: false, kinds: [], items: [] }],
    summary: { first_topic: 'Diabetic foot', last_patient_message_at: '2026-12-01T00:00:00Z' },
  })
  assert.equal(f.problem, 'Diabetic foot')
  assert.equal(f.doctor, 'Dr. V')
  assert.equal(f.appointment, null)
  assert.equal(f.lastContact?.what, 'Patient message')
})

test('doctor wanted at Lead intake shows when nothing was booked', () => {
  const f = buildKeyFacts({
    timeline: [{ at: '2026-12-01T10:00:00Z', source: 'crm_leads', kind: 'lead', meta: { main_problem: 'Burning feet', doctor: 'Dr. N' } }] as TimelineItem[],
    visits: [],
    summary: null,
  })
  assert.equal(f.doctor, 'Dr. N')
})
