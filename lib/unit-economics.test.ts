import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  biggestDrop, cohortGrid, defaultRange, funnelGroups, isUnitEconomicsReport, monthEconomics, months, totalGroup,
  type UnitEconomicsReport,
} from './unit-economics.ts'

const report = {
  version: 1, refreshed_at: null, latest_invoice_date: '2027-01-02', latest_spend_date: '2027-01-02', usd_to_bdt: 122,
  spend_usd: { '2026-12-01': 2000 },
  funnel: [
    ['2026-12-01', 'hotline', 'Wound', 'Diabetic foot wound', 100, 60, 30, 10, 300000, 500000, 80, 60, 900000],
    ['2026-12-01', 'messenger', 'Wound', 'Diabetic foot wound', 200, 40, 10, 2, 50000, 60000, 1, 1, 1000],
    ['2026-12-01', 'doctor_rec', 'Screening', 'Screening package', 9, 9, 4, 1, 20000, 21000, 0, 0, 0],
    ['2026-11-01', 'hotline', 'Wound', 'Dressing', 5, 5, 1, 1, 1000, 1000, 90, 80, 800000],
  ],
  cohorts: [
    { month: '2026-12-01', channel: 'hotline', patients: 50, rev_90: 500000, rev_180: 500000, rev_to_date: 500000, observed_90: 0, observed_180: 0 },
    { month: '2026-12-01', channel: 'messenger', patients: 30, rev_90: 100000, rev_180: 100000, rev_to_date: 100000, observed_90: 0, observed_180: 0 },
    { month: '2026-12-01', channel: 'doctor_rec', patients: 5, rev_90: 50000, rev_180: 50000, rev_to_date: 50000, observed_90: 0, observed_180: 0 },
    { month: '2026-12-01', channel: 'walk_in', patients: 100, rev_90: 900000, rev_180: 900000, rev_to_date: 900000, observed_90: 0, observed_180: 0 },
  ],
  cohort_months: [
    ['2026-12-01', 'hotline', 0, 50, 400000], ['2026-12-01', 'hotline', 1, 10, 100000],
    ['2026-12-01', 'messenger', 0, 30, 100000],
  ],
} as unknown as UnitEconomicsReport

test('funnel groups follow the dimension and channel filter', () => {
  assert.equal(isUnitEconomicsReport(report), true)
  const byChannel = funnelGroups(report, '2026-12-01', '2026-12-01', 'channel', 'all')
  assert.deepEqual(byChannel.map((g) => g.key), ['messenger', 'hotline', 'doctor_rec'])
  const adsByConcern = funnelGroups(report, '2026-11-01', '2026-12-01', 'concern', 'ads')
  assert.deepEqual(adsByConcern.map((g) => [g.key, g.newPeople]), [['Diabetic foot wound', 300], ['Dressing', 5]])
  assert.equal(totalGroup(byChannel).existingPeople, 81)
  assert.equal(totalGroup(byChannel).newPeople, 309)
  const byPair = funnelGroups(report, '2026-11-01', '2026-12-01', 'bucket_concern', 'all')
  assert.deepEqual(byPair.map((g) => g.key), ['Wound|Diabetic foot wound', 'Screening|Screening package', 'Wound|Dressing'])
})

test('biggest drop names the weakest step, and stays quiet for tiny groups', () => {
  const [messenger, hotline, doctor] = funnelGroups(report, '2026-12-01', '2026-12-01', 'channel', 'all')
  assert.equal(biggestDrop(messenger), 'booking')
  assert.equal(biggestDrop(hotline), 'return')
  assert.equal(biggestDrop(doctor), null)
})

test('CAC uses ad channels only and leaves doctor recommendations and walk-ins out', () => {
  const [dec] = monthEconomics(report)
  assert.equal(dec.adPatients, 80)
  assert.equal(dec.cacBdt, 3050)
  assert.equal(dec.ltv90, 7500)
  assert.equal(dec.ratio90, 2.5)
  assert.equal(dec.complete90, false)
  assert.equal(dec.walkIns, 100)
  assert.equal(dec.allNewPatients, 185)
})

test('cohort grid accumulates revenue per starting patient', () => {
  const [row] = cohortGrid(report, 'ads')
  assert.equal(row.patients, 80)
  assert.deepEqual(row.cells.map((c) => c.cumulativePerPatient), [6250, 7500])
  assert.equal(row.cells[1].activeShare, 12.5)
})

test('default range is the last three full months', () => {
  assert.deepEqual(defaultRange(['2026-09-01', '2026-10-01', '2026-11-01', '2026-12-01', '2027-01-01'], '2027-01-02'), ['2026-10-01', '2026-12-01'])
  assert.deepEqual(months(report), ['2026-11-01', '2026-12-01'])
})
