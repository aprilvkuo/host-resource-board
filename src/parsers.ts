import {
  applyGpuPoolPolicyToHost,
  applyGpuPoolPolicyToSnapshot,
  classifyNvidiaGpu,
  computePowerPct,
  countNvidiaGpuStates,
  formatGpuDistribution,
  GPU_STATE_LABELS,
  GpuHistoryTracker,
  isLeaseActiveAt,
  normalizePoolServerName,
  parseUtcTimestampMs,
  resolveGpuPoolHostKey,
  resolveGpuPoolPolicy,
  shortenLeaseTaskName,
  summarizeGpuPool,
  summarizeHostGpuPool
} from './gpu-state'
import {
  computeGpuLauncherUsers,
  extractContainerIdFromCgroup,
  extractUserFromHostPath,
  isSystemMountPath,
  isValidLabelEnvUser,
  isValidNonRootOsUser,
  normalizeLauncherSource,
  parseDockerClientsSection,
  parseDockerInspectSection,
  parseGpuPidMetaSection,
  parseHostUsersSection,
  parsePreResolvedLaunchersSection,
  resolveDockerClientUser,
  resolveDockerEnvLabelUser,
  resolveDockerNameUser,
  resolveDockerRwMountUser,
  resolveGpuPidLauncher
} from './gpu-launcher'
import type {
  AppleGpuMetrics,
  BoardSnapshot,
  CpuMetrics,
  DiskMetrics,
  GpuGateLockInfo,
  GpuPoolLeaseInfo,
  GpuProcessInfo,
  HostAlert,
  HostSnapshot,
  MemoryMetrics,
  NvidiaGpuMetrics,
  ProcessInfo,
  RemoteHostRoute,
  RemoteHostSpec,
  StatusBarSummary
} from './types'

export {
  applyGpuPoolPolicyToHost,
  applyGpuPoolPolicyToSnapshot,
  classifyNvidiaGpu,
  computePowerPct,
  countNvidiaGpuStates,
  formatGpuDistribution,
  GPU_STATE_LABELS,
  GpuHistoryTracker,
  isLeaseActiveAt,
  normalizePoolServerName,
  parseUtcTimestampMs,
  resolveGpuPoolHostKey,
  resolveGpuPoolPolicy,
  shortenLeaseTaskName,
  summarizeGpuPool,
  summarizeHostGpuPool,
  computeGpuLauncherUsers,
  extractContainerIdFromCgroup,
  extractUserFromHostPath,
  isSystemMountPath,
  isValidLabelEnvUser,
  isValidNonRootOsUser,
  normalizeLauncherSource,
  parseDockerClientsSection,
  parseDockerInspectSection,
  parseGpuPidMetaSection,
  parseHostUsersSection,
  parsePreResolvedLaunchersSection,
  resolveDockerClientUser,
  resolveDockerEnvLabelUser,
  resolveDockerNameUser,
  resolveDockerRwMountUser,
  resolveGpuPidLauncher
}

const SAFE_SSH_USER_RE = /^[A-Za-z0-9._-]{1,64}$/
const SAFE_SSH_HOST_PART_RE = /^[A-Za-z0-9_][A-Za-z0-9._:-]{0,127}$/

export function isValidSshTarget(token: string): boolean {
  if (!token || token.length > 160) return false
  if (token.startsWith('-')) return false
  const atParts = token.split('@')
  if (atParts.length > 2) return false
  if (atParts.length === 2) {
    const [user, host] = atParts
    if (!user || !host || user.startsWith('-')) return false
    return SAFE_SSH_USER_RE.test(user) && SAFE_SSH_HOST_PART_RE.test(host)
  }
  return SAFE_SSH_HOST_PART_RE.test(token)
}

export function stripSshUser(target: string): string {
  const idx = target.indexOf('@')
  return idx >= 0 ? target.slice(idx + 1) : target
}

export function formatRouteDisplay(target: string, jumpHost?: string): string {
  if (jumpHost) {
    return `${jumpHost} → ${stripSshUser(target)}`
  }
  return target
}

const MAC_MODEL_MAP: Array<[RegExp, string]> = [
  [/^Mac16,(10|11)$/i, 'Mac mini'],
  [/^Mac14,(3|12)$/i, 'Mac mini'],
  [/^Macmini/i, 'Mac mini'],
  [/^Mac16,(1|5|6|7|8)$/i, 'MacBook Pro'],
  [/^Mac15,(3|6|7|8|9|10|11)$/i, 'MacBook Pro'],
  [/^Mac14,(5|6|7|9|10)$/i, 'MacBook Pro'],
  [/^MacBookPro/i, 'MacBook Pro'],
  [/^Mac16,(12|13)$/i, 'MacBook Air'],
  [/^Mac15,(12|13)$/i, 'MacBook Air'],
  [/^Mac14,(2|15)$/i, 'MacBook Air'],
  [/^MacBookAir/i, 'MacBook Air'],
  [/^Mac14,(13|14)$/i, 'Mac Studio'],
  [/^Mac13,(1|2)$/i, 'Mac Studio'],
  [/^Mac16,(2|3)$/i, 'iMac'],
  [/^Mac15,(4|5)$/i, 'iMac'],
  [/^iMac/i, 'iMac'],
  [/^Mac14,8$/i, 'Mac Pro']
]

export function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

export function round1(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.round(n * 10) / 10
}

export function parseSizeToBytes(raw: string): number {
  const m = raw.trim().match(/^([0-9]+(?:\.[0-9]+)?)\s*([KMGTPE]?)(?:i?B)?$/i)
  if (!m) return 0
  const value = Number(m[1])
  const unit = (m[2] || '').toUpperCase()
  const mult: Record<string, number> = {
    '': 1,
    K: 1024,
    M: 1024 ** 2,
    G: 1024 ** 3,
    T: 1024 ** 4,
    P: 1024 ** 5,
    E: 1024 ** 6
  }
  return Math.round(value * (mult[unit] ?? 1))
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let idx = 0
  let v = bytes
  while (v >= 1024 && idx < units.length - 1) {
    v /= 1024
    idx++
  }
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[idx]}`
}

export function formatGiB(bytes: number): string {
  const gib = bytes / 1024 ** 3
  if (gib >= 1024) return `${(gib / 1024).toFixed(1)} TB`
  if (gib >= 100) return `${gib.toFixed(0)} GB`
  if (gib >= 10) return `${gib.toFixed(1)} GB`
  return `${gib.toFixed(2)} GB`
}

export function formatMiBAsGiB(mib: number): string {
  const gib = mib / 1024
  if (gib >= 10) return `${gib.toFixed(1)}G`
  if (gib >= 1) return `${gib.toFixed(1)}G`
  return `${Math.round(mib)}M`
}

export function deriveRemoteLabel(candidates: string[]): string {
  if (candidates.length === 0) return 'remote'
  if (candidates.length === 1) {
    return candidates[0].replace(/_(ali|frp|ts|tailscale|direct|backup)$/i, '') || candidates[0]
  }
  // If e.g. ['gpu3_ali', 'gpu3'], prefer the concise base alias 'gpu3'
  const sorted = [...candidates].sort((a, b) => a.length - b.length)
  const shortest = sorted[0]
  if (candidates.every((c) => c === shortest || c.startsWith(`${shortest}_`) || c.startsWith(`${shortest}-`))) {
    return shortest
  }
  return candidates[0].replace(/_(ali|frp|ts|tailscale|direct|backup)$/i, '') || candidates[0]
}

function parseHostRoutesExpression(hostPart: string): {
  routes: RemoteHostRoute[]
  candidates: string[]
} {
  const routes: RemoteHostRoute[] = []
  const candidates: string[] = []
  const seenKeys = new Set<string>()

  const pushRoute = (target: string, jumpHost?: string) => {
    if (!isValidSshTarget(target)) return
    if (jumpHost !== undefined && !isValidSshTarget(jumpHost)) return
    const key = jumpHost ? `${jumpHost}>${target}` : target
    if (seenKeys.has(key)) return
    seenKeys.add(key)
    routes.push({
      target,
      ...(jumpHost ? { jumpHost } : {}),
      display: formatRouteDisplay(target, jumpHost)
    })
    candidates.push(key)
  }

  const arrowCount = (hostPart.match(/>/g) || []).length
  if (arrowCount === 0) {
    for (const rawTarget of hostPart.split('|')) {
      const target = rawTarget.trim()
      if (target) pushRoute(target)
    }
    return { routes, candidates }
  }

  if (arrowCount === 1) {
    const [jumpSide, targetSide] = hostPart.split('>')
    const rawJumps = jumpSide
      .split('|')
      .map((s) => s.trim())
      .filter(Boolean)
    const rawTargets = targetSide
      .split('|')
      .map((s) => s.trim())
      .filter(Boolean)
    const validJumps = rawJumps.filter((j) => isValidSshTarget(j))
    const validTargets = rawTargets.filter((t) => isValidSshTarget(t))
    if (validJumps.length === 0 || validTargets.length === 0) {
      return { routes: [], candidates: [] }
    }
    for (const jump of validJumps) {
      for (const target of validTargets) {
        pushRoute(target, jump)
      }
    }
    return { routes, candidates }
  }

  // Multiple `>` characters: allow `jump1>target1|jump2>target2` while rejecting chained `a>b>c`
  for (const seg of hostPart.split('|')) {
    const trimmed = seg.trim()
    if (!trimmed) continue
    const parts = trimmed.split('>')
    if (parts.length === 1) {
      pushRoute(parts[0].trim())
    } else if (parts.length === 2) {
      const jump = parts[0].trim()
      const target = parts[1].trim()
      if (jump && target) pushRoute(target, jump)
    }
  }
  return { routes, candidates }
}

export function resolveSpecRoutes(spec: RemoteHostSpec): RemoteHostRoute[] {
  const routes: RemoteHostRoute[] = []
  const seenKeys = new Set<string>()

  const appendIfValid = (target: string, jumpHost?: string) => {
    if (!isValidSshTarget(target)) return
    if (jumpHost !== undefined && !isValidSshTarget(jumpHost)) return
    const key = jumpHost ? `${jumpHost}>${target}` : target
    if (seenKeys.has(key)) return
    seenKeys.add(key)
    routes.push({
      target,
      ...(jumpHost ? { jumpHost } : {}),
      display: formatRouteDisplay(target, jumpHost)
    })
  }

  if (Array.isArray(spec.routes) && spec.routes.length > 0) {
    for (const r of spec.routes) {
      appendIfValid(r.target.trim(), r.jumpHost?.trim() || undefined)
    }
    return routes
  }

  for (const cand of spec.candidates || []) {
    const parsed = parseHostRoutesExpression(cand)
    for (const r of parsed.routes) {
      appendIfValid(r.target, r.jumpHost)
    }
  }
  return routes
}

export function parseRemoteHostSpecs(raw: string): RemoteHostSpec[] {
  if (!raw || typeof raw !== 'string') return []
  const items = raw
    .split(/[,;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)

  const seenIds = new Set<string>()
  const result: RemoteHostSpec[] = []

  for (const item of items) {
    let explicitLabel = ''
    let hostPart = item
    const eqIdx = item.indexOf('=')
    if (eqIdx > 0) {
      explicitLabel = item.slice(0, eqIdx).trim()
      hostPart = item.slice(eqIdx + 1).trim()
    }

    const { routes, candidates } = parseHostRoutesExpression(hostPart)
    if (routes.length === 0) continue

    const hasJump = routes.some((r) => Boolean(r.jumpHost))
    const labelTargets = hasJump
      ? [...new Set(routes.map((r) => stripSshUser(r.target)))]
      : candidates
    const label = explicitLabel || deriveRemoteLabel(labelTargets)
    const baseId = `remote:${label.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}`
    let id = baseId
    let suffix = 2
    while (seenIds.has(id)) {
      id = `${baseId}-${suffix++}`
    }
    seenIds.add(id)

    result.push({ id, label, candidates, routes })
  }

  return result
}

export function friendlyMacModel(hwModel: string, cpuBrand: string, hostname: string): string {
  const trimmedModel = hwModel.trim()
  let family = ''
  for (const [re, name] of MAC_MODEL_MAP) {
    if (re.test(trimmedModel)) {
      family = name
      break
    }
  }
  if (!family) {
    if (/macbook/i.test(hostname)) family = 'MacBook'
    else if (/mac-?mini/i.test(hostname)) family = 'Mac mini'
    else if (/studio/i.test(hostname)) family = 'Mac Studio'
    else family = trimmedModel || hostname || 'macOS'
  }

  const chipMatch = cpuBrand.match(/Apple\s+(M\d+(?:\s+(?:Pro|Max|Ultra))?)/i)
  if (chipMatch) {
    return `${family} (${chipMatch[1]})`
  }
  return family
}

export function splitSections(raw: string): Record<string, string> {
  const sections: Record<string, string> = {}
  let currentKey = ''
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  for (const line of lines) {
    const m = line.match(/^===([A-Z0-9_]+)===$/)
    if (m) {
      currentKey = m[1]
      if (!(currentKey in sections)) sections[currentKey] = ''
      continue
    }
    if (currentKey) {
      sections[currentKey] += (sections[currentKey] ? '\n' : '') + line
    }
  }
  return sections
}

function parseLoadAvg(text: string): [number, number, number] {
  const nums = text.match(/[0-9]+(?:\.[0-9]+)?/g)
  if (!nums || nums.length < 3) return [0, 0, 0]
  return [Number(nums[0]), Number(nums[1]), Number(nums[2])]
}

function parsePsLines(text: string, limit = 5): ProcessInfo[] {
  const out: ProcessInfo[] = []
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    // pid user pcpu pmem rss comm...
    const m = line.match(/^(\d+)\s+(\S+)\s+([0-9.]+)\s+([0-9.]+)\s+(\d+)\s+(.+)$/)
    if (!m) continue
    const pid = Number(m[1])
    const user = m[2]
    const cpuPct = round1(Number(m[3]))
    const memPct = round1(Number(m[4]))
    const rssBytes = Number(m[5]) * 1024
    const name = m[6].trim()
    out.push({ pid, user, cpuPct, memPct, rssBytes, name })
    if (out.length >= limit) break
  }
  return out
}

const NON_LOCAL_LINUX_FS_SOURCE_RE =
  /^(\/dev\/loop|tmpfs|devtmpfs|overlay|squashfs|udev|none|ceph-fuse|fuse(?:\b|\.)|juicefs:|s3fs|ossfs|sshfs|nfsd|sunrpc|systemd-)/i

export function isLinuxLocalDiskSource(filesystem: string): boolean {
  const src = filesystem.trim()
  if (!src) return false
  if (NON_LOCAL_LINUX_FS_SOURCE_RE.test(src)) return false
  if (src.includes(':') || src.startsWith('//')) return false
  return true
}

function mountPathDepth(mount: string): number {
  if (mount === '/') return 0
  return mount.split('/').filter(Boolean).length
}

function isPreferredMount(candidate: string, existing: string): boolean {
  if (candidate === existing) return false
  if (candidate === '/') return true
  if (existing === '/') return false
  const candDepth = mountPathDepth(candidate)
  const existDepth = mountPathDepth(existing)
  if (candDepth !== existDepth) return candDepth < existDepth
  return candidate.length < existing.length
}

function parseDfLines(text: string, isMac: boolean): DiskMetrics[] {
  const disks: DiskMetrics[] = []
  const seenMounts = new Set<string>()
  const devIndexMap = new Map<string, number>()

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('Filesystem')) continue
    const parts = line.split(/\s+/)
    if (parts.length < 6) continue
    const filesystem = parts[0]
    if (!isMac && !isLinuxLocalDiskSource(filesystem)) continue
    const totalKb = Number(parts[1])
    const usedKb = Number(parts[2])
    const availKb = Number(parts[3])
    if (!Number.isFinite(totalKb) || totalKb <= 0) continue

    // macOS `df -k` has iused/ifree/%iused before mount point; Linux `df -kP` has mount at index 5
    const capIdx = parts.findIndex((p, i) => i >= 4 && p.endsWith('%'))
    if (capIdx < 0) continue
    const usedPct = Number(parts[capIdx].replace('%', ''))
    const mount = isMac ? parts.slice(parts.length - 1).join(' ') : parts.slice(5).join(' ')
    const normalizedMount = mount.trim()
    if (!normalizedMount || seenMounts.has(normalizedMount)) continue

    const entry: DiskMetrics = {
      mount: normalizedMount,
      filesystem,
      totalBytes: totalKb * 1024,
      usedBytes: usedKb * 1024,
      availBytes: availKb * 1024,
      usedPct: Number.isFinite(usedPct) ? usedPct : round1((usedKb / totalKb) * 100)
    }

    // Deduplicate Linux bind mounts pointing to the same local /dev/* block device
    if (!isMac && filesystem.startsWith('/dev/')) {
      const existingIdx = devIndexMap.get(filesystem)
      if (existingIdx !== undefined) {
        if (isPreferredMount(normalizedMount, disks[existingIdx].mount)) {
          seenMounts.delete(disks[existingIdx].mount)
          seenMounts.add(normalizedMount)
          disks[existingIdx] = entry
        }
        continue
      }
      devIndexMap.set(filesystem, disks.length)
    }

    seenMounts.add(normalizedMount)
    disks.push(entry)
  }
  return disks
}

function extractShortProcessName(processName: string, fullArgs?: string): string {
  const trimmedName = processName.trim()
  if (/VLLM::/i.test(trimmedName)) return trimmedName
  const base = trimmedName.split('/').pop() || trimmedName

  if (fullArgs) {
    const args = fullArgs.trim()
    if (/VLLM::/i.test(args)) {
      const m = args.match(/VLLM::\S+/i)
      if (m) return m[0]
    }
    if (/^python/i.test(base)) {
      // Extract meaningful script or module from python command line
      const modMatch = args.match(/\s-m\s+([^\s]+)/)
      if (modMatch) return `python -m ${modMatch[1].slice(0, 28)}`
      const pyFile = args.match(/([^\s/]+\.py)\b/)
      if (pyFile) return `${base} (${pyFile[1]})`
    }
  }
  return base
}


export interface RawPoolLeaseRow {
  leaseId: string
  serverName: string
  gpuIndices: number[]
  owner: string
  taskName: string
  exclusive: boolean
  vramProfile?: string
  reservedVramMiB?: number
  expiresAt?: string
}

export function parseGpuPoolLeasesSection(
  text: string,
  nowMs: number
): RawPoolLeaseRow[] {
  const trimmed = (text || '').trim()
  if (!trimmed) return []
  const out: RawPoolLeaseRow[] = []
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (!Array.isArray(parsed)) return []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const obj = item as Record<string, unknown>
      const leaseId = String(obj.leaseId ?? obj.lease_id ?? '').trim()
      const serverName = normalizePoolServerName(String(obj.serverName ?? obj.server_name ?? ''))
      const owner = String(obj.owner ?? '').trim()
      const taskName = String(obj.taskName ?? obj.task_name ?? '').trim()
      const expiresAt = typeof (obj.expiresAt ?? obj.expires_at) === 'string'
        ? String(obj.expiresAt ?? obj.expires_at).trim()
        : undefined
      if (!leaseId || !serverName || !owner) continue
      if (expiresAt && !isLeaseActiveAt(expiresAt, nowMs)) continue

      let rawIndices = obj.gpuIndices ?? obj.gpu_indices
      if (typeof rawIndices === 'string') {
        try {
          rawIndices = JSON.parse(rawIndices)
        } catch {
          rawIndices = []
        }
      }
      if (!Array.isArray(rawIndices)) continue
      const gpuIndices = rawIndices
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n >= 0)
      if (gpuIndices.length === 0) continue

      const exclusive = obj.exclusive === true || obj.exclusive === 1 || obj.exclusive === '1'
      const vramProfileRaw = obj.vramProfile ?? obj.vram_profile
      const vramProfile = typeof vramProfileRaw === 'string' && vramProfileRaw.trim()
        ? vramProfileRaw.trim()
        : undefined
      const reservedRaw = obj.reservedVramMiB ?? obj.reserved_vram_mb
      const reservedNum = Number(reservedRaw)
      const reservedVramMiB =
        Number.isFinite(reservedNum) && reservedNum > 0 ? Math.round(reservedNum) : undefined

      out.push({
        leaseId,
        serverName,
        gpuIndices,
        owner,
        taskName: taskName || leaseId,
        exclusive,
        ...(vramProfile ? { vramProfile } : {}),
        ...(reservedVramMiB !== undefined ? { reservedVramMiB } : {}),
        ...(expiresAt ? { expiresAt } : {})
      })
    }
  } catch {
    // ignore malformed GPU_POOL_LEASES JSON
  }
  return out
}

interface ParsedGpuGateLockEntry {
  minor: number
  gpuUuid?: string
  info: GpuGateLockInfo
}

function parseGpuGateLockEntries(text: string): ParsedGpuGateLockEntry[] {
  const entries: ParsedGpuGateLockEntry[] = []
  const trimmed = (text || '').trim()
  if (!trimmed) return entries
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (!Array.isArray(parsed)) return entries
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const obj = item as Record<string, unknown>
      const minor = Number(obj.minor)
      const allowUid = Number(obj.allowUid ?? obj.allow_uid)
      if (!Number.isInteger(minor) || minor < 0) continue
      if (!Number.isInteger(allowUid) || allowUid < 0) continue
      const allowUserRaw = obj.allowUser ?? obj.allow_user
      const allowUser =
        typeof allowUserRaw === 'string' && allowUserRaw.trim() ? allowUserRaw.trim() : undefined
      const authSliceRaw = obj.authSlice ?? obj.auth_slice
      const authSlice =
        typeof authSliceRaw === 'string' && authSliceRaw.trim() ? authSliceRaw.trim() : undefined
      const gpuUuidRaw = obj.gpuUuid ?? obj.gpu_uuid
      const gpuUuid =
        typeof gpuUuidRaw === 'string' && gpuUuidRaw.trim() ? gpuUuidRaw.trim() : undefined
      entries.push({
        minor,
        ...(gpuUuid ? { gpuUuid } : {}),
        info: {
          allowUid,
          ...(allowUser ? { allowUser } : {}),
          ...(authSlice ? { authSlice } : {})
        }
      })
    }
  } catch {
    // ignore malformed GPU_GATE_LOCKS JSON
  }
  return entries
}

export function parseGpuGateLocksSection(text: string): Map<number, GpuGateLockInfo> {
  const map = new Map<number, GpuGateLockInfo>()
  for (const entry of parseGpuGateLockEntries(text)) {
    map.set(entry.minor, entry.info)
  }
  return map
}

function resolveLinuxHostLeaseCanonicalNames(meta: {
  id: string
  label: string
  hostname: string
  connectedVia?: string
  attemptedTargets?: string[]
}): Set<string> {
  const names = new Set<string>()
  const add = (v?: string) => {
    const n = normalizePoolServerName(v)
    if (n) names.add(n)
  }
  add(meta.hostname)
  add(meta.label)
  add(meta.id)
  if (meta.connectedVia) {
    const cleaned = meta.connectedVia.replace(/\s*·\s*cache$/i, '').trim()
    const sepIdx = Math.max(cleaned.lastIndexOf('→'), cleaned.lastIndexOf('>'))
    add(sepIdx >= 0 ? cleaned.slice(sepIdx + 1) : cleaned)
  }
  for (const t of meta.attemptedTargets || []) {
    const cleaned = t.replace(/\s*·\s*cache$/i, '').trim()
    const sepIdx = Math.max(cleaned.lastIndexOf('→'), cleaned.lastIndexOf('>'))
    add(sepIdx >= 0 ? cleaned.slice(sepIdx + 1) : cleaned)
  }
  return names
}

function summarizeGpuProcessesWithLeases(
  procs: GpuProcessInfo[],
  leases?: GpuPoolLeaseInfo[],
  gateLock?: GpuGateLockInfo
): string {
  if (procs.length > 0) return summarizeGpuProcesses(procs)
  if (leases && leases.length > 0) {
    const excl = leases.find((l) => l.exclusive)
    if (excl) {
      return `独占租约（暂无显存）· ${excl.owner} · ${excl.shortTaskName}`
    }
    const shared = leases.filter((l) => !l.exclusive && (l.reservedVramMiB || 0) > 0)
    if (shared.length > 0) {
      const totalRes = shared.reduce((s, l) => s + (l.reservedVramMiB || 0), 0)
      return `共享预留 (${formatMiBAsGiB(totalRes)}) · ${shared[0].owner} · ${shared[0].shortTaskName}`
    }
  }
  if (gateLock) {
    const who = gateLock.allowUser || `uid ${gateLock.allowUid}`
    return `门禁锁定（暂无显存）· ${who}`
  }
  return '空闲'
}

function shortContainerTag(containerName: string | undefined): string {
  if (!containerName) return ''
  const clean = containerName.trim().replace(/^\/+/, '')
  if (!clean) return ''
  return clean.length > 24 ? `${clean.slice(0, 23)}…` : clean
}

function summarizeGpuProcesses(procs: GpuProcessInfo[]): string {
  if (procs.length === 0) return '空闲'
  const groups = new Map<
    string,
    { name: string; user: string; container: string; count: number; totalMiB: number }
  >()
  for (const p of procs) {
    const effectiveUser = (p.launcherUser || p.user || '').trim() || 'unknown'
    const shortContainer = shortContainerTag(p.containerName)
    const key = `${p.name}@@${effectiveUser}@@${shortContainer}`
    const prev = groups.get(key)
    if (prev) {
      prev.count += 1
      prev.totalMiB += p.usedMiB
    } else {
      groups.set(key, {
        name: p.name,
        user: effectiveUser,
        container: shortContainer,
        count: 1,
        totalMiB: p.usedMiB
      })
    }
  }
  const sorted = [...groups.values()].sort((a, b) => b.totalMiB - a.totalMiB)
  return sorted
    .slice(0, 3)
    .map((g) => {
      const prefix = g.count > 1 ? `${g.count}× ` : ''
      const userLabel =
        g.user && g.user !== 'unknown'
          ? g.container
            ? `${g.user} · ${g.container}`
            : g.user
          : g.container
      const userPart = userLabel ? `${userLabel}, ` : ''
      return `${prefix}${g.name} (${userPart}${formatMiBAsGiB(g.totalMiB)})`
    })
    .join(' + ')
}

export interface MacCpuOverride {
  usagePct: number
  userPct: number
  sysPct: number
  idlePct: number
}

export interface ParsedMacVmStat {
  pageSize: number
  usedBytes: number
  wiredBytes: number
  compressedBytes: number
  freeBytes: number
  effectiveTotalBytes: number
}

export function parseMacVmStat(vmStatText: string, totalMemBytes: number): ParsedMacVmStat | null {
  if (!vmStatText || !vmStatText.trim()) return null
  const pageSizeM = vmStatText.match(/page size of\s+(\d+)\s+bytes/i)
  const pageSize = pageSizeM ? Math.max(1024, Number(pageSizeM[1])) : 16384

  const readPages = (label: string): number => {
    const re = new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*(\\d+)\\.?`, 'im')
    const m = vmStatText.match(re)
    return m ? Number(m[1]) || 0 : 0
  }

  const freePages = readPages('Pages free')
  const specPages = readPages('Pages speculative')
  const activePages = readPages('Pages active')
  const inactivePages = readPages('Pages inactive')
  const wiredPages = readPages('Pages wired down')
  const compPages = readPages('Pages occupied by compressor')

  if (
    freePages === 0 &&
    activePages === 0 &&
    inactivePages === 0 &&
    wiredPages === 0 &&
    compPages === 0
  ) {
    return null
  }

  const wiredBytes = wiredPages * pageSize
  const compressedBytes = compPages * pageSize
  const freeBytes = (freePages + specPages) * pageSize
  const accountedBytes =
    (activePages + inactivePages + wiredPages + compPages + freePages + specPages) * pageSize
  const effectiveTotalBytes = totalMemBytes > 0 ? totalMemBytes : accountedBytes
  const usedBytes =
    effectiveTotalBytes > 0
      ? Math.max(0, effectiveTotalBytes - freeBytes)
      : (activePages + inactivePages + wiredPages + compPages) * pageSize

  return {
    pageSize,
    usedBytes,
    wiredBytes,
    compressedBytes,
    freeBytes,
    effectiveTotalBytes
  }
}

export function parseMacProbeOutput(
  raw: string,
  meta: {
    id: string
    labelOverride?: string
    isLocal: boolean
    connectedVia?: string
    attemptedTargets?: string[]
    collectedAt: number
    durationMs: number
    cpuOverride?: MacCpuOverride
  }
): HostSnapshot {
  const sec = splitSections(raw)
  const sysLines = (sec.SYS || '').split('\n').map((l) => l.trim())
  const hostname = sysLines[0] || 'macOS'
  const hwModel = sysLines[1] || ''
  const cpuBrand = sysLines[2] || 'Apple Silicon'
  const cores = Math.max(1, Number(sysLines[3]) || 1)
  const totalMemBytes = Number(sysLines[4]) || 0

  const loadAvg = parseLoadAvg(sec.LOAD || sec.TOP || '')

  // Parse CPU usage: prefer legacy `===TOP===` when present, else `===CPU_USAGE===` or `meta.cpuOverride`
  const topLines = (sec.TOP || '').split('\n')
  const cpuLines = topLines.filter((l) => /CPU usage:/i.test(l))
  const lastCpuLine = cpuLines[cpuLines.length - 1] || ''
  const cpuMatch = lastCpuLine.match(
    /CPU usage:\s*([0-9.]+)%\s*user,\s*([0-9.]+)%\s*sys,\s*([0-9.]+)%\s*idle/i
  )
  const fastCpuText = (sec.CPU_USAGE || '').trim()
  const fastUserM = fastCpuText.match(/user\s*=\s*([0-9.]+)/i)
  const fastSysM = fastCpuText.match(/sys\s*=\s*([0-9.]+)/i)
  const fastIdleM = fastCpuText.match(/idle\s*=\s*([0-9.]+)/i)

  let userPct = 0
  let sysPct = 0
  let idlePct = 100
  let usagePct = 0
  if (cpuMatch) {
    userPct = round1(Number(cpuMatch[1]))
    sysPct = round1(Number(cpuMatch[2]))
    idlePct = round1(Number(cpuMatch[3]))
    usagePct = round1(Math.max(0, Math.min(100, 100 - idlePct)))
  } else if (fastUserM && fastSysM && fastIdleM) {
    userPct = round1(Number(fastUserM[1]))
    sysPct = round1(Number(fastSysM[1]))
    idlePct = round1(Math.max(0, Math.min(100, Number(fastIdleM[1]))))
    usagePct = round1(Math.max(0, Math.min(100, 100 - idlePct)))
  } else if (meta.cpuOverride) {
    userPct = round1(Math.max(0, meta.cpuOverride.userPct))
    sysPct = round1(Math.max(0, meta.cpuOverride.sysPct))
    idlePct = round1(Math.max(0, Math.min(100, meta.cpuOverride.idlePct)))
    usagePct = round1(Math.max(0, Math.min(100, meta.cpuOverride.usagePct)))
  }

  const cpu: CpuMetrics = {
    usagePct,
    userPct,
    sysPct,
    idlePct,
    cores,
    model: cpuBrand,
    loadAvg
  }

  // Parse PhysMem: prefer legacy `===TOP===` PhysMem when present, else fast `===VM_STAT===`
  const physLines = topLines.filter((l) => /PhysMem:/i.test(l))
  const lastPhysLine = physLines[physLines.length - 1] || ''
  const physMatch = lastPhysLine.match(
    /PhysMem:\s*([0-9.]+[KMGT]?)\s*used\s*\(([^)]+)\),\s*([0-9.]+[KMGT]?)\s*unused/i
  )
  let usedBytes = 0
  let wiredBytes = 0
  let compressedBytes = 0
  let freeBytes = 0
  let effectiveTotalBytes = totalMemBytes
  if (physMatch) {
    usedBytes = parseSizeToBytes(physMatch[1])
    const detail = physMatch[2]
    const wiredM = detail.match(/([0-9.]+[KMGT]?)\s*wired/i)
    const compM = detail.match(/([0-9.]+[KMGT]?)\s*compressor/i)
    if (wiredM) wiredBytes = parseSizeToBytes(wiredM[1])
    if (compM) compressedBytes = parseSizeToBytes(compM[1])
    freeBytes = parseSizeToBytes(physMatch[3])
    effectiveTotalBytes = totalMemBytes > 0 ? totalMemBytes : usedBytes + freeBytes
  } else {
    const vmStat = parseMacVmStat(sec.VM_STAT || '', totalMemBytes)
    if (vmStat) {
      usedBytes = vmStat.usedBytes
      wiredBytes = vmStat.wiredBytes
      compressedBytes = vmStat.compressedBytes
      freeBytes = vmStat.freeBytes
      effectiveTotalBytes = vmStat.effectiveTotalBytes
    }
  }
  if (effectiveTotalBytes > 0 && usedBytes > effectiveTotalBytes) {
    usedBytes = Math.max(0, effectiveTotalBytes - freeBytes)
  }
  const usedPct = effectiveTotalBytes > 0 ? round1((usedBytes / effectiveTotalBytes) * 100) : 0

  // Parse memory_pressure -Q
  const pressureMatch = (sec.PRESSURE || '').match(/memory free percentage:\s*([0-9]+)%/i)
  const pressureFreePct = pressureMatch ? Number(pressureMatch[1]) : undefined

  // Parse vm.swapusage
  const swapText = sec.SWAP || ''
  const swapTotalM = swapText.match(/total\s*=\s*([0-9.]+[KMGT]?)/i)
  const swapUsedM = swapText.match(/used\s*=\s*([0-9.]+[KMGT]?)/i)
  const swapTotalBytes = swapTotalM ? parseSizeToBytes(swapTotalM[1]) : 0
  const swapUsedBytes = swapUsedM ? parseSizeToBytes(swapUsedM[1]) : 0
  const swapUsedPct = swapTotalBytes > 0 ? round1((swapUsedBytes / swapTotalBytes) * 100) : 0

  const memory: MemoryMetrics = {
    totalBytes: effectiveTotalBytes,
    usedBytes,
    usedPct,
    freeBytes,
    availablePct: pressureFreePct,
    wiredBytes,
    compressedBytes,
    pressureFreePct,
    swapTotalBytes,
    swapUsedBytes,
    swapUsedPct
  }

  // Parse Apple Silicon GPU from ioreg IOAccelerator
  const gpuText = sec.GPU || ''
  let appleGpu: AppleGpuMetrics | undefined
  const devUtilM = gpuText.match(/"Device Utilization %"\s*=\s*(\d+)/)
  const renUtilM = gpuText.match(/"Renderer Utilization %"\s*=\s*(\d+)/)
  const tilUtilM = gpuText.match(/"Tiler Utilization %"\s*=\s*(\d+)/)
  const inUseM = gpuText.match(/"In use system memory"\s*=\s*(\d+)/)
  const allocM = gpuText.match(/"Alloc system memory"\s*=\s*(\d+)/)
  const gpuModelM = gpuText.match(/"model"\s*=\s*"([^"]+)"/)
  const gpuCoresM = gpuText.match(/"gpu-core-count"\s*=\s*(\d+)/)

  if (devUtilM || inUseM || allocM) {
    appleGpu = {
      model: gpuModelM ? gpuModelM[1] : cpuBrand,
      cores: gpuCoresM ? Number(gpuCoresM[1]) : undefined,
      deviceUtilPct: devUtilM ? Number(devUtilM[1]) : 0,
      rendererUtilPct: renUtilM ? Number(renUtilM[1]) : 0,
      tilerUtilPct: tilUtilM ? Number(tilUtilM[1]) : 0,
      inUseBytes: inUseM ? Number(inUseM[1]) : 0,
      allocBytes: allocM ? Number(allocM[1]) : 0
    }
  }

  // Parse uptime (kern.boottime sec or uptime seconds)
  let uptimeSec: number | undefined
  const bootSecM = (sec.UPTIME || '').match(/sec\s*=\s*(\d+)/)
  if (bootSecM) {
    const bootSec = Number(bootSecM[1])
    const nowSec = Math.floor(meta.collectedAt / 1000)
    if (bootSec > 0 && nowSec > bootSec) uptimeSec = nowSec - bootSec
  }

  const disks = parseDfLines(sec.DISK || '', true)
  const topMemProcesses = parsePsLines(sec.PS_MEM || '', 5)
  const topCpuProcesses = parsePsLines(sec.PS_CPU || '', 5)

  const autoLabel = friendlyMacModel(hwModel, cpuBrand, hostname)
  const label = meta.labelOverride?.trim() || autoLabel

  const host: HostSnapshot = {
    id: meta.id,
    label,
    isLocal: meta.isLocal,
    platform: 'macos',
    online: true,
    connectedVia: meta.connectedVia,
    attemptedTargets: meta.attemptedTargets,
    collectedAt: meta.collectedAt,
    durationMs: meta.durationMs,
    hostname,
    hardwareModel: hwModel,
    uptimeSec,
    cpu,
    memory,
    appleGpu,
    disks,
    topCpuProcesses,
    topMemProcesses,
    alerts: []
  }

  host.alerts = evaluateHostAlerts(host)
  return host
}

const NVIDIA_SMI_ERROR_LINE_RE =
  /^(?:unable to determine|failed to|nvidia-smi\b|error\b|warning\b)/i

function isNvidiaSmiNoiseLine(line: string): boolean {
  if (!line) return true
  if (/no running/i.test(line)) return true
  if (NVIDIA_SMI_ERROR_LINE_RE.test(line)) return true
  if (/unable to determine the device handle/i.test(line)) return true
  return false
}

function isValidNvidiaUuid(raw: string): boolean {
  if (!raw || raw.startsWith('[')) return false
  return !/[\s:]/.test(raw)
}

const NVIDIA_SMI_PLACEHOLDER_RE =
  /^\[(?:n\/a|not supported|unknown error|error|insufficient permissions)\]$/i

const NVIDIA_SMI_FATAL_CELL_RE =
  /(?:\[unknown error\]|\[error\]|unknown error|\berr!\b|unable to determine)/i

function isValidNvidiaTextField(raw: string): boolean {
  const trimmed = (raw || '').trim()
  if (!trimmed) return false
  if (NVIDIA_SMI_PLACEHOLDER_RE.test(trimmed)) return false
  if (/^(?:n\/a|none|unknown error)$/i.test(trimmed)) return false
  if (/unable to determine/i.test(trimmed)) return false
  return true
}

function parseRequiredNonNegNumber(raw: string): number | null {
  const trimmed = (raw || '').trim()
  if (!trimmed || NVIDIA_SMI_PLACEHOLDER_RE.test(trimmed)) return null
  const n = Number(trimmed)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function parseOptionalNonNegNumber(raw: string): number {
  const trimmed = (raw || '').trim()
  if (!trimmed || NVIDIA_SMI_PLACEHOLDER_RE.test(trimmed)) return 0
  const n = Number(trimmed)
  return Number.isFinite(n) && n >= 0 ? n : 0
}

function parseProcStatLine(line: string): number[] | null {
  const m = line.trim().match(/^cpu\s+(.+)$/)
  if (!m) return null
  const vals = m[1]
    .trim()
    .split(/\s+/)
    .map((n) => Number(n))
  if (vals.length < 4 || vals.some((n) => !Number.isFinite(n))) return null
  return vals
}

export function parseLinuxProbeOutput(
  raw: string,
  meta: {
    id: string
    label: string
    isLocal: boolean
    connectedVia?: string
    attemptedTargets?: string[]
    collectedAt: number
    durationMs: number
  }
): HostSnapshot {
  const sec = splitSections(raw)
  const hostname = (sec.HOST || '').trim().split('\n')[0]?.trim() || meta.label

  // CPU info
  const cpuInfoLines = (sec.CPU_INFO || '').split('\n').map((l) => l.trim()).filter(Boolean)
  const cores = Math.max(1, Number(cpuInfoLines[0]) || 1)
  const modelRaw = cpuInfoLines.slice(1).join(' ').replace(/^Model name:\s*/i, '').trim()
  const model = modelRaw || `${cores}-core CPU`

  // CPU usage from dual /proc/stat samples
  const statSamples = (sec.CPU_STAT || '')
    .split('\n')
    .map(parseProcStatLine)
    .filter((v): v is number[] => v !== null)

  let usagePct = 0
  let userPct = 0
  let sysPct = 0
  let iowaitPct = 0
  let idlePct = 100
  if (statSamples.length >= 2) {
    const a = statSamples[0]
    const b = statSamples[statSamples.length - 1]
    const totalA = a.reduce((s, n) => s + n, 0)
    const totalB = b.reduce((s, n) => s + n, 0)
    const dTotal = totalB - totalA
    if (dTotal > 0) {
      const dUser = (b[0] - a[0]) + ((b[1] || 0) - (a[1] || 0))
      const dSys = (b[2] - a[2]) + ((b[5] || 0) - (a[5] || 0)) + ((b[6] || 0) - (a[6] || 0))
      const dIdle = b[3] - a[3]
      const dIowait = (b[4] || 0) - (a[4] || 0)
      userPct = round1(Math.max(0, (dUser / dTotal) * 100))
      sysPct = round1(Math.max(0, (dSys / dTotal) * 100))
      iowaitPct = round1(Math.max(0, (dIowait / dTotal) * 100))
      idlePct = round1(Math.max(0, Math.min(100, ((dIdle + dIowait) / dTotal) * 100)))
      usagePct = round1(Math.max(0, Math.min(100, 100 - idlePct)))
    }
  }

  const loadAvg = parseLoadAvg(sec.LOAD || '')
  const cpu: CpuMetrics = {
    usagePct,
    userPct,
    sysPct,
    iowaitPct,
    idlePct,
    cores,
    model,
    loadAvg
  }

  // Uptime
  const uptimeM = (sec.UPTIME || '').trim().match(/^([0-9]+(?:\.[0-9]+)?)/)
  const uptimeSec = uptimeM ? Math.floor(Number(uptimeM[1])) : undefined

  // Memory from `free -b`
  let memory: MemoryMetrics | undefined
  let memTotal = 0
  let memUsed = 0
  let memFree = 0
  let memBuffCache = 0
  let memAvail = 0
  let swapTotal = 0
  let swapUsed = 0
  for (const line of (sec.MEM || '').split('\n')) {
    const trimmed = line.trim()
    if (/^(?:Mem:|内存[：:])/i.test(trimmed)) {
      const p = trimmed.split(/\s+/)
      memTotal = Number(p[1]) || 0
      memUsed = Number(p[2]) || 0
      memFree = Number(p[3]) || 0
      memBuffCache = Number(p[5]) || 0
      memAvail = Number(p[6]) || memFree
    } else if (/^(?:Swap:|交换[：:])/i.test(trimmed)) {
      const p = trimmed.split(/\s+/)
      swapTotal = Number(p[1]) || 0
      swapUsed = Number(p[2]) || 0
    }
  }
  if (memTotal > 0) {
    memory = {
      totalBytes: memTotal,
      usedBytes: memUsed,
      usedPct: round1((memUsed / memTotal) * 100),
      freeBytes: memFree,
      availableBytes: memAvail,
      availablePct: round1((memAvail / memTotal) * 100),
      buffCacheBytes: memBuffCache,
      swapTotalBytes: swapTotal,
      swapUsedBytes: swapUsed,
      swapUsedPct: swapTotal > 0 ? round1((swapUsed / swapTotal) * 100) : 0
    }
  }

  // Disks (keep `/` and data mounts, filter noise like `/boot` if redundant)
  const allDisks = parseDfLines(sec.DISK || '', false)
  const disks = allDisks.filter((d) => d.mount !== '/boot' && d.mount !== '/boot/efi')

  // PID -> user & args map for GPU compute apps
  const pidMap = new Map<number, { user: string; args: string }>()
  for (const rawLine of (sec.GPU_PID_INFO || '').split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    const m = line.match(/^(\d+)\s+(\S+)\s+(.+)$/)
    if (!m) continue
    pidMap.set(Number(m[1]), { user: m[2], args: m[3].trim() })
  }

  // Optional real launcher resolution metadata (from Plan A2 daemon or direct SSH probe)
  const preResolvedLaunchers = parsePreResolvedLaunchersSection(sec.GPU_PID_LAUNCHERS || '')
  const pidMetaMap = parseGpuPidMetaSection(sec.GPU_PID_META || '')
  const { byUid: hostUsersByUid, knownNames: knownHostUserNames } = parseHostUsersSection(
    sec.HOST_USERS || ''
  )
  const dockerClients = parseDockerClientsSection(sec.DOCKER_CLIENTS || '')
  const dockerInspectById = parseDockerInspectSection(sec.GPU_DOCKER_INSPECT || '')

  // GPU compute processes indexed by gpu_uuid (tolerates partial GPU dropout noise in GPU_PROCS / GPU_APPS)
  const procsByUuid = new Map<string, GpuProcessInfo[]>()
  const seenProcKeys = new Set<string>()
  const rawGpuProcsText = [sec.GPU_PROCS, sec.GPU_APPS].filter(Boolean).join('\n')
  for (const rawLine of rawGpuProcsText.split('\n')) {
    const line = rawLine.trim()
    if (isNvidiaSmiNoiseLine(line)) continue
    const cols = line.split(',').map((c) => c.trim())
    if (cols.length < 4) continue
    const uuid = cols[0]
    const pidStr = cols[1]
    if (!isValidNvidiaUuid(uuid) || !/^[1-9]\d*$/.test(pidStr)) continue
    const pid = Number(pidStr)
    const procDedupKey = `${uuid}:${pid}`
    if (seenProcKeys.has(procDedupKey)) continue
    const rawProcName = cols.slice(2, -1).join(', ').trim()
    if (!isValidNvidiaTextField(rawProcName)) continue
    seenProcKeys.add(procDedupKey)
    const usedMiB = parseOptionalNonNegNumber(cols[cols.length - 1])
    const pidInfo = pidMap.get(pid)
    const osUser = pidInfo?.user || 'unknown'
    const pre = preResolvedLaunchers.get(pid)
    let launcherUser: string | undefined
    let launcherSource: string | undefined
    let containerName: string | undefined

    if (pre && pre.launcherUser) {
      launcherUser = pre.launcherUser
      launcherSource = normalizeLauncherSource(pre.launcherSource) || pre.launcherSource
      containerName = pre.containerName
    } else {
      const resolved = resolveGpuPidLauncher({
        osUser,
        meta: pidMetaMap.get(pid),
        clients: dockerClients,
        inspectById: dockerInspectById,
        hostUsersByUid,
        knownUserNames: knownHostUserNames
      })
      if (resolved) {
        launcherUser = resolved.launcherUser
        launcherSource = resolved.launcherSource
        containerName = resolved.containerName
      }
    }

    const proc: GpuProcessInfo = {
      pid,
      user: osUser,
      name: extractShortProcessName(rawProcName, pidInfo?.args),
      command: pidInfo?.args || rawProcName,
      usedMiB,
      ...(launcherUser ? { launcherUser } : {}),
      ...(launcherSource ? { launcherSource } : {}),
      ...(containerName ? { containerName } : {})
    }
    const list = procsByUuid.get(uuid) || []
    list.push(proc)
    procsByUuid.set(uuid, list)
  }

  // Optional gpu-pool active leases & gpu-gate hardware locks
  const hostCanonicalNames = resolveLinuxHostLeaseCanonicalNames({
    id: meta.id,
    label: meta.label,
    hostname,
    connectedVia: meta.connectedVia,
    attemptedTargets: meta.attemptedTargets
  })
  const leasesByGpuIdx = new Map<number, GpuPoolLeaseInfo[]>()
  for (const row of parseGpuPoolLeasesSection(sec.GPU_POOL_LEASES || '', meta.collectedAt)) {
    if (!hostCanonicalNames.has(row.serverName)) continue
    const leaseInfo: GpuPoolLeaseInfo = {
      leaseId: row.leaseId,
      owner: row.owner,
      taskName: row.taskName,
      shortTaskName: shortenLeaseTaskName(row.taskName),
      exclusive: row.exclusive,
      ...(row.vramProfile ? { vramProfile: row.vramProfile } : {}),
      ...(row.reservedVramMiB !== undefined ? { reservedVramMiB: row.reservedVramMiB } : {}),
      ...(row.expiresAt ? { expiresAt: row.expiresAt } : {})
    }
    for (const gIdx of row.gpuIndices) {
      const list = leasesByGpuIdx.get(gIdx) || []
      list.push(leaseInfo)
      leasesByGpuIdx.set(gIdx, list)
    }
  }
  const gateLockEntries = parseGpuGateLockEntries(sec.GPU_GATE_LOCKS || '')
  const gateLocksByUuid = new Map<string, GpuGateLockInfo>()
  const gateLocksByMinorFallback = new Map<number, GpuGateLockInfo>()
  for (const entry of gateLockEntries) {
    if (entry.gpuUuid) {
      gateLocksByUuid.set(entry.gpuUuid, entry.info)
    } else {
      gateLocksByMinorFallback.set(entry.minor, entry.info)
    }
  }

  // NVIDIA GPUs: index, uuid, name, util.gpu, util.mem, mem.used, mem.total, temp, power.draw, power.limit
  // Strictly skips dropped-GPU error lines, rows containing NVML fatal errors, unreadable util/VRAM measurements
  // (preventing a broken card from falsely appearing idle), non-numeric indices, truncated rows, and duplicate indices
  // while preserving non-contiguous physical GPU indices (e.g. 0,1,2,3,4,6,7 when GPU 5 drops).
  const nvidiaGpus: NvidiaGpuMetrics[] = []
  const seenGpuIndices = new Set<number>()
  for (const rawLine of (sec.GPU || '').split('\n')) {
    const line = rawLine.trim()
    if (isNvidiaSmiNoiseLine(line)) continue
    const cols = line.split(',').map((c) => c.trim())
    if (cols.length < 10) continue
    if (cols.some((c) => NVIDIA_SMI_FATAL_CELL_RE.test(c))) continue
    if (!/^\d+$/.test(cols[0])) continue
    const index = Number(cols[0])
    if (!Number.isSafeInteger(index) || index < 0 || seenGpuIndices.has(index)) continue
    const uuid = cols[1]
    const name = cols[2]
    if (!isValidNvidiaUuid(uuid) || !isValidNvidiaTextField(name)) continue
    const parsedUtilPct = parseRequiredNonNegNumber(cols[3])
    const parsedUsedMiB = parseRequiredNonNegNumber(cols[5])
    const parsedTotalMiB = parseRequiredNonNegNumber(cols[6])
    if (
      parsedUtilPct === null ||
      parsedUsedMiB === null ||
      parsedTotalMiB === null ||
      parsedTotalMiB <= 0
    ) {
      continue
    }
    seenGpuIndices.add(index)
    const utilPct = parsedUtilPct
    const memUtilPct = parseOptionalNonNegNumber(cols[4])
    const usedMiB = parsedUsedMiB
    const totalMiB = parsedTotalMiB
    const tempC = parseOptionalNonNegNumber(cols[7])
    const powerW = parseOptionalNonNegNumber(cols[8])
    const powerLimitW = parseOptionalNonNegNumber(cols[9])
    const memPct = round1((usedMiB / totalMiB) * 100)
    const powerPct = computePowerPct(powerW, powerLimitW)
    const processes = (procsByUuid.get(uuid) || []).sort((a, b) => b.usedMiB - a.usedMiB)
    const poolLeases = leasesByGpuIdx.get(index)
    const gateLock = gateLocksByUuid.get(uuid) ?? gateLocksByMinorFallback.get(index)
    const { state, label, reason } = classifyNvidiaGpu({
      utilPct,
      memUtilPct,
      usedMiB,
      totalMiB,
      memPct,
      powerW,
      powerLimitW,
      powerPct,
      tempC,
      processCount: processes.length,
      poolLeases,
      gateLock
    })
    let launcherUsers = computeGpuLauncherUsers(processes)
    if ((!launcherUsers || launcherUsers.length === 0) && poolLeases && poolLeases.length > 0) {
      const leaseOwners = [...new Set(poolLeases.map((l) => l.owner).filter((u) => u && u !== 'unknown'))]
      if (leaseOwners.length > 0) launcherUsers = leaseOwners
    }
    if ((!launcherUsers || launcherUsers.length === 0) && gateLock?.allowUser) {
      launcherUsers = [gateLock.allowUser]
    }

    nvidiaGpus.push({
      index,
      uuid,
      name,
      utilPct,
      memUtilPct,
      usedMiB,
      totalMiB,
      memPct,
      tempC,
      powerW: round1(powerW),
      powerLimitW: round1(powerLimitW),
      powerPct,
      state,
      stateLabel: label,
      statusReason: reason,
      poolSchedulable: false,
      processes,
      ...(launcherUsers ? { launcherUsers } : {}),
      ...(poolLeases && poolLeases.length > 0 ? { poolLeases } : {}),
      ...(gateLock ? { gateLock } : {}),
      processSummary: summarizeGpuProcessesWithLeases(processes, poolLeases, gateLock)
    })
  }
  nvidiaGpus.sort((a, b) => a.index - b.index)

  const topCpuProcesses = parsePsLines(sec.PS_CPU || '', 5)
  const topMemProcesses = parsePsLines(sec.PS_MEM || '', 5)

  const host: HostSnapshot = {
    id: meta.id,
    label: meta.label,
    isLocal: meta.isLocal,
    platform: 'linux',
    online: true,
    connectedVia: meta.connectedVia,
    attemptedTargets: meta.attemptedTargets,
    collectedAt: meta.collectedAt,
    durationMs: meta.durationMs,
    hostname,
    uptimeSec,
    cpu,
    memory,
    nvidiaGpus: nvidiaGpus.length > 0 ? nvidiaGpus : undefined,
    disks,
    topCpuProcesses,
    topMemProcesses,
    alerts: []
  }

  applyGpuPoolPolicyToHost(host)
  host.alerts = evaluateHostAlerts(host)
  return host
}

export function evaluateHostAlerts(host: HostSnapshot): HostAlert[] {
  const alerts: HostAlert[] = []

  if (!host.online) {
    alerts.push({
      hostId: host.id,
      hostLabel: host.label,
      severity: 'danger',
      title: `${host.label} 离线`,
      detail: host.error || 'SSH 探测超时或主机不可达'
    })
    return alerts
  }

  // High Load Avg check
  if (host.cpu) {
    const [l1, l5, l15] = host.cpu.loadAvg
    if (host.platform === 'linux' && (l1 >= Math.max(host.cpu.cores * 2.5, 32) || l1 >= 150)) {
      const hint = host.cpu.usagePct < 60 ? '（CPU 占用不高，疑有大量 IO/D-state 进程排队）' : ''
      alerts.push({
        hostId: host.id,
        hostLabel: host.label,
        severity: 'danger',
        title: `${host.label} Load Avg 极高`,
        detail: `${l1.toFixed(0)} / ${l5.toFixed(0)} / ${l15.toFixed(0)} · CPU ${host.cpu.usagePct}%${hint}`
      })
    } else if (host.platform === 'macos' && l1 >= Math.max(host.cpu.cores * 3, 24)) {
      alerts.push({
        hostId: host.id,
        hostLabel: host.label,
        severity: 'warn',
        title: `${host.label} Load 偏高`,
        detail: `${l1.toFixed(2)} / ${l5.toFixed(2)} / ${l15.toFixed(2)}（${host.cpu.cores} 核）`
      })
    }
  }

  // Memory pressure / tight memory check
  if (host.memory) {
    const m = host.memory
    if (host.platform === 'macos') {
      const lowFree = m.pressureFreePct !== undefined && m.pressureFreePct <= 40
      const highSwap = m.swapTotalBytes > 0 && m.swapUsedPct >= 70
      const highUsed = m.usedPct >= 90
      if (lowFree || highSwap || highUsed) {
        const sev =
          (m.pressureFreePct !== undefined && m.pressureFreePct <= 18) || m.swapUsedPct >= 92
            ? 'danger'
            : 'warn'
        const parts: string[] = [`${formatGiB(m.usedBytes)} / ${formatGiB(m.totalBytes)}`]
        if (m.pressureFreePct !== undefined) parts.push(`压力可用 ${m.pressureFreePct}%`)
        if (m.swapTotalBytes > 0) parts.push(`Swap ${formatGiB(m.swapUsedBytes)}/${formatGiB(m.swapTotalBytes)}`)
        alerts.push({
          hostId: host.id,
          hostLabel: host.label,
          severity: sev,
          title: `${host.label} 内存偏紧`,
          detail: parts.join(' · ')
        })
      }
    } else if (m.availablePct !== undefined && m.availablePct <= 15) {
      alerts.push({
        hostId: host.id,
        hostLabel: host.label,
        severity: m.availablePct <= 8 ? 'danger' : 'warn',
        title: `${host.label} 内存紧张`,
        detail: `可用 ${formatGiB(m.availableBytes || 0)} (${m.availablePct}%)`
      })
    }
  }

  // Disk fullness check
  for (const d of host.disks) {
    if (d.mount === '/' && d.usedPct >= 85) {
      alerts.push({
        hostId: host.id,
        hostLabel: host.label,
        severity: d.usedPct >= 90 ? 'danger' : 'warn',
        title: `${host.label} 根分区 / 偏满`,
        detail: `已用 ${d.usedPct}%（余 ${formatGiB(d.availBytes)}）`
      })
    } else if (d.mount.startsWith('/mnt/') && d.usedPct >= 90) {
      alerts.push({
        hostId: host.id,
        hostLabel: host.label,
        severity: d.usedPct >= 95 ? 'danger' : 'warn',
        title: `${host.label} ${d.mount} 空间紧张`,
        detail: `已用 ${d.usedPct}%（余 ${formatGiB(d.availBytes)}）`
      })
    }
  }

  // GPU high temperature check
  if (host.nvidiaGpus && host.nvidiaGpus.length > 0) {
    const hotGpus = host.nvidiaGpus.filter((g) => g.tempC >= 82)
    if (hotGpus.length > 0) {
      const maxTemp = Math.max(...hotGpus.map((g) => g.tempC))
      alerts.push({
        hostId: host.id,
        hostLabel: host.label,
        severity: maxTemp >= 88 ? 'danger' : 'warn',
        title: `${host.label} GPU 温度偏高`,
        detail: hotGpus.map((g) => `GPU ${g.index}: ${g.tempC}°C`).join(', ')
      })
    }
  }

  return alerts
}

function shortHostTag(host: HostSnapshot): string {
  if (host.isLocal) {
    if (/mac\s*mini/i.test(host.label)) return 'Mac'
    if (/macbook/i.test(host.label)) return 'MBP'
    return host.label.split(/[\s(]+/)[0] || 'Local'
  }
  return host.label.split(/[\s(]+/)[0] || host.id
}

function formatGpuDistCompact(counts: ReturnType<typeof countNvidiaGpuStates>): string {
  const parts: string[] = []
  if (counts.idle > 0) parts.push(`${counts.idle}空`)
  if (counts.shareable > 0) parts.push(`${counts.shareable}共`)
  if (counts.leased > 0) parts.push(`${counts.leased}独`)
  if (counts.inefficient > 0) parts.push(`${counts.inefficient}低`)
  if (counts.highLoad > 0) parts.push(`${counts.highLoad}高`)
  if (counts.saturated > 0) parts.push(`${counts.saturated}饱`)
  return parts.join(' ') || '无GPU'
}

function formatPoolPrimaryBarText(
  pool: ReturnType<typeof summarizeGpuPool>,
  compact: boolean
): string {
  const {
    schedulableTotal,
    schedulableIdle,
    schedulableShareable,
    schedulableInefficient
  } = pool

  if (schedulableTotal === 0) {
    return pool.offlineSchedulableHosts > 0 ? '可支配节点离线' : '可支配 0卡'
  }
  if (schedulableIdle > 0 && schedulableShareable > 0) {
    return compact
      ? `可支配 ${schedulableIdle}空+${schedulableShareable}共/${schedulableTotal}`
      : `可支配空闲 ${schedulableIdle}/${schedulableTotal} (+${schedulableShareable}共)`
  }
  if (schedulableIdle > 0) {
    return `可支配空闲 ${schedulableIdle}/${schedulableTotal}`
  }
  if (schedulableShareable > 0) {
    return compact
      ? `可支配 ${schedulableShareable}共/${schedulableTotal}`
      : `可支配 ${schedulableShareable}可共享/${schedulableTotal}`
  }
  if (pool.schedulableLeased > 0) {
    return compact
      ? `可支配 ${schedulableTotal}卡占(${pool.schedulableLeased}独)`
      : `可支配 ${schedulableTotal}卡占用(${pool.schedulableLeased}独占)`
  }
  if (schedulableInefficient > 0) {
    return compact
      ? `可支配 ${schedulableTotal}卡占(${schedulableInefficient}低)`
      : `可支配 ${schedulableTotal}卡占用(${schedulableInefficient}低效)`
  }
  return `可支配 ${schedulableTotal}卡占用`
}

export function buildStatusBarSummary(
  snapshot: BoardSnapshot,
  showStatusBar: boolean
): StatusBarSummary {
  if (!showStatusBar) {
    return {
      text: '',
      tone: 'neutral',
      tooltip: 'Host Resource Board (hidden in settings)',
      visible: false
    }
  }

  const pool = summarizeGpuPool(snapshot.hosts)
  const isMultiHost = snapshot.hosts.length >= 3
  const isLargeCluster = snapshot.hosts.length >= 4

  const nonGpuParts: string[] = []
  const schedulableLines: string[] = []
  const monitorOnlyCompactItems: string[] = []
  const monitorOnlyDetailLines: string[] = []
  const nonGpuLines: string[] = []
  const offlineLines: string[] = []

  let offlineCount = 0
  let localCompactPart = ''

  for (const host of snapshot.hosts) {
    const tag = shortHostTag(host)
    if (!host.online) {
      offlineCount++
      nonGpuParts.push(`${tag} 离线`)
      offlineLines.push(
        isLargeCluster
          ? `${tag}: 离线`
          : `${host.label}: 离线 (${(host.error || '不可达').slice(0, 48)})`
      )
      continue
    }

    if (host.nvidiaGpus && host.nvidiaGpus.length > 0) {
      const counts = countNvidiaGpuStates(host.nvidiaGpus)
      const hp = summarizeHostGpuPool(host)
      const cpuNum = host.cpu ? `${host.cpu.usagePct.toFixed(0)}%` : '--'
      const memNum = host.memory ? `${host.memory.usedPct.toFixed(0)}%` : '--'

      if (hp && hp.schedulableTotal > 0) {
        const shareSuffix = hp.schedulableShareable > 0 ? `+${hp.schedulableShareable}共` : ''
        const ineffSuffix =
          hp.schedulableIdle === 0 && hp.schedulableShareable === 0 && hp.schedulableInefficient > 0
            ? `(${hp.schedulableInefficient}低)`
            : ''
        schedulableLines.push(
          isLargeCluster
            ? `${host.label}: 可支配${hp.schedulableIdle}空${shareSuffix}${ineffSuffix}/${hp.schedulableTotal} (${counts.total}卡 C${cpuNum})`
            : `${host.label}: 可支配 ${hp.schedulableIdle}空${shareSuffix}${ineffSuffix}/${hp.schedulableTotal} · 全卡 ${formatGpuDistCompact(counts)} · C${cpuNum} M${memNum}`
        )
      } else {
        monitorOnlyCompactItems.push(`${host.label}(${counts.total}卡)`)
        monitorOnlyDetailLines.push(
          `${host.label}[仅监控]: C${cpuNum} M${memNum} · ${formatGpuDistCompact(counts)}`
        )
      }
    } else {
      const cpuPct = host.cpu ? `${Math.round(host.cpu.usagePct)}%` : '--'
      const part = `${tag} ${cpuPct}`
      nonGpuParts.push(part)
      if (host.isLocal) localCompactPart = part
      const memStr = host.memory
        ? `RAM ${formatGiB(host.memory.usedBytes)}/${formatGiB(host.memory.totalBytes)}`
        : ''
      const gpuStr = host.appleGpu ? ` · GPU ${host.appleGpu.deviceUtilPct}%` : ''
      nonGpuLines.push(
        isLargeCluster
          ? `${tag}: C${cpuPct} · ${memStr}`
          : `${host.label}: CPU ${cpuPct} · ${memStr}${gpuStr}`
      )
    }
  }

  const hasDanger = snapshot.alerts.some((a) => a.severity === 'danger')
  const hasWarn = snapshot.alerts.some((a) => a.severity === 'warn')
  const tone = hasDanger ? 'danger' : hasWarn ? 'warning' : 'neutral'
  const alertPrefix = hasDanger ? '⚠ ' : ''

  let chosenText: string
  if (pool.monitoredTotal > 0) {
    const buildPoolBar = (compact: boolean, includeLocal: boolean): string => {
      const parts: string[] = []
      if (includeLocal && localCompactPart) parts.push(localCompactPart)
      parts.push(formatPoolPrimaryBarText(pool, compact))
      if (pool.monitorOnlyTotal > 0 || pool.gpuHosts >= 2) {
        parts.push(`监控${pool.monitoredHosts}机${pool.monitoredTotal}卡`)
      }
      if (offlineCount > 0) parts.push(`${offlineCount}离线`)
      return `${alertPrefix}${parts.join(' · ')}`
    }

    chosenText = buildPoolBar(false, true)
    if (chosenText.length > 56) {
      chosenText = buildPoolBar(true, true)
    }
    if (chosenText.length > 60) {
      chosenText = buildPoolBar(true, false)
    }
  } else {
    chosenText = `${alertPrefix}${nonGpuParts.join(' · ') || 'Host Resources'}`
  }

  const tooltipLines: string[] = []
  if (pool.monitoredTotal > 0) {
    const primaryHeader = formatPoolPrimaryBarText(pool, false)
    const monitorSuffix =
      pool.monitorOnlyTotal > 0
        ? `监控 ${pool.monitoredHosts}机 ${pool.monitoredTotal}卡 · 其余 ${pool.monitorOnlyTotal}卡仅监控`
        : `监控 ${pool.monitoredHosts}机 ${pool.monitoredTotal}卡`
    tooltipLines.push(`${primaryHeader} · ${monitorSuffix}`)
  }
  tooltipLines.push(...schedulableLines)
  if (monitorOnlyCompactItems.length >= 3) {
    tooltipLines.push(`仅监控: ${monitorOnlyCompactItems.join(' · ')}`)
  } else {
    tooltipLines.push(...monitorOnlyDetailLines)
  }
  tooltipLines.push(...nonGpuLines)
  tooltipLines.push(...offlineLines)

  // Orca enforces max 256 chars on statusBar.update tooltip — append alerts only within budget
  const MAX_TOOLTIP_LEN = 250
  const hostSection = tooltipLines.join('\n') || 'Host Resource Board'
  let rawTooltip = hostSection
  if (snapshot.alerts.length > 0) {
    if (isLargeCluster) {
      const alertSummary = `⚠ ${snapshot.alerts.length}项告警: ${snapshot.alerts
        .slice(0, 2)
        .map((a) => a.title)
        .join(' / ')}`
      const shortAlert = `⚠ ${snapshot.alerts.length}项告警: ${snapshot.alerts[0].title}`
      const tinyAlert = `⚠ ${snapshot.alerts.length}项告警`
      if (hostSection.length + 1 + alertSummary.length <= MAX_TOOLTIP_LEN) {
        rawTooltip = `${hostSection}\n${alertSummary}`
      } else if (hostSection.length + 1 + shortAlert.length <= MAX_TOOLTIP_LEN) {
        rawTooltip = `${hostSection}\n${shortAlert}`
      } else if (hostSection.length + 1 + tinyAlert.length <= MAX_TOOLTIP_LEN) {
        rawTooltip = `${hostSection}\n${tinyAlert}`
      }
    } else {
      const alertLines = ['---']
      for (const alert of snapshot.alerts.slice(0, isMultiHost ? 2 : 4)) {
        alertLines.push(`• ${alert.title}: ${alert.detail}`)
      }
      rawTooltip = `${hostSection}\n${alertLines.join('\n')}`
    }
  }

  const tooltip =
    rawTooltip.length > MAX_TOOLTIP_LEN
      ? `${rawTooltip.slice(0, MAX_TOOLTIP_LEN - 3)}...`
      : rawTooltip
  const text = chosenText.length > 60 ? `${chosenText.slice(0, 57)}...` : chosenText
  return {
    text,
    tone,
    tooltip,
    visible: true
  }
}
