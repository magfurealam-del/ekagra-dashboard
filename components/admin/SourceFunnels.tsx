'use client'
import { useEffect, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { Button } from '@/components/ui/button'
import { displayDate, formatMoney, formatNumber } from '@/lib/dashboard-presentation'
import { formatUsd } from '@/lib/meta-exec'
import {
  SOURCE_NAMES,
  adFunnel,
  isSourceFunnelsReport,
  orderedSources,
  rate,
  websiteSteps,
  type SourceFunnelRow,
  type SourceFunnelsReport,
} from '@/lib/source-funnels'

function pct(value: number | null) {
  return value == null ? '—' : `${value.toLocaleString('en-GB')}%`
}

function Bar({ value, max }: { value: number; max: number }) {
  const width = max > 0 && value > 0 ? Math.max(4, Math.round((100 * value) / max)) : 0
  return (
    <div className="mt-1 h-2 rounded bg-slate-100" aria-hidden="true">
      <div className="h-2 rounded bg-teal-700" style={{ width: `${width}%` }} />
    </div>
  )
}

const ROWS: { key: string; label: string; cell: (s: SourceFunnelRow) => React.ReactNode; bar?: (s: SourceFunnelRow) => number }[] = [
  { key: 'new', label: 'New people with a lead', cell: (s) => formatNumber(s.new_people), bar: (s) => s.new_people },
  { key: 'booked', label: 'Booked', cell: (s) => <>{formatNumber(s.new_booked)} <span className="text-xs text-slate-500">({pct(rate(s.new_booked, s.new_people))})</span></> },
  { key: 'paid', label: 'First paid visit', cell: (s) => <>{formatNumber(s.new_paying)} <span className="text-xs text-slate-500">({pct(rate(s.new_paying, s.new_people))})</span></>, bar: (s) => s.new_paying },
  { key: 'first', label: 'First-visit revenue', cell: (s) => formatMoney(s.new_first_revenue) },
  { key: 'all', label: 'New patient revenue to date', cell: (s) => formatMoney(s.new_all_revenue) },
  { key: 'per', label: 'Revenue per new paying patient', cell: (s) => (s.new_paying ? formatMoney(s.new_all_revenue / s.new_paying) : '—') },
  { key: 'existing', label: 'Existing patients who paid', cell: (s) => formatNumber(s.returning_paying) },
  { key: 'existing_rev', label: 'Existing patient revenue', cell: (s) => formatMoney(s.returning_revenue) },
]

function Compare({ report }: { report: SourceFunnelsReport }) {
  const sources = orderedSources(report)
  const ads = adFunnel(report)
  return (
    <div className="space-y-4">
      <div className="rounded-xl border bg-white p-4 sm:p-5">
        <h3 className="text-base font-semibold">All sources side by side</h3>
        <p className="mt-1 text-xs text-slate-600">
          New patients only: people whose first lead in this period came from the source and who had no MIS bill before it. Existing patients are shown at the bottom, apart.
        </p>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[40rem] text-sm">
            <caption className="sr-only">Funnel steps by source</caption>
            <thead className="bg-slate-50 text-xs text-slate-600">
              <tr>
                <th scope="col" className="p-3 text-left">Step</th>
                {sources.map((s) => <th key={s.key} scope="col" className="whitespace-nowrap p-3 text-right">{SOURCE_NAMES[s.key]}</th>)}
              </tr>
            </thead>
            <tbody>
              {ROWS.map((r) => {
                const max = r.bar ? Math.max(...sources.map(r.bar)) : 0
                return (
                  <tr key={r.key} className={`border-t ${r.key === 'existing' ? 'border-t-2 border-slate-300' : ''}`}>
                    <th scope="row" className="p-3 text-left font-medium text-slate-800">{r.label}</th>
                    {sources.map((s) => (
                      <td key={s.key} className="p-3 text-right tabular-nums">
                        {r.cell(s)}
                        {r.bar && <Bar value={r.bar(s)} max={max} />}
                      </td>
                    ))}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>

      <div className="rounded-xl border bg-white p-4 sm:p-5">
        <h3 className="text-base font-semibold">Meta ad spend against the ad funnel</h3>
        <p className="mt-1 text-xs text-slate-600">
          Meta ads bring people in through Messenger, WhatsApp and the hotline, since many call straight from an ad, so spend is compared with all three together. Some hotline callers come from referrals, signage or search, so the true cost sits between this and the chats-only figure.
        </p>
        <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[
            ['Ad spend', formatUsd(ads.spendUsd)],
            ['New paying patients', `${formatNumber(ads.newPaying)}`],
            ['Cost per new paying patient', formatUsd(ads.costPerNewPayingUsd)],
            ['Revenue per Tk 1 spent', ads.revenuePerTaka == null ? '—' : `Tk ${ads.revenuePerTaka.toFixed(1)}`],
          ].map(([label, value]) => (
            <div key={label} className="rounded-lg bg-slate-50 p-3">
              <dt className="text-xs text-slate-600">{label}</dt>
              <dd className="mt-1 text-lg font-semibold tabular-nums text-slate-900">{value}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-2 text-xs text-slate-500">
          Chats {formatNumber(ads.chatPaying)} and hotline {formatNumber(ads.hotlinePaying)} new paying patients; {formatUsd(ads.chatsOnlyCostUsd)} each counting chats only. Spend from the Ekagra Health ad account through {report.latest_spend_date ? displayDate(report.latest_spend_date) : 'no date yet'}, at Tk {report.usd_to_bdt} a dollar.
        </p>
      </div>
    </div>
  )
}

function Website({ report }: { report: SourceFunnelsReport }) {
  const steps = websiteSteps(report)
  const w = report.website
  const top = steps.find((s) => s.key === 'forms')!.count ?? 0
  return (
    <div className="space-y-4">
      <div className="rounded-xl border bg-white p-4 sm:p-5">
        <h3 className="text-base font-semibold">Website funnel</h3>
        <p className="mb-4 mt-1 text-xs text-slate-600">From a visit to ekagrahospital.com to the booking form, a booking and the first paid visit.</p>
        <ol className="space-y-3" aria-label="Website funnel steps">
          {steps.map((step, i) => (
            <li key={step.key} className="grid gap-2 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] sm:items-center">
              <div>
                <p className="text-sm font-medium text-slate-900">{step.label}</p>
                <p className="text-xs leading-snug text-slate-500">{step.detail}</p>
              </div>
              {step.count == null ? (
                <p className="rounded-lg border border-dashed border-slate-300 bg-slate-50 p-3 text-sm text-slate-600">{step.note}</p>
              ) : (
                <div>
                  <div className="h-10 rounded-lg bg-slate-100">
                    <div
                      className="h-10 rounded-lg bg-teal-700"
                      style={{ width: `${top > 0 && step.count > 0 ? Math.max(4, Math.round((100 * step.count) / top)) : 0}%` }}
                      aria-hidden="true"
                    />
                  </div>
                  <p className="mt-1 flex flex-wrap items-baseline gap-x-3 text-sm tabular-nums">
                    <span className="text-lg font-semibold text-slate-900">{formatNumber(step.count)}</span>
                    {i > 1 && <span className="text-slate-600">{pct(rate(step.count, steps[i - 1].count ?? 0))} of the step above</span>}
                  </p>
                </div>
              )}
            </li>
          ))}
        </ol>
      </div>
      <div role="status" className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs leading-relaxed text-amber-950">
        <p>
          {formatNumber(w.with_visitor_id)} of {formatNumber(w.form_leads)} form leads carry a Zernio visitor id and {formatNumber(w.with_ad_click)} carry a Meta ad click.
          Both fill in once the website team adds the Zernio tag and the three form fields.
        </p>
      </div>
    </div>
  )
}

export function SourceFunnels({ start, end, reloadKey, view }: { start: string; end: string; reloadKey: number; view: 'compare' | 'website' }) {
  const [report, setReport] = useState<SourceFunnelsReport | null>(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 15000)
    // Clear the previous report when the range changes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setReport(null)
    setError('')
    Promise.resolve(
      supabase.rpc('get_source_funnels', { p_start_date: start, p_end_date: end }).abortSignal(controller.signal),
    )
      .then(({ data, error }) => {
        if (!active) return
        if (error) throw error
        if (!isSourceFunnelsReport(data)) throw new Error('The source funnels are unavailable.')
        setReport(data)
      })
      .catch((e: { message?: string; name?: string }) => {
        if (!active) return
        setError(e.name === 'AbortError' ? 'The funnels took too long to load. Select Retry to try again.' : e.message || 'The funnels could not be loaded.')
      })
      .finally(() => window.clearTimeout(timeout))
    return () => {
      active = false
      controller.abort()
      window.clearTimeout(timeout)
    }
  }, [start, end, reloadKey, retry])

  if (error) {
    return (
      <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-800">
        <p>{error}</p>
        <Button onClick={() => setRetry((v) => v + 1)} className="mt-3">Retry funnels</Button>
      </div>
    )
  }
  if (!report) return <div role="status" className="rounded-xl border bg-white p-8 text-slate-600">Loading the funnels…</div>
  return (
    <>
      {view === 'compare' ? <Compare report={report} /> : <Website report={report} />}
      <p className="mt-3 text-xs text-slate-500">
        MIS invoices are loaded through {report.latest_invoice_date ? displayDate(report.latest_invoice_date) : 'no date yet'}. Read {new Date(report.read_at).toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' })} BDT.
      </p>
    </>
  )
}
