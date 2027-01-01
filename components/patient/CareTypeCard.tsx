'use client'

import { useEffect, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { withTimeout } from '@/lib/withTimeout'
import { careTypeStyle, parseCareTypes, type CareTypeInfo } from './careType'

// One small primary-key lookup per patient. If it is slow or fails, the card
// is simply left out; it never blocks the rest of the call screen.
const TIMEOUT_MS = 5000

export function CareTypeBadge({ type, className = '' }: { type: string | null | undefined; className?: string }) {
  const style = careTypeStyle(type)
  if (!style) return null
  return (
    <span className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold ${style.tone} ${className}`}>
      {style.label}
    </span>
  )
}

export default function CareTypeCard({ patientId, variant = 'panel' }: { patientId: number | null; variant?: 'panel' | 'page' }) {
  const [state, setState] = useState<{ id: number; info: CareTypeInfo | null } | null>(null)

  useEffect(() => {
    if (!patientId) return
    let active = true
    withTimeout(supabase.rpc('get_patient_care_types', { p_patient_ids: [patientId] }), TIMEOUT_MS, 'Care type timed out')
      .then(({ data, error }) => {
        if (!active) return
        setState({ id: patientId, info: error ? null : parseCareTypes(data).get(patientId) ?? null })
      })
      .catch(() => { if (active) setState({ id: patientId, info: null }) })
    return () => { active = false }
  }, [patientId])

  const info = state && state.id === patientId ? state.info : null
  if (!patientId || !info) return null
  const tips = info.talk_tips ?? []

  return (
    <section
      aria-label="Care type"
      className={`rounded-md border border-slate-200 bg-white ${variant === 'page' ? 'p-3 mb-4' : 'p-2.5 mb-3'}`}
    >
      <div className="flex items-center gap-2 flex-wrap">
        <CareTypeBadge type={info.care_type} />
        <span className="text-xs font-semibold text-slate-700">{info.label || careTypeStyle(info.care_type)?.label}</span>
      </div>
      {info.summary && <p className="mt-1 text-xs text-slate-600">{info.summary}</p>}
      {tips.length > 0 && (
        <div className="mt-2">
          <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">How to talk to them</div>
          <ul className="mt-1 list-disc pl-4 space-y-0.5 text-xs text-slate-700">
            {tips.map((t) => <li key={t}>{t}</li>)}
          </ul>
        </div>
      )}
    </section>
  )
}
