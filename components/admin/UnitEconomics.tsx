'use client'
import { useEffect, useMemo, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { Button } from '@/components/ui/button'
import { ChatFunnel } from '@/components/admin/ChatFunnel'
import { isChatFunnel } from '@/lib/call-center'
import { clinicDate, displayDate, formatMoney, formatNumber } from '@/lib/dashboard-presentation'
import {
  CHANNEL_LABELS,
  biggestDrop,
  cohortGrid,
  defaultRange,
  dimensionLabel,
  funnelGroups,
  isUnitEconomicsReport,
  monthEconomics,
  monthLabel,
  months,
  perPerson,
  share,
  totalGroup,
  type Channel,
  type ChannelFilter,
  type Dimension,
  type FunnelGroup,
  type UnitEconomicsReport,
} from '@/lib/unit-economics'

function pct(value: number | null) {
  return value == null ? '—' : `${value.toLocaleString('en-GB')}%`
}

function Tile({ label, value, note, main }: { label: string; value: string; note: string; main?: boolean }) {
  return (
    <div className={`rounded-xl bg-white p-4 ${main ? 'border-2 border-teal-700' : 'border'}`}>
      <p className={`text-sm ${main ? 'font-medium text-teal-900' : 'text-slate-600'}`}>{label}</p>
      <p className="mt-1 text-3xl font-semibold tabular-nums text-slate-900">{value}</p>
      <p className="mt-1 text-xs text-slate-600">{note}</p>
    </div>
  )
}

function Toggle<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-2">
      {options.map(([key, text]) => (
        <button
          key={key}
          type="button"
          aria-pressed={value === key}
          onClick={() => onChange(key)}
          className={`h-10 rounded-lg border px-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 ${value === key ? 'border-teal-700 bg-teal-700 text-white' : 'bg-white text-slate-700 hover:bg-slate-50'}`}
        >
          {text}
        </button>
      ))}
    </div>
  )
}

const DROP_TEXT = { booking: 'before booking', payment: 'between booking and paying', return: 'after the first visit' } as const

function StepBars({ group, title }: { group: FunnelGroup; title: string }) {
  const steps = [
    { label: 'New people with a lead', count: group.newPeople },
    { label: 'Booked an appointment', count: group.booked },
    { label: 'First paid visit', count: group.paid },
    { label: 'Came back and paid again', count: group.cameBack },
  ]
  const top = steps[0].count
  const drop = biggestDrop(group)
  return (
    <div className="rounded-xl border bg-white p-4 sm:p-5">
      <h3 className="text-base font-semibold">{title}</h3>
      <p className="mb-4 mt-1 text-xs text-slate-600">
        {drop ? <>Most people are lost {DROP_TEXT[drop]}.</> : 'Too few people to name the weakest step.'} Revenue per paying patient {formatMoney(perPerson(group.revenue, group.paid))}.
      </p>
      <ol className="space-y-3" aria-label={`${title} steps`}>
        {steps.map((s, i) => (
          <li key={s.label} className="grid gap-2 sm:grid-cols-[minmax(0,13rem)_minmax(0,1fr)] sm:items-center">
            <p className="text-sm font-medium text-slate-900">{s.label}</p>
            <div>
              <div className="h-8 rounded-lg bg-slate-100">
                <div className="h-8 rounded-lg bg-teal-700" style={{ width: `${top > 0 && s.count > 0 ? Math.max(3, Math.round((100 * s.count) / top)) : 0}%` }} aria-hidden="true" />
              </div>
              <p className="mt-1 flex flex-wrap gap-x-3 text-sm tabular-nums">
                <span className="font-semibold text-slate-900">{formatNumber(s.count)}</span>
                {i > 0 && <span className="text-slate-600">{pct(share(s.count, steps[i - 1].count))} of the step above</span>}
              </p>
            </div>
          </li>
        ))}
      </ol>
    </div>
  )
}

export function UnitEconomics({ reloadKey }: { reloadKey: number }) {
  const [report, setReport] = useState<UnitEconomicsReport | null>(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [range, setRange] = useState<[string, string] | null>(null)
  const [dim, setDim] = useState<Dimension>('concern')
  const [filter, setFilter] = useState<ChannelFilter>('all')
  const [selected, setSelected] = useState<string | null>(null)
  const [cohortFilter, setCohortFilter] = useState<ChannelFilter>('ads')
  const today = clinicDate()

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 10000)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setError('')
    Promise.resolve(supabase.rpc('get_unit_economics').abortSignal(controller.signal))
      .then(({ data, error }) => {
        if (!active) return
        if (error) throw error
        if (!isUnitEconomicsReport(data)) throw new Error('The unit economics summary is not ready yet.')
        setReport(data)
      })
      .catch((e: { message?: string; name?: string }) => {
        if (!active) return
        setError(e.name === 'AbortError' ? 'The summary took too long to load. Select Retry to try again.' : e.message || 'The summary could not be loaded.')
      })
      .finally(() => window.clearTimeout(timeout))
    return () => {
      active = false
      controller.abort()
      window.clearTimeout(timeout)
    }
  }, [reloadKey, retry])

  const allMonths = useMemo(() => (report ? months(report) : []), [report])
  const [from, to] = range ?? defaultRange(allMonths, today)
  const groups = useMemo(() => (report ? funnelGroups(report, from, to, dim, filter) : []), [report, from, to, dim, filter])
  const total = useMemo(() => totalGroup(groups), [groups])
  const econ = useMemo(() => (report ? monthEconomics(report) : []), [report])
  const grid = useMemo(() => (report ? cohortGrid(report, cohortFilter) : []), [report, cohortFilter])
  const concernFunnels = useMemo(
    () => (report ? funnelGroups(report, from, to, 'concern', dim === 'channel' ? 'all' : filter).filter((g) => g.newPeople >= 10 && !['Other', '(none)', 'written_or_rare'].includes(g.key)) : []),
    [report, from, to, dim, filter],
  )
  const doctor = useMemo(() => (report ? funnelGroups(report, from, to, 'channel', 'doctor_rec')[0] : undefined), [report, from, to])
  const vague = useMemo(() => {
    if (!report) return null
    const byConcern = funnelGroups(report, from, to, 'concern', 'all')
    const n = byConcern.filter((g) => ['Other', '(none)', 'written_or_rare'].includes(g.key)).reduce((t, g) => t + g.newPeople, 0)
    return share(n, totalGroup(byConcern).newPeople)
  }, [report, from, to])

  if (error) {
    return (
      <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-800">
        <p>{error}</p>
        <Button onClick={() => setRetry((v) => v + 1)} className="mt-3">Retry</Button>
      </div>
    )
  }
  if (!report) return <div role="status" className="rounded-xl border bg-white p-8 text-slate-600">Loading unit economics…</div>

  const inRange = econ.filter((e) => e.month >= from && e.month <= to)
  const spendBdt = inRange.reduce((t, e) => t + (e.spendBdt ?? 0), 0)
  const spendKnown = inRange.some((e) => e.spendUsd != null)
  const adPatients = inRange.reduce((t, e) => t + e.adPatients, 0)
  const rev90 = inRange.reduce((t, e) => t + (e.ltv90 ?? 0) * e.adPatients, 0)
  const cac = spendKnown && adPatients ? Math.round(spendBdt / adPatients) : null
  const ltv90 = perPerson(rev90, adPatients)
  const newAll = inRange.reduce((t, e) => t + e.allNewPatients, 0)
  const walkIns = inRange.reduce((t, e) => t + e.walkIns, 0)
  const complete = inRange.every((e) => e.complete90)
  const focus = groups.find((g) => g.key === selected) ?? groups[0]
  const maxOffset = Math.max(0, ...grid.map((r) => r.cells.length))

  return (
    <section className="space-y-5" aria-label="Unit economics">
      <div>
        <h2 className="text-2xl font-semibold tracking-tight">Unit economics</h2>
        <p className="mt-1 max-w-3xl text-sm text-slate-600">
          Where new patients come from, where they drop off, what they bill over time, and what ads cost per new patient. Revenue is the MIS net bill, without margin.
        </p>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <label className="text-sm font-medium">
          From
          <select value={from} onChange={(e) => setRange([e.target.value, e.target.value > to ? e.target.value : to])} className="mt-1 block h-10 rounded-lg border bg-white px-3">
            {allMonths.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
          </select>
        </label>
        <label className="text-sm font-medium">
          To
          <select value={to} onChange={(e) => setRange([e.target.value < from ? e.target.value : from, e.target.value])} className="mt-1 block h-10 rounded-lg border bg-white px-3">
            {allMonths.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
          </select>
        </label>
        <p className="pb-2 text-xs text-slate-500">Months count people by their first lead, and cohorts by their first paid visit.</p>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
        <Tile label="Ad spend" value={spendKnown ? formatMoney(spendBdt) : '—'} note={spendKnown ? `at Tk ${report.usd_to_bdt} a dollar` : 'Meta spend is loaded from May 2026'} />
        <Tile main label="New paying patients from ads" value={formatNumber(adPatients)} note="first paid visit in these months · Messenger, WhatsApp, hotline" />
        <Tile main label="CAC" value={cac == null ? '—' : formatMoney(cac)} note="ad spend ÷ new paying patients from ads" />
        <Tile main label="90-day revenue per patient" value={formatMoney(ltv90)} note={complete ? 'every patient has had 90 days' : 'still filling: some patients have had under 90 days'} />
        <Tile label="90-day revenue ÷ CAC" value={cac && ltv90 != null ? `${(ltv90 / cac).toFixed(1)}×` : '—'} note="revenue, not margin" />
        <Tile label="New patients with no CRM lead" value={pct(share(walkIns, newAll))} note={`${formatNumber(walkIns)} of ${formatNumber(newAll)} new MIS patients · walk-ins and referrals`} />
      </div>

      <div className="rounded-xl border bg-white p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-base font-semibold">Funnel by {dim === 'channel' ? 'channel' : dim === 'bucket' ? 'lead bucket' : dim === 'concern' ? 'main concern' : 'lead bucket and main concern'}</h3>
          <Toggle label="Group by" value={dim} onChange={(v) => { setDim(v); setSelected(null) }} options={[['concern', 'Main concern'], ['bucket_concern', 'Bucket and concern'], ['bucket', 'Lead bucket'], ['channel', 'Channel']]} />
        </div>
        {dim !== 'channel' && (
          <div className="mt-3">
            <Toggle
              label="Channel"
              value={filter}
              onChange={(v) => { setFilter(v); setSelected(null) }}
              options={[['all', 'All channels'], ['ads', 'Ad channels'], ['hotline', 'Hotline'], ['messenger', 'Messenger'], ['whatsapp', 'WhatsApp'], ['doctor_rec', 'Doctor recommendation'], ['website', 'Website']]}
            />
          </div>
        )}
        <p className="mt-2 text-xs text-slate-600">
          New people only: their first lead in these months, with no MIS bill before it. A doctor recommendation on or before the lead wins over a later hotline, Messenger or WhatsApp lead. Select a row to see its steps.
        </p>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[52rem] text-sm">
            <caption className="sr-only">Funnel steps</caption>
            <thead className="bg-slate-50 text-xs text-slate-600">
              <tr>
                {['', 'New people', 'Booked', 'First paid visit', 'Came back', 'Revenue per payer', 'Revenue', 'Existing patients who paid', 'Weakest step'].map((h, i) => (
                  <th key={h || 'name'} scope="col" className={`whitespace-nowrap p-3 ${i ? 'text-right' : 'text-left'}`}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => {
                const drop = biggestDrop(g)
                return (
                  <tr key={g.key} className={`border-t ${focus?.key === g.key ? 'bg-teal-50' : ''}`}>
                    <th scope="row" className="p-3 text-left font-medium">
                      <button type="button" className="text-left text-teal-800 hover:underline" onClick={() => setSelected(g.key)}>{dimensionLabel(dim, g.key)}</button>
                    </th>
                    <td className="p-3 text-right tabular-nums">{formatNumber(g.newPeople)}</td>
                    <td className="p-3 text-right tabular-nums">{formatNumber(g.booked)} <span className="text-xs text-slate-500">({pct(share(g.booked, g.newPeople))})</span></td>
                    <td className="p-3 text-right tabular-nums">{formatNumber(g.paid)} <span className="text-xs text-slate-500">({pct(share(g.paid, g.newPeople))})</span></td>
                    <td className="p-3 text-right tabular-nums">{formatNumber(g.cameBack)} <span className="text-xs text-slate-500">({pct(share(g.cameBack, g.paid))} of payers)</span></td>
                    <td className="p-3 text-right tabular-nums">{formatMoney(perPerson(g.revenue, g.paid))}</td>
                    <td className="p-3 text-right tabular-nums">{formatMoney(g.revenue)}</td>
                    <td className="p-3 text-right tabular-nums text-slate-600">{formatNumber(g.existingPaid)}</td>
                    <td className="p-3 text-right text-xs text-slate-600">{drop ? DROP_TEXT[drop] : '—'}</td>
                  </tr>
                )
              })}
              <tr className="border-t-2 border-slate-300 font-medium">
                <th scope="row" className="p-3 text-left">All</th>
                <td className="p-3 text-right tabular-nums">{formatNumber(total.newPeople)}</td>
                <td className="p-3 text-right tabular-nums">{formatNumber(total.booked)} <span className="text-xs text-slate-500">({pct(share(total.booked, total.newPeople))})</span></td>
                <td className="p-3 text-right tabular-nums">{formatNumber(total.paid)} <span className="text-xs text-slate-500">({pct(share(total.paid, total.newPeople))})</span></td>
                <td className="p-3 text-right tabular-nums">{formatNumber(total.cameBack)}</td>
                <td className="p-3 text-right tabular-nums">{formatMoney(perPerson(total.revenue, total.paid))}</td>
                <td className="p-3 text-right tabular-nums">{formatMoney(total.revenue)}</td>
                <td className="p-3 text-right tabular-nums text-slate-600">{formatNumber(total.existingPaid)}</td>
                <td />
              </tr>
            </tbody>
          </table>
        </div>
        {!groups.length && <p className="p-5 text-sm text-slate-600">No leads in these months.</p>}
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        {focus && <StepBars group={focus} title={dimensionLabel(dim, focus.key)} />}
        {doctor ? (
          <StepBars group={doctor} title="Doctor recommendation" />
        ) : (
          <div className="rounded-xl border bg-white p-5 text-sm text-slate-600">No doctor recommendations in these months.</div>
        )}
      </div>

      {isChatFunnel((report as { chat?: unknown }).chat) && (
        <ChatFunnel chat={(report as unknown as { chat: Parameters<typeof ChatFunnel>[0]['chat'] }).chat} usdToBdt={report.usd_to_bdt} />
      )}

      <div>
        <h3 className="text-base font-semibold">Funnel for each main concern</h3>
        <p className="mt-1 text-xs text-slate-600">
          Every main concern with 10 or more new people in these months{dim !== 'channel' && filter !== 'all' ? ', for the channel chosen above' : ''}, largest first. Other and unfilled concerns are left out here and stay in the table.
        </p>
        <div className="mt-3 grid gap-4 lg:grid-cols-2 2xl:grid-cols-3">
          {concernFunnels.map((g) => <StepBars key={g.key} group={g} title={dimensionLabel('concern', g.key)} />)}
        </div>
        {!concernFunnels.length && <p className="mt-3 rounded-xl border bg-white p-5 text-sm text-slate-600">No main concern has 10 new people in these months.</p>}
      </div>

      <div className="rounded-xl border bg-white p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-base font-semibold">Cohorts: revenue per patient since the first paid visit</h3>
          <Toggle
            label="Cohort channel"
            value={cohortFilter}
            onChange={setCohortFilter}
            options={[['ads', 'Ad channels'], ['all', 'All new patients'], ['doctor_rec', 'Doctor recommendation'], ['walk_in', 'No CRM lead'], ['hotline', 'Hotline'], ['messenger', 'Messenger'], ['whatsapp', 'WhatsApp']]}
          />
        </div>
        <p className="mt-2 text-xs text-slate-600">
          Each row is the month of a patient&apos;s first MIS bill. Cells show cumulative revenue per patient in the row, and the share who paid in that month. MIS bills start in May 2026, so cohorts start in June. Channel comes from a CRM lead in the 90 days before the first bill.
        </p>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[48rem] text-sm">
            <caption className="sr-only">Cohort revenue by month since first visit</caption>
            <thead className="bg-slate-50 text-xs text-slate-600">
              <tr>
                <th scope="col" className="p-3 text-left">First paid</th>
                <th scope="col" className="p-3 text-right">Patients</th>
                {Array.from({ length: maxOffset }, (_, k) => <th key={k} scope="col" className="whitespace-nowrap p-3 text-right">{k === 0 ? 'Month 0' : `+${k}`}</th>)}
              </tr>
            </thead>
            <tbody>
              {grid.map((row) => (
                <tr key={row.month} className="border-t">
                  <th scope="row" className="p-3 text-left font-medium">{monthLabel(row.month)}</th>
                  <td className="p-3 text-right tabular-nums">{formatNumber(row.patients)}</td>
                  {Array.from({ length: maxOffset }, (_, k) => {
                    const c = row.cells[k]
                    return (
                      <td key={k} className="p-3 text-right tabular-nums">
                        {c ? (
                          <>
                            <span className="block font-medium text-slate-900">{formatMoney(c.cumulativePerPatient)}</span>
                            <span className="block text-xs text-slate-500">{pct(c.activeShare)} paid</span>
                          </>
                        ) : ''}
                      </td>
                    )
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="rounded-xl border bg-white p-4 sm:p-5">
        <h3 className="text-base font-semibold">LTV and CAC by month</h3>
        <p className="mt-1 text-xs text-slate-600">Ad channels only: Messenger, WhatsApp and hotline. Doctor recommendations and patients with no CRM lead have no ad cost and are left out.</p>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[44rem] text-sm">
            <caption className="sr-only">LTV and CAC by cohort month</caption>
            <thead className="bg-slate-50 text-xs text-slate-600">
              <tr>
                {['First paid', 'Ad spend', 'New paying from ads', 'CAC', '90-day revenue each', '180-day revenue each', '90-day ÷ CAC'].map((h, i) => (
                  <th key={h} scope="col" className={`whitespace-nowrap p-3 ${i ? 'text-right' : 'text-left'}`}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {econ.map((e) => (
                <tr key={e.month} className={`border-t ${e.month >= from && e.month <= to ? 'bg-teal-50' : ''}`}>
                  <th scope="row" className="p-3 text-left font-medium">{monthLabel(e.month)}</th>
                  <td className="p-3 text-right tabular-nums">{e.spendBdt == null ? '—' : formatMoney(e.spendBdt)}</td>
                  <td className="p-3 text-right tabular-nums">{formatNumber(e.adPatients)}</td>
                  <td className="p-3 text-right tabular-nums">{formatMoney(e.cacBdt)}</td>
                  <td className="p-3 text-right tabular-nums">{formatMoney(e.ltv90)}{!e.complete90 && e.adPatients > 0 && <span className="block text-xs font-normal text-amber-800">still filling</span>}</td>
                  <td className="p-3 text-right tabular-nums">{formatMoney(e.ltv180)}{!e.complete180 && e.adPatients > 0 && <span className="block text-xs font-normal text-amber-800">still filling</span>}</td>
                  <td className="p-3 text-right tabular-nums">{e.ratio90 == null ? '—' : `${e.ratio90.toFixed(1)}×`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div role="status" className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs leading-relaxed text-amber-950">
        <ul className="list-disc space-y-1 pl-5">
          <li>{pct(vague)} of new people in these months have a main concern of Other, not filled in, or written freely on the website form. Asking agents to pick a real concern makes the funnels above sharper.</li>
          <li>CRM leads start in mid 2026, so earlier cohorts show most patients as having no CRM lead.</li>
          <li>MIS bills are loaded through {report.latest_invoice_date ? displayDate(report.latest_invoice_date) : 'no date yet'}, and Meta spend through {report.latest_spend_date ? displayDate(report.latest_spend_date) : 'no date yet'}.</li>
        </ul>
      </div>
      <p className="text-xs text-slate-500">
        Summary rebuilt {report.refreshed_at ? new Date(report.refreshed_at).toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' }) : 'not yet'} BDT. It rebuilds every morning at 6:50 AM.
        {' '}Channels: {(Object.keys(CHANNEL_LABELS) as Channel[]).map((c) => CHANNEL_LABELS[c]).join(', ')}.
      </p>
    </section>
  )
}
