import { test } from 'node:test'
import assert from 'node:assert/strict'
import { adFunnel, isSourceFunnelsReport, orderedSources, rate, websiteSteps, type SourceFunnelsReport } from './source-funnels.ts'

const row = (key: string, n: Partial<Record<string, number>>) => ({
  key, leads: 0, leads_with_ad: 0, people: 0, new_people: 0, new_booked: 0, new_paying: 0,
  new_first_revenue: 0, new_all_revenue: 0, returning_paying: 0, returning_revenue: 0, ...n,
})

const report = {
  version: 1, read_at: '', start_date: '2026-12-01', end_date: '2026-12-31', usd_to_bdt: 122,
  latest_invoice_date: '2026-12-30', latest_spend_date: '2027-01-02', spend_usd: 2000, meta_chats: 9000,
  sources: [
    row('facebook', { new_people: 555, new_paying: 21, new_all_revenue: 84740 }),
    row('whatsapp', { new_people: 139, new_paying: 19, new_all_revenue: 92425 }),
    row('website', { new_people: 15, new_booked: 8, new_paying: 3 }),
  ],
  website: { form_leads: 25, with_visitor_id: 0, with_ad_click: 0 },
} as unknown as SourceFunnelsReport

test('orders every source and fills missing ones with zeros', () => {
  assert.equal(isSourceFunnelsReport(report), true)
  const rows = orderedSources(report)
  assert.deepEqual(rows.map((r) => r.key), ['hotline', 'facebook', 'whatsapp', 'website', 'other'])
  assert.equal(rows[0].new_people, 0)
})

test('the ad funnel counts Messenger, WhatsApp and hotline against spend', () => {
  const a = adFunnel(report)
  assert.equal(a.chatPaying, 40)
  assert.equal(a.chatsOnlyCostUsd, 50)
  assert.equal(a.newPaying, 40)
  const withHotline = adFunnel({ ...report, sources: [...report.sources, { ...report.sources[0], key: 'hotline', new_paying: 10, new_all_revenue: 0 }] })
  assert.equal(withHotline.newPaying, 50)
  assert.equal(withHotline.hotlinePaying, 10)
  assert.equal(withHotline.costPerNewPayingUsd, 40)
  assert.equal(rate(21, 555), 3.8)
  assert.equal(rate(1, 0), null)
})

test('website visits stay unknown, not zero, until the tag is seen', () => {
  const steps = websiteSteps(report)
  assert.equal(steps[0].count, null)
  assert.match(steps[0].note!, /Zernio tag/)
  assert.deepEqual(steps.slice(1).map((s) => s.count), [25, 15, 8, 3])
})
