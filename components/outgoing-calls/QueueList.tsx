'use client'

import { priorityBadges, QUICK_FILTERS, formatQueueDate, daysAgoLabel, PATIENT_STAGE_LABEL } from './types'
import { CareTypeBadge } from '@/components/patient/CareTypeCard'
import type { CareTypeInfo } from '@/components/patient/careType'
import { cleanProblemText } from '@/components/patient/keyFacts'

export default function QueueList({
  rows, chatScores = {}, loading, search, onSearch, quickFilter, onQuickFilter, quickCounts = {}, selectedId, onSelect, careTypes,
}: {
  rows: any[]
  chatScores?: Record<string, { score: number; grade: string }>
  loading: boolean
  search: string
  onSearch: (v: string) => void
  quickFilter: string
  onQuickFilter: (v: string) => void
  quickCounts?: Record<string, number>
  selectedId: number | null
  onSelect: (row: any) => void
  careTypes?: Map<number, CareTypeInfo>
}) {
  return (
    <div className="bg-white rounded-xl border border-slate-200 flex flex-col h-full min-h-0">
      {/* ── sticky header ── */}
      <div className="p-3 border-b border-slate-100 space-y-2 flex-shrink-0">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-slate-700">Priority Queue</h2>
          <span className="text-xs text-slate-400">{rows.length}</span>
        </div>
        <input
          className="w-full border border-slate-300 rounded-md px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-teal-500"
          placeholder="Search by name, phone, or patient ID…"
          value={search}
          onChange={(e) => onSearch(e.target.value)}
        />
        {(['why', 'care'] as const).map((group) => (
          <div key={group} role="group" aria-label={group === 'why' ? 'Why calling' : 'Care so far'} className="flex flex-wrap items-center gap-1.5">
            <span className="w-full text-[11px] font-semibold uppercase tracking-wide text-slate-500">
              {group === 'why' ? 'Why calling' : 'Care so far'}
            </span>
            {QUICK_FILTERS.filter((f) => f.group === group).map((f) => {
              const n = quickCounts[f.key]
              const active = quickFilter === f.key
              return (
                <button
                  key={f.key}
                  type="button"
                  onClick={() => onQuickFilter(f.key)}
                  aria-pressed={active}
                  className={`text-xs px-2.5 py-1 rounded-md border transition-colors ${
                    active
                      ? 'bg-teal-600 border-teal-600 text-white'
                      : n === 0
                        ? 'border-slate-100 text-slate-400 hover:bg-slate-50'
                        : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                  }`}
                >
                  {f.label}
                  {typeof n === 'number' && f.key !== 'all' && (
                    <span className={`ml-1 tabular-nums ${active ? 'text-teal-100' : 'text-slate-400'}`}>{n}</span>
                  )}
                </button>
              )
            })}
          </div>
        ))}
      </div>

      {/* ── scrollable list ── */}
      <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-100">
        {loading ? (
          <div className="p-4 space-y-3">
            {[0,1,2,3].map(i => (
              <div key={i} className="h-16 rounded-md bg-slate-100 animate-pulse" />
            ))}
          </div>
        ) : rows.length === 0 ? (
          <p className="p-4 text-sm text-slate-400">No calls match the current filters.</p>
        ) : (
          rows.map((r) => {
            const badges = priorityBadges(r)
            const active = r.attempt_id === selectedId
            // "Added to queue" = when the entry was created in the sheet
            const addedLabel = formatQueueDate(r.queue_created_at)
            const addedAgo   = daysAgoLabel(r.queue_created_at)
            // This may be a no-show date or lead date, not evidence that a call occurred.
            const referenceDateLabel = formatQueueDate(r.relevant_date)

            return (
              <button
                key={r.attempt_id}
                onClick={() => onSelect(r)}
                className={`w-full text-left p-3 transition-colors ${
                  active ? 'bg-teal-50 border-l-2 border-l-teal-500' : 'hover:bg-slate-50'
                }`}
              >
                {/* Badge row */}
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-[10px] font-bold rounded px-1.5 py-0.5 bg-slate-100 text-slate-600">
                    P{r.category_rank}
                  </span>
                  {badges.map((b) => (
                    <span key={b.label} className={`text-[10px] rounded px-1.5 py-0.5 ${b.tone}`}>
                      {b.label}
                    </span>
                  ))}
                  {r.score_priority && (
                    <span title={r.score_priority.score_reasons || undefined} className="text-[10px] font-semibold rounded px-1.5 py-0.5 bg-teal-600 text-white">
                      Score {r.score_priority.callback_score}
                    </span>
                  )}
                  {r.score_priority?.patient_stage && PATIENT_STAGE_LABEL[r.score_priority.patient_stage] && (
                    <span className={`text-[10px] rounded px-1.5 py-0.5 ${PATIENT_STAGE_LABEL[r.score_priority.patient_stage].tone}`}>
                      {PATIENT_STAGE_LABEL[r.score_priority.patient_stage].label}
                      {r.score_priority.patient_stage === 'mid_treatment' && r.score_priority.last_visit_date ? ` · last visit ${formatQueueDate(r.score_priority.last_visit_date)}` : ''}
                    </span>
                  )}
                  {r.patient_id && careTypes?.get(Number(r.patient_id)) && (
                    <CareTypeBadge
                      type={careTypes.get(Number(r.patient_id))?.care_type}
                      className="!text-[10px] !font-medium"
                    />
                  )}
                  {r.is_overdue && (
                    <span className="text-[10px] rounded px-1.5 py-0.5 bg-red-100 text-red-700">overdue</span>
                  )}
                </div>

                {/* Name + phone/location */}
                <div className="mt-1 flex items-center gap-1.5 font-medium text-sm text-slate-800 min-w-0">
                  <span className="truncate">{r.patient_name || 'Unknown'}</span>
                  {r.patient_id != null && chatScores[String(r.patient_id)] && (() => {
                    const cs = chatScores[String(r.patient_id)]
                    const tone = cs.grade === 'hot' ? 'bg-rose-100 text-rose-700' : cs.grade === 'warm' ? 'bg-amber-100 text-amber-700' : 'bg-slate-100 text-slate-600'
                    return (
                      <span className={`flex-shrink-0 text-[10px] font-semibold rounded px-1.5 py-0.5 ${tone}`} title="Messenger chat score">
                        {cs.grade === 'hot' ? 'Hot' : cs.grade === 'warm' ? 'Warm' : 'Cold'} {cs.score}
                      </span>
                    )
                  })()}
                </div>
                <div className="text-xs text-slate-500 truncate">
                  {r.phone}{r.final_location ? ` · ${r.final_location}` : ''}
                </div>
                {r.patient_id && careTypes?.get(Number(r.patient_id))?.summary && (
                  <div className="mt-0.5 text-[11px] text-slate-500 truncate">{careTypes.get(Number(r.patient_id))?.summary}</div>
                )}
                {(r.doctor_service || r.booking_main_problem || r.booking_preferred_visit_date) && (
                  <div className="mt-1 text-[11px] text-slate-500 space-y-0.5">
                    {r.doctor_service && <div><span className="font-medium text-slate-600">Doctor:</span> {r.doctor_service}</div>}
                    {r.booking_main_problem && <div className="truncate"><span className="font-medium text-slate-600">Problem:</span> {cleanProblemText(r.booking_main_problem) ?? r.booking_main_problem}</div>}
                    {r.booking_preferred_visit_date && <div><span className="font-medium text-slate-600">Preferred:</span> {formatQueueDate(r.booking_preferred_visit_date)}</div>}
                  </div>
                )}

                {/* Dates section */}
                <div className="mt-1.5 grid grid-cols-2 gap-x-2 text-[11px]">
                  <div className="text-slate-400">
                    <span className="text-slate-500 font-medium">Reference date:</span>{' '}
                    {referenceDateLabel}
                  </div>
                  <div className="text-slate-400">
                    <span className="text-slate-500 font-medium">Added to sheet:</span>{' '}
                    {addedLabel}
                    {addedAgo ? <span className="text-slate-400"> ({addedAgo})</span> : null}
                  </div>
                </div>

                {/* Last contact + agent */}
                <div className="text-[11px] text-slate-400 mt-0.5">
                  Last contact:{' '}
                  {r.called_at ? `${new Date(r.called_at).toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })} BDT` : 'none'}
                  {' · '}{r.assigned_agent === 'Shared' ? 'Shared queue' : r.assigned_agent}
                </div>
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}
