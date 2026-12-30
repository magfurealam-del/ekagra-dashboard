import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runMisCloudTick, type CloudObservation } from './cloud-batch6.ts'

const procedures = {
  begin: 'begin',
  intake: { step: 'step', finish: 'finish' },
  repair: { step: 'step', finish: 'finish' },
  publication: { step: 'step', finish: 'finish' },
  defer: 'defer',
}

test('invoice work runs with short pacing only after fresh healthy metrics', async () => {
  let time = 0
  let metricsRead = 0
  let steps = 0
  const sleeps: number[] = []
  const calls: string[] = []
  const result = await runMisCloudTick({
    state: { status: 'enabled', observation: null, batchIsCurrent: true },
    deadline: 48_000,
    now: () => time,
    sleep: async ms => { sleeps.push(ms); time += ms },
    lease: 'test-lease',
    readMetrics: async () => {
      metricsRead += 1
      return { total: 100 + metricsRead * 12, idle: 95 + metricsRead * 11.4,
        wait: 0, cpuCount: 1, diskBusySeconds: new Map([['disk', metricsRead * 0.1]]) }
    },
    hasLockWait: async () => false,
    rpc: async name => {
      calls.push(name)
      if (name === 'begin') return { status: 'leased', phase: 'intake' }
      if (name === 'finish') return { status: 'advanced' }
      steps += 1
      return steps <= 3 ? { status: 'completed', verified: 1 } : { status: 'ready' }
    },
    save: async () => {},
  }, procedures)
  assert.deepEqual(result, { status: 'advanced', phase: 'intake', verified: 3, recoveredInterruptedTick: false })
  assert.deepEqual(calls, ['begin', 'step', 'step', 'step', 'step', 'finish'])
  assert.deepEqual(sleeps, [12_000, 100, 100, 100, 100])
  assert.ok(metricsRead >= 2)
})

test('a shared database lock pauses work before starting an invoice', async () => {
  let time = 0
  let metricsRead = 0
  let rpcCalled = false
  let savedReason: string | null = null
  const result = await runMisCloudTick({
    state: { status: 'enabled', observation: null, batchIsCurrent: true },
    deadline: 48_000,
    now: () => time,
    sleep: async ms => { time += ms },
    lease: 'test-lease',
    readMetrics: async () => {
      metricsRead += 1
      return { total: 100 + metricsRead * 12, idle: 95 + metricsRead * 11.4,
        wait: 0, cpuCount: 1, diskBusySeconds: new Map([['disk', metricsRead * 0.1]]) }
    },
    hasLockWait: async () => true,
    rpc: async () => { rpcCalled = true; return { status: 'leased', phase: 'intake' } },
    save: async (_observation, _status, reason) => { savedReason = reason },
  }, procedures)
  assert.deepEqual(result, { status: 'paused', reason: 'shared_lock_contention' })
  assert.equal(savedReason, 'shared_lock_contention')
  assert.equal(rpcCalled, false)
})

test('disk pressure pauses a tick and the next healthy tick resumes automatically', async () => {
  const initial = { sample: { total: 100, idle: 95, wait: 0, cpuCount: 1, disks: [['disk', 0] as [string, number]] },
    observedAt: 0, healthyAt: 0 }
  let saved: CloudObservation = initial
  let calls = 0
  const options = (diskBusy: number, total: number, idle: number) => ({
    state: { status: 'enabled', observation: saved, batchIsCurrent: true },
    deadline: 60_000,
    now: () => 12_000,
    sleep: async (_ms: number) => {},
    lease: 'test-lease',
    readMetrics: async () => ({ total, idle, wait: 0, cpuCount: 1,
      diskBusySeconds: new Map([['disk', diskBusy]]) }),
    hasLockWait: async () => false,
    rpc: async (name: string) => {
      calls += 1
      return name === 'begin' ? { status: 'leased', phase: 'intake' as const } :
        name === 'step' ? { status: 'ready' } : { status: 'advanced' }
    },
    save: async (observation: CloudObservation | null) => { if (observation) saved = observation },
  })
  const paused = await runMisCloudTick(options(8, 112, 106.4), procedures)
  assert.deepEqual(paused, { status: 'paused', reason: 'disk_utilization_threshold' })
  assert.equal(calls, 0)
  assert.equal(saved.healthyAt, null)

  const resumed = await runMisCloudTick(options(8.1, 124, 117.8), procedures)
  assert.equal(resumed.status, 'advanced')
  assert.ok(calls > 0)
})
