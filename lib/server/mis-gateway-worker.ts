import 'server-only'

import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getAdminSupabase } from './mis-upload-admin'

const CHUNK_SIZE = 10
const INVOICE_GAP_MS = 3_000
const RPC_DEADLINE_MS = 12_000
const CHUNK_BUDGET_MS = 260_000
const CPU_CHECK_LIMIT_MS = 110_000
const STOP_CPU_PCT = 70
const STOP_DISK_WAIT_PCT = 50
const CALL_CENTER_DEADLINE_MS = 5_000
const PROGRESS = new Set(['completed', 'superseded'])
const INACTIVE = new Set(['busy', 'awaiting_jobs', 'awaiting_enqueue', 'outside_overnight_window', 'invoice_queue_complete'])

type WorkerReply = { status: string; reason?: string; verified?: number }
type CpuCounters = { total: number; idle: number; wait: number }

class WorkerHold extends Error {
  constructor(readonly reason: string) {
    super(reason)
  }
}

export function ingestionEnabled() {
  return process.env.MIS_INGESTION_ENABLED === 'true'
}

export function misDrainUrl() {
  const productionHost = process.env.VERCEL_ENV === 'production' ? process.env.VERCEL_PROJECT_PRODUCTION_URL : undefined
  const host = productionHost || process.env.VERCEL_URL
  return new URL('/api/internal/mis-drain', host ? `https://${host}` : 'http://localhost:3000')
}

export async function kickDrain(forceDaytime = false) {
  await fetch(misDrainUrl(), {
    method: 'POST',
    headers: {
      'x-mis-drain-token': process.env.MIS_DRAIN_TOKEN ?? '',
      ...(forceDaytime ? { 'x-mis-force-daytime': 'true' } : {}),
    },
  }).catch(() => {})
}

async function workerRpc(admin: SupabaseClient, name: string, args: Record<string, unknown>): Promise<WorkerReply> {
  const { data, error } = await admin.rpc(name, args).abortSignal(AbortSignal.timeout(RPC_DEADLINE_MS))
  if (error) throw new WorkerHold('database_unavailable')
  if (typeof data?.status !== 'string') throw new WorkerHold('invalid_worker_reply')
  return data
}

async function checkCallCenter(admin: SupabaseClient) {
  const auth = fetch(new URL('/auth/v1/admin/users?page=1&per_page=1', process.env.NEXT_PUBLIC_SUPABASE_URL), {
    headers: {
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
      authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''}`,
    },
    signal: AbortSignal.timeout(CALL_CENTER_DEADLINE_MS),
    cache: 'no-store',
  }).then(async (response) => {
    await response.body?.cancel()
    if (!response.ok) throw new WorkerHold('call_center_unavailable')
  })
  try {
    const [, queue] = await Promise.all([
      auth,
      admin.from('outgoing_call_sheet_view').select('attempt_id').eq('attempt_status', 'pending')
        .limit(1).abortSignal(AbortSignal.timeout(CALL_CENTER_DEADLINE_MS)),
    ])
    if (queue.error) throw new WorkerHold('call_center_unavailable')
  } catch {
    throw new WorkerHold('call_center_unavailable')
  }
}

async function readCpu(): Promise<CpuCounters> {
  try {
    const credential = Buffer.from(`service_role:${process.env.SUPABASE_SERVICE_ROLE_KEY ?? ''}`).toString('base64')
    const response = await fetch(new URL('/customer/v1/privileged/metrics', process.env.NEXT_PUBLIC_SUPABASE_URL), {
      headers: { authorization: `Basic ${credential}` },
      signal: AbortSignal.timeout(10_000),
      cache: 'no-store',
    })
    if (!response.ok) throw new WorkerHold('cpu_unavailable')
    const raw = await response.text()
    const counters = { total: 0, idle: 0, wait: 0 }
    let foundIdle = false
    let foundWait = false
    for (const [, mode, value] of raw.matchAll(/^node_cpu_seconds_total\{[^}\r\n]*mode="([^"]+)"[^}\r\n]*\}\s+([0-9.eE+-]+)[ \t]*\r?$/gm)) {
      if (mode === 'guest' || mode === 'guest_nice') continue
      const seconds = Number(value)
      if (!Number.isFinite(seconds) || seconds < 0) throw new WorkerHold('cpu_unavailable')
      counters.total += seconds
      if (mode === 'idle') {
        counters.idle += seconds
        foundIdle = true
      }
      if (mode === 'iowait') {
        counters.wait += seconds
        foundWait = true
      }
    }
    if (!foundIdle || !foundWait || counters.total <= 0) throw new WorkerHold('cpu_unavailable')
    return counters
  } catch {
    throw new WorkerHold('cpu_unavailable')
  }
}

async function checkCpu(before: CpuCounters, deadline: number) {
  const stopAt = Math.min(deadline, Date.now() + CPU_CHECK_LIMIT_MS)
  while (Date.now() + 10_000 < stopAt) {
    const after = await readCpu()
    const total = after.total - before.total
    const idle = after.idle - before.idle
    const wait = after.wait - before.wait
    if (total < 0 || idle < 0 || wait < 0 || idle + wait > total + 0.01) {
      throw new WorkerHold('cpu_unavailable')
    }
    if (total > 0) {
      const busyPct = 100 * (total - idle - wait) / total
      const waitPct = 100 * wait / total
      if (busyPct >= STOP_CPU_PCT || waitPct >= STOP_DISK_WAIT_PCT) throw new WorkerHold('host_pressure')
      return after
    }
    await sleep(Math.min(20_000, Math.max(0, stopAt - Date.now() - 10_000)))
  }
  throw new WorkerHold('cpu_unavailable')
}

export async function runMisGateway(forceDaytime = false) {
  const admin = getAdminSupabase()
  const lease = randomUUID()
  const args = { p_lease_id: lease, p_force_daytime: forceDaytime }
  const deadline = Date.now() + CHUNK_BUDGET_MS
  const start = await workerRpc(admin, 'begin_mis_worker_chunk', args)
  if (start.status !== 'leased') return { ...start, verified: 0, continue: false }

  let last = 'budget_exhausted'
  let finished = 0
  let failure: string | null = null
  try {
    const before = await checkCpu(await readCpu(), deadline - 110_000)
    await checkCallCenter(admin)
    for (; finished < CHUNK_SIZE; finished++) {
      if (finished > 0) await sleep(INVOICE_GAP_MS)
      if (Date.now() + RPC_DEADLINE_MS + 25_000 >= deadline) throw new WorkerHold('budget_exhausted')
      const invoice = await workerRpc(admin, 'run_mis_worker_invoice', args)
      last = invoice.status
      if (INACTIVE.has(last)) break
      if (!PROGRESS.has(last)) throw new WorkerHold('invoice_failed')
    }
    if (finished > 0) {
      await checkCpu(before, deadline - 20_000)
      await checkCallCenter(admin)
    }
  } catch (error) {
    failure = error instanceof WorkerHold ? error.reason : 'worker_error'
  }

  const end = await workerRpc(admin, 'finish_mis_worker_chunk', { p_lease_id: lease, p_failure: failure })
  return { ...end, last, continue: end.status === 'validated' && end.verified === CHUNK_SIZE && PROGRESS.has(last) }
}
