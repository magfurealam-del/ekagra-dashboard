'use client'
import { useEffect, useMemo, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { Button } from '@/components/ui/button'
import { clinicDate, displayDate, formatMoney, formatNumber } from '@/lib/dashboard-presentation'
import {
  EXEC_SOURCE_LABELS,
  formatUsd,
  isCurrent,
  isMaturing,
  isMetaExecReport,
  median,
  periodLabel,
  share,
  summarize,
  visiblePeriods,
  type ExecSourceKey,
  type MetaExecReport,
  type PeriodType,
} from '@/lib/meta-exec'

type AdRow = {
  ad_id: string
  ad_name: string | null
  campaign_name: string | null
  spend: number | null
  meta_chats: number | null
  leads: number | null
  booked: number | null
  first_visits: number | null
  first_revenue: number | null
  meta_reported?: Record<string, number>
}
type AdReport = { leads_total: number | null; leads_with_ad: number | null; ads: AdRow[] }

// Meta custom conversions made on Jan 2, 2027 (EKH Hotline lead, booking, paid visit). Meta reports
// them per ad under keys that carry these ids; they fill from the Jan 3 send onwards.
const HOTLINE_CONVERSIONS = { lead: '1584120890211228', booking: '2160662722003589', paid: '2975179642861811' }

const SOURCE_ORDER: ExecSourceKey[] = ['hotline', 'facebook', 'whatsapp', 'website', 'other']

function pct(value: number | null) {
  return value == null ? '—' : `${value.toLocaleString('en-GB')}%`
}

function Metric({ label, value, note, main }: { label: string; value: string; note: string; main?: boolean }) {
  return (
    <div className={`rounded-xl bg-white p-4 ${main ? 'border-2 border-teal-700' : 'border'}`}>
      <p className={`text-sm ${main ? 'font-medium text-teal-900' : 'text-slate-600'}`}>{label}</p>
      <p className="mt-1 text-3xl font-semibold tabular-nums text-slate-900">{value}</p>
      <p className="mt-1 text-xs text-slate-600">{note}</p>
    </div>
  )
}

function Bar({ width, className }: { width: number; className: string }) {
  return <span aria-hidden="true" className={`inline-block h-2.5 rounded-sm ${className}`} style={{ width: `${Math.max(0, width)}px` }} />
}

export function MetaAdsExecutive({ reloadKey }: { reloadKey: number }) {
  const [periodType, setPeriodType] = useState<PeriodType>('week')
  const [report, setReport] = useState<MetaExecReport | null>(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [selected, setSelected] = useState<string | null>(null)
  const [ads, setAds] = useState<AdReport | null>(null)
  const [adsError, setAdsError] = useState('')
  const today = clinicDate()

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 10000)
    // Clear the previous summary when the period type changes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setReport(null)
    setError('')
    Promise.resolve(
      supabase.rpc('get_meta_exec_dashboard', { p_period_type: periodType, p_limit: periodType === 'week' ? 12 : 10 }).abortSignal(controller.signal),
    )
      .then(({ data, error }) => {
        if (!active) return
        if (error) throw error
        if (!isMetaExecReport(data)) throw new Error('The Meta ads summary is unavailable.')
        setReport(data)
      })
      .catch((e: { message?: string; name?: string }) => {
        if (active) setError(e.name === 'AbortError' ? 'The summary took too long to load. Select Retry to try again.' : e.message || 'The summary could not be loaded.')
      })
      .finally(() => window.clearTimeout(timeout))
    return () => {
      active = false
      controller.abort()
      window.clearTimeout(timeout)
    }
  }, [periodType, reloadKey, retry])

  const periods = useMemo(() => (report ? visiblePeriods(report) : []), [report])
  const fx = report?.usd_to_bdt ?? 122
  const summaries = useMemo(() => periods.map((p) => summarize(p, fx)), [periods, fx])
  // Default to the latest finished period, since the current one is still filling.
  const defaultStart = periods.find((p) => !isCurrent(p, today))?.start ?? periods[0]?.start ?? null
  const current = selected && periods.some((p) => p.start === selected) ? selected : defaultStart
  const index = periods.findIndex((p) => p.start === current)
  const period = index >= 0 ? periods[index] : null
  const s = index >= 0 ? summaries[index] : null
  const prior = index >= 0 ? summaries[index + 1] ?? null : null
  const earlier = index >= 0 ? summaries.slice(index + 1).filter((x) => !isMaturing(x, report?.latest_invoice_date ?? null, today)) : []
  const maturing = period ? isMaturing(period, report?.latest_invoice_date ?? null, today) : false

  useEffect(() => {
    if (!period) return
    let active = true
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 10000)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setAds(null)
    setAdsError('')
    Promise.resolve(supabase.rpc('get_meta_ad_results', { p_start: period.start, p_end: period.end }).abortSignal(controller.signal))
      .then(({ data, error }) => {
        if (!active) return
        if (error) throw error
        if (!data || !Array.isArray(data.ads)) throw new Error('Ad results are unavailable.')
        setAds(data as AdReport)
      })
      .catch((e: { message?: string }) => {
        if (active) setAdsError(e.message || 'Ad results could not be loaded.')
      })
      .finally(() => window.clearTimeout(timeout))
    return () => {
      active = false
      controller.abort()
      window.clearTimeout(timeout)
    }
  }, [period])

  const chronological = [...summaries].reverse()
  const maxSpend = Math.max(1, ...summaries.map((x) => x.spendUsd))
  const maxPatients = Math.max(1, ...summaries.map((x) => x.allNewPaying))

  return (
    <section className="space-y-5" aria-label="Meta ads executive view">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight">Meta ads: did the money bring new patients?</h2>
          <p className="mt-1 max-w-3xl text-sm text-slate-600">
            Ad spend next to new paying patients by source. New means no clinic bill before the person&apos;s first call or chat in the period. Existing patients are shown apart and never counted as ad results.
          </p>
        </div>
        <div role="group" aria-label="Period type" className="flex gap-2">
          {(['week', 'month'] as const).map((t) => (
            <button
              key={t}
              type="button"
              aria-pressed={periodType === t}
              onClick={() => { setPeriodType(t); setSelected(null) }}
              className={`h-10 rounded-lg border px-4 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 ${periodType === t ? 'border-teal-700 bg-teal-700 text-white' : 'bg-white text-slate-700 hover:bg-slate-50'}`}
            >
              {t === 'week' ? 'Weekly' : 'Monthly'}
            </button>
          ))}
        </div>
      </div>

      {error ? (
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-800">
          <p>{error}</p>
          <Button onClick={() => setRetry((v) => v + 1)} className="mt-3">Retry</Button>
        </div>
      ) : !report ? (
        <div role="status" className="rounded-xl border bg-white p-8 text-slate-600">Loading the Meta ads summary…</div>
      ) : !period || !s ? (
        <div className="rounded-xl border bg-white p-8 text-slate-600">No periods have been summarised yet. The summary is rebuilt each day at 6:40 AM.</div>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <label className="flex items-center gap-2 font-medium">
              Showing
              <select
                aria-label="Period"
                value={period.start}
                onChange={(e) => setSelected(e.target.value)}
                className="h-10 rounded-lg border bg-white px-3"
              >
                {periods.map((p) => (
                  <option key={p.start} value={p.start}>
                    {periodLabel(p, periodType)}{isCurrent(p, today) ? ' (in progress)' : ''}
                  </option>
                ))}
              </select>
            </label>
            <span className="text-slate-600">{displayDate(period.start)} – {displayDate(period.end)}</span>
            {maturing && (
              <span className="rounded-full bg-amber-50 px-3 py-1 text-xs text-amber-900">Still maturing: people from these dates can still book, visit or have bills loaded</span>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
            <Metric label="Ad spend" value={formatUsd(s.spendUsd)} note={`${formatMoney(s.spendBdt)} · ${prior ? `before ${formatUsd(prior.spendUsd)}` : 'no earlier period'}`} />
            <Metric main label="New paying patients from the ad funnel" value={formatNumber(s.adFunnelNewPaying)} note={`chats ${formatNumber(s.adNewPaying)} · hotline ${formatNumber(s.hotlineNewPaying)}${earlier.length ? ` · median ${median(earlier.map((x) => x.adFunnelNewPaying))} in finished earlier periods` : ''}`} />
            <Metric main label="Cost per new paying patient" value={formatUsd(s.costPerAdFunnelPatient)} note={`${formatUsd(s.costPerAdPatient)} counting chats only${earlier.length ? ` · median ${formatUsd(median(earlier.map((x) => x.costPerAdFunnelPatient ?? NaN)))} in finished earlier periods` : ''}`} />
            <Metric main label="New-patient revenue per ad taka" value={s.adFunnelFirstRevenuePerTaka == null ? '—' : s.adFunnelFirstRevenuePerTaka.toFixed(2)} note={`${formatMoney(s.adFunnelFirstRevenue)} on first visits · ${s.adFunnelAllRevenuePerTaka == null ? '—' : s.adFunnelAllRevenuePerTaka.toFixed(2)} with later visits`} />
            <Metric label="New paying patients, all sources" value={formatNumber(s.allNewPaying)} note={`hotline ${formatNumber(s.hotlineNewPaying)} · ${formatUsd(s.spendPerNewPatient)} of ad spend each`} />
            <Metric label="Existing patients who paid" value={formatNumber(s.returningPaying)} note={`hotline ${formatNumber(s.hotlineReturningPaying)} · not counted as ad results`} />
          </div>

          <div className="rounded-xl border bg-white p-4 sm:p-5">
            <h3 className="text-base font-semibold">Spend against new paying patients, by source</h3>
            <div className="mt-2 flex flex-wrap gap-4 text-xs text-slate-600">
              <span className="flex items-center gap-1.5"><Bar width={10} className="bg-teal-700" /> Ad chats</span>
              <span className="flex items-center gap-1.5"><Bar width={10} className="bg-amber-700" /> Hotline</span>
              <span className="flex items-center gap-1.5"><Bar width={10} className="bg-slate-400" /> Other</span>
            </div>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[56rem] text-sm">
                <caption className="sr-only">Ad spend and new paying patients by period and source</caption>
                <thead className="bg-slate-50 text-xs text-slate-600">
                  <tr>
                    {['Period', 'Ad spend', 'New paying patients', 'Ad chats', 'Hotline', 'Ad cost each', 'Chats only', 'Ad chat first visits', 'Hotline first visits', 'Existing patients'].map((h, i) => (
                      <th key={h} scope="col" className={`whitespace-nowrap p-3 ${i ? 'text-right' : 'text-left'}`}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {chronological.map((x) => {
                    const row = periods.find((p) => p.start === x.start)!
                    const hot = row.sources.find((r) => r.key === 'hotline')
                    return (
                      <tr key={x.start} className={`border-t ${x.start === period.start ? 'bg-teal-50' : ''}`}>
                        <th scope="row" className="p-3 text-left font-medium">
                          <button type="button" className="text-teal-800 hover:underline" onClick={() => setSelected(x.start)}>
                            {periodLabel(x, periodType)}
                          </button>
                          {isMaturing(x, report.latest_invoice_date, today) && <span className="block text-xs font-normal text-amber-800">{isCurrent(x, today) ? 'in progress' : 'maturing'}</span>}
                        </th>
                        <td className="p-3 text-right tabular-nums">
                          <span className="inline-flex items-center gap-2"><Bar width={(80 * x.spendUsd) / maxSpend} className="bg-slate-800" />{formatUsd(x.spendUsd)}</span>
                        </td>
                        <td className="p-3 text-right tabular-nums">
                          <span className="inline-flex items-center gap-1">
                            <Bar width={(90 * x.adNewPaying) / maxPatients} className="bg-teal-700" />
                            <Bar width={(90 * x.hotlineNewPaying) / maxPatients} className="bg-amber-700" />
                            <Bar width={(90 * x.otherNewPaying) / maxPatients} className="bg-slate-400" />
                            <span className="ml-1">{formatNumber(x.allNewPaying)}</span>
                          </span>
                        </td>
                        <td className="p-3 text-right tabular-nums">{formatNumber(x.adNewPaying)}</td>
                        <td className="p-3 text-right tabular-nums">{formatNumber(x.hotlineNewPaying)}</td>
                        <td className="p-3 text-right tabular-nums">{formatUsd(x.costPerAdFunnelPatient)}</td>
                        <td className="p-3 text-right tabular-nums text-slate-600">{formatUsd(x.costPerAdPatient)}</td>
                        <td className="p-3 text-right tabular-nums">{formatMoney(x.adFirstRevenue)}</td>
                        <td className="p-3 text-right tabular-nums">{formatMoney(hot?.new_first_revenue ?? 0)}</td>
                        <td className="p-3 text-right tabular-nums text-slate-600">{formatNumber(x.returningPaying)}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <p className="mt-2 text-xs text-slate-600">First visits are what new patients paid on their first bill day. Ad cost each is ad spend divided by new paying patients from Messenger, WhatsApp and the hotline, since people often call straight from an ad. Chats only leaves the hotline out. Some hotline callers come from referrals, signage or search, so the true cost sits between the two.</p>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <div className="rounded-xl border bg-white p-4 sm:p-5">
              <h3 className="text-base font-semibold">Where ad chats drop out</h3>
              <ol className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3" aria-label="Ad chat steps">
                {[
                  { label: 'Facebook chats started', value: s.chatsStarted, note: s.chatsStarted ? `${formatUsd(s.spendUsd / s.chatsStarted)} each` : '' },
                  { label: 'Shared a phone', value: s.chatsSharedPhone, note: `${pct(share(s.chatsSharedPhone ?? 0, s.chatsStarted ?? 0))} of chats`, warn: true },
                  { label: 'New people from ad chats', value: s.adNewPeople, note: 'Facebook and WhatsApp' },
                  { label: 'Booked', value: s.adNewBooked, note: `${pct(share(s.adNewBooked, s.adNewPeople))} of people` },
                  { label: 'New and paid', value: s.adNewPaying, note: `${pct(share(s.adNewPaying, s.adNewBooked))} of bookings`, warn: true },
                ].map((step) => (
                  <li key={step.label} className={`rounded-lg p-3 ${step.warn ? 'bg-amber-50' : 'bg-slate-50'}`}>
                    <p className="text-xs text-slate-700">{step.label}</p>
                    <p className="text-xl font-semibold tabular-nums">{formatNumber(step.value)}</p>
                    <p className="text-xs text-slate-600">{step.note}</p>
                  </li>
                ))}
              </ol>
              <p className="mt-2 text-xs text-slate-600">Chats and people are separate groups counted by their own rules; the two rows are not divided by each other.</p>
            </div>

            <div className="rounded-xl border bg-white p-4 sm:p-5">
              <h3 className="text-base font-semibold">The hotline: new or returning?</h3>
              <div className="mt-3 grid grid-cols-2 gap-2">
                <div className="rounded-lg bg-amber-50 p-3">
                  <p className="text-xs text-amber-900">New patients who paid</p>
                  <p className="text-xl font-semibold tabular-nums">{formatNumber(s.hotlineNewPaying)}</p>
                </div>
                <div className="rounded-lg bg-slate-50 p-3">
                  <p className="text-xs text-slate-700">Existing patients who paid</p>
                  <p className="text-xl font-semibold tabular-nums">{formatNumber(s.hotlineReturningPaying)}</p>
                </div>
              </div>
              <p className="mt-3 text-sm leading-relaxed text-slate-700">
                Most hotline callers who pay already had a bill at the clinic. Few hotline leads carry an ad number, so Meta&apos;s own matching of hotline leads, bookings and paid visits to ads (shown per ad below, from Jan 3) is the main way to see which ads drive calls.
              </p>
            </div>
          </div>

          <div className="rounded-xl border bg-white p-4 sm:p-5">
            <h3 className="text-base font-semibold">Lead quality by source</h3>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full min-w-[48rem] text-sm">
                <caption className="sr-only">New and existing patients by source for the selected period</caption>
                <thead className="bg-slate-50 text-xs text-slate-600">
                  <tr>
                    {['Source', 'New people', 'Booked', 'New and paid', 'First visits', 'All visits so far', 'Existing patients who paid', 'Leads with an ad number'].map((h, i) => (
                      <th key={h} scope="col" className={`whitespace-nowrap p-3 ${i ? 'text-right' : 'text-left'}`}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {SOURCE_ORDER.map((key) => period.sources.find((r) => r.key === key)).filter(Boolean).map((r) => (
                    <tr key={r!.key} className="border-t">
                      <th scope="row" className="p-3 text-left font-medium">{EXEC_SOURCE_LABELS[r!.key]}</th>
                      <td className="p-3 text-right tabular-nums">{formatNumber(r!.new_people)}</td>
                      <td className="p-3 text-right tabular-nums">{formatNumber(r!.new_booked)} <span className="text-xs text-slate-500">({pct(share(r!.new_booked, r!.new_people))})</span></td>
                      <td className="p-3 text-right tabular-nums">{formatNumber(r!.new_paying)} <span className="text-xs text-slate-500">({pct(share(r!.new_paying, r!.new_people))})</span></td>
                      <td className="p-3 text-right tabular-nums">{formatMoney(r!.new_first_revenue)}</td>
                      <td className="p-3 text-right tabular-nums">{formatMoney(r!.new_all_revenue)}</td>
                      <td className="p-3 text-right tabular-nums text-slate-600">{formatNumber(r!.returning_paying)}</td>
                      <td className="p-3 text-right tabular-nums">{pct(share(r!.leads_with_ad, r!.leads))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="rounded-xl border bg-white p-4 sm:p-5">
            <h3 className="text-base font-semibold">Ads by spend</h3>
            {adsError ? (
              <p role="alert" className="mt-2 text-sm text-rose-800">{adsError}</p>
            ) : !ads ? (
              <p role="status" className="mt-2 text-sm text-slate-600">Loading ad results…</p>
            ) : (
              <>
                <p className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
                  {formatNumber(ads.leads_with_ad)} of {formatNumber(ads.leads_total)} leads in this period ({pct(share(ads.leads_with_ad ?? 0, ads.leads_total ?? 0))}) carry an ad number, so the CRM columns show only the leads we can trace. Meta&apos;s columns are Meta&apos;s own matching.
                </p>
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full min-w-[56rem] text-sm">
                    <caption className="sr-only">Ads by spend with traced CRM results and Meta-credited hotline results</caption>
                    <thead className="bg-slate-50 text-xs text-slate-600">
                      <tr>
                        {['Ad', 'Spend', 'Chats', 'Traced leads', 'Booked', 'Paid first visits', 'Meta: hotline leads', 'Meta: hotline bookings', 'Meta: hotline paid'].map((h, i) => (
                          <th key={h} scope="col" className={`whitespace-nowrap p-3 ${i ? 'text-right' : 'text-left'}`}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {ads.ads.slice(0, 12).map((a) => {
                        const rep = a.meta_reported ?? {}
                        const pick = (...keys: string[]) => {
                          const k = Object.keys(rep).find((key) => keys.some((want) => key.toLowerCase().includes(want)))
                          return k ? Number(rep[k]) : null
                        }
                        return (
                          <tr key={a.ad_id} className="border-t">
                            <th scope="row" className="max-w-[18rem] p-3 text-left font-medium">
                              <span className="block truncate">{a.ad_name ?? a.ad_id}</span>
                              <span className="block truncate text-xs font-normal text-slate-500">{a.campaign_name ?? ''}</span>
                            </th>
                            <td className="p-3 text-right tabular-nums">{formatUsd(a.spend)}</td>
                            <td className="p-3 text-right tabular-nums">{formatNumber(a.meta_chats)}</td>
                            <td className="p-3 text-right tabular-nums">{formatNumber(a.leads)}</td>
                            <td className="p-3 text-right tabular-nums">{formatNumber(a.booked)}</td>
                            <td className="p-3 text-right tabular-nums">{formatNumber(a.first_visits)}</td>
                            <td className="p-3 text-right tabular-nums">{formatNumber(pick(HOTLINE_CONVERSIONS.lead, 'hotline lead'))}</td>
                            <td className="p-3 text-right tabular-nums">{formatNumber(pick(HOTLINE_CONVERSIONS.booking, 'hotline booking'))}</td>
                            <td className="p-3 text-right tabular-nums">{formatNumber(pick(HOTLINE_CONVERSIONS.paid, 'hotline paid'))}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
                {!ads.ads.length && <p className="p-3 text-sm text-slate-600">No ad spend in this period.</p>}
              </>
            )}
          </div>

          <div role="status" className="rounded-xl border bg-white p-4 text-xs leading-relaxed text-slate-600">
            Summary rebuilt {report.refreshed_at ? new Date(report.refreshed_at).toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' }) : '—'} BDT, daily at 6:40 AM.
            {' '}Bills loaded through {report.latest_invoice_date ? displayDate(report.latest_invoice_date) : '—'}; Meta spend through {report.latest_spend_date ? displayDate(report.latest_spend_date) : '—'}.
            {' '}Spend is the Ekagra Health ad account in US dollars, shown in taka at {fx} per dollar. Revenue is the MIS net bill on final, matched invoices found by patient record or phone.
          </div>
        </>
      )}
    </section>
  )
}
