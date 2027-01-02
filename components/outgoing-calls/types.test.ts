import assert from 'node:assert/strict'
import test from 'node:test'
import { formatQueueDate, daysAgoLabel, orderWithScorePriority } from './types.ts'

test('visit dates do not shift to the previous day in a western timezone', () => {
  const old = process.env.TZ
  process.env.TZ = 'America/New_York'
  try {
    assert.equal(formatQueueDate('2026-11-07'), '07 Nov 2026')
    assert.equal(formatQueueDate('2026-10-26T20:00:00Z'), '27 Oct 2026')
    assert.equal(formatQueueDate('invalid'), '—')
  } finally {
    if (old === undefined) delete process.env.TZ
    else process.env.TZ = old
  }
})

test('relative queue dates use clinic calendar days instead of elapsed hours', () => {
  const now = Date.parse('2026-10-26T20:00:00Z') // 27 Oct, 02:00 BDT
  assert.equal(daysAgoLabel('2026-10-26T17:20:52Z', now), '1 day ago')
  assert.equal(daysAgoLabel('2026-10-26T19:00:00Z', now), 'today')
  assert.equal(daysAgoLabel('2026-10-28', now), 'tomorrow')
  assert.equal(daysAgoLabel(null, now), '')
  assert.equal(daysAgoLabel('invalid', now), '')
})

test('score-first calls follow website bookings, highest score first, and the rest fills the sheet', () => {
  const rows = [
    { queue_id: 1, category_rank: 19 },
    { queue_id: 2, category_rank: 0 },
    { queue_id: 3, category_rank: 3 },
    { queue_id: 4, category_rank: 12 },
    { queue_id: 5, category_rank: 19 },
  ]
  const priority = new Map([
    [5, { queue_id: 5, priority_rank: 1, callback_score: 90, callback_kind: 'no_show', patient_stage: 'first_visit_pending', last_visit_date: null, appointment_date: null, score_reasons: null }],
    [3, { queue_id: 3, priority_rank: 2, callback_score: 70, callback_kind: 'no_show', patient_stage: 'mid_treatment', last_visit_date: null, appointment_date: null, score_reasons: null }],
  ])
  const ordered = orderWithScorePriority(rows, priority, (rest, limit) => rest.slice(0, limit), 4)
  assert.deepEqual(ordered.map((r) => r.queue_id), [2, 5, 3, 1])
  assert.equal(ordered[1].score_priority?.callback_score, 90)
})

test('queue chips: stage, category and care type', async () => {
  const { matchesQuickFilter, QUICK_FILTERS } = await import('./types.ts')
  const firstVisit = { category: 'no_show_7', score_priority: { patient_stage: 'first_visit_pending' } }
  const mid = { category: 'cancelled_callback', score_priority: { patient_stage: 'mid_treatment' } }
  const lead = { category: 'general_no_appt', score_priority: null }
  assert.equal(matchesQuickFilter('all', lead), true)
  assert.equal(matchesQuickFilter('score_first', lead), false)
  assert.equal(matchesQuickFilter('first_visit', firstVisit), true)
  assert.equal(matchesQuickFilter('first_visit', mid), false)
  assert.equal(matchesQuickFilter('mid_treatment', mid), true)
  assert.equal(matchesQuickFilter('no_show', firstVisit), true)
  assert.equal(matchesQuickFilter('cancelled', mid), true)
  assert.equal(matchesQuickFilter('leads', lead), true)
  assert.equal(matchesQuickFilter('care_surgery', mid, 'surgery'), true)
  assert.equal(matchesQuickFilter('care_never', lead, null), true)
  assert.equal(matchesQuickFilter('care_never', lead, undefined), false)
  assert.equal(QUICK_FILTERS.some((f) => f.key === 'healing'), false)
})
