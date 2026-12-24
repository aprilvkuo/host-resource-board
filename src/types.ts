export interface PluginSettings {
  remoteHosts: string
  refreshIntervalSec: number
  sshTimeoutSec: number
  localHostLabel: string
  showStatusBar: boolean
}

export interface RemoteHostRoute {
  target: string
  jumpHost?: string
  display: string
}

export interface RemoteHostSpec {
  id: string
  label: string
  candidates: string[]
  routes?: RemoteHostRoute[]
}

export interface CpuMetrics {
  usagePct: number
  userPct?: number
  sysPct?: number
  iowaitPct?: number
  idlePct: number
  cores: number
  model: string
  loadAvg: [number, number, number]
}

export interface MemoryMetrics {
  totalBytes: number
  usedBytes: number
  usedPct: number
  freeBytes: number
  availableBytes?: number
  availablePct?: number
  wiredBytes?: number
  compressedBytes?: number
  buffCacheBytes?: number
  pressureFreePct?: number
  swapTotalBytes: number
  swapUsedBytes: number
  swapUsedPct: number
}

export interface AppleGpuMetrics {
  model: string
  cores?: number
  deviceUtilPct: number
  rendererUtilPct: number
  tilerUtilPct: number
  inUseBytes: number
  allocBytes: number
}

export type NvidiaGpuState =
  | 'idle'
  | 'inefficient'
  | 'shareable'
  | 'high_load'
  | 'saturated'

export interface NvidiaGpuStateCounts {
  total: number
  idle: number
  inefficient: number
  shareable: number
  highLoad: number
  saturated: number
  schedulable: number
}

export interface GpuProcessInfo {
  pid: number
  user: string
  name: string
  command: string
  usedMiB: number
}

export interface NvidiaGpuMetrics {
  index: number
  uuid?: string
  name: string
  utilPct: number
  memUtilPct: number
  usedMiB: number
  totalMiB: number
  memPct: number
  tempC: number
  powerW: number
  powerLimitW: number
  powerPct: number
  state: NvidiaGpuState
  stateLabel: string
  statusReason: string
  lowComputeDurationSec?: number
  poolSchedulable: boolean
  poolPolicyLabel?: string
  poolPolicyReason?: string
  processes: GpuProcessInfo[]
  processSummary: string
}

export type GpuPoolCanonicalHost = 'gpu3' | 'gpu224' | null

export interface HostGpuPoolSummary {
  canonicalHost: GpuPoolCanonicalHost
  schedulableTotal: number
  schedulableIdle: number
  schedulableInefficient: number
  schedulableShareable: number
  schedulableHighLoad: number
  schedulableSaturated: number
  schedulableAvailable: number
  monitorOnlyTotal: number
  monitoredTotal: number
}

export interface GpuPoolSummary {
  schedulableTotal: number
  schedulableIdle: number
  schedulableInefficient: number
  schedulableShareable: number
  schedulableHighLoad: number
  schedulableSaturated: number
  schedulableAvailable: number
  monitoredTotal: number
  monitorOnlyTotal: number
  monitoredHosts: number
  onlineHosts: number
  gpuHosts: number
  schedulableHosts: number
  offlineSchedulableHosts: number
}

export interface ProcessInfo {
  pid: number
  user: string
  cpuPct: number
  memPct: number
  rssBytes: number
  name: string
}

export interface DiskMetrics {
  mount: string
  filesystem: string
  totalBytes: number
  usedBytes: number
  availBytes: number
  usedPct: number
}

export type AlertSeverity = 'info' | 'warn' | 'danger'

export interface HostAlert {
  hostId: string
  hostLabel: string
  severity: AlertSeverity
  title: string
  detail: string
}

export type HostPlatform = 'macos' | 'linux' | 'unknown'

export interface HostSnapshot {
  id: string
  label: string
  isLocal: boolean
  platform: HostPlatform
  online: boolean
  error?: string
  connectedVia?: string
  attemptedTargets?: string[]
  collectedAt: number
  durationMs: number
  hostname: string
  hardwareModel?: string
  uptimeSec?: number
  cpu?: CpuMetrics
  memory?: MemoryMetrics
  appleGpu?: AppleGpuMetrics
  nvidiaGpus?: NvidiaGpuMetrics[]
  gpuPool?: HostGpuPoolSummary
  disks: DiskMetrics[]
  topCpuProcesses: ProcessInfo[]
  topMemProcesses: ProcessInfo[]
  alerts: HostAlert[]
}

export interface BoardSnapshot {
  collectedAt: number
  refreshIntervalSec: number
  hosts: HostSnapshot[]
  alerts: HostAlert[]
  poolSummary?: GpuPoolSummary
}

export interface StatusBarSummary {
  text: string
  tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
  tooltip: string
  visible: boolean
}
