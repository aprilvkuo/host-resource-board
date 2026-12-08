import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  evaluateHostAlerts,
  parseLinuxProbeOutput,
  parseMacProbeOutput,
  parseRemoteHostSpecs,
  splitSections
} from './parsers'
import type { BoardSnapshot, HostSnapshot, PluginSettings, RemoteHostSpec } from './types'

const execFileAsync = promisify(execFile)

export type CommandExecFn = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; env?: Record<string, string | undefined> }
) => Promise<{ stdout: string; stderr: string }>

const DEFAULT_MAX_BUFFER = 4 * 1024 * 1024

export const MAC_PROBE_SCRIPT = [
  'echo "===OS==="',
  'echo "Darwin"',
  'echo "===SYS==="',
  'hostname',
  'sysctl -n hw.model 2>/dev/null || echo ""',
  'sysctl -n machdep.cpu.brand_string 2>/dev/null || echo ""',
  'sysctl -n hw.ncpu 2>/dev/null || echo "1"',
  'sysctl -n hw.memsize 2>/dev/null || echo "0"',
  'echo "===LOAD==="',
  'sysctl -n vm.loadavg 2>/dev/null || echo ""',
  'echo "===SWAP==="',
  'sysctl -n vm.swapusage 2>/dev/null || echo ""',
  'echo "===UPTIME==="',
  'sysctl -n kern.boottime 2>/dev/null || echo ""',
  'echo "===PRESSURE==="',
  'memory_pressure -Q 2>/dev/null || true',
  'echo "===TOP==="',
  'top -l 2 -n 0 -s 1 2>/dev/null | grep -E "CPU usage:|PhysMem:|Load Avg:" || true',
  'echo "===GPU==="',
  'ioreg -r -d 1 -w 0 -c IOAccelerator 2>/dev/null | grep -E \'"(model|PerformanceStatistics|gpu-core-count)"\' || true',
  'echo "===DISK==="',
  'df -k / /System/Volumes/Data 2>/dev/null || df -k / 2>/dev/null || true',
  'echo "===PS_MEM==="',
  'ps -amcwwwxo pid=,user=,pcpu=,pmem=,rss=,comm= 2>/dev/null | head -n 8 || true',
  'echo "===PS_CPU==="',
  'ps -arcwwwxo pid=,user=,pcpu=,pmem=,rss=,comm= 2>/dev/null | head -n 8 || true'
].join('\n')

export const LINUX_LOCAL_MOUNTS_AWK = [
  'NF >= 3 {',
  '  dev = $1; mp = $2; fs = $3',
  '  if (fs ~ /^(fuse(\\..*)?|fusectl|nfs4?|cifs|smb3?|autofs|tmpfs|devtmpfs|squashfs|overlay|sshfs|glusterfs|ceph|lustre|9p|rpc_pipefs|nsfs|proc|sysfs|cgroup2?|debugfs|tracefs|ramfs)$/) next',
  '  if (fs !~ /^(ext[234]|xfs|btrfs|zfs|f2fs|vfat|jfs|reiserfs|bcachefs|ntfs3|exfat)$/) next',
  '  if (!((dev ~ /^\\/dev\\// && dev !~ /^\\/dev\\/loop/) || (fs == "zfs" && dev !~ /:/))) next',
  '  if (mp ~ /\\\\01[12]/) next',
  '  gsub(/\\\\040/, " ", mp)',
  '  depth = (mp == "/") ? 0 : split(mp, _p, "/")',
  '  if (!(dev in best) || depth < best_d[dev] || (depth == best_d[dev] && length(mp) < length(best[dev]))) {',
  '    if (!(dev in best)) order[++n] = dev',
  '    best[dev] = mp',
  '    best_d[dev] = depth',
  '  }',
  '}',
  'END {',
  '  for (i = 1; i <= n; i++) {',
  '    m = best[order[i]]',
  '    if (!seen_mp[m]++) print m',
  '  }',
  '}'
].join('\n')

export const LINUX_DF_FALLBACK_EXCLUDE_ARGS =
  '-x fuse -x fuse.ceph-fuse -x fuse.juicefs -x fuse.sshfs -x fuse.s3fs -x fuse.ossfs -x fusectl -x nfs -x nfs4 -x cifs -x smb3 -x autofs -x tmpfs -x devtmpfs -x squashfs -x overlay'

export const LINUX_DISK_PROBE_SCRIPT = [
  `awk '${LINUX_LOCAL_MOUNTS_AWK}' /proc/mounts 2>/dev/null | (`,
  '  set --',
  '  while IFS= read -r _m; do',
  '    [ -n "$_m" ] && set -- "$@" "$_m"',
  '  done',
  '  if [ "$#" -gt 0 ]; then',
  '    if command -v timeout >/dev/null 2>&1; then',
  '      timeout 3 df -kP -- "$@" 2>/dev/null || true',
  '    else',
  '      df -kP -- "$@" 2>/dev/null || true',
  '    fi',
  '  else',
  '    if command -v timeout >/dev/null 2>&1; then',
  `      timeout 3 df -kP ${LINUX_DF_FALLBACK_EXCLUDE_ARGS} -- / 2>/dev/null || true`,
  '    else',
  `      df -kP ${LINUX_DF_FALLBACK_EXCLUDE_ARGS} -- / 2>/dev/null || true`,
  '    fi',
  '  fi',
  ')'
].join('\n')

export const LINUX_PROBE_SCRIPT = [
  'echo "===OS==="',
  'echo "Linux"',
  'echo "===HOST==="',
  'hostname',
  'echo "===CPU_INFO==="',
  'nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo 2>/dev/null || echo 1',
  '(lscpu 2>/dev/null | grep -i "Model name:" | head -n 1) || (grep -m1 "model name" /proc/cpuinfo 2>/dev/null | sed "s/.*: *//") || echo ""',
  'echo "===CPU_STAT==="',
  'head -n 1 /proc/stat 2>/dev/null',
  'sleep 0.3',
  'head -n 1 /proc/stat 2>/dev/null',
  'echo "===LOAD==="',
  'cat /proc/loadavg 2>/dev/null || echo ""',
  'echo "===UPTIME==="',
  'cat /proc/uptime 2>/dev/null || echo ""',
  'echo "===MEM==="',
  'free -b 2>/dev/null || true',
  'echo "===DISK==="',
  LINUX_DISK_PROBE_SCRIPT,
  'if command -v nvidia-smi >/dev/null 2>&1; then',
  '  echo "===GPU==="',
  '  nvidia-smi --query-gpu=index,uuid,name,utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu,power.draw,power.limit --format=csv,noheader,nounits 2>/dev/null || true',
  '  echo "===GPU_PROCS==="',
  '  GP=$(nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits 2>/dev/null || true)',
  '  printf "%s\\n" "$GP"',
  '  PIDS=$(printf "%s\\n" "$GP" | awk -F"," \'{gsub(/ /, "", $2); if ($2 ~ /^[0-9]+$/) print $2}\' | sort -u | paste -sd, -)',
  '  echo "===GPU_PID_INFO==="',
  '  if [ -n "$PIDS" ]; then ps -o pid=,user:32=,args= -p "$PIDS" 2>/dev/null || true; fi',
  'fi',
  'echo "===PS_CPU==="',
  'ps -eo pid=,user:20=,pcpu=,pmem=,rss=,comm= --sort=-pcpu 2>/dev/null | head -n 8 || true',
  'echo "===PS_MEM==="',
  'ps -eo pid=,user:20=,pcpu=,pmem=,rss=,comm= --sort=-rss 2>/dev/null | head -n 8 || true'
].join('\n')

export const REMOTE_DISPATCH_SCRIPT = [
  'OS=$(uname -s 2>/dev/null || echo Linux)',
  'if [ "$OS" = "Darwin" ]; then',
  MAC_PROBE_SCRIPT,
  'else',
  LINUX_PROBE_SCRIPT,
  'fi'
].join('\n')

export function buildExecEnv(): Record<string, string | undefined> {
  const basePath = process.env.PATH || ''
  const extraPaths = ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin', '/usr/local/bin']
  const parts = basePath.split(':').filter(Boolean)
  for (const p of extraPaths) {
    if (!parts.includes(p)) parts.push(p)
  }
  return {
    ...process.env,
    PATH: parts.join(':'),
    LC_ALL: 'C'
  }
}

export const defaultExecRunner: CommandExecFn = async (file, args, options) => {
  const result = await execFileAsync(file, args, {
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    env: options.env,
    killSignal: 'SIGKILL'
  })
  return {
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? '')
  }
}

function summarizeExecError(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err || 'Unknown error')
  const e = err as { killed?: boolean; signal?: string; code?: string | number; stderr?: string; message?: string }
  if (e.killed || e.signal === 'SIGKILL' || e.code === 'ETIMEDOUT') {
    return '连接或采集超时'
  }
  const stderr = typeof e.stderr === 'string' ? e.stderr.trim() : ''
  if (stderr) {
    const firstLine = stderr
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('Warning: Permanently added'))
    if (firstLine) return firstLine.slice(0, 140)
  }
  return (e.message || '执行失败').split('\n')[0].slice(0, 140)
}

function makeOfflineHost(params: {
  id: string
  label: string
  isLocal: boolean
  error: string
  attemptedTargets?: string[]
  collectedAt: number
  durationMs: number
}): HostSnapshot {
  const host: HostSnapshot = {
    id: params.id,
    label: params.label,
    isLocal: params.isLocal,
    platform: 'unknown',
    online: false,
    error: params.error,
    attemptedTargets: params.attemptedTargets,
    collectedAt: params.collectedAt,
    durationMs: params.durationMs,
    hostname: params.label,
    disks: [],
    topCpuProcesses: [],
    topMemProcesses: [],
    alerts: []
  }
  host.alerts = evaluateHostAlerts(host)
  return host
}

export async function probeLocalHost(
  settings: PluginSettings,
  runner: CommandExecFn = defaultExecRunner,
  now: () => number = Date.now,
  platformOverride?: string
): Promise<HostSnapshot> {
  const startedAt = now()
  const platform = platformOverride ?? process.platform
  const script = platform === 'darwin' ? MAC_PROBE_SCRIPT : LINUX_PROBE_SCRIPT
  const env = buildExecEnv()

  try {
    const { stdout } = await runner('/bin/sh', ['-c', script], {
      timeout: 8000,
      maxBuffer: DEFAULT_MAX_BUFFER,
      env
    })
    const collectedAt = now()
    const durationMs = Math.max(0, collectedAt - startedAt)
    const sec = splitSections(stdout)
    const detectedOs = (sec.OS || '').trim().toLowerCase()
    if (detectedOs === 'darwin' || platform === 'darwin') {
      return parseMacProbeOutput(stdout, {
        id: 'local',
        labelOverride: settings.localHostLabel,
        isLocal: true,
        connectedVia: 'local',
        collectedAt,
        durationMs
      })
    }
    return parseLinuxProbeOutput(stdout, {
      id: 'local',
      label: settings.localHostLabel.trim() || 'Local Linux',
      isLocal: true,
      connectedVia: 'local',
      collectedAt,
      durationMs
    })
  } catch (err) {
    const collectedAt = now()
    return makeOfflineHost({
      id: 'local',
      label: settings.localHostLabel.trim() || 'Local Host',
      isLocal: true,
      error: summarizeExecError(err),
      collectedAt,
      durationMs: Math.max(0, collectedAt - startedAt)
    })
  }
}

export async function probeRemoteHost(
  spec: RemoteHostSpec,
  sshTimeoutSec: number,
  runner: CommandExecFn = defaultExecRunner,
  now: () => number = Date.now
): Promise<HostSnapshot> {
  const startedAt = now()
  const env = buildExecEnv()
  const attemptedTargets: string[] = []
  const errors: string[] = []
  const execTimeoutMs = Math.max(4000, (sshTimeoutSec + 4) * 1000)

  for (const target of spec.candidates) {
    attemptedTargets.push(target)
    try {
      const { stdout } = await runner(
        'ssh',
        [
          '-o',
          'BatchMode=yes',
          '-o',
          `ConnectTimeout=${Math.max(2, Math.round(sshTimeoutSec))}`,
          '-o',
          'StrictHostKeyChecking=accept-new',
          '-o',
          'ServerAliveInterval=3',
          '-o',
          'ServerAliveCountMax=1',
          target,
          REMOTE_DISPATCH_SCRIPT
        ],
        {
          timeout: execTimeoutMs,
          maxBuffer: DEFAULT_MAX_BUFFER,
          env
        }
      )

      const collectedAt = now()
      const durationMs = Math.max(0, collectedAt - startedAt)
      const sec = splitSections(stdout)
      const detectedOs = (sec.OS || '').trim().toLowerCase()

      if (detectedOs === 'darwin') {
        return parseMacProbeOutput(stdout, {
          id: spec.id,
          labelOverride: spec.label,
          isLocal: false,
          connectedVia: target,
          attemptedTargets,
          collectedAt,
          durationMs
        })
      }

      return parseLinuxProbeOutput(stdout, {
        id: spec.id,
        label: spec.label,
        isLocal: false,
        connectedVia: target,
        attemptedTargets,
        collectedAt,
        durationMs
      })
    } catch (err) {
      errors.push(`${target}: ${summarizeExecError(err)}`)
    }
  }

  const collectedAt = now()
  return makeOfflineHost({
    id: spec.id,
    label: spec.label,
    isLocal: false,
    error: errors.join(' | ') || 'SSH 探测失败',
    attemptedTargets,
    collectedAt,
    durationMs: Math.max(0, collectedAt - startedAt)
  })
}

export async function collectBoardSnapshot(
  settings: PluginSettings,
  runner: CommandExecFn = defaultExecRunner,
  now: () => number = Date.now,
  platformOverride?: string
): Promise<BoardSnapshot> {
  const remoteSpecs = parseRemoteHostSpecs(settings.remoteHosts)
  const tasks: Array<Promise<HostSnapshot>> = [
    probeLocalHost(settings, runner, now, platformOverride),
    ...remoteSpecs.map((spec) => probeRemoteHost(spec, settings.sshTimeoutSec, runner, now))
  ]

  const hosts = await Promise.all(tasks)
  const alerts = hosts.flatMap((h) => h.alerts)

  return {
    collectedAt: now(),
    refreshIntervalSec: settings.refreshIntervalSec,
    hosts,
    alerts
  }
}
