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

test('website problem text drops the glued-on preferred time', async () => {
  const { cleanProblemText } = await import('./keyFacts.ts')
  assert.equal(cleanProblemText('Wound in feet Diabetic patientnPreferred time: Saturday, 2 January 2027 (9:00 AM – 5:00 PM)'), 'Wound in feet Diabetic patient')
  assert.equal(cleanProblemText('Foot pain\nPreferred time: Monday'), 'Foot pain')
  assert.equal(cleanProblemText('Foot pain\\nPreferred time: Monday'), 'Foot pain')
  assert.equal(cleanProblemText('Burning feet'), 'Burning feet')
  assert.equal(cleanProblemText('  '), null)
})

test('summary card: first and last visit, contacts with who, doctors booked and care done', () => {
  const timeline = [
    { at: '2026-07-25T05:00:00Z', source: 'crm_leads', kind: 'lead', author: 'Fatema', meta: { channel: 'Hotline', main_problem: 'Dressing' } },
    { at: '2026-09-20T05:00:00Z', source: 'outgoing_call_attempts', kind: 'call', direction: 'out', author: 'Mitu', meta: { outcome: 'not_reached' } },
    { at: '2026-08-01T05:00:00Z', source: 'crm_appointments', kind: 'appointment', meta: { appointment_date: '2026-08-02', doctor: 'Dr. A' } },
    { at: '2026-08-10T05:00:00Z', source: 'crm_appointments', kind: 'appointment', meta: { appointment_date: '2026-08-12', doctor: 'Dr. B' } },
    { at: '2026-09-01T05:00:00Z', source: 'crm_appointments', kind: 'appointment', meta: { appointment_date: '2026-09-03', doctor: 'Dr. A' } },
  ] as TimelineItem[]
  const visits = [
    { date: '2026-08-02', doctor: 'Dr. A', admitted: false, kinds: ['consult', 'screening'], items: [] },
    { date: '2026-08-12', doctor: 'Dr. B', admitted: true, kinds: ['surgery'], items: [] },
    { date: '2026-09-03', doctor: 'Dr. A', admitted: false, kinds: ['wound_care'], items: [] },
  ]
  const f = buildKeyFacts({ timeline, visits, summary: null })
  assert.deepEqual(f.firstVisit, { date: '2026-08-02', doctor: 'Dr. A', what: 'Foot check' })
  assert.equal(f.lastVisit?.date, '2026-09-03')
  assert.equal(f.visitCount, 3)
  assert.deepEqual(f.doctorsBooked, [{ name: 'Dr. A', count: 2 }, { name: 'Dr. B', count: 1 }])
  assert.deepEqual(f.careDone.map((c) => `${c.label} ${c.count}`), ['Surgery 1', 'Admitted 1', 'Dressing 1', 'Screening 1', 'Doctor visit 1'])
  assert.deepEqual(f.firstContact, { at: '2026-07-25T05:00:00Z', what: 'Hotline lead', agent: 'Fatema' })
  assert.deepEqual(f.lastContact, { at: '2026-09-20T05:00:00Z', what: 'Call: not reached', agent: 'Mitu' })
})
