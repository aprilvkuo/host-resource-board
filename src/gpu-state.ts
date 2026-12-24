import type {
  BoardSnapshot,
  GpuPoolCanonicalHost,
  GpuPoolSummary,
  HostGpuPoolSummary,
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


export interface GpuPoolHostIdentity {
  id?: string
  label?: string
  hostname?: string
  platform?: string
  isLocal?: boolean
  connectedVia?: string
  attemptedTargets?: string[]
}

export interface GpuPoolPolicyDecision {
  canonicalHost: GpuPoolCanonicalHost
  poolSchedulable: boolean
  poolPolicyLabel: string
  poolPolicyReason: string
}

const GPU3_SCHEDULABLE_INDICES = new Set<number>([0, 1, 4, 5, 6, 7])
const GPU3_EXCLUDED_INDICES = new Set<number>([2, 3])
const GPU224_SCHEDULABLE_INDICES = new Set<number>([0, 2, 3, 4, 5])
const GPU224_EXCLUDED_INDICES = new Set<number>([1])

const EXPLICIT_MONITOR_ONLY_HOSTNAMES = new Set<string>([
  'ucloud-wlcb-gpu-011',
  'ucloud-wlcb-gpu-070',
  'ucloud-wlcb-gpu-016',
  'ucloud-wlcb-gpu-081',
  'ucloud-wlcb-gpu-052',
  'gpu11',
  'gpu70',
  'gpu16',
  'gpu81',
  'gpu52',
  'jetson_16',
  'jetson-16'
])

const EXPLICIT_MONITOR_ONLY_IPS = new Set<string>([
  '172.28.4.11',
  '172.28.4.70',
  '172.28.4.16',
  '172.28.4.81',
  '172.28.4.52'
])

function extractDestinationTarget(route: string | undefined): { hasJump: boolean; dest: string } {
  if (!route) return { hasJump: false, dest: '' }
  const cleaned = route.replace(/\s*·\s*cache$/i, '').trim()
  const arrowIdx = cleaned.lastIndexOf('→')
  const gtIdx = cleaned.lastIndexOf('>')
  const sepIdx = Math.max(arrowIdx, gtIdx)
  const hasJump = sepIdx >= 0
  const rawDest = (hasJump ? cleaned.slice(sepIdx + 1) : cleaned).trim()
  const atIdx = rawDest.lastIndexOf('@')
  const hostPart = (atIdx >= 0 ? rawDest.slice(atIdx + 1) : rawDest).trim().toLowerCase()
  return { hasJump, dest: hostPart }
}

/**
 * Resolves whether a Linux NVIDIA host belongs to the GPU pool schedulable whitelist
 * (`gpu3` or `gpu224`). Strictly ignores non-Linux hosts (e.g. macOS `id: 'local'`),
 * rejects arbitrary non-pool destination hostnames, and never maps generic `local`
 * to `gpu3` unless hostname explicitly confirms `gpu3`.
 */
export function resolveGpuPoolHostKey(host: GpuPoolHostIdentity): GpuPoolCanonicalHost {
  if (host.platform !== 'linux') return null

  const normHostname = (host.hostname || '').trim().toLowerCase()
  const normId = (host.id || '').trim().toLowerCase()
  const remoteId = normId.startsWith('remote:') ? normId.slice(7).trim() : ''
  const normLabel = (host.label || '').trim().toLowerCase()

  const viaInfo = extractDestinationTarget(host.connectedVia)
  const attemptedDests = (host.attemptedTargets || []).map((t) => extractDestinationTarget(t))
  const allDests = [viaInfo.dest, ...attemptedDests.map((d) => d.dest)].filter(Boolean)
  const hasJump = viaInfo.hasJump || attemptedDests.some((d) => d.hasJump)

  // Explicit monitor-only hosts take absolute precedence (fail-closed)
  if (EXPLICIT_MONITOR_ONLY_HOSTNAMES.has(normHostname)) return null
  if (allDests.some((d) => EXPLICIT_MONITOR_ONLY_IPS.has(d))) return null

  const gpu224SafeDest =
    allDests.length === 0 || allDests.every((d) => d === '172.27.128.224' || d === 'gpu224')
  const gpu3SafeDest =
    allDests.length === 0 ||
    allDests.every((d) => d === 'gpu3' || d === 'gpu3_ali' || d === 'local')

  // Match gpu224 (172.27.128.224; real hostname may be e.g. m7-model-gpu16)
  if (
    allDests.includes('172.27.128.224') ||
    normHostname === '172.27.128.224' ||
    normHostname === 'gpu224'
  ) {
    return 'gpu224'
  }
  if (gpu224SafeDest && (remoteId === 'gpu224' || normLabel === 'gpu224')) {
    return 'gpu224'
  }

  // Match gpu3 (ucloud-wlcb-gpu-003)
  if (normHostname === 'ucloud-wlcb-gpu-003' || normHostname === 'gpu3') {
    return 'gpu3'
  }
  if (
    !hasJump &&
    gpu3SafeDest &&
    (viaInfo.dest === 'gpu3' ||
      viaInfo.dest === 'gpu3_ali' ||
      remoteId === 'gpu3' ||
      normLabel === 'gpu3')
  ) {
    return 'gpu3'
  }

  return null
}

/**
 * Checks whether an offline remote host entry corresponds to a configured schedulable pool host
 * (`gpu3` or `gpu224`), so UI/status bar can report outage instead of claiming monitor-only.
 */
export function isOfflinePoolHost(host: GpuPoolHostIdentity): boolean {
  if (host.isLocal || host.platform === 'macos') return false
  return resolveGpuPoolHostKey({ ...host, platform: 'linux' }) !== null
}

export function resolveGpuPoolPolicy(
  host: GpuPoolHostIdentity,
  gpuIndex: number
): GpuPoolPolicyDecision {
  const canonicalHost = resolveGpuPoolHostKey(host)
  const idx = Number.isInteger(gpuIndex) ? gpuIndex : -1

  if (canonicalHost === 'gpu3') {
    if (GPU3_SCHEDULABLE_INDICES.has(idx)) {
      return {
        canonicalHost,
        poolSchedulable: true,
        poolPolicyLabel: '可支配',
        poolPolicyReason: 'GPU 池白名单 · 允许发起新任务'
      }
    }
    if (GPU3_EXCLUDED_INDICES.has(idx)) {
      return {
        canonicalHost,
        poolSchedulable: false,
        poolPolicyLabel: '禁排',
        poolPolicyReason: 'gpu3:2,3 禁排 · 仅监控不调度'
      }
    }
    return {
      canonicalHost,
      poolSchedulable: false,
      poolPolicyLabel: '仅监控',
      poolPolicyReason: '未在白名单内 · 仅监控不调度'
    }
  }

  if (canonicalHost === 'gpu224') {
    if (GPU224_SCHEDULABLE_INDICES.has(idx)) {
      return {
        canonicalHost,
        poolSchedulable: true,
        poolPolicyLabel: '可支配',
        poolPolicyReason: 'GPU 池白名单 · 允许发起新任务'
      }
    }
    if (GPU224_EXCLUDED_INDICES.has(idx)) {
      return {
        canonicalHost,
        poolSchedulable: false,
        poolPolicyLabel: '常驻 Qwen4',
        poolPolicyReason: 'gpu224:1 常驻 Qwen4 推理 · 禁排仅监控'
      }
    }
    return {
      canonicalHost,
      poolSchedulable: false,
      poolPolicyLabel: '仅监控',
      poolPolicyReason: '未在白名单内 · 仅监控不调度'
    }
  }

  return {
    canonicalHost: null,
    poolSchedulable: false,
    poolPolicyLabel: '仅监控',
    poolPolicyReason: '整机仅监控不调度 · 禁止发起新任务'
  }
}

export function summarizeHostGpuPool(host: HostSnapshot): HostGpuPoolSummary | undefined {
  const gpus = host.nvidiaGpus
  if (!host.online || !gpus || gpus.length === 0) return undefined

  const canonicalHost = resolveGpuPoolHostKey(host)
  let schedulableTotal = 0
  let schedulableIdle = 0
  let schedulableInefficient = 0
  let schedulableShareable = 0
  let schedulableHighLoad = 0
  let schedulableSaturated = 0

  for (const g of gpus) {
    if (g.poolSchedulable !== true) continue
    schedulableTotal++
    switch (g.state) {
      case 'idle':
        schedulableIdle++
        break
      case 'inefficient':
        schedulableInefficient++
        break
      case 'shareable':
        schedulableShareable++
        break
      case 'high_load':
        schedulableHighLoad++
        break
      case 'saturated':
        schedulableSaturated++
        break
    }
  }

  return {
    canonicalHost,
    schedulableTotal,
    schedulableIdle,
    schedulableInefficient,
    schedulableShareable,
    schedulableHighLoad,
    schedulableSaturated,
    schedulableAvailable: schedulableIdle + schedulableShareable,
    monitorOnlyTotal: gpus.length - schedulableTotal,
    monitoredTotal: gpus.length
  }
}

export function applyGpuPoolPolicyToHost(host: HostSnapshot): void {
  if (!host.nvidiaGpus || host.nvidiaGpus.length === 0) {
    delete host.gpuPool
    return
  }
  for (const gpu of host.nvidiaGpus) {
    const decision = resolveGpuPoolPolicy(host, gpu.index)
    gpu.poolSchedulable = decision.poolSchedulable
    gpu.poolPolicyLabel = decision.poolPolicyLabel
    gpu.poolPolicyReason = decision.poolPolicyReason
  }
  host.gpuPool = summarizeHostGpuPool(host)
}

export function summarizeGpuPool(hosts: HostSnapshot[]): GpuPoolSummary {
  let schedulableTotal = 0
  let schedulableIdle = 0
  let schedulableInefficient = 0
  let schedulableShareable = 0
  let schedulableHighLoad = 0
  let schedulableSaturated = 0
  let monitoredTotal = 0
  let onlineHosts = 0
  let gpuHosts = 0
  let schedulableHosts = 0
  let offlineSchedulableHosts = 0
  const seenCanonical = new Set<'gpu3' | 'gpu224'>()

  for (const host of hosts) {
    if (!host.online) {
      if (isOfflinePoolHost(host)) offlineSchedulableHosts++
      continue
    }
    onlineHosts++
    if (!host.nvidiaGpus || host.nvidiaGpus.length === 0) continue
    gpuHosts++
    const hp = summarizeHostGpuPool(host)
    if (!hp) continue
    monitoredTotal += hp.monitoredTotal
    // Deduplicate by canonical pool host so running locally on gpu3 + remote:gpu3 never double-counts
    if (hp.canonicalHost && seenCanonical.has(hp.canonicalHost)) {
      continue
    }
    if (hp.canonicalHost) seenCanonical.add(hp.canonicalHost)
    schedulableTotal += hp.schedulableTotal
    schedulableIdle += hp.schedulableIdle
    schedulableInefficient += hp.schedulableInefficient
    schedulableShareable += hp.schedulableShareable
    schedulableHighLoad += hp.schedulableHighLoad
    schedulableSaturated += hp.schedulableSaturated
    if (hp.schedulableTotal > 0) schedulableHosts++
  }

  return {
    schedulableTotal,
    schedulableIdle,
    schedulableInefficient,
    schedulableShareable,
    schedulableHighLoad,
    schedulableSaturated,
    schedulableAvailable: schedulableIdle + schedulableShareable,
    monitoredTotal,
    monitorOnlyTotal: Math.max(0, monitoredTotal - schedulableTotal),
    monitoredHosts: hosts.length,
    onlineHosts,
    gpuHosts,
    schedulableHosts,
    offlineSchedulableHosts
  }
}

export function applyGpuPoolPolicyToSnapshot(snapshot: BoardSnapshot): void {
  for (const host of snapshot.hosts) {
    applyGpuPoolPolicyToHost(host)
  }
  snapshot.poolSummary = summarizeGpuPool(snapshot.hosts)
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
    applyGpuPoolPolicyToHost(host)
  }

  applyToSnapshot(snapshot: BoardSnapshot): void {
    for (const host of snapshot.hosts) {
      this.applyToHost(host)
    }
    snapshot.poolSummary = summarizeGpuPool(snapshot.hosts)
    const cutoff = snapshot.collectedAt - PRUNE_AGE_MS
    for (const [key, entry] of this.entries) {
      if (entry.lastSeenAt < cutoff) {
        this.entries.delete(key)
      }
    }
  }
}
