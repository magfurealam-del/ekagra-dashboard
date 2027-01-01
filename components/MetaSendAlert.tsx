'use client'
import { useEffect, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { useAuth } from '@/lib/AuthContext'

// Admin-only banner when sending call center results to Meta has a problem.
// Reads public.meta_send_health() once per page load and every 15 minutes.
// Never blocks the page: it shows nothing while loading, on a timeout or on any error.

type Health = {
  level: 'ok' | 'warning' | 'error'
  issues: { level: string; text: string }[]
  last_send_at?: string | null
  sent_last_24h?: number
}

export default function MetaSendAlert() {
  const { isAdmin } = useAuth()
  const [health, setHealth] = useState<Health | null>(null)
  const [hidden, setHidden] = useState(false)

  useEffect(() => {
    if (!isAdmin) return
    let alive = true
    const load = async () => {
      try {
        const res = await Promise.race([
          supabase.rpc('meta_send_health'),
          new Promise<{ data: null; error: Error }>((resolve) =>
            setTimeout(() => resolve({ data: null, error: new Error('timeout') }), 5000)),
        ])
        if (alive && !res.error && res.data) setHealth(res.data as Health)
      } catch {
        /* ignore: the alert must never break the page */
      }
    }
    load()
    const t = setInterval(load, 15 * 60_000)
    return () => { alive = false; clearInterval(t) }
  }, [isAdmin])

  if (!isAdmin || hidden || !health || health.level === 'ok' || !health.issues?.length) return null
  const error = health.level === 'error'
  return (
    <div
      role="alert"
      className={`mb-4 flex items-start gap-3 rounded-lg border px-4 py-3 text-sm ${
        error ? 'border-red-300 bg-red-50 text-red-900' : 'border-amber-300 bg-amber-50 text-amber-900'
      }`}
    >
      <div className="flex-1">
        <p className="font-medium">{error ? 'Sending to Meta has a problem' : 'Sending to Meta needs a look'}</p>
        <ul className="mt-1 list-disc pl-5">
          {health.issues.map((i, n) => <li key={n}>{i.text}</li>)}
        </ul>
        {health.last_send_at && (
          <p className="mt-1 text-xs opacity-80">
            Last send {new Date(health.last_send_at).toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', dateStyle: 'medium', timeStyle: 'short' })}
            {typeof health.sent_last_24h === 'number' ? `, ${health.sent_last_24h} events sent in the last 24 hours` : ''}
          </p>
        )}
      </div>
      <button type="button" onClick={() => setHidden(true)} className="text-xs underline" aria-label="Hide this alert until the page reloads">
        Hide
      </button>
    </div>
  )
}
