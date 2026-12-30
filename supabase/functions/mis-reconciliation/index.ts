import { createHmac, timingSafeEqual } from 'node:crypto'
import { Buffer } from 'node:buffer'
import postgres from 'postgres'
import { runMisCloudTick, type CloudState } from '../../../lib/mis-upload/cloud-batch6.ts'
import { parseWorkerMetrics } from '../../../lib/mis-upload/worker-health.ts'

const projectRef = 'youqgrwovfyqqsnbtcnm'
const projectUrl = `https://${projectRef}.supabase.co`
const region = 'ap-northeast-1'
const procedures = {
  begin: 'begin',
  repair: { step: 'step', finish: 'finish' },
  publication: { step: 'step', finish: 'finish' },
  intake: { step: 'step', finish: 'finish' },
  defer: 'defer',
}

function authorized(request: Request) {
  const key = Deno.env.get('MIS_RECONCILIATION_SIGNER')
  const tick = request.headers.get('x-mis-tick') ?? ''
  const mode = request.headers.get('x-mis-mode')
  const signature = request.headers.get('x-mis-signature') ?? ''
  if (!key || !/^\d{10}$/.test(tick) || !/^[a-f0-9]{64}$/.test(signature) || (mode !== 'probe' && mode !== 'run')) return false
  if (Math.abs(Date.now() / 1000 - Number(tick)) > 75) return false
  const expected = createHmac('sha256', key).update(`mis-reconciliation:${mode}:${tick}`).digest()
  return timingSafeEqual(Buffer.from(signature, 'hex'), expected)
}

async function readMetrics() {
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!key) throw new Error('metrics_credential_unavailable')
  const response = await fetch(`${projectUrl}/customer/v1/privileged/metrics`, {
    headers: { authorization: `Basic ${Buffer.from(`service_role:${key}`).toString('base64')}` },
    signal: AbortSignal.timeout(7_000), cache: 'no-store',
  })
  if (!response.ok) throw new Error('metrics_unavailable')
  const metrics = parseWorkerMetrics(await response.text())
  if (!metrics) throw new Error('metrics_unavailable')
  return metrics
}

Deno.serve(async request => {
  const deadline = Date.now() + 48_000
  if (request.method !== 'POST') return new Response(null, { status: 405 })
  if (!authorized(request)) return new Response(null, { status: 403 })
  if (Deno.env.get('SB_REGION') !== region || Deno.env.get('SUPABASE_URL') !== projectUrl) {
    return Response.json({ status: 'wrong_region_or_project' }, { status: 503 })
  }
  let input: URL
  try { input = new URL(Deno.env.get('MIS_RECONCILIATION_WRITER_URL') ?? '') } catch {
    return Response.json({ status: 'invalid_writer_configuration' }, { status: 503 })
  }
  const ca = Deno.env.get('MIS_RECONCILIATION_CA_B64')
  if (!ca || input.protocol !== 'postgresql:' || input.username !== `mis_reconciliation_writer.${projectRef}` || !input.password ||
      !/^aws-\d+-ap-northeast-1\.pooler\.supabase\.com$/.test(input.hostname) || input.port !== '5432' ||
      input.pathname !== '/postgres' || input.search || input.hash) {
    return Response.json({ status: 'invalid_writer_configuration' }, { status: 503 })
  }
  const database = postgres(input.toString(), { ssl: { ca: Buffer.from(ca, 'base64').toString('utf8'),
    rejectUnauthorized: true, servername: input.hostname }, max: 1, connect_timeout: 7, idle_timeout: 20, prepare: false, onnotice: () => {} })
  try {
    const [scope] = await database`select current_user as actor,current_setting('statement_timeout') as timeout,
      pg_try_advisory_lock(806731,7061) as locked`
    if (scope.actor !== 'mis_reconciliation_writer' || scope.timeout !== '10s') return Response.json({ status: 'wrong_writer' }, { status: 503 })
    if (!scope.locked) return Response.json({ status: 'busy' })
    const [row] = await database`select public.mis_reconciliation_state() as state`
    const reconciliation = row.state as CloudState & { batchId: number | null }
    if (request.headers.get('x-mis-mode') === 'probe') {
      const health = await readMetrics()
      const [read] = await database`select public.mis_cloud_intake_state() as state`
      return Response.json({ status: 'probe_passed', cloudState: reconciliation.status,
        intakeEnabled: read.state.intakeEnabled, diskCounters: health.diskBusySeconds.size })
    }
    const batchId = reconciliation.status === 'enabled' ? reconciliation.batchId : null
    let state: CloudState = reconciliation
    let parseId: string | null = null
    if (!batchId) {
      const [read] = await database`select public.mis_cloud_intake_state() as state`
      const intake = read.state as CloudState & { parseId: string | null }
      if (intake.status !== 'enabled' || !intake.parseId) return Response.json({ status: reconciliation.status })
      state = intake
      parseId = intake.parseId
    }
    const result = await runMisCloudTick({
      state, readMetrics, deadline, now: Date.now, sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), lease: crypto.randomUUID(),
      hasLockWait: async () => {
        const [result] = await database`select exists(select 1 from pg_catalog.pg_locks
          where not granted and (database is null or database=(select oid from pg_catalog.pg_database where datname=current_database()))) as waiting`
        return result.waiting
      },
      rpc: async (name, lease, failure) => {
        try {
          if (parseId) {
            if (name === 'begin') return { status: 'leased', phase: 'intake' }
            if (name === 'finish') return { status: 'advanced' }
            if (name === 'defer') return { status: 'deferred' }
            const [reply] = await database`select public.mis_cloud_intake_step(${parseId}) as result`
            return reply.result
          }
          const [reply] = await database`select public.mis_reconciliation_tick(${batchId},${lease},${name},${failure ?? null}) as result`
          return reply.result
        } catch (error) {
          const code = (error as { code?: string }).code
          if (code === '55P03' || code === '40P01') return { status: 'retry', reason: 'shared_lock_contention' }
          if (code === '57014') return { status: 'retry', reason: 'database_statement_timeout' }
          if (code === '23514') return { status: 'paused', reason: 'database_integrity_check' }
          throw error
        }
      },
      save: async (observation, status, reason) => {
        const metrics = observation ? database.json(observation) : null
        if (parseId) {
          await database`select public.mis_cloud_intake_state(${parseId},${metrics},${status},${reason})`
        } else {
          await database`select public.mis_reconciliation_state(${batchId},${metrics},${status},${reason})`
        }
      },
    }, procedures)
    console.log(JSON.stringify({ batchId, work: parseId ? 'intake' : 'reconciliation', ...result }))
    return Response.json(result)
  } catch (error) {
    const value = error as { code?: string }
    const code = typeof value.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(value.code) ? value.code : 'UNAVAILABLE'
    console.warn(JSON.stringify({ status: 'interrupted', code }))
    return Response.json({ status: 'interrupted', code }, { status: 503 })
  } finally {
    await database.end({ timeout: 2 })
  }
})
