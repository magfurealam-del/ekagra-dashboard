import { test } from 'node:test'
import assert from 'node:assert/strict'
import { careTypeIds, careTypeStyle, parseCareTypes } from './careType.ts'

test('careTypeStyle labels known and unknown types', () => {
  assert.equal(careTypeStyle('surgery')?.label, 'Surgery')
  assert.equal(careTypeStyle('wound_care')?.label, 'Wound care')
  assert.equal(careTypeStyle('new_kind')?.label, 'New kind')
  assert.equal(careTypeStyle(null), null)
})

test('parseCareTypes keeps good rows and drops bad ones', () => {
  const map = parseCareTypes({
    allowed: true,
    patients: {
      '12': { care_type: 'therapy', label: 'Therapy patient', talk_tips: ['Ask how they feel', 3, ''] },
      'x': { care_type: 'surgery' },
      '13': { care_type: '' },
      '14': null,
    },
  })
  assert.equal(map.size, 1)
  assert.deepEqual(map.get(12)?.talk_tips, ['Ask how they feel'])
  assert.equal(parseCareTypes({ allowed: false }).size, 0)
  assert.equal(parseCareTypes([]).size, 0)
})

test('careTypeIds dedupes, drops bad ids and caps', () => {
  assert.deepEqual(careTypeIds([3, '2', 3, null, -1, 'a', 0]), [2, 3])
  assert.equal(careTypeIds([1, 2, 3, 4], 2).length, 2)
})
