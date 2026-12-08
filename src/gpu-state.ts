import type {
  BoardSnapshot,
  HostSnapshot,
  NvidiaGpuMetrics,
  NvidiaGpuState,
  NvidiaGpuStateCounts
} from './types'

export const GPU_STATE_LABELS: Record<NvidiaGpuState, string> = {
  idle: '完全空闲',
  inefficient: '低效占卡',
  shareable: '活跃计算 · 可尝试共享',
  high_load: '高负载计算',
  saturated: '资源饱和'
}

export interface NvidiaGpuClassifyInput {
  utilPct: number
  memUtilPct: number
  usedMiB: number
  totalMiB: number
  memPct?: number
  powerW?: number
  powerLimitW?: number
  powerPct?: number
  tempC?: number
  processCount?: number
}

export interface GpuRollingStats {
  sampleCount: number
  avgUtilPct: number
  avgMemUtilPct: number
  avgPowerPct: number
  lowComputeDurationSec: number
}

export interface NvidiaGpuClassification {
  state: NvidiaGpuState
  label: string
  reason: string
  lowComputeDurationSec?: number
}

interface GpuSample {
  at: number
  utilPct: number
  memUtilPct: number
  powerPct: number
  isOccupied: boolean
}

interface GpuHistoryEntry {
  samples: GpuSample[]
  lowComputeSinceMs: number | null
  lastSeenAt: number
}

const MAX_HISTORY_SAMPLES = 6
const STALE_GAP_MS = 10 * 60 * 1000
const PRUNE_AGE_MS = 30 * 60 * 1000

function round1(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.round(n * 10) / 10
}

function fmtMiBCompact(mib: number): string {
  const gib = mib / 1024
  if (gib >= 1) return `${gib.toFixed(1)}G`
  return `${Math.round(mib)}M`
}

export function formatDurationCompact(sec: number): string {
  if (!Number.isFinite(sec) || sec < 15) return ''
  if (sec < 60) return `${Math.round(sec)}s`
  const mins = Math.floor(sec / 60)
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins > 0 ? `${hours}h${remMins}m` : `${hours}h`
}

export function computePowerPct(powerW: number, powerLimitW: number): number {
  if (!Number.isFinite(powerW) || !Number.isFinite(powerLimitW) || powerLimitW <= 0) return 0
  return round1((powerW / powerLimitW) * 100)
}

export function isGpuOccupied(usedMiB: number, memPct: number, processCount: number): boolean {
  return processCount > 0 || usedMiB >= 512 || memPct >= 2
}

export function isInstantLowCompute(
  utilPct: number,
  memUtilPct: number,
  powerPct: number,
  hasPowerLimit: boolean
): boolean {
  return utilPct <= 12 && memUtilPct <= 12 && (!hasPowerLimit || powerPct < 35)
}

export function classifyNvidiaGpu(
  input: NvidiaGpuClassifyInput,
  rolling?: GpuRollingStats
): NvidiaGpuClassification {
  const utilPct = Number.isFinite(input.utilPct) ? Math.max(0, input.utilPct) : 0
  const memUtilPct = Number.isFinite(input.memUtilPct) ? Math.max(0, input.memUtilPct) : 0
  const usedMiB = Number.isFinite(input.usedMiB) ? Math.max(0, input.usedMiB) : 0
  const totalMiB = Number.isFinite(input.totalMiB) && input.totalMiB > 0 ? input.totalMiB : 1
  const memPct =
    input.memPct !== undefined && Number.isFinite(input.memPct)
      ? Math.max(0, input.memPct)
      : round1((usedMiB / totalMiB) * 100)
  const powerLimitW = input.powerLimitW ?? 0
  const hasPowerLimit = powerLimitW > 0 || (input.powerPct !== undefined && input.powerPct > 0)
  const powerPct =
    input.powerPct !== undefined && Number.isFinite(input.powerPct)
      ? Math.max(0, input.powerPct)
      : computePowerPct(input.powerW ?? 0, powerLimitW)
  const tempC = Number.isFinite(input.tempC ?? 0) ? (input.tempC ?? 0) : 0
  const processCount = input.processCount ?? 0

  // 1. 完全空闲 (idle)
  if (processCount === 0 && usedMiB < 512 && memPct < 2 && utilPct < 5) {
    const freeMemPct = Math.max(0, Math.round(100 - memPct))
    return {
      state: 'idle',
      label: GPU_STATE_LABELS.idle,
      reason: `无任务运行 · 显存余 ${freeMemPct}%`
    }
  }

  // 2. 低效占卡 (inefficient)
  const occupied = isGpuOccupied(usedMiB, memPct, processCount)
  const instantLow = isInstantLowCompute(utilPct, memUtilPct, powerPct, hasPowerLimit)
  const rollingLow = Boolean(
    rolling &&
      rolling.sampleCount >= 2 &&
      utilPct < 20 &&
      memUtilPct < 20 &&
      (!hasPowerLimit || powerPct < 40) &&
      rolling.avgUtilPct < 15 &&
      rolling.avgMemUtilPct < 15 &&
      (!hasPowerLimit || rolling.avgPowerPct < 35)
  )

  if (occupied && (instantLow || rollingLow)) {
    const durSec = rolling?.lowComputeDurationSec ?? 0
    const durStr = formatDurationCompact(durSec)
    const memText = usedMiB > 0 ? fmtMiBCompact(usedMiB) : `${processCount}进程`
    const reason = durStr
      ? `低效占卡 ${durStr} · 占 ${memText} 算力 ${Math.round(utilPct)}%`
      : `占用 ${memText} 但几乎无计算 (算力 ${Math.round(utilPct)}%)`
    return {
      state: 'inefficient',
      label: GPU_STATE_LABELS.inefficient,
      reason,
      lowComputeDurationSec: durSec > 0 ? durSec : undefined
    }
  }

  // 3. 资源饱和 (saturated)
  const satVram = memPct >= 88 || (memPct >= 85 && utilPct >= 85)
  const satPower = hasPowerLimit && powerPct >= 90 && utilPct >= 80
  const satDual = utilPct >= 90 && memUtilPct >= 80
  const satComposite =
    memPct >= 80 && utilPct >= 85 && ((hasPowerLimit && powerPct >= 75) || memUtilPct >= 60)
  const satThermal = tempC >= 83 && utilPct >= 80

  if (satVram || satPower || satDual || satComposite || satThermal) {
    const factors: string[] = []
    if (satPower) factors.push(`功耗 ${Math.round(powerPct)}% 触顶`)
    if (satVram) factors.push(`显存 ${Math.round(memPct)}%`)
    if (satDual) factors.push(`算力 ${Math.round(utilPct)}%/访存 ${Math.round(memUtilPct)}% 双饱和`)
    if (satThermal) factors.push(`温度 ${Math.round(tempC)}°C 临界`)
    if (factors.length === 0) {
      factors.push(`显存 ${Math.round(memPct)}%`)
      if (hasPowerLimit && powerPct >= 75) factors.push(`功耗 ${Math.round(powerPct)}%`)
      else factors.push(`访存 ${Math.round(memUtilPct)}%`)
    }
    const topFactors = factors.slice(0, 2)
    if (topFactors.length === 1 && satPower) {
      topFactors.push(`算力 ${Math.round(utilPct)}%`)
    } else if (
      topFactors.length === 1 &&
      satVram &&
      hasPowerLimit &&
      powerPct >= 70
    ) {
      topFactors.push(`功耗 ${Math.round(powerPct)}%`)
    }
    const text = topFactors.join(' · ')
    const needsSuffix = !/(触顶|饱和|临界)$/.test(text)
    return {
      state: 'saturated',
      label: GPU_STATE_LABELS.saturated,
      reason: needsSuffix ? `${text} · 接近饱和` : text
    }
  }

  // 4. 高负载计算 (high_load)
  const highMemBw =
    memUtilPct >= 75 ||
    (memUtilPct >= 55 && (!hasPowerLimit || powerPct >= 50 || memPct >= 25))
  const highPowerCompute = hasPowerLimit && powerPct >= 72 && utilPct >= 70
  const highVramActive =
    memPct >= 65 && (utilPct >= 50 || memUtilPct >= 35 || (hasPowerLimit && powerPct >= 55))
  const highComposite =
    utilPct >= 85 &&
    ((hasPowerLimit && powerPct >= 65) || (memUtilPct >= 45 && memPct >= 25))

  if (highMemBw || highPowerCompute || highVramActive || highComposite) {
    const parts: string[] = []
    if (utilPct >= 50) parts.push(`算力 ${Math.round(utilPct)}%`)
    if (memUtilPct >= 35) parts.push(`访存 ${Math.round(memUtilPct)}%`)
    if (memPct >= 50) parts.push(`显存 ${Math.round(memPct)}%`)
    if (hasPowerLimit && powerPct >= 55) parts.push(`功耗 ${Math.round(powerPct)}%`)
    return {
      state: 'high_load',
      label: GPU_STATE_LABELS.high_load,
      reason: parts.slice(0, 3).join(' · ') || `算力 ${Math.round(utilPct)}% · 高负载`
    }
  }

  // 5. 活跃计算 · 可尝试共享 (shareable)
  const freeMemPct = Math.max(0, Math.round(100 - memPct))
  const shareParts: string[] = [`显存余 ${freeMemPct}%`]
  if (hasPowerLimit) shareParts.push(`功耗 ${Math.round(powerPct)}%`)
  shareParts.push(`访存 ${Math.round(memUtilPct)}%`)

  return {
    state: 'shareable',
    label: GPU_STATE_LABELS.shareable,
    reason: shareParts.join(' · ')
  }
}

export function countNvidiaGpuStates(gpus: NvidiaGpuMetrics[]): NvidiaGpuStateCounts {
  let idle = 0
  let inefficient = 0
  let shareable = 0
  let highLoad = 0
  let saturated = 0

  for (const g of gpus) {
    switch (g.state) {
      case 'idle':
        idle++
        break
      case 'inefficient':
        inefficient++
        break
      case 'shareable':
        shareable++
        break
      case 'high_load':
        highLoad++
        break
      case 'saturated':
        saturated++
        break
    }
  }

  return {
    total: gpus.length,
    idle,
    inefficient,
    shareable,
    highLoad,
    saturated,
    schedulable: idle + shareable
  }
}

export function formatGpuDistribution(counts: NvidiaGpuStateCounts): string {
  const parts: string[] = []
  if (counts.idle > 0) parts.push(`${counts.idle}空闲`)
  if (counts.shareable > 0) parts.push(`${counts.shareable}可共享`)
  if (counts.inefficient > 0) parts.push(`${counts.inefficient}低效`)
  if (counts.highLoad > 0) parts.push(`${counts.highLoad}高负载`)
  if (counts.saturated > 0) parts.push(`${counts.saturated}饱和`)
  return parts.length > 0 ? parts.join(' · ') : '无 GPU'
}

export class GpuHistoryTracker {
  private readonly entries = new Map<string, GpuHistoryEntry>()

  clear(): void {
    this.entries.clear()
  }

  applyToHost(host: HostSnapshot): void {
    if (!host.online || !host.nvidiaGpus || host.nvidiaGpus.length === 0) return
    const nowMs = host.collectedAt

    for (const gpu of host.nvidiaGpus) {
      const key = `${host.id}:${gpu.index}`
      const hasPowerLimit = gpu.powerLimitW > 0
      const powerPct = hasPowerLimit ? computePowerPct(gpu.powerW, gpu.powerLimitW) : gpu.powerPct
      const occupied = isGpuOccupied(gpu.usedMiB, gpu.memPct, gpu.processes.length)

      let entry = this.entries.get(key)
      if (!entry || nowMs - entry.lastSeenAt > STALE_GAP_MS || nowMs < entry.lastSeenAt) {
        entry = { samples: [], lowComputeSinceMs: null, lastSeenAt: nowMs }
        this.entries.set(key, entry)
      }

      entry.lastSeenAt = nowMs
      entry.samples.push({
        at: nowMs,
        utilPct: gpu.utilPct,
        memUtilPct: gpu.memUtilPct,
        powerPct,
        isOccupied: occupied
      })
      if (entry.samples.length > MAX_HISTORY_SAMPLES) {
        entry.samples.splice(0, entry.samples.length - MAX_HISTORY_SAMPLES)
      }

      const occupiedSamples = entry.samples.filter((s) => s.isOccupied)
      const sampleCount = occupiedSamples.length
      const avgUtilPct =
        sampleCount > 0
          ? round1(occupiedSamples.reduce((s, x) => s + x.utilPct, 0) / sampleCount)
          : 0
      const avgMemUtilPct =
        sampleCount > 0
          ? round1(occupiedSamples.reduce((s, x) => s + x.memUtilPct, 0) / sampleCount)
          : 0
      const avgPowerPct =
        sampleCount > 0
          ? round1(occupiedSamples.reduce((s, x) => s + x.powerPct, 0) / sampleCount)
          : 0

      let lowComputeDurationSec = 0
      if (occupied) {
        const instantLow = isInstantLowCompute(gpu.utilPct, gpu.memUtilPct, powerPct, hasPowerLimit)
        const rollingLow =
          sampleCount >= 2 &&
          gpu.utilPct < 20 &&
          gpu.memUtilPct < 20 &&
          (!hasPowerLimit || powerPct < 40) &&
          avgUtilPct < 15 &&
          avgMemUtilPct < 15 &&
          (!hasPowerLimit || avgPowerPct < 35)

        if (instantLow || rollingLow) {
          if (entry.lowComputeSinceMs === null) {
            entry.lowComputeSinceMs = nowMs
          }
          lowComputeDurationSec = Math.max(0, Math.floor((nowMs - entry.lowComputeSinceMs) / 1000))
        } else {
          entry.lowComputeSinceMs = null
        }
      } else {
        entry.lowComputeSinceMs = null
        entry.samples = entry.samples.slice(-1)
      }

      const result = classifyNvidiaGpu(
        {
          utilPct: gpu.utilPct,
          memUtilPct: gpu.memUtilPct,
          usedMiB: gpu.usedMiB,
          totalMiB: gpu.totalMiB,
          memPct: gpu.memPct,
          powerW: gpu.powerW,
          powerLimitW: gpu.powerLimitW,
          powerPct,
          tempC: gpu.tempC,
          processCount: gpu.processes.length
        },
        {
          sampleCount,
          avgUtilPct,
          avgMemUtilPct,
          avgPowerPct,
          lowComputeDurationSec
        }
      )

      gpu.powerPct = powerPct
      gpu.state = result.state
      gpu.stateLabel = result.label
      gpu.statusReason = result.reason
      if (result.lowComputeDurationSec !== undefined) {
        gpu.lowComputeDurationSec = result.lowComputeDurationSec
      } else {
        delete gpu.lowComputeDurationSec
      }
    }
  }

  applyToSnapshot(snapshot: BoardSnapshot): void {
    for (const host of snapshot.hosts) {
      this.applyToHost(host)
    }
    const cutoff = snapshot.collectedAt - PRUNE_AGE_MS
    for (const [key, entry] of this.entries) {
      if (entry.lastSeenAt < cutoff) {
        this.entries.delete(key)
      }
    }
  }
}
