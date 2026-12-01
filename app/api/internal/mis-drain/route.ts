import { NextResponse } from 'next/server'
import { waitUntil } from '@vercel/functions'
import { ingestionEnabled, MisGatewayRpcError, runMisGateway } from '@/lib/server/mis-gateway-worker'

export const runtime = 'nodejs'
export const maxDuration = 300

// Per-invoice retries already have database backoff. Successful chunks also
// pause before continuing so MIS imports do not monopolize Postgres.
const ADVANCING = new Set(['completed', 'superseded', 'advanced', 'retry', 'failed'])
const CONTINUATION_PAUSE_MS = 15_000
const RETRY_PAUSE_MS = 60_000

function deploymentBase() {
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`
  return 'http://localhost:3000'
}

function databaseUnavailable(route: 'cron' | 'post', error: unknown) {
  const details = error instanceof MisGatewayRpcError
    ? { code: error.code, upstreamStatus: error.status }
    : { code: 'worker_error', upstreamStatus: null }
  console.error(`[mis-drain] ${route} paused after Supabase RPC failure`, details)
  return NextResponse.json(
    { status: 'deferred', reason: 'database_unavailable' },
    { status: 503, headers: { 'Retry-After': '600', 'Cache-Control': 'no-store' } },
  )
}

function scheduleContinuation(forceDaytime: boolean, pauseMs = CONTINUATION_PAUSE_MS) {
  waitUntil((async () => {
    const jitterMs = Math.floor(Math.random() * 10_000)
    await new Promise((resolve) => setTimeout(resolve, pauseMs + jitterMs))
    const response = await fetch(`${deploymentBase()}/api/internal/mis-drain`, {
      method: 'POST',
      headers: {
        'x-mis-drain-token': process.env.MIS_DRAIN_TOKEN ?? '',
        ...(forceDaytime ? { 'x-mis-force-daytime': 'true' } : {}),
      },
    })
    if (!response.ok) {
      console.error('[mis-drain] continuation deferred', { status: response.status })
    }
  })().catch(() => {
    console.error('[mis-drain] continuation request failed')
  }))
}

export async function POST(request: Request) {
  const token = request.headers.get('x-mis-drain-token')
  if (!token || token !== process.env.MIS_DRAIN_TOKEN || !ingestionEnabled()) {
    return NextResponse.json({ status: 'skip' })
  }

  const forceDaytime = request.headers.get('x-mis-force-daytime') === 'true'
  let result
  try {
    result = await runMisGateway(forceDaytime)
  } catch (error) {
    // Do not self-chain after an upstream failure. The scheduled invocation
    // will try again after the ten-minute circuit-breaker window.
    return databaseUnavailable('post', error)
  }

  if (ADVANCING.has(result.last?.status ?? '')) {
    scheduleContinuation(forceDaytime, result.last?.status === 'retry' ? RETRY_PAUSE_MS : CONTINUATION_PAUSE_MS)
  }
  return NextResponse.json({ ticks: result.ticks, elapsedMs: result.elapsedMs, last: result.last })
}

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  if (!ingestionEnabled()) return NextResponse.json({ status: 'skip' })

  let result
  try {
    result = await runMisGateway()
  } catch (error) {
    return databaseUnavailable('cron', error)
  }
  if (ADVANCING.has(result.last?.status ?? '')) {
    scheduleContinuation(false, result.last?.status === 'retry' ? RETRY_PAUSE_MS : CONTINUATION_PAUSE_MS)
  }
  return NextResponse.json({ ticks: result.ticks, elapsedMs: result.elapsedMs, last: result.last })
}
