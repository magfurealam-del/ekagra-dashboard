import { NextResponse } from 'next/server'
import { requireActiveAdmin } from '@/lib/server/mis-upload-admin'

// Status of the call center → Meta (via Zernio) conversion feed, and a way for
// an admin to preview the payload or send a small test batch. Live sending is
// never started from here: it runs from the daily schedule once turned on.

export const runtime = 'nodejs'
export const maxDuration = 60
const headers = { 'Cache-Control': 'private, no-store', 'Vary': 'Authorization' }
const fail = (error: string, status: number) => NextResponse.json({ error }, { status, headers })

type QueueRow = {
  event_name: string
  status: string
  excluded: boolean
  test_sent_at: string | null
  sent_at: string | null
  delivered_at: string | null
  event_time: string
  error_message: string | null
}

export async function GET(request: Request) {
  const auth = await requireActiveAdmin(request)
  if ('response' in auth) return auth.response
  const { data, error } = await auth.admin
    .from('meta_offline_conversion_queue')
    .select('event_name,status,excluded,test_sent_at,sent_at,delivered_at,event_time,error_message')
    .eq('source_path', 'call_center')
    .order('event_time', { ascending: false })
    .limit(5000)
  if (error) return fail('Unable to read the conversion queue.', 503)
  const rows = (data ?? []) as QueueRow[]
  const events = ['Lead', 'Schedule', 'Purchase'].map((name) => {
    const mine = rows.filter((r) => r.event_name === name)
    return {
      event: name,
      waiting: mine.filter((r) => r.status === 'pending' && !r.excluded).length,
      sent: mine.filter((r) => r.status === 'sent').length,
      delivered: mine.filter((r) => r.delivered_at).length,
      failed: mine.filter((r) => r.status === 'failed').length,
      tooOld: mine.filter((r) => r.excluded).length,
      tested: mine.filter((r) => r.test_sent_at).length,
      newest: mine[0]?.event_time ?? null,
    }
  })
  const errors = Object.entries(
    rows.filter((r) => r.status === 'failed' && r.error_message)
      .reduce<Record<string, number>>((m, r) => { m[r.error_message as string] = (m[r.error_message as string] ?? 0) + 1; return m }, {}),
  ).map(([reason, count]) => ({ reason, count }))
  const lastSent = rows.map((r) => r.sent_at).filter(Boolean).sort().at(-1) ?? null
  return NextResponse.json({ events, errors, lastSent }, { headers })
}

export async function POST(request: Request) {
  const auth = await requireActiveAdmin(request)
  if ('response' in auth) return auth.response
  let body: { mode?: string }
  try { body = await request.json() } catch { return fail('Invalid request.', 400) }
  if (body.mode !== 'dry_run' && body.mode !== 'test') return fail('Only a preview or a test batch can be started here.', 400)
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) return fail('Server settings are missing.', 503)
  try {
    const response = await fetch(`${url}/functions/v1/meta-conversions-send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: body.mode, limit: body.mode === 'test' ? 10 : 1000 }),
      signal: AbortSignal.timeout(50_000),
    })
    const result = await response.json().catch(() => ({}))
    return NextResponse.json(result, { status: response.ok ? 200 : response.status, headers })
  } catch {
    return fail('The sender did not answer. Try again in a minute.', 504)
  }
}
