import assert from 'node:assert/strict'
import test from 'node:test'
import { originalSourceLine, pickOriginalLead } from './originalSource.ts'

test('the first lead is the original source', () => {
  const lead = pickOriginalLead([
    { id: 9, source: 'Facebook Page / Messenger', created_at: '2026-12-01T05:00:00Z' },
    { id: 4, source: 'Hotline', created_at: '2026-07-25T05:00:00Z', agent_name: 'Fatema', pasted_ad_name: null },
  ])
  assert.equal(lead?.id, 4)
  assert.equal(lead?.source, 'Hotline')
  assert.equal(originalSourceLine(lead), 'Hotline (first contact 25 Jul 2026)')
  assert.equal(originalSourceLine(null, 'Website'), 'Website')
  assert.equal(originalSourceLine(null, ''), '—')
  assert.equal(pickOriginalLead([]), null)
})
