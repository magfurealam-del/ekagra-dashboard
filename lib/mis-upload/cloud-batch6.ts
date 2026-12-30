import { checkWorkerMetrics, type WorkerMetrics } from './worker-health.ts'

type MetricSample = Omit<WorkerMetrics, 'diskBusySeconds'> & { disks: Array<[string, number]> }
export type CloudObservation = { sample: MetricSample; observedAt: number; healthyAt: number | null }
export type CloudState = { status: string; observation: CloudObservation | null; batchIsCurrent: boolean }
type Phase = 'intake' | 'repair' | 'publication'
type Reply = { status: string; reason?: string | null; phase?: Phase; verified?: number; recoveredInterruptedTick?: boolean }
type Procedures = {
  begin: string
  repair: { step: string; finish: string }
  publication: { step: string; finish: string }
  intake?: { step: string; finish: string }
  defer: string
  scopeChangedReason?: string
}
type Options = {
  state: CloudState
  readMetrics: () => Promise<WorkerMetrics>
  hasLockWait: () => Promise<boolean>
  rpc: (name: string, lease: string, failure?: string | null) => Promise<Reply>
  save: (observation: CloudObservation | null, status: 'enabled' | 'held' | 'published', reason: string | null) => Promise<void>
  deadline: number
  now: () => number
  sleep: (ms: number) => Promise<void>
  lease: string
}

const METRIC_AGE_MS = 75_000
const METRIC_WINDOW_MAX_SECONDS = 90
const HEALTH_INTERVAL_MS = 10_000
const WARMUP_RECHECK_MS = 12_000
const CLOSE_RESERVE_MS = 17_000
const INVOICE_GAP_MS = 100

export function observeCloudMetrics(before: CloudObservation | null, after: WorkerMetrics, now: number) {
  const { diskBusySeconds, ...counters } = after
  const sample = { ...counters, disks: [...diskBusySeconds] }
  const warmingUp = { status: 'waiting', observation: { sample, observedAt: now, healthyAt: null } } as const
  if (!before) return warmingUp
  const { disks, ...previous } = before.sample
  const result = checkWorkerMetrics({ ...previous, diskBusySeconds: new Map(disks) }, after, true)
  if (result.status === 'held') return { ...result, observation: warmingUp.observation }
  if (result.status === 'healthy') {
    const interval = (sample.total - previous.total) / sample.cpuCount
    if (interval > METRIC_WINDOW_MAX_SECONDS) return warmingUp
    return { status: 'healthy', observation: { sample, observedAt: now, healthyAt: now } } as const
  }
  if (now - (before.healthyAt ?? before.observedAt) >= METRIC_AGE_MS) {
    return warmingUp
  }
  return { status: before.healthyAt === null ? 'waiting' : 'healthy', observation: before } as const
}

class CloudHold extends Error {}
class CloudHealthPause extends Error {}

export function runBatch6CloudTick(options: Options) {
  return runMisCloudTick(options, {
    begin: 'begin_mis_batch6_cloud_tick',
    repair: { step: 'run_mis_batch6_repair_invoice', finish: 'finish_mis_batch6_repair' },
    publication: { step: 'run_mis_daily_publication_page', finish: 'finish_mis_daily_publication' },
    defer: 'defer_mis_batch6_cloud_tick',
    scopeChangedReason: 'batch6_scope_changed',
  })
}

export async function runMisCloudTick(options: Options, procedures: Procedures) {
  const { state, readMetrics, hasLockWait, rpc, save, deadline, now, sleep, lease } = options
  let observation = state.observation
  const hold = async (reason: string) => {
    await save(observation, 'held', reason)
    return { status: 'held', reason }
  }
  const pause = async (reason: string) => {
    if (observation) observation = { ...observation, healthyAt: null }
    await save(observation, 'enabled', reason)
    return { status: 'paused', reason }
  }
  if (state.status !== 'enabled') return { status: state.status }
  if (!state.batchIsCurrent) return hold(procedures.scopeChangedReason ?? 'mis_batch_scope_changed')

  let nextHealth = 0
  const check = async () => {
    let metrics: WorkerMetrics
    try {
      metrics = await readMetrics()
    } catch {
      observation = null
      throw new CloudHealthPause('validation_metrics_unavailable')
    }
    const result = observeCloudMetrics(observation, metrics, now())
    observation = result.observation
    if (result.status === 'held') throw new CloudHealthPause(result.reason)
    if (result.status === 'waiting') throw new CloudHealthPause('waiting_for_fresh_disk_metrics')
    if (await hasLockWait()) {
      observation = { ...observation, healthyAt: null }
      throw new CloudHealthPause('shared_lock_contention')
    }
    nextHealth = now() + HEALTH_INTERVAL_MS
  }
  const checkBeforeStarting = async () => {
    try {
      await check()
    } catch (error) {
      if (!(error instanceof CloudHealthPause) || error.message !== 'waiting_for_fresh_disk_metrics' ||
          now() + WARMUP_RECHECK_MS + CLOSE_RESERVE_MS >= deadline) throw error
      // The metrics exporter can refresh just after a minute-aligned cron tick.
      await sleep(WARMUP_RECHECK_MS)
      await check()
    }
  }
  try {
    await checkBeforeStarting()
  } catch (error) {
    if (error instanceof CloudHealthPause) return pause(error.message)
    throw error
  }

  const started = await rpc(procedures.begin, lease)
  if (started.status === 'published') {
    await save(observation, 'published', null)
    return { status: 'published' }
  }
  if (started.status === 'busy') {
    await save(observation, 'enabled', null)
    return { status: 'busy' }
  }
  if (started.status === 'retry') return pause(started.reason ?? 'database_unavailable')
  const phase = started.phase
  const phaseProcedures = phase ? procedures[phase] : undefined
  if (started.status !== 'leased' || !phase || !phaseProcedures) {
    return hold(started.reason ?? started.status)
  }

  const { step, finish } = phaseProcedures
  const isInvoiceWork = phase !== 'publication'
  let verified = 0
  let failure: string | null = null
  try {
    while (now() + CLOSE_RESERVE_MS + (isInvoiceWork ? 3000 : 0) < deadline) {
      if (isInvoiceWork) await sleep(INVOICE_GAP_MS)
      if (now() >= nextHealth) await check()
      if (now() + CLOSE_RESERVE_MS >= deadline) break
      const result = await rpc(step, lease)
      verified += result.verified ?? 0
      if (result.status === 'ready') break
      if (result.status === 'retry') throw new CloudHealthPause(result.reason ?? 'database_unavailable')
      if (result.status !== (isInvoiceWork ? 'completed' : 'advanced')) {
        throw new CloudHold(result.reason ?? result.status)
      }
    }
    await check()
  } catch (error) {
    if (error instanceof CloudHealthPause) {
      const deferred = await rpc(procedures.defer, lease)
      if (deferred.status === 'deferred' || deferred.status === 'retry') return pause(error.message)
      return hold(deferred.reason ?? deferred.status)
    }
    if (!(error instanceof CloudHold)) throw error
    failure = error.message
  }
  const result = await rpc(finish, lease, failure)
  if (!failure && result.status === 'retry') return pause(result.reason ?? 'database_unavailable')
  if (failure || !['advanced', 'complete', 'published'].includes(result.status)) {
    return hold(result.reason ?? failure ?? result.status)
  }
  await save(observation, result.status === 'published' ? 'published' : 'enabled', null)
  return { status: result.status, phase, verified, recoveredInterruptedTick: Boolean(started.recoveredInterruptedTick) }
}
