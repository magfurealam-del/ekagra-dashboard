import assert from 'node:assert/strict'
import test from 'node:test'
import {
  asCheckinList,
  defaultCallbackLocal,
  dhakaLocalToIso,
  formatDhakaDay,
  formatDhakaDayTime,
  groupProgress,
  historyLine,
  isoToDhakaLocal,
  markItemDone,
  nextUndoneItem,
  outcomeLabel,
  todayDhakaIso,
  triesLine,
  type CheckinItem,
  type CheckinList,
  warmthBand,
} from './checkinFormat.ts'

function item(id: number, extra: Partial<CheckinItem> = {}): CheckinItem {
  return {
    item_id: id, patient_id: null, lead_id: null, name: `P${id}`, phone: null, area: null,
    last_visit_date: null, visits: null, lead_date: null, topic: null, reason: null,
    tries: 0, last_call_at: null, last_outcome: null, done_today: false, today_outcome: null,
    ...extra,
  }
}

const NOW = Date.parse('2027-01-02T04:00:00Z') // 2 Jan 2027, 10:00 in Dhaka

test('today in Dhaka rolls over at Dhaka midnight, not UTC midnight', () => {
  assert.equal(todayDhakaIso(Date.parse('2027-01-01T18:30:00Z')), '2027-01-02')
  assert.equal(todayDhakaIso(Date.parse('2027-01-01T17:59:00Z')), '2027-01-01')
})

test('dates show day and month in Dhaka, with the year only when it differs', () => {
  const old = process.env.TZ
  process.env.TZ = 'America/New_York'
  try {
    assert.equal(formatDhakaDay('2027-01-01', NOW), '1 Jan')
    assert.equal(formatDhakaDay('2026-11-12', NOW), '12 Nov 2026')
    assert.equal(formatDhakaDay('2026-12-31T19:00:00Z', NOW), '1 Jan') // 1 Jan 01:00 Dhaka
    assert.equal(formatDhakaDay(null, NOW), '')
    assert.equal(formatDhakaDay('not a date', NOW), '')
    assert.equal(formatDhakaDayTime('2027-01-02T09:40:00Z', NOW), '2 Jan, 3:40 pm')
    assert.equal(formatDhakaDayTime('2027-01-02', NOW), '2 Jan')
  } finally {
    if (old === undefined) delete process.env.TZ
    else process.env.TZ = old
  }
})

test('datetime-local values are read as Dhaka time', () => {
  assert.equal(dhakaLocalToIso('2027-01-03T11:00'), '2027-01-03T05:00:00.000Z')
  assert.equal(dhakaLocalToIso('2027-01-03T03:30'), '2027-01-02T21:30:00.000Z')
  assert.equal(dhakaLocalToIso(''), null)
  assert.equal(dhakaLocalToIso('2027-02-31T10:00'), null)
  assert.equal(dhakaLocalToIso('tomorrow'), null)
  assert.equal(isoToDhakaLocal(Date.parse('2027-01-02T21:30:00Z')), '2027-01-03T03:30')
  assert.equal(defaultCallbackLocal(NOW), '2027-01-03T11:00')
})

test('next undone item moves forward, skips done rows and wraps to the top', () => {
  const items = [item(1), item(2, { done_today: true }), item(3), item(4, { done_today: true })]
  assert.equal(nextUndoneItem(items, 1)?.item_id, 3)
  assert.equal(nextUndoneItem(items, 3)?.item_id, 1)
  assert.equal(nextUndoneItem(items, null)?.item_id, 1)
  assert.equal(nextUndoneItem([item(1, { done_today: true }), item(2)], 2), null)
  assert.equal(nextUndoneItem([], 1), null)
})

test('group progress counts rows done today against the target', () => {
  const items = [item(1, { done_today: true }), item(2, { done_today: true }), item(3)]
  assert.deepEqual(groupProgress({ items, target: 5 }), { done: 2, target: 5, reached: false })
  assert.deepEqual(groupProgress({ items, target: 2 }), { done: 2, target: 2, reached: true })
  assert.deepEqual(groupProgress({ items: [], target: 0 }), { done: 0, target: 0, reached: false })
})

test('a saved outcome marks only that item done and counts the try', () => {
  const list: CheckinList = {
    allowed: true, date: '2027-01-02',
    groups: [{ key: 'reminder', label: 'Reminder', target: 2, opening_line: '', available: 0, items: [item(1, { tries: 1 }), item(2)] }],
  }
  const next = markItemDone(list, 1, 'busy', '2027-01-02T04:00:00.000Z')
  assert.equal(next.groups[0].items[0].done_today, true)
  assert.equal(next.groups[0].items[0].today_outcome, 'busy')
  assert.equal(next.groups[0].items[0].tries, 2)
  assert.equal(next.groups[0].items[1].done_today, false)
  assert.equal(list.groups[0].items[0].done_today, false) // original untouched
})

test('row lines read naturally for patients and leads', () => {
  assert.equal(historyLine(item(1, { patient_id: 9, last_visit_date: '2026-11-12', visits: 3 }), NOW), 'Last visit 12 Nov 2026 (3 visits)')
  assert.equal(historyLine(item(1, { patient_id: 9, last_visit_date: '2027-01-01', visits: 1 }), NOW), 'Last visit 1 Jan (1 visit)')
  assert.equal(historyLine(item(1, { lead_id: 4, lead_date: '2026-11-03', topic: 'Diabetic foot' }), NOW), 'Asked 3 Nov 2026 · Diabetic foot')
  assert.equal(historyLine(item(1), NOW), '')
  assert.equal(triesLine(item(1)), '')
  assert.equal(triesLine(item(1, { tries: 2, last_outcome: 'not_reached' })), '2 tries · last: Not reached')
  assert.equal(outcomeLabel('call_back'), 'Call back later')
  assert.equal(outcomeLabel('left_voicemail'), 'Left voicemail')
})

test('list payload is validated before use', () => {
  assert.equal(asCheckinList(null), null)
  assert.equal(asCheckinList([]), null)
  assert.equal(asCheckinList({ groups: [] }), null)
  assert.deepEqual(asCheckinList({ allowed: false }), { allowed: false, date: '', groups: [] })
  const parsed = asCheckinList({ allowed: true, date: '2027-01-02', groups: [{ key: 'reminder', items: null }] })
  assert.deepEqual(parsed?.groups[0].items, [])
})

test('warmth bands', () => {
  assert.equal(warmthBand(90), 'hot')
  assert.equal(warmthBand(50), 'warm')
  assert.equal(warmthBand(30), 'cool')
  assert.equal(warmthBand(null), null)
})
