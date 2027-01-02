import { NextResponse } from 'next/server'
import { jsonError, requireActiveAdmin } from '@/lib/server/mis-upload-admin'

export const runtime = 'nodejs'
export const maxDuration = 60

// Vercel forwards the authenticated upload to the existing Mysoft Edge
// Function. The browser never receives a service key or direct table access.
const MAX_BYTES = 3 * 1024 * 1024

export async function POST(request: Request) {
  const access = await requireActiveAdmin(request)
  if ('response' in access) return access.response

  const filename = request.headers.get('x-mysoft-filename') ?? ''
  if (!/^[^/\\\x00-\x1f\x7f]{1,251}\.csv$/i.test(filename)) return jsonError('Choose a Mysoft appointment CSV file.')
  const declaredSize = Number(request.headers.get('content-length') ?? 0)
  if (declaredSize > MAX_BYTES) return jsonError('Mysoft file exceeds the 3 MiB upload limit.', 413)

  const bytes = await request.arrayBuffer()
  if (!bytes.byteLength || bytes.byteLength > MAX_BYTES) return jsonError('Choose a Mysoft appointment CSV under 3 MiB.', 413)
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!url || !key) return jsonError('Mysoft intake is not configured.', 503)

  try {
    const target = new URL('/functions/v1/mysoft-import', url)
    const response = await fetch(target, {
      method: 'POST',
      headers: {
        Authorization: request.headers.get('authorization') ?? '',
        apikey: key,
        'Content-Type': 'text/csv',
        'x-mysoft-report': 'appointment',
        'x-mysoft-filename': encodeURIComponent(filename),
      },
      body: bytes,
      cache: 'no-store',
      signal: AbortSignal.timeout(50_000),
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok && response.status !== 202) {
      return jsonError(typeof body.error === 'string' ? body.error.replaceAll('_', ' ') : 'Mysoft staging failed.', response.status)
    }
    return NextResponse.json(body, { status: response.status, headers: { 'Cache-Control': 'no-store' } })
  } catch {
    return jsonError('Mysoft staging did not respond. Retry the same file to resume.', 503)
  }
}
