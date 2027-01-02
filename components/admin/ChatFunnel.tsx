'use client'
import { formatMoney, formatNumber } from '@/lib/dashboard-presentation'
import { GRADE_LABELS, chatSteps, formatMinutes, share, type ChatFunnel as ChatFunnelData } from '@/lib/call-center'

function pct(value: number | null) {
  return value == null ? '—' : `${value}%`
}

function shortDate(d: string) {
  return new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
}

// The Messenger funnel from Zernio chats: shared by the Call center and Unit economics tabs.
export function ChatFunnel({ chat, usdToBdt, showAgents }: { chat: ChatFunnelData; usdToBdt: number; showAgents?: boolean }) {
  const steps = chatSteps(chat)
  const top = steps[0].count
  const linked = Object.values(chat.matches ?? {}).reduce((t, n) => t + n, 0)
  return (
    <section className="space-y-4" aria-label="Messenger funnel">
      <div>
        <h3 className="text-lg font-semibold">Messenger funnel</h3>
        <p className="mt-1 text-xs text-slate-600">
          New Messenger chats from {shortDate(chat.from)} to {shortDate(chat.to)}, from Zernio. The grade is Zernio&apos;s own chat score; hot and warm chats count as prospects. Rebuilt every morning at 7 AM.
        </p>
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <div className="rounded-xl border bg-white p-4 sm:p-5">
          <h4 className="text-base font-semibold">From chat to visit</h4>
          <ol className="mt-3 space-y-3" aria-label="Messenger funnel steps">
            {steps.map((s, i) => (
              <li key={s.label} className="grid gap-2 sm:grid-cols-[minmax(0,13rem)_minmax(0,1fr)] sm:items-center">
                <p className="text-sm font-medium text-slate-900">{s.label}</p>
                <div>
                  <div className="h-7 rounded-lg bg-slate-100">
                    <div className="h-7 rounded-lg bg-teal-700" style={{ width: `${top > 0 && s.count > 0 ? Math.max(2, Math.round((100 * s.count) / top)) : 0}%` }} aria-hidden="true" />
                  </div>
                  <p className="mt-1 flex flex-wrap gap-x-3 text-sm tabular-nums">
                    <span className="font-semibold text-slate-900">{formatNumber(s.count)}</span>
                    {i > 0 && <span className="text-slate-600">{pct(share(s.count, steps[i - 1].count))} of the step above</span>}
                  </p>
                </div>
              </li>
            ))}
          </ol>
          <p className="mt-3 text-xs text-slate-500">Revenue from these chats so far: {formatMoney(chat.steps.revenue)}.</p>
        </div>

        <div className="rounded-xl border bg-white p-4 sm:p-5">
          <h4 className="text-base font-semibold">By chat grade</h4>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[28rem] text-sm">
              <caption className="sr-only">Messenger funnel by chat grade</caption>
              <thead className="text-xs text-slate-600">
                <tr>{['Grade', 'Chats', 'Shared number', 'Lead', 'Booked', 'Visited'].map((h, i) => <th key={h} scope="col" className={`p-2 ${i ? 'text-right' : 'text-left'}`}>{h}</th>)}</tr>
              </thead>
              <tbody>
                {chat.by_grade.map((g) => (
                  <tr key={g.k} className="border-t">
                    <th scope="row" className="p-2 text-left font-medium">{GRADE_LABELS[g.k] ?? g.k}</th>
                    <td className="p-2 text-right tabular-nums">{formatNumber(g.chats)}</td>
                    <td className="p-2 text-right tabular-nums">{formatNumber(g.shared)} <span className="text-xs text-slate-500">({pct(share(g.shared, g.chats))})</span></td>
                    <td className="p-2 text-right tabular-nums">{formatNumber(g.leads)} <span className="text-xs text-slate-500">({pct(share(g.leads, g.chats))})</span></td>
                    <td className="p-2 text-right tabular-nums">{formatNumber(g.booked)}</td>
                    <td className="p-2 text-right tabular-nums">{formatNumber(g.visited)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-xs text-slate-600">
            {formatNumber(linked)} chats are tied to a CRM lead ({formatNumber(chat.matches?.zernio_link ?? 0)} linked in the CRM, {formatNumber(chat.matches?.phone_in_chat ?? 0)} by a phone number typed in chat, {formatNumber(chat.matches?.name ?? 0)} by the Facebook name). A lead tied to its chat makes every step after it count, so picking the chat in Lead intake matters.
          </p>
        </div>
      </div>

      <div className="rounded-xl border bg-white p-4 sm:p-5">
        <h4 className="text-base font-semibold">By ad</h4>
        <p className="mt-1 text-xs text-slate-600">The ad each chat started from, with that ad&apos;s Meta spend over the same days. Top 20 ads by chats.</p>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[52rem] text-sm">
            <caption className="sr-only">Messenger funnel by ad</caption>
            <thead className="text-xs text-slate-600">
              <tr>{['Ad', 'Spend', 'Chats', 'Cost per chat', 'Shared number', 'Lead', 'Cost per lead', 'Booked', 'Visited'].map((h, i) => <th key={h} scope="col" className={`whitespace-nowrap p-2 ${i ? 'text-right' : 'text-left'}`}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {chat.by_ad.map((a) => {
                const spend = a.spend_usd == null ? null : a.spend_usd * usdToBdt
                return (
                  <tr key={a.k} className="border-t">
                    <th scope="row" className="max-w-[18rem] truncate p-2 text-left font-medium" title={a.name ?? a.k}>{a.name ?? a.k}</th>
                    <td className="p-2 text-right tabular-nums">{formatMoney(spend)}</td>
                    <td className="p-2 text-right tabular-nums">{formatNumber(a.chats)}</td>
                    <td className="p-2 text-right tabular-nums">{formatMoney(spend != null && a.chats ? spend / a.chats : null)}</td>
                    <td className="p-2 text-right tabular-nums">{formatNumber(a.shared)}</td>
                    <td className="p-2 text-right tabular-nums">{formatNumber(a.leads)}</td>
                    <td className="p-2 text-right tabular-nums">{formatMoney(spend != null && a.leads ? spend / a.leads : null)}</td>
                    <td className="p-2 text-right tabular-nums">{formatNumber(a.booked)}</td>
                    <td className="p-2 text-right tabular-nums">{formatNumber(a.visited)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>

      {showAgents && (
        <div className="rounded-xl border bg-white p-4 sm:p-5">
          <h4 className="text-base font-semibold">Messenger leads by agent</h4>
          <p className="mt-1 text-xs text-slate-600">
            Chat leads each agent created. Zernio sends every reply as the clinic page, so agents are known through the leads they create until a Messenger shift roster is loaded. Time to lead runs from the patient&apos;s first message to the lead being saved.
          </p>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[40rem] text-sm">
              <caption className="sr-only">Messenger leads by agent</caption>
              <thead className="text-xs text-slate-600">
                <tr>{['Agent', 'Chat leads', 'Typical time to lead', 'Within 1 hour', 'Hot chats', 'Booked', 'Visited', 'Revenue'].map((h, i) => <th key={h} scope="col" className={`whitespace-nowrap p-2 ${i ? 'text-right' : 'text-left'}`}>{h}</th>)}</tr>
              </thead>
              <tbody>
                {chat.by_agent.map((a) => (
                  <tr key={a.k} className="border-t">
                    <th scope="row" className="p-2 text-left font-medium">{a.k}</th>
                    <td className="p-2 text-right tabular-nums">{formatNumber(a.leads)}</td>
                    <td className="p-2 text-right tabular-nums">{formatMinutes(a.med_min)}</td>
                    <td className="p-2 text-right tabular-nums">{pct(share(a.within_1h, a.leads))}</td>
                    <td className="p-2 text-right tabular-nums">{pct(share(a.hot, a.leads))}</td>
                    <td className="p-2 text-right tabular-nums">{formatNumber(a.booked)} <span className="text-xs text-slate-500">({pct(share(a.booked, a.leads))})</span></td>
                    <td className="p-2 text-right tabular-nums">{formatNumber(a.visited)}</td>
                    <td className="p-2 text-right tabular-nums">{formatMoney(a.revenue)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  )
}
