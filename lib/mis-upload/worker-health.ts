const STOP_CPU_PCT = 70
const STOP_DISK_WAIT_PCT = 50
const STOP_DISK_UTILIZATION_PCT = 50

export type WorkerMetrics = {
  total: number
  idle: number
  wait: number
  cpuCount: number
  diskBusySeconds: ReadonlyMap<string, number>
}

export function parseWorkerMetrics(raw: string): WorkerMetrics | null {
  const diskBusySeconds = new Map<string, number>()
  const idleCpus = new Set<string>()
  const waitingCpus = new Set<string>()
  let total = 0
  let idle = 0
  let wait = 0

  for (const [, name, labels, rawValue] of raw.matchAll(
    /^(node_cpu_seconds_total|node_disk_io_time_seconds_total)\{([^{}\r\n]+)\}[ \t]+([^\s]+)[ \t]*\r?$/gm,
  )) {
    const value = Number(rawValue)
    if (name === 'node_disk_io_time_seconds_total') {
      const device = /(?:^|,)device="([\w.\-]+)"(?:,|$)/.exec(labels)?.[1]
      if (device && !/^(?:loop|ram|zram|fd|sr)\d+$/.test(device)) diskBusySeconds.set(device, value)
      continue
    }

    const cpu = /(?:^|,)cpu="(\d+)"(?:,|$)/.exec(labels)?.[1]
    const mode = /(?:^|,)mode="([a-z_]+)"(?:,|$)/.exec(labels)?.[1]
    if (!cpu || !mode || mode === 'guest' || mode === 'guest_nice') continue
    if (!Number.isFinite(value) || value < 0) return null
    total += value
    if (mode === 'idle') {
      idle += value
      idleCpus.add(cpu)
    } else if (mode === 'iowait') {
      wait += value
      waitingCpus.add(cpu)
    }
  }

  if (total <= 0 || idleCpus.size === 0 || waitingCpus.size !== idleCpus.size ||
      [...idleCpus].some(cpu => !waitingCpus.has(cpu))) return null
  return { total, idle, wait, cpuCount: idleCpus.size, diskBusySeconds }
}

export function checkWorkerMetrics(before: WorkerMetrics, after: WorkerMetrics, includeDisk: boolean) {
  const total = after.total - before.total
  const idle = after.idle - before.idle
  const wait = after.wait - before.wait
  if (before.cpuCount !== after.cpuCount || total < 0 || idle < 0 || wait < 0 || idle + wait > total + 0.01) {
    return { status: 'held', reason: 'cpu_unavailable' } as const
  }

  let busiestDiskSeconds = 0
  if (includeDisk) {
    if (!before.diskBusySeconds.size || before.diskBusySeconds.size !== after.diskBusySeconds.size) {
      return { status: 'held', reason: 'disk_utilization_unavailable' } as const
    }
    for (const [device, previous] of before.diskBusySeconds) {
      const current = after.diskBusySeconds.get(device)
      if (current === undefined || !Number.isFinite(previous) || !Number.isFinite(current) || previous < 0 || current < previous) {
        return { status: 'held', reason: 'disk_utilization_unavailable' } as const
      }
      busiestDiskSeconds = Math.max(busiestDiskSeconds, current - previous)
    }
  }

  // The sum of per-CPU counters advances once per CPU per second in the same scrape as disk IO.
  const elapsed = total / after.cpuCount
  if (total === 0 || (includeDisk && elapsed < 5)) return { status: 'waiting' } as const
  if (includeDisk && 100 * busiestDiskSeconds / elapsed >= STOP_DISK_UTILIZATION_PCT) {
    return { status: 'held', reason: 'disk_utilization_threshold' } as const
  }
  if (100 * wait / total >= STOP_DISK_WAIT_PCT) return { status: 'held', reason: 'disk_wait_threshold' } as const
  if (100 * (total - idle - wait) / total >= STOP_CPU_PCT) return { status: 'held', reason: 'active_cpu_threshold' } as const
  return { status: 'healthy' } as const
}
