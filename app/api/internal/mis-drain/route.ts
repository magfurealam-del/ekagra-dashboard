import { NextResponse } from 'next/server'
import { waitUntil } from '@vercel/functions'
import { ingestionEnabled, runMisGateway } from '@/lib/server/mis-gateway-worker'

export const runtime = 'nodejs'
export const maxDuration = 300

const CONTINUATION_PAUSE_MS = 15_000

function deploymentBase() {
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`
  return 'http://localhost:3000'
}

async function scheduleContinuation(forceDaytime: boolean) {
  try {
    const jitterMs = Math.floor(Math.random() * 10_000)
    await new Promise((resolve) => setTimeout(resolve, CONTINUATION_PAUSE_MS + jitterMs))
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
  } catch {
    console.error('[mis-drain] continuation request failed')
  }
}

function startDrain(forceDaytime: boolean) {
  // Return promptly so the previous invocation can hand off without waiting
  // for another whole chunk within its own execution budget.
  waitUntil((async () => {
    try {
      const result = await runMisGateway(forceDaytime)
      if (result.status === 'paused' || result.status === 'invalid_lease') {
        console.error('[mis-drain] paused', { reason: result.reason ?? result.status, verified: result.verified })
      } else if (result.verified) {
        console.info('[mis-drain] validated', { invoices: result.verified })
      }
      if (result.continue) await scheduleContinuation(forceDaytime)
    } catch {
      // An interrupted lease pauses the scheduled worker when it expires.
      console.error('[mis-drain] chunk interrupted')
    }
  })())
  return NextResponse.json({ status: 'accepted' }, { status: 202, headers: { 'Cache-Control': 'no-store' } })
}

export async function POST(request: Request) {
  const token = request.headers.get('x-mis-drain-token')
  if (!token || token !== process.env.MIS_DRAIN_TOKEN || !ingestionEnabled()) {
    return NextResponse.json({ status: 'skip' })
  }

  return startDrain(request.headers.get('x-mis-force-daytime') === 'true')
}

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  if (!ingestionEnabled()) return NextResponse.json({ status: 'skip' })

  return startDrain(false)
}
