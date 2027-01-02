import { NextResponse } from 'next/server'

// Vercel Cron: every 5 minutes, asks the Supabase zernio-inbox-sync function to
// pull new Zernio chats and messages. The Zernio key stays in Supabase only.
// Vercel runs crons on production deployments only.

export const runtime = 'nodejs'
export const maxDuration = 120

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) return NextResponse.json({ error: 'Server settings are missing.' }, { status: 503 })
  try {
    const response = await fetch(`${url}/functions/v1/zernio-inbox-sync`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(115_000),
    })
    const result = await response.json().catch(() => ({}))
    console.info('[zernio-sync]', { status: response.status, ...result })
    return NextResponse.json(result, { status: response.ok ? 200 : 502, headers: { 'Cache-Control': 'no-store' } })
  } catch {
    console.error('[zernio-sync] sync did not answer')
    return NextResponse.json({ error: 'sync_timeout' }, { status: 504 })
  }
}
