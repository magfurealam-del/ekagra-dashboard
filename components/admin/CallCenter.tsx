'use client'
import { useEffect, useMemo, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { Button } from '@/components/ui/button'
import { formatMoney, formatNumber } from '@/lib/dashboard-presentation'
import {
  agentTotals,
  dayLabel,
  doctorRows,
  followupTotals,
  formatMinutes,
  hourLabel,
  hourlyAverages,
  isCallCenterReport,
  monthLabel,
  offerRows,
  reportMonths,
  share,
  sourceTotals,
  summarize,
  windowDays,
  type CallCenterReport,
} from '@/lib/call-center'

function pct(value: number | null) {
  return value == null ? '—' : `${value}%`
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

function Card({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) {
  return (
    <div className="rounded-xl border bg-white p-4 sm:p-5">
      <h3 className="text-base font-semibold">{title}</h3>
      {note && <p className="mt-1 text-xs text-slate-600">{note}</p>}
      <div className="mt-3">{children}</div>
    </div>
  )
}

const WINDOWS: [number, string][] = [[7, 'Last 7 days'], [14, 'Last 14 days'], [30, 'Last 30 days']]

export function CallCenter({ reloadKey }: { reloadKey: number }) {
  const [report, setReport] = useState<CallCenterReport | null>(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [length, setLength] = useState(7)
  const [month, setMonth] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 10000)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setError('')
    Promise.resolve(supabase.rpc('get_call_center_dashboard', { p_days: 45 }).abortSignal(controller.signal))
      .then(({ data, error }) => {
        if (!active) return
        if (error) throw error
        if (!isCallCenterReport(data)) throw new Error('The call center summary is not ready yet.')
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

  const days = useMemo(() => (report ? windowDays(report, length) : []), [report, length])
  const todayRow = useMemo(() => (report ? windowDays(report, 1, true)[0] : undefined), [report])
  const s = useMemo(() => summarize(days), [days])
  const hours = useMemo(() => hourlyAverages(days).filter((h) => h.hour >= 8 && h.hour <= 23), [days])
  const sources = useMemo(() => sourceTotals(days), [days])
  const agents = useMemo(() => (report ? agentTotals(report, days) : []), [report, days])
  const followups = useMemo(() => followupTotals(days), [days])
  const monthsList = useMemo(() => (report ? reportMonths(report) : []), [report])
  const shownMonth = month ?? monthsList.filter((m) => !report || m < report.today.slice(0, 7) + '-01').at(-1) ?? monthsList.at(-1) ?? ''
  const doctors = useMemo(() => (report && shownMonth ? doctorRows(report, shownMonth) : []), [report, shownMonth])
  const offers = useMemo(() => (report && shownMonth ? offerRows(report, shownMonth) : []), [report, shownMonth])

  if (error) {
    return (
      <div role="alert" className="rounded-xl border border-rose-200 bg-rose-50 p-5 text-sm text-rose-800">
        <p>{error}</p>
        <Button onClick={() => setRetry((v) => v + 1)} className="mt-3">Retry</Button>
      </div>
    )
  }
  if (!report) return <div role="status" className="rounded-xl border bg-white p-8 text-slate-600">Loading call center…</div>

  const meta = report.meta
  const waitingHours = meta?.waiting_oldest_at && meta.refreshed_at ? Math.round((new Date(meta.refreshed_at).getTime() - new Date(meta.waiting_oldest_at).getTime()) / 36e5) : null
  const maxHour = Math.max(1, ...hours.map((h) => Math.max(h.leads, h.calls)))
  const followupTotal = followups.reduce((t, f) => t + f.count, 0)
  const recent = [...days].reverse()

  return (
    <section className="space-y-5" aria-label="Call center">
      <div>
        <h2 className="text-2xl font-semibold tracking-tight">Call center</h2>
        <p className="mt-1 max-w-3xl text-sm text-slate-600">
          How fast the team answers chats and calls back new numbers, how much comes in and goes out each day, and which doctors and offers bring patients.
        </p>
      </div>

      <div>
        <h3 className="mb-2 text-sm font-semibold text-slate-700">Today so far</h3>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
          <Tile main label="New leads not called yet" value={formatNumber(meta?.waiting ?? 0)} note={meta?.waiting ? `last 48 hours · oldest ${waitingHours} h ago · ${Object.entries(meta.waiting_by_source).map(([k, v]) => `${k} ${v}`).join(', ')}` : 'every new lead in the last 48 hours has a call or booking'} />
          <Tile label="New leads" value={formatNumber(todayRow?.leads ?? 0)} note="all sources" />
          <Tile label="Calls logged" value={formatNumber((todayRow?.calls_in ?? 0) + (todayRow?.calls_out ?? 0))} note={`${formatNumber(todayRow?.calls_in ?? 0)} incoming · ${formatNumber(todayRow?.calls_out ?? 0)} outgoing`} />
          <Tile label="Bookings made" value={formatNumber(todayRow?.bookings ?? 0)} note="by the call center" />
          <Tile label="Typical chat reply" value={formatMinutes(todayRow?.chat_human_med_min)} note="by a person, after automatic replies" />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Period">
        {WINDOWS.map(([n, label]) => (
          <button
            key={n}
            type="button"
            aria-pressed={length === n}
            onClick={() => setLength(n)}
            className={`h-10 rounded-lg border px-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 ${length === n ? 'border-teal-700 bg-teal-700 text-white' : 'bg-white text-slate-700 hover:bg-slate-50'}`}
          >
            {label}
          </button>
        ))}
        <p className="text-xs text-slate-500">Full days up to yesterday.</p>
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
        <Tile main label="Typical chat reply by a person" value={formatMinutes(s.chatTypicalMin)} note={`slowest tenth wait over ${formatMinutes(s.chatSlowMin)}`} />
        <Tile label="Chats answered automatically" value={pct(s.chatAutoShare)} note={`first reply within 30 seconds · ${formatNumber(s.chatTurns)} patient messages`} />
        <Tile main label="Numbers called back" value={pct(s.calledShare)} note={`${formatNumber(s.called)} of ${formatNumber(s.shared)} phone numbers shared in chat`} />
        <Tile main label="Called within an hour" value={pct(s.called1hShare)} note={`typical wait ${formatMinutes(s.callbackTypicalMin)} from number to call`} />
        <Tile label="New leads a day" value={formatNumber(s.leadsPerDay)} note={`${formatNumber(s.leads)} in ${s.days} days`} />
        <Tile label="Calls logged a day" value={formatNumber(s.days ? Math.round((s.callsIn + s.callsOut) / s.days) : null)} note={`${formatNumber(s.callsIn)} in · ${formatNumber(s.callsOut)} out · ${formatNumber(s.bookings)} bookings`} />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="When leads arrive and when calls happen" note="Average per hour of the day, Dhaka time. A tall teal bar with a short grey bar is an hour with more new leads than calls.">
          <ul className="space-y-1.5" aria-label="Leads and calls by hour">
            {hours.map((h) => (
              <li key={h.hour} className="grid grid-cols-[4rem_minmax(0,1fr)] items-center gap-2 text-xs">
                <span className="text-slate-600">{hourLabel(h.hour)}</span>
                <div className="space-y-0.5">
                  <div className="flex items-center gap-2">
                    <div className="h-2.5 rounded bg-teal-700" style={{ width: `${Math.round((100 * h.leads) / maxHour)}%` }} aria-hidden="true" />
                    <span className="tabular-nums text-slate-700">{h.leads} leads</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="h-2.5 rounded bg-slate-400" style={{ width: `${Math.round((100 * h.calls) / maxHour)}%` }} aria-hidden="true" />
                    <span className="tabular-nums text-slate-500">{h.calls} calls</span>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </Card>

        <div className="space-y-4">
          <Card title="Where new leads came from">
            <table className="w-full text-sm">
              <caption className="sr-only">Leads by source</caption>
              <tbody>
                {sources.map(([src, n]) => (
                  <tr key={src} className="border-t first:border-t-0">
                    <th scope="row" className="py-2 text-left font-medium">{src}</th>
                    <td className="py-2 text-right tabular-nums">{formatNumber(n)}</td>
                    <td className="py-2 pl-3 text-right text-xs tabular-nums text-slate-500">{pct(share(n, s.leads))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
          <Card title="Follow-up call results" note="From the outgoing call list.">
            {followups.length ? (
              <table className="w-full text-sm">
                <caption className="sr-only">Follow-up call results</caption>
                <tbody>
                  {followups.map((f) => (
                    <tr key={f.code} className="border-t first:border-t-0">
                      <th scope="row" className="py-2 text-left font-medium">{f.label}</th>
                      <td className="py-2 text-right tabular-nums">{formatNumber(f.count)}</td>
                      <td className="py-2 pl-3 text-right text-xs tabular-nums text-slate-500">{pct(share(f.count, followupTotal))}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <p className="text-sm text-slate-600">No follow-up calls logged in these days.</p>}
          </Card>
        </div>
      </div>

      <Card title="Agents" note="Calls are the ones agents log in the CRM, so a call that was not logged does not show. Bookings count appointments the agent created.">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[36rem] text-sm">
            <caption className="sr-only">Agent activity</caption>
            <thead className="bg-slate-50 text-xs text-slate-600">
              <tr>
                {['Agent', 'Incoming calls', 'Outgoing calls', 'Follow-ups reached', 'Bookings'].map((h, i) => (
                  <th key={h} scope="col" className={`p-3 ${i ? 'text-right' : 'text-left'}`}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {agents.map((a) => (
                <tr key={a.agent} className="border-t">
                  <th scope="row" className={`p-3 text-left font-medium ${a.agent === 'Not recorded' ? 'text-slate-500' : ''}`}>{a.agent}</th>
                  <td className="p-3 text-right tabular-nums">{formatNumber(a.callsIn)}</td>
                  <td className="p-3 text-right tabular-nums">{formatNumber(a.callsOut)}</td>
                  <td className="p-3 text-right tabular-nums">{formatNumber(a.reached)}</td>
                  <td className="p-3 text-right tabular-nums">{formatNumber(a.bookings)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title="Day by day">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[56rem] text-sm">
            <caption className="sr-only">Daily call center figures</caption>
            <thead className="bg-slate-50 text-xs text-slate-600">
              <tr>
                {['Day', 'New leads', 'Calls in', 'Calls out', 'Bookings', 'Chat reply', 'Numbers shared', 'Called back', 'Within 1 hour', 'Wait to call'].map((h, i) => (
                  <th key={h} scope="col" className={`whitespace-nowrap p-3 ${i ? 'text-right' : 'text-left'}`}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {recent.map((d) => (
                <tr key={d.day} className="border-t">
                  <th scope="row" className="whitespace-nowrap p-3 text-left font-medium">{dayLabel(d.day)}</th>
                  <td className="p-3 text-right tabular-nums">{formatNumber(d.leads)}</td>
                  <td className="p-3 text-right tabular-nums">{formatNumber(d.calls_in)}</td>
                  <td className="p-3 text-right tabular-nums">{formatNumber(d.calls_out)}</td>
                  <td className="p-3 text-right tabular-nums">{formatNumber(d.bookings)}</td>
                  <td className="p-3 text-right tabular-nums">{formatMinutes(d.chat_human_med_min)}</td>
                  <td className="p-3 text-right tabular-nums">{formatNumber(d.numbers_shared)}</td>
                  <td className="p-3 text-right tabular-nums">{formatNumber(d.numbers_called)}</td>
                  <td className="p-3 text-right tabular-nums">{pct(share(d.numbers_called_1h ?? 0, d.numbers_shared ?? 0))}</td>
                  <td className="p-3 text-right tabular-nums">{formatMinutes(d.callback_med_min)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <div className="flex flex-wrap items-end gap-3">
        <label className="text-sm font-medium">
          Month for doctors and offers
          <select value={shownMonth} onChange={(e) => setMonth(e.target.value)} className="mt-1 block h-10 rounded-lg border bg-white px-3">
            {monthsList.map((m) => <option key={m} value={m}>{monthLabel(m)}</option>)}
          </select>
        </label>
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <Card title="Doctors" note="Bookings are call center appointments in the month. Patients and revenue come from MIS bills for that doctor; new means the patient's first MIS bill was that month.">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[34rem] text-sm">
              <caption className="sr-only">Doctors by revenue</caption>
              <thead className="bg-slate-50 text-xs text-slate-600">
                <tr>
                  {['Doctor', 'Bookings', 'Patients billed', 'New patients', 'Revenue'].map((h, i) => (
                    <th key={h} scope="col" className={`whitespace-nowrap p-3 ${i ? 'text-right' : 'text-left'}`}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {doctors.map((d) => (
                  <tr key={d.doctor} className="border-t">
                    <th scope="row" className="p-3 text-left font-medium">{d.doctor}</th>
                    <td className="p-3 text-right tabular-nums">{formatNumber(d.bookings)}</td>
                    <td className="p-3 text-right tabular-nums">{formatNumber(d.mis_patients)}</td>
                    <td className="p-3 text-right tabular-nums">{formatNumber(d.mis_new_patients)}</td>
                    <td className="p-3 text-right tabular-nums">{formatMoney(d.mis_revenue)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!doctors.length && <p className="p-3 text-sm text-slate-600">No doctor figures for this month.</p>}
          </div>
        </Card>

        <Card title="Offers and lead types" note="People whose first lead that month asked about each lead bucket. Booked and paid are new people only; existing patients who paid are shown apart.">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[34rem] text-sm">
              <caption className="sr-only">Lead buckets</caption>
              <thead className="bg-slate-50 text-xs text-slate-600">
                <tr>
                  {['Lead bucket', 'New people', 'Booked', 'Paid', 'Revenue per payer', 'Existing who paid'].map((h, i) => (
                    <th key={h} scope="col" className={`whitespace-nowrap p-3 ${i ? 'text-right' : 'text-left'}`}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {offers.map((o) => (
                  <tr key={o.bucket} className="border-t">
                    <th scope="row" className="p-3 text-left font-medium">{o.bucket || 'Not set'}</th>
                    <td className="p-3 text-right tabular-nums">{formatNumber(o.new_people)}</td>
                    <td className="p-3 text-right tabular-nums">{formatNumber(o.new_booked)} <span className="text-xs text-slate-500">({pct(share(o.new_booked, o.new_people))})</span></td>
                    <td className="p-3 text-right tabular-nums">{formatNumber(o.new_paid)} <span className="text-xs text-slate-500">({pct(share(o.new_paid, o.new_people))})</span></td>
                    <td className="p-3 text-right tabular-nums">{formatMoney(o.new_paid ? o.new_revenue / o.new_paid : null)}</td>
                    <td className="p-3 text-right tabular-nums text-slate-600">{formatNumber(o.existing_paid)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!offers.length && <p className="p-3 text-sm text-slate-600">No leads for this month.</p>}
          </div>
        </Card>
      </div>

      <div role="status" className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs leading-relaxed text-amber-950">
        <ul className="list-disc space-y-1 pl-5">
          <li>Calls come from what agents log in the CRM. There is no phone system feed, so call length and missed calls are not known.</li>
          <li>Chat figures cover Facebook Messenger. A reply within 30 seconds counts as automatic; the typical reply time is for the first reply by a person after that.</li>
          <li>Call-back time runs from the first chat message with a phone number to the first logged outgoing call to that number.</li>
        </ul>
      </div>
      <p className="text-xs text-slate-500">
        Today updates every hour from 9 AM to 11 PM; the full summary rebuilds at 7 AM. Last update {meta?.refreshed_at ? new Date(meta.refreshed_at).toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' }) : 'not yet'}.
      </p>
    </section>
  )
}
