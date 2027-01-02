import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isMaturing, isMetaExecReport, median, ratio, summarize, visiblePeriods, type ExecPeriod, type MetaExecReport } from './meta-exec.ts'

const row = (key: string, v: Partial<Record<string, number>>) => ({
  key, people: 0, new_people: 0, new_booked: 0, new_paying: 0, new_first_revenue: 0, new_all_revenue: 0,
  returning_paying: 0, returning_revenue: 0, leads: 0, leads_with_ad: 0, ...v,
})

const december: ExecPeriod = {
  start: '2026-12-01', end: '2026-12-31', spend_usd: 2005, meta_chats: 9139, impressions: 0, link_clicks: 0,
  fb_chats_started: 7225, fb_shared_phone: 383, fb_became_lead: 306,
  sources: [
    row('facebook', { new_people: 555, new_booked: 106, new_paying: 21, new_first_revenue: 84740, new_all_revenue: 84740, leads: 627, leads_with_ad: 69 }),
    row('whatsapp', { new_people: 139, new_booked: 56, new_paying: 19, new_first_revenue: 69150, new_all_revenue: 92425, returning_paying: 6, leads: 183, leads_with_ad: 3 }),
    row('hotline', { new_paying: 51, new_first_revenue: 209221, returning_paying: 94, leads: 497, leads_with_ad: 6 }),
    row('other', { new_paying: 4 }),
  ] as ExecPeriod['sources'],
}

test('ad results count only new patients from Facebook and WhatsApp', () => {
  const s = summarize(december, 122)
  assert.equal(s.adNewPaying, 40)
  assert.equal(s.costPerAdPatient, 50)
  assert.equal(s.hotlineNewPaying, 51)
  assert.equal(s.hotlineReturningPaying, 94)
  assert.equal(s.returningPaying, 100)
  assert.equal(s.allNewPaying, 95)
  assert.equal(s.otherNewPaying, 4)
  assert.equal(s.firstRevenuePerTaka, 0.63)
  assert.equal(s.leadsWithAd, 78)
})

test('the ad funnel adds new hotline patients to the chats, existing patients stay out', () => {
  const s = summarize(december, 122)
  assert.equal(s.adFunnelNewPaying, 91)
  assert.equal(s.costPerAdFunnelPatient, 22)
  assert.equal(s.adFunnelFirstRevenue, 84740 + 69150 + 209221)
})

test('no patients means no cost, never zero', () => {
  const s = summarize({ ...december, sources: [] }, 122)
  assert.equal(s.costPerAdPatient, null)
  assert.equal(s.spendPerNewPatient, null)
  assert.equal(ratio(5, 0), null)
})

test('periods before spend history with no spend are hidden', () => {
  const report: MetaExecReport = {
    version: 1, period_type: 'month', usd_to_bdt: 122, refreshed_at: null, latest_invoice_date: '2026-12-30', latest_spend_date: null,
    periods: [december, { ...december, start: '2026-09-01', end: '2026-09-30', spend_usd: 0 }],
  }
  assert.equal(isMetaExecReport(report), true)
  assert.deepEqual(visiblePeriods(report).map((p) => p.start), ['2026-12-01'])
  assert.equal(isMetaExecReport({ version: 2 }), false)
})

test('recent periods and periods past the latest bills are maturing', () => {
  assert.equal(isMaturing({ end: '2026-12-27' }, '2026-12-30', '2027-01-02'), true)
  assert.equal(isMaturing({ end: '2026-12-13' }, '2026-12-30', '2027-01-02'), false)
  assert.equal(isMaturing({ end: '2026-12-13' }, '2026-12-10', '2027-01-02'), true)
})

test('median handles even and odd lists', () => {
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([4, 1, 3, 2]), 2.5)
  assert.equal(median([]), null)
})
