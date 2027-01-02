import assert from 'node:assert/strict'
import test from 'node:test'
import {
  attachmentLabel,
  buildBriefLines,
  conversationSourceLabel,
  countByFilter,
  dayLabel,
  dedupeAds,
  dhakaDayKey,
  filterTimeline,
  formatDhakaDate,
  formatDhakaDateTime,
  formatDhakaTime,
  gradeLabel,
  groupByDay,
  relativeTime,
  safeHttpUrl,
  sortNewestFirst,
  truncate,
} from './patientContextFormat.ts'

function inTimezone(tz: string, fn: () => void) {
  const old = process.env.TZ
  process.env.TZ = tz
  try {
    fn()
  } finally {
    if (old === undefined) delete process.env.TZ
    else process.env.TZ = old
  }
}

test('Dhaka formatting does not depend on the machine timezone', () => {
  inTimezone('America/New_York', () => {
    // 20:00 UTC = 02:00 next day in Dhaka
    assert.equal(formatDhakaDate('2026-10-26T20:00:00Z'), '27 Oct 2026')
    assert.equal(dhakaDayKey('2026-10-26T20:00:00Z'), '2026-10-27')
    assert.equal(formatDhakaTime('2026-10-26T08:05:00Z'), '2:05 pm')
    assert.equal(formatDhakaDateTime('2026-10-26T08:05:00Z'), '26 Oct 2026, 2:05 pm')
    // Date-only values stay on their own day and carry no time
    assert.equal(formatDhakaDate('2026-11-07'), '07 Nov 2026')
    assert.equal(formatDhakaDateTime('2026-11-07'), '07 Nov 2026')
  })
})

test('unknown or invalid dates format as empty strings, never a fake value', () => {
  assert.equal(formatDhakaDate(null), '')
  assert.equal(formatDhakaDate('not a date'), '')
  assert.equal(formatDhakaTime(undefined), '')
  assert.equal(relativeTime(null), '')
  assert.equal(relativeTime('garbage'), '')
  assert.equal(dhakaDayKey(null), null)
})

test('relative time uses minutes/hours for the last day, then clinic calendar days', () => {
  const now = Date.parse('2026-12-31T06:00:00Z') // 12:00 noon in Dhaka
  assert.equal(relativeTime('2026-12-31T05:59:40Z', now), 'just now')
  assert.equal(relativeTime('2026-12-31T05:45:00Z', now), '15 min ago')
  assert.equal(relativeTime('2026-12-31T03:00:00Z', now), '3 hours ago')
  assert.equal(relativeTime('2026-12-30T05:00:00Z', now), 'yesterday')
  assert.equal(relativeTime('2026-12-29T05:00:00Z', now), '2 days ago')
  assert.equal(relativeTime('2026-12-10T05:00:00Z', now), '3 weeks ago')
  assert.equal(relativeTime('2026-09-01T05:00:00Z', now), '4 months ago')
  assert.equal(relativeTime('2024-12-01T05:00:00Z', now), '2 years ago')
  assert.equal(relativeTime('2026-12-31', now), 'today')
  assert.equal(relativeTime('2027-01-01T05:00:00Z', now), 'tomorrow')
  assert.equal(relativeTime('2027-01-03T05:00:00Z', now), 'in 3 days')
})

test('day labels say Today / Yesterday, otherwise a full date', () => {
  const now = Date.parse('2026-12-31T06:00:00Z')
  assert.equal(dayLabel('2026-12-31', now), 'Today')
  assert.equal(dayLabel('2026-12-30', now), 'Yesterday')
  assert.equal(dayLabel('2026-12-01', now), 'Tue, 01 Dec 2026')
})

test('groupByDay groups consecutive items by Dhaka day and keeps order', () => {
  const items = [
    { at: '2026-12-30T19:00:00Z', id: 1 }, // 31 Dec 01:00 Dhaka
    { at: '2026-12-30T10:00:00Z', id: 2 }, // 30 Dec
    { at: '2026-12-30T01:00:00Z', id: 3 }, // 30 Dec
    { at: '', id: 4 },
  ]
  const groups = groupByDay(items)
  assert.deepEqual(groups.map((g) => g.day), ['2026-12-31', '2026-12-30', 'unknown'])
  assert.deepEqual(groups[1].items.map((i) => i.id), [2, 3])
})

test('timeline filters: Notes covers lead, follow-up, appointment, note and chat summary', () => {
  const items = [
    { kind: 'message' }, { kind: 'message' }, { kind: 'call' },
    { kind: 'lead' }, { kind: 'follow_up' }, { kind: 'appointment' }, { kind: 'note' }, { kind: 'chat_summary' },
  ]
  assert.equal(filterTimeline(items, 'all').length, 8)
  assert.equal(filterTimeline(items, 'messages').length, 2)
  assert.equal(filterTimeline(items, 'calls').length, 1)
  assert.equal(filterTimeline(items, 'notes').length, 5)
  assert.deepEqual(countByFilter(items), { all: 8, visits: 0, messages: 2, calls: 1, notes: 5 })
})

test('sortNewestFirst puts undated items last and keeps ties stable', () => {
  const sorted = sortNewestFirst([
    { at: null, id: 'x' },
    { at: '2026-12-01T00:00:00Z', id: 'a' },
    { at: '2026-12-05T00:00:00Z', id: 'b' },
    { at: '2026-12-05T00:00:00Z', id: 'c' },
  ])
  assert.deepEqual(sorted.map((s) => s.id), ['b', 'c', 'a', 'x'])
})

test('dedupeAds keeps one entry per ad id, newest touch first', () => {
  const ads = dedupeAds([
    { ad_id: '1', first_touch_at: '2026-10-01T00:00:00Z', ad_name: 'old touch' },
    { ad_id: '2', lead_at: '2026-11-01T00:00:00Z', ad_name: 'two' },
    { ad_id: '1', first_touch_at: '2026-12-01T00:00:00Z', ad_name: 'new touch' },
    { ad_id: '', ad_name: 'no id' },
  ])
  assert.deepEqual(ads.map((a) => a.ad_name), ['new touch', 'two'])
  assert.deepEqual(dedupeAds(null), [])
})

test('labels and small helpers', () => {
  assert.equal(conversationSourceLabel('zernio'), 'Messenger')
  assert.equal(conversationSourceLabel('messenger_webhook'), 'Messenger (older webhook copy)')
  assert.equal(conversationSourceLabel('page_inbox', false), 'Page inbox (no text saved)')
  assert.equal(gradeLabel('hot', 81.6), 'Hot · 82')
  assert.equal(gradeLabel('warm', null), 'Warm')
  assert.equal(gradeLabel(null, null), '')
  assert.equal(truncate('a   b\nc', 10), 'a b c')
  assert.equal(truncate('abcdefghijkl', 6), 'abcde…')
  assert.equal(safeHttpUrl('javascript:alert(1)'), null)
  assert.equal(safeHttpUrl('https://example.com/x.jpg'), 'https://example.com/x.jpg')
  assert.equal(safeHttpUrl(null), null)
  assert.equal(attachmentLabel('image'), 'image')
  assert.equal(attachmentLabel('audio'), 'voice note')
  assert.equal(attachmentLabel(null), 'attachment')
})

test('brief lines use only known facts and never show 0 for unknown counts', () => {
  const now = Date.parse('2026-12-31T06:00:00Z')
  const lines = buildBriefLines({
    first_contact_at: '2026-12-01T04:00:00Z',
    first_source: 'Messenger',
    first_topic: 'diabetic foot ulcer',
    ad_name: 'Foot wound video',
    campaign_name: 'Dec wound care',
    last_patient_message_at: '2026-12-29T05:00:00Z',
    last_patient_message: 'What is the cost?',
    last_call_at: '2026-12-30T05:00:00Z',
    last_call_outcome: 'Busy',
    last_call_note: 'Call after 5pm',
    last_call_agent: 'Rina',
    message_count: 12,
    patient_message_count: 5,
    call_count: null,
    lead_count: 1,
    chats_without_text: 2,
  }, now)
  assert.deepEqual(lines, [
    'First reached us on 01 Dec 2026 (4 weeks ago) via Messenger about diabetic foot ulcer.',
    'Came from Facebook ad “Foot wound video” · campaign Dec wound care.',
    'Last wrote 2 days ago: “What is the cost?”',
    'Last call yesterday: Busy — “Call after 5pm” (Rina)',
    '12 messages (5 from patient) · 1 lead',
    '2 chats happened before we saved text.',
  ])
  assert.deepEqual(buildBriefLines({}, now), [])
  assert.deepEqual(buildBriefLines(null, now), [])
})

test('groupByMonth groups days under months and dayParts gives a prominent date', async () => {
  const { groupByMonth, dayParts } = await import('./patientContextFormat.ts')
  const months = groupByMonth([
    { at: '2026-12-28T10:00:00+06:00' }, { at: '2026-12-02T10:00:00+06:00' }, { at: '2026-11-12T10:00:00+06:00' },
  ])
  assert.deepEqual(months.map((m) => m.days.length), [2, 1])
  assert.equal(months[0].label, 'December 2026')
  assert.equal(dayParts('2026-12-28', Date.parse('2027-01-02T06:00:00Z')).big, '28 Dec')
})
