import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildJourney, parseVisits, reasonList, visitLabel, visitToTimelineItem } from './patientVisits.ts'

const data = {
  allowed: true,
  visits: [
    { date: '2026-12-02', doctor: 'Dr. A', kinds: ['wound_care', 'consult'], items: ['Dressing Charge'] },
    { date: '2026-11-12', doctor: 'Dr. A', admitted: true, kinds: ['surgery'], items: ['OT Team Charge - S'] },
    { date: '2026-11-05', doctor: 'Dr. A', kinds: ['consult'], items: ['DAY Consultation Fee'] },
    { date: 'bad', kinds: [] },
    null,
  ],
}

test('parseVisits keeps valid rows, newest first', () => {
  const v = parseVisits(data)
  assert.equal(v.length, 3)
  assert.equal(v[0].date, '2026-12-02')
  assert.deepEqual(parseVisits({ allowed: false }), [])
})

test('visitLabel picks the most involved care', () => {
  const v = parseVisits(data)
  assert.equal(visitLabel(v[0]), 'Dressing')
  assert.equal(visitLabel(v[1]), 'Surgery · admitted')
})

test('buildJourney orders steps and counts the gap', () => {
  const steps = buildJourney(parseVisits(data), '2026-11-03T10:00:00Z', '2027-01-02')
  assert.deepEqual(steps.map((s) => s.key), ['contact', 'first', 'surgery', 'admitted', 'wound', 'last', 'gap'])
  assert.equal(steps.at(-1)?.label, '31 days since')
  assert.deepEqual(buildJourney([], null, '2027-01-02'), [])
})

test('visitToTimelineItem carries the doctor as author', () => {
  const item = visitToTimelineItem(parseVisits(data)[0])
  assert.equal(item.kind, 'visit')
  assert.equal(item.author, 'Dr. A')
  assert.equal(item.at, '2026-12-02T12:00:00+06:00')
})

test('reasonList splits reason text', () => {
  assert.deepEqual(reasonList('3 days ago; first visit not done yet; chat 90'), ['3 days ago', 'first visit not done yet', 'chat 90'])
  assert.deepEqual(reasonList(['a', ' ', 'b']), ['a', 'b'])
  assert.deepEqual(reasonList(null), [])
})
