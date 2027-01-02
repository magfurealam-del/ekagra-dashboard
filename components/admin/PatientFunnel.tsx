'use client'
import { useEffect, useMemo, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { Button } from '@/components/ui/button'
import { SourceFunnels } from '@/components/admin/SourceFunnels'
import { displayDate, formatMoney, formatNumber } from '@/lib/dashboard-presentation'
import {
  FUNNEL_SOURCES,
  barWidth,
  chatSteps,
  hasNewReturningSplit,
  isPatientFunnelReport,
  newPeopleSteps,
  peopleSteps,
  perPerson,
  sourceLabel,
  type FunnelSource,
  type FunnelStep,
  type PatientFunnelReport,
} from '@/lib/patient-funnel'

function pct(value: number | null) {
  return value == null ? '—' : `${value.toLocaleString('en-GB')}%`
}

function StepBars({ steps, tone, caption }: { steps: FunnelStep[]; tone: 'sky' | 'teal'; caption: string }) {
  const top = steps[0]?.count ?? 0
  const bar = tone === 'sky' ? 'bg-sky-600' : 'bg-teal-700'
  return (
    <ol className="space-y-3" aria-label={caption}>
      {steps.map((step, index) => (
        <li key={step.key} className="grid gap-2 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] sm:items-center">
          <div>
            <p className="text-sm font-medium text-slate-900">{step.label}</p>
            <p className="text-xs leading-snug text-slate-500">{step.detail}</p>
          </div>
          <div>
            <div className="flex h-10 items-center justify-center rounded-lg bg-slate-100">
              <div
                className={`flex h-10 items-center justify-center rounded-lg ${bar} transition-[width] motion-reduce:transition-none`}
                style={{ width: `${barWidth(step.count, top)}%` }}
                aria-hidden="true"
              />
            </div>
            <p className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm tabular-nums">
              <span className="text-lg font-semibold text-slate-900">{formatNumber(step.count)}</span>
              {index > 0 && <span className="text-slate-600">{pct(step.ofPrevious)} of the step above</span>}
              {index > 1 && <span className="text-slate-500">{pct(step.ofTop)} of the first step</span>}
              {step.revenue != null && (
                <span className="font-medium text-teal-800">
                  {formatMoney(step.revenue)} billed
                  {step.count > 0 && <span className="font-normal text-slate-500"> · {formatMoney(perPerson(step.revenue, step.count))} a person</span>}
                </span>
              )}
            </p>
          </div>
        </li>
      ))}
    </ol>
  )
}

export function PatientFunnel({ start, end, reloadKey }: { start: string; end: string; reloadKey: number }) {
  const [view, setView] = useState<'one' | 'compare' | 'website'>('one')
  const [source, setSource] = useState<FunnelSource>('all')
  const [report, setReport] = useState<PatientFunnelReport | null>(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    if (view !== 'one') return
    let active = true
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 15000)
    // Clear the previous report when the range or source changes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setReport(null)
    setError('')
    Promise.resolve(
      supabase
        .rpc('get_patient_funnel_v2', { p_start_date: start, p_end_date: end, p_source: source })
        .abortSignal(controller.signal),
    )
      .then(({ data, error }) => {
        if (!active) return
        if (error) throw error
        if (!isPatientFunnelReport(data)) throw new Error('The patient funnel is unavailable.')
        setReport(data)
      })
      .catch((e: { message?: string; name?: string }) => {
        if (!active) return
        setError(e.name === 'AbortError' ? 'The funnel took too long to load. Select Retry to try again.' : e.message || 'The funnel could not be loaded.')
      })
      .finally(() => window.clearTimeout(timeout))
    return () => {
      active = false
      controller.abort()
      window.clearTimeout(timeout)
    }
  }, [start, end, source, reloadKey, retry, view])

  const chats = useMemo(() => (report ? chatSteps(report) : null), [report])
  const split = !!report && hasNewReturningSplit(report)
  const people = useMemo(() => (report ? newPeopleSteps(report) ?? peopleSteps(report) : []), [report])
  const p = report?.people
  const existing = report?.returning_people

  return (
    <section className="space-y-5" aria-label="Patient funnel">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="text-2xl font-semibold tracking-tight">Patient funnel</h2>
          <p className="mt-1 max-w-2xl text-sm text-slate-600">
            From leads to bookings, the first billed visit and repeat visits, for people whose first lead was in {displayDate(start)} – {displayDate(end)}. Look at one source, all sources side by side, or the website steps.
          </p>
        </div>
      </div>
      <div role="group" aria-label="Funnel view" className="flex flex-wrap gap-2">
        {([['one', 'One source'], ['compare', 'All sources side by side'], ['website', 'Website']] as const).map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={view === key}
            onClick={() => setView(key)}
            className={`h-10 rounded-lg border px-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 ${view === key ? 'border-slate-900 bg-slate-900 text-white' : 'bg-white text-slate-700 hover:bg-slate-50'}`}
          >
            {label}
          </button>
        ))}
      </div>
      {view !== 'one' ? (
        <SourceFunnels start={start} end={end} reloadKey={reloadKey} view={view} />
      ) : (
      <>
      <div className="flex flex-wrap items-end justify-between gap-4 sm:hidden">
        <label className="text-sm font-medium sm:hidden">
          Source
          <select
            aria-label="Funnel source"
            value={source}
            onChange={(e) => setSource(e.target.value as FunnelSource)}
            className="mt-1 block h-11 w-full rounded-lg border bg-white px-3"
          >
            {FUNNEL_SOURCES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
          </select>
        </label>
      </div>
      <div role="group" aria-label="Funnel source" className="hidden flex-wrap gap-2 sm:flex">
        {FUNNEL_SOURCES.map((s) => (
          <button
            key={s.key}
            type="button"
            aria-pressed={source === s.key}
            onClick={() => setSource(s.key)}
            className={`h-10 rounded-lg border px-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 ${source === s.key ? 'border-teal-700 bg-teal-700 text-white' : 'bg-white text-slate-700 hover:bg-slate-50'}`}
          >
            {s.label}
          </button>
        ))}
      </div>

      {error ? (
        <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-800">
          <p>{error}</p>
          <Button onClick={() => setRetry((v) => v + 1)} className="mt-3">Retry funnel</Button>
        </div>
      ) : !report || !p ? (
        <div role="status" className="rounded-xl border bg-white p-8 text-slate-600">Loading the funnel…</div>
      ) : (
        <>
          {chats && (
            <div className="rounded-xl border bg-white p-4 sm:p-5">
              <h3 className="text-base font-semibold">Messenger chats</h3>
              <p className="mb-4 mt-1 text-xs text-slate-600">
                Chats first seen in this period, one per Facebook person. Chat history starts {displayDate(report.chats!.history_starts)}. Shares compare chats with chats only.
              </p>
              <StepBars steps={chats} tone="sky" caption="Messenger chat steps" />
            </div>
          )}

          <div className="rounded-xl border bg-white p-4 sm:p-5">
            <h3 className="text-base font-semibold">{split ? 'New patients' : 'People with a new lead'} · {sourceLabel(source)}</h3>
            <p className="mb-4 mt-1 text-xs text-slate-600">
              {split
                ? 'A separate group from the chats above: everyone whose first lead in this period came from this source and who had no MIS bill before that lead, followed to today.'
                : 'A separate group from the chats above: everyone whose first lead in this period came from this source, followed to today.'}
              {source !== 'hotline' && source !== 'website' && source !== 'other' && p.traced_to_chat > 0 && <> {formatNumber(p.traced_to_chat)} of them were traced to a Messenger chat.</>}
            </p>
            <StepBars steps={people} tone="teal" caption="Lead, booking and billed visit steps" />
          </div>

          {split && existing && (
            <div className="rounded-xl border bg-white p-4 sm:p-5">
              <h3 className="text-base font-semibold">Existing patients who got in touch again · {sourceLabel(source)}</h3>
              <p className="mt-1 text-xs text-slate-600">
                People who already had an MIS bill before their first lead in this period. They are kept out of the new patient steps above, so a returning caller is never counted as a first visit.
              </p>
              <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
                {[
                  ['Got in touch', formatNumber(existing.count)],
                  ['Booked', formatNumber(existing.booked)],
                  ['Billed since', formatNumber(existing.billed)],
                  ['Billed since the lead', formatMoney(existing.revenue)],
                ].map(([label, value]) => (
                  <div key={label} className="rounded-lg bg-slate-50 p-3">
                    <dt className="text-xs text-slate-600">{label}</dt>
                    <dd className="mt-1 text-lg font-semibold tabular-nums text-slate-900">{value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}

          <div role="status" className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
            <p className="font-semibold">
              MIS invoices are loaded through {report.latest_invoice_date ? displayDate(report.latest_invoice_date) : 'no date yet'}.
            </p>
            <ul className="mt-2 list-disc space-y-1 pl-5 text-xs leading-relaxed">
              <li>{formatNumber(p.maturing)} of {formatNumber(p.count)} people ({pct(p.count ? Math.round((1000 * p.maturing) / p.count) / 10 : null)}) had their first lead after {displayDate(report.maturing_after)}, so many have not had time to book, visit or come back yet.</li>
              <li>A billed visit is an MIS invoice on the person&apos;s patient record or phone number ({formatNumber(p.billed_by_phone_only)} matched by phone number only, since MIS often files a caller under a different record). It shows billing, not checked attendance.</li>
              <li>{formatNumber(p.verified_visits)} people have a visit verified against their CRM appointment. That check misses visits until the Mysoft and MIS appointment matching goes live.</li>
              {p.unlinked > 0 && <li>{formatNumber(p.unlinked)} people have no patient record, so only their phone number can find a visit.</li>}
            </ul>
          </div>

          <div className="rounded-xl border bg-white p-4 sm:p-5">
            <h3 className="text-base font-semibold">By source</h3>
            <p className="mt-1 text-xs text-slate-600">Same period and rules for every source. A person counts under the source of their first lead in the period.{split && ' New means no MIS bill before that lead; existing revenue is everything billed from the lead date on.'}</p>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-sm">
                <caption className="sr-only">Patient funnel by source</caption>
                <thead className="bg-slate-50 text-xs text-slate-600">
                  <tr>
                    {(split
                      ? ['Source', 'New people', 'Booked', 'First billed visit', 'First-visit revenue', 'Existing patients', 'Existing billed', 'Existing revenue']
                      : ['Source', 'People', 'Booked', 'First billed visit', 'First-visit revenue', 'Came back', 'Repeat revenue']
                    ).map((h, i) => (
                      <th key={h} scope="col" className={`whitespace-nowrap p-3 ${i ? 'text-right' : 'text-left'}`}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {report.sources.map((row) => split ? (
                    <tr key={row.key} className={`border-t ${row.key === source ? 'bg-teal-50' : ''}`}>
                      <th scope="row" className="p-3 text-left font-medium">
                        <button type="button" className="text-teal-800 hover:underline" onClick={() => setSource(row.key)}>{sourceLabel(row.key)}</button>
                      </th>
                      <td className="p-3 text-right tabular-nums">{formatNumber(row.new_people ?? 0)}</td>
                      <td className="p-3 text-right tabular-nums">{formatNumber(row.new_booked ?? 0)} <span className="text-xs text-slate-500">({pct(row.new_people ? Math.round((1000 * (row.new_booked ?? 0)) / row.new_people) / 10 : null)})</span></td>
                      <td className="p-3 text-right tabular-nums">{formatNumber(row.new_billed ?? 0)} <span className="text-xs text-slate-500">({pct(row.new_people ? Math.round((1000 * (row.new_billed ?? 0)) / row.new_people) / 10 : null)})</span></td>
                      <td className="p-3 text-right tabular-nums">{formatMoney(row.new_first_revenue ?? 0)}</td>
                      <td className="p-3 text-right tabular-nums">{formatNumber(row.returning_people ?? 0)}</td>
                      <td className="p-3 text-right tabular-nums">{formatNumber(row.returning_billed ?? 0)}</td>
                      <td className="p-3 text-right tabular-nums">{formatMoney(row.returning_revenue ?? 0)}</td>
                    </tr>
                  ) : (
                    <tr key={row.key} className={`border-t ${row.key === source ? 'bg-teal-50' : ''}`}>
                      <th scope="row" className="p-3 text-left font-medium">
                        <button type="button" className="text-teal-800 hover:underline" onClick={() => setSource(row.key)}>{sourceLabel(row.key)}</button>
                      </th>
                      <td className="p-3 text-right tabular-nums">{formatNumber(row.people)}</td>
                      <td className="p-3 text-right tabular-nums">{formatNumber(row.booked)} <span className="text-xs text-slate-500">({pct(row.people ? Math.round((1000 * row.booked) / row.people) / 10 : null)})</span></td>
                      <td className="p-3 text-right tabular-nums">{formatNumber(row.billed)} <span className="text-xs text-slate-500">({pct(row.people ? Math.round((1000 * row.billed) / row.people) / 10 : null)})</span></td>
                      <td className="p-3 text-right tabular-nums">{formatMoney(row.first_revenue)}</td>
                      <td className="p-3 text-right tabular-nums">{formatNumber(row.returned)}</td>
                      <td className="p-3 text-right tabular-nums">{formatMoney(row.repeat_revenue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!report.sources.length && <p className="p-5 text-sm text-slate-600">No leads in this period.</p>}
          </div>
          <p className="text-xs text-slate-500">Live read {new Date(report.read_at).toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' })} BDT. Revenue is the MIS net bill after discounts on final, matched invoices.</p>
        </>
      )}
      </>
      )}
    </section>
  )
}
