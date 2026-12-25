import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { assert, test } from 'orca/testing'
import {
  buildStatusBarSummary,
  classifyNvidiaGpu,
  countNvidiaGpuStates,
  formatGpuDistribution,
  friendlyMacModel,
  GpuHistoryTracker,
  isLinuxLocalDiskSource,
  resolveGpuPoolHostKey,
  resolveGpuPoolPolicy,
  summarizeGpuPool,
  computeGpuLauncherUsers,
  extractContainerIdFromCgroup,
  extractUserFromHostPath,
  isLeaseActiveAt,
  normalizePoolServerName,
  parseUtcTimestampMs,
  resolveGpuPidLauncher,
  shortenLeaseTaskName,
  isValidSshTarget,
  parseLinuxProbeOutput,
  parseMacProbeOutput,
  parseMacVmStat,
  parseRemoteHostSpecs
} from './parsers'
import {
  buildSshHubCacheArgs,
  buildSshProbeArgs,
  collectBoardSnapshot,
  computeCpuUsageFromTicks,
  defaultExecRunner,
  fetchHubCache,
  getSshControlMasterDir,
  hasActiveControlMasterSocket,
  HUB_CACHE_COLD_TIMEOUT_MS,
  HUB_CACHE_HOT_TIMEOUT_MS,
  HUB_CACHE_READ_SCRIPT,
  LINUX_DF_FALLBACK_EXCLUDE_ARGS,
  LINUX_DISK_PROBE_SCRIPT,
  LINUX_LOCAL_MOUNTS_AWK,
  LINUX_PROBE_SCRIPT,
  MAC_FAST_PROBE_SCRIPT,
  MAX_REMOTE_CONCURRENCY,
  mapWithConcurrency,
  parseHubCacheOutput,
  probeRemoteHost,
  REMOTE_DISPATCH_SCRIPT,
  resolveHubCacheTimeoutMs
} from './probes'

const execFileAsync = promisify(execFile)
import type { BoardSnapshot, HostSnapshot } from './types'

const SAMPLE_MAC_OUTPUT = `===OS===
Darwin
===SYS===
eggdeMac-mini.local
Mac16,10
Apple M4
10
17179869184
===LOAD===
{ 8.49 4.84 3.74 }
===SWAP===
total = 6144.00M  used = 4413.44M  free = 1730.56M  (encrypted)
===UPTIME===
{ sec = 1796000000, usec = 0 } Tue Dec  1 00:00:00 2026
===PRESSURE===
The system has 17179869184 (1048576 pages with a page size of 16384).
System-wide memory free percentage: 39%
===TOP===
Load Avg: 8.49, 4.84, 3.74
CPU usage: 10.00% user, 12.00% sys, 78.00% idle
PhysMem: 15G used (2550M wired, 6881M compressor), 893M unused.
Load Avg: 8.49, 4.84, 3.74
CPU usage: 7.50% user, 5.90% sys, 86.60% idle
PhysMem: 15G used (2550M wired, 6881M compressor), 893M unused.
===GPU===
      "PerformanceStatistics" = {"In use system memory (driver)"=0,"Alloc system memory"=6635724800,"Tiler Utilization %"=62,"Renderer Utilization %"=61,"Device Utilization %"=62,"In use system memory"=412090368}
      "model" = "Apple M4"
      "gpu-core-count" = 10
===DISK===
Filesystem     1024-blocks      Used Available Capacity iused     ifree %iused  Mounted on
/dev/disk3s1s1   239362496  11982340  44040192    22%  453019 378152240    0%   /
/dev/disk3s5     239362496 169252600  44040192    80% 2506224 378152240    1%   /System/Volumes/Data
===PS_MEM===
  101 egg    2.3  2.7  455680 Orca Helper (Renderer)
  102 egg    1.1  2.6  437248 Orca
===PS_CPU===
  201 egg   28.5  0.7  114688 WPS Office
  202 _windowserver  8.3  0.2   31744 WindowServer
`

const SAMPLE_LINUX_OUTPUT = `===OS===
Linux
===HOST===
ucloud-wlcb-gpu-003
===CPU_INFO===
128
Model name:                              Intel(R) Xeon(R) Platinum 8358 CPU @ 2.60GHz
===CPU_STAT===
cpu  1000 100 500 8000 400 0 0 0 0 0
cpu  1300 100 600 8600 400 0 0 0 0 0
===LOAD===
3126.00 3123.30 3094.70 44/20687 1635924
===UPTIME===
3394274.49 346706209.70
===MEM===
               total        used        free      shared  buff/cache   available
Mem:     2164134600704 331999660032 214914621440 83914821632 1617220319232 1737636380672
Swap:     8589930496  8536000000    53930496
===DISK===
Filesystem                        1024-blocks       Used  Available Capacity Mounted on
/dev/mapper/ubuntu--vg-ubuntu--lv   918663076  785810968   86112860      91% /
/dev/sda2                             1992552     423944    1447368      23% /boot
/dev/nvme2n1                       7442102488 4618881280 2448131528      66% /mnt/disk2
===GPU===
0, GPU-aaa, NVIDIA A100-SXM4-80GB, 0, 0, 60341, 81920, 36, 72.70, 400.00
1, GPU-bbb, NVIDIA A100-SXM4-80GB, 91, 10, 4288, 81920, 46, 150.26, 400.00
2, GPU-ccc, NVIDIA A100-SXM4-80GB, 98, 75, 72543, 81920, 84, 362.90, 400.00
3, GPU-ddd, NVIDIA A100-SXM4-80GB, 0, 0, 0, 81920, 33, 65.00, 400.00
===GPU_PROCS===
GPU-aaa, 1499962, VLLM::EngineCore, 60341
GPU-bbb, 1640600, /usr/bin/python3, 4288
GPU-ccc, 1650373, /mnt/disk2/guohongjie_home/bin/santa_gpu_lns5, 36000
GPU-ccc, 1650375, /mnt/disk2/guohongjie_home/bin/santa_gpu_lns5, 36543
===GPU_PID_INFO===
1499962 root VLLM::EngineCore --model qwen
1640600 liuyutong /usr/bin/python3 train_sft.py --epochs 3
1650373 guohongjie /mnt/disk2/guohongjie_home/bin/santa_gpu_lns5 --seed 1
1650375 guohongjie /mnt/disk2/guohongjie_home/bin/santa_gpu_lns5 --seed 2
===PS_CPU===
1650605 liuyutong 382.0 0.1 61168 python3
===PS_MEM===
1499962 root 178.0 0.2 4149900 VLLM::EngineCore
`

test('parseRemoteHostSpecs handles primary|fallback, labels, and rejects unsafe tokens', () => {
  const specs = parseRemoteHostSpecs('gpu3_ali|gpu3, gpu52, Mac mini=mac-mini-frp|mac-mini, bad host;rm -rf /')
  assert.equal(specs.length, 3)
  assert.equal(specs[0].label, 'gpu3')
  assert.deepEqual(specs[0].candidates, ['gpu3_ali', 'gpu3'])
  assert.equal(specs[1].label, 'gpu52')
  assert.deepEqual(specs[1].candidates, ['gpu52'])
  assert.equal(specs[2].label, 'Mac mini')
  assert.deepEqual(specs[2].candidates, ['mac-mini-frp', 'mac-mini'])
})

test('classifyNvidiaGpu accurately classifies real gpu3 GPU 0~7 multi-dimensional samples', () => {
  // Real gpu3 snapshot: GPU 0~3 triwalk_gpu_v3 -> shareable
  const g0 = classifyNvidiaGpu({
    utilPct: 91,
    memUtilPct: 10,
    usedMiB: 4288,
    totalMiB: 81920,
    powerW: 150.26,
    powerLimitW: 400,
    tempC: 46,
    processCount: 8
  })
  assert.equal(g0.state, 'shareable')
  assert.equal(g0.label, '活跃计算 · 可尝试共享')
  assert.ok(g0.reason.includes('显存余 95%'))

  const g1 = classifyNvidiaGpu({
    utilPct: 95,
    memUtilPct: 15,
    usedMiB: 4288,
    totalMiB: 81920,
    powerW: 159.46,
    powerLimitW: 400,
    tempC: 45,
    processCount: 8
  })
  assert.equal(g1.state, 'shareable')

  const g2 = classifyNvidiaGpu({
    utilPct: 100,
    memUtilPct: 28,
    usedMiB: 11422,
    totalMiB: 81920,
    powerW: 207.54,
    powerLimitW: 400,
    tempC: 47,
    processCount: 9
  })
  assert.equal(g2.state, 'shareable')
  assert.ok(g2.reason.includes('显存余 86%'))

  const g3 = classifyNvidiaGpu({
    utilPct: 94,
    memUtilPct: 15,
    usedMiB: 4288,
    totalMiB: 81920,
    powerW: 147.5,
    powerLimitW: 400,
    tempC: 43,
    processCount: 8
  })
  assert.equal(g3.state, 'shareable')

  // Real gpu3 GPU 4~5: VLLM::Worker_TP0/TP1 -> saturated
  const g4 = classifyNvidiaGpu({
    utilPct: 100,
    memUtilPct: 75,
    usedMiB: 71801,
    totalMiB: 81920,
    powerW: 365.48,
    powerLimitW: 400,
    tempC: 69,
    processCount: 1
  })
  assert.equal(g4.state, 'saturated')
  assert.equal(g4.label, '资源饱和')

  const g5 = classifyNvidiaGpu({
    utilPct: 100,
    memUtilPct: 75,
    usedMiB: 71801,
    totalMiB: 81920,
    powerW: 354.68,
    powerLimitW: 400,
    tempC: 64,
    processCount: 1
  })
  assert.equal(g5.state, 'saturated')

  // Real gpu3 GPU 6: completely free -> idle
  const g6 = classifyNvidiaGpu({
    utilPct: 0,
    memUtilPct: 0,
    usedMiB: 0,
    totalMiB: 81920,
    powerW: 65.8,
    powerLimitW: 400,
    tempC: 32,
    processCount: 0
  })
  assert.equal(g6.state, 'idle')
  assert.equal(g6.label, '完全空闲')

  // Real gpu3 GPU 7: python hitting TDP ceiling (404/400W) -> saturated
  const g7 = classifyNvidiaGpu({
    utilPct: 97,
    memUtilPct: 44,
    usedMiB: 32605,
    totalMiB: 81920,
    powerW: 404.21,
    powerLimitW: 400,
    tempC: 64,
    processCount: 1
  })
  assert.equal(g7.state, 'saturated')
  assert.ok(g7.reason.includes('功耗 101% 触顶'))
})

test('classifyNvidiaGpu covers all 5 tiers and boundary conditions', () => {
  // 1. idle with tiny driver overhead (<512 MiB, <2%, no process, util <5%)
  const idleTiny = classifyNvidiaGpu({
    utilPct: 2,
    memUtilPct: 0,
    usedMiB: 120,
    totalMiB: 81920,
    powerW: 55,
    powerLimitW: 400,
    tempC: 30,
    processCount: 0
  })
  assert.equal(idleTiny.state, 'idle')

  // 2. inefficient first sample
  const ineffFirst = classifyNvidiaGpu({
    utilPct: 0,
    memUtilPct: 0,
    usedMiB: 12698,
    totalMiB: 81920,
    powerW: 70,
    powerLimitW: 400,
    tempC: 35,
    processCount: 1
  })
  assert.equal(ineffFirst.state, 'inefficient')
  assert.equal(ineffFirst.label, '低效占卡')
  assert.ok(ineffFirst.reason.includes('几乎无计算'))

  // 2b. inefficient with sustained rolling duration
  const ineffRolling = classifyNvidiaGpu(
    {
      utilPct: 14,
      memUtilPct: 10,
      usedMiB: 20480,
      totalMiB: 81920,
      powerW: 90,
      powerLimitW: 400,
      tempC: 38,
      processCount: 1
    },
    {
      sampleCount: 4,
      avgUtilPct: 8,
      avgMemUtilPct: 6,
      avgPowerPct: 22,
      lowComputeDurationSec: 300
    }
  )
  assert.equal(ineffRolling.state, 'inefficient')
  assert.ok(ineffRolling.reason.includes('低效占卡 5m'))

  // 3. high_load via high memUtil + power
  const highMemBw = classifyNvidiaGpu({
    utilPct: 65,
    memUtilPct: 62,
    usedMiB: 24576,
    totalMiB: 81920,
    powerW: 220,
    powerLimitW: 400,
    tempC: 58,
    processCount: 1
  })
  assert.equal(highMemBw.state, 'high_load')
  assert.equal(highMemBw.label, '高负载计算')

  // 3b. high_load via high power + util
  const highPower = classifyNvidiaGpu({
    utilPct: 76,
    memUtilPct: 30,
    usedMiB: 18000,
    totalMiB: 81920,
    powerW: 300,
    powerLimitW: 400,
    tempC: 62,
    processCount: 1
  })
  assert.equal(highPower.state, 'high_load')

  // 3c. high_load via high VRAM + active compute
  const highVram = classifyNvidiaGpu({
    utilPct: 55,
    memUtilPct: 25,
    usedMiB: 57344,
    totalMiB: 81920,
    powerW: 210,
    powerLimitW: 400,
    tempC: 56,
    processCount: 1
  })
  assert.equal(highVram.state, 'high_load')

  // 3d. high_load via composite mid-high
  const highComposite = classifyNvidiaGpu({
    utilPct: 86,
    memUtilPct: 48,
    usedMiB: 24576,
    totalMiB: 81920,
    powerW: 240,
    powerLimitW: 400,
    tempC: 58,
    processCount: 1
  })
  assert.equal(highComposite.state, 'high_load')

  // 4. saturated via VRAM >= 88%
  const satVram = classifyNvidiaGpu({
    utilPct: 35,
    memUtilPct: 20,
    usedMiB: 73728,
    totalMiB: 81920,
    powerW: 190,
    powerLimitW: 400,
    tempC: 54,
    processCount: 1
  })
  assert.equal(satVram.state, 'saturated')
  assert.ok(satVram.reason.includes('显存 90%'))

  // 4b. saturated via compute + memUtil dual saturation
  const satDual = classifyNvidiaGpu({
    utilPct: 92,
    memUtilPct: 84,
    usedMiB: 20000,
    totalMiB: 81920,
    powerW: 260,
    powerLimitW: 400,
    tempC: 66,
    processCount: 1
  })
  assert.equal(satDual.state, 'saturated')
  assert.ok(satDual.reason.includes('双饱和'))

  // 4c. saturated via thermal throttling threshold
  const satThermal = classifyNvidiaGpu({
    utilPct: 82,
    memUtilPct: 30,
    usedMiB: 20000,
    totalMiB: 81920,
    powerW: 240,
    powerLimitW: 400,
    tempC: 84,
    processCount: 1
  })
  assert.equal(satThermal.state, 'saturated')
  assert.ok(satThermal.reason.includes('温度 84°C 临界'))
})

test('GpuHistoryTracker tracks sustained inefficient duration and resets on active load', () => {
  const tracker = new GpuHistoryTracker()
  const makeHost = (collectedAt: number, utilPct: number, memUtilPct: number, powerW: number): HostSnapshot => ({
    id: 'remote:gpu3',
    label: 'gpu3',
    isLocal: false,
    platform: 'linux',
    online: true,
    collectedAt,
    durationMs: 100,
    hostname: 'gpu3',
    disks: [],
    topCpuProcesses: [],
    topMemProcesses: [],
    alerts: [],
    nvidiaGpus: [
      {
        index: 0,
        name: 'NVIDIA A100-SXM4-80GB',
        utilPct,
        memUtilPct,
        usedMiB: 24576,
        totalMiB: 81920,
        memPct: 30,
        tempC: 36,
        powerW,
        powerLimitW: 400,
        powerPct: (powerW / 400) * 100,
        state: 'inefficient',
        stateLabel: '低效占卡',
        statusReason: '',
        processes: [{ pid: 100, user: 'alice', name: 'python', command: 'python', usedMiB: 24576 }],
        processSummary: 'python (alice, 24.0G)'
      }
    ]
  })

  // Sample 1 at t=0: first sample
  const h1 = makeHost(1_000_000, 0, 0, 70)
  tracker.applyToHost(h1)
  assert.equal(h1.nvidiaGpus![0].state, 'inefficient')
  assert.ok(h1.nvidiaGpus![0].statusReason.includes('几乎无计算'))

  // Sample 2 at t+3m: sustained inefficient
  const h2 = makeHost(1_000_000 + 180_000, 2, 1, 72)
  tracker.applyToHost(h2)
  assert.equal(h2.nvidiaGpus![0].state, 'inefficient')
  assert.equal(h2.nvidiaGpus![0].lowComputeDurationSec, 180)
  assert.ok(h2.nvidiaGpus![0].statusReason.includes('低效占卡 3m'))

  // Sample 3 at t+5m with slight blip (util=14%, avg still < 15%): remains inefficient
  const h3 = makeHost(1_000_000 + 300_000, 14, 10, 88)
  tracker.applyToHost(h3)
  assert.equal(h3.nvidiaGpus![0].state, 'inefficient')
  assert.equal(h3.nvidiaGpus![0].lowComputeDurationSec, 300)
  assert.ok(h3.nvidiaGpus![0].statusReason.includes('低效占卡 5m'))

  // Sample 4 at t+6m: active training ramps up -> exits inefficient immediately
  const h4 = makeHost(1_000_000 + 360_000, 88, 52, 290)
  tracker.applyToHost(h4)
  assert.equal(h4.nvidiaGpus![0].state, 'high_load')
  assert.equal(h4.nvidiaGpus![0].lowComputeDurationSec, undefined)
})

test('friendlyMacModel formats Apple Silicon Mac models nicely', () => {
  assert.equal(friendlyMacModel('Mac16,10', 'Apple M4', 'eggdeMac-mini.local'), 'Mac mini (M4)')
  assert.equal(friendlyMacModel('Mac16,6', 'Apple M4 Pro', 'mbp.local'), 'MacBook Pro (M4 Pro)')
})

test('parseMacProbeOutput parses CPU, unified memory, swap, Apple GPU, disks, processes and alerts', () => {
  const host = parseMacProbeOutput(SAMPLE_MAC_OUTPUT, {
    id: 'local',
    isLocal: true,
    connectedVia: 'local',
    collectedAt: 1796100000000,
    durationMs: 1120
  })

  assert.equal(host.online, true)
  assert.equal(host.platform, 'macos')
  assert.equal(host.label, 'Mac mini (M4)')
  assert.equal(host.cpu?.usagePct, 13.4)
  assert.equal(host.cpu?.userPct, 7.5)
  assert.equal(host.cpu?.sysPct, 5.9)
  assert.equal(host.cpu?.cores, 10)
  assert.deepEqual(host.cpu?.loadAvg, [8.49, 4.84, 3.74])
  assert.equal(host.memory?.pressureFreePct, 39)
  assert.ok((host.memory?.swapUsedPct ?? 0) > 70)
  assert.equal(host.appleGpu?.deviceUtilPct, 62)
  assert.equal(host.appleGpu?.rendererUtilPct, 61)
  assert.equal(host.appleGpu?.tilerUtilPct, 62)
  assert.equal(host.appleGpu?.cores, 10)
  assert.equal(host.disks.length, 2)
  assert.equal(host.topMemProcesses[0]?.name, 'Orca Helper (Renderer)')
  assert.equal(host.topCpuProcesses[0]?.name, 'WPS Office')
  assert.ok(host.alerts.some((a) => a.title.includes('内存偏紧')))
})

test('parseLinuxProbeOutput parses /proc/stat CPU, RAM, disks, 5-tier NVIDIA GPUs, processes and alerts', () => {
  const host = parseLinuxProbeOutput(SAMPLE_LINUX_OUTPUT, {
    id: 'remote:gpu3',
    label: 'gpu3',
    isLocal: false,
    connectedVia: 'gpu3_ali',
    attemptedTargets: ['gpu3_ali'],
    collectedAt: 1796100000000,
    durationMs: 650
  })

  assert.equal(host.online, true)
  assert.equal(host.platform, 'linux')
  assert.equal(host.hostname, 'ucloud-wlcb-gpu-003')
  // Delta total = 1000, user=300, sys=100, idle=600 -> usagePct = 40.0
  assert.equal(host.cpu?.usagePct, 40)
  assert.equal(host.cpu?.userPct, 30)
  assert.equal(host.cpu?.sysPct, 10)
  assert.equal(host.cpu?.cores, 128)
  assert.equal(host.disks.some((d) => d.mount === '/boot'), false)
  assert.equal(host.disks.some((d) => d.mount === '/'), true)
  assert.equal(host.nvidiaGpus?.length, 4)

  const [g0, g1, g2, g3] = host.nvidiaGpus!
  assert.equal(g0.state, 'inefficient')
  assert.equal(g0.stateLabel, '低效占卡')
  assert.equal(g0.memUtilPct, 0)
  assert.ok(g0.processSummary.includes('VLLM::EngineCore'))

  assert.equal(g1.state, 'shareable')
  assert.equal(g1.stateLabel, '活跃计算 · 可尝试共享')
  assert.equal(g1.memUtilPct, 10)
  assert.equal(g1.powerPct, 37.6)
  assert.ok(g1.statusReason.includes('显存余 95%'))
  assert.ok(g1.processSummary.includes('train_sft.py'))
  assert.ok(g1.processSummary.includes('liuyutong'))

  assert.equal(g2.state, 'saturated')
  assert.equal(g2.stateLabel, '资源饱和')
  assert.equal(g2.memUtilPct, 75)
  assert.ok(g2.processSummary.includes('2× santa_gpu_lns5'))
  assert.ok(g2.processSummary.includes('guohongjie'))

  assert.equal(g3.state, 'idle')
  assert.equal(g3.stateLabel, '完全空闲')
  assert.equal(g3.processSummary, '空闲')

  const counts = countNvidiaGpuStates(host.nvidiaGpus!)
  assert.equal(counts.total, 4)
  assert.equal(counts.idle, 1)
  assert.equal(counts.shareable, 1)
  assert.equal(counts.inefficient, 1)
  assert.equal(counts.saturated, 1)
  assert.equal(counts.schedulable, 2)
  assert.equal(formatGpuDistribution(counts), '1空闲 · 1可共享 · 1低效 · 1饱和')

  assert.ok(host.alerts.some((a) => a.title.includes('Load Avg 极高')))
  assert.ok(host.alerts.some((a) => a.title.includes('根分区 / 偏满')))
  assert.ok(host.alerts.some((a) => a.title.includes('GPU 温度偏高')))
})

test('probeRemoteHost falls back from primary to secondary SSH target using stdin', async () => {
  const calls: string[] = []
  const spec = { id: 'remote:gpu3', label: 'gpu3', candidates: ['gpu3_ali', 'gpu3'] }
  const snap = await probeRemoteHost(
    spec,
    5,
    async (_bin, args, opts) => {
      assert.equal(opts.input, REMOTE_DISPATCH_SCRIPT)
      assert.deepEqual(args.slice(-2), ['sh', '-s'])
      const target = args[args.length - 3]
      calls.push(target)
      if (target === 'gpu3_ali') {
        throw Object.assign(new Error('connect failed'), { stderr: 'ssh: connect to host gpu3_ali timed out' })
      }
      return { stdout: SAMPLE_LINUX_OUTPUT, stderr: '' }
    },
    () => 1796100000000
  )

  assert.deepEqual(calls, ['gpu3_ali', 'gpu3'])
  assert.equal(snap.online, true)
  assert.equal(snap.connectedVia, 'gpu3')
  assert.deepEqual(snap.attemptedTargets, ['gpu3_ali', 'gpu3'])
})

test('buildStatusBarSummary formats scheduling-oriented GPU summary, tooltip, and respects showStatusBar=false', () => {
  const mac = parseMacProbeOutput(SAMPLE_MAC_OUTPUT, {
    id: 'local',
    isLocal: true,
    collectedAt: 1796100000000,
    durationMs: 500
  })
  const gpu3 = parseLinuxProbeOutput(SAMPLE_LINUX_OUTPUT, {
    id: 'remote:gpu3',
    label: 'gpu3',
    isLocal: false,
    connectedVia: 'gpu3_ali',
    collectedAt: 1796100000000,
    durationMs: 500
  })
  const board: BoardSnapshot = {
    collectedAt: 1796100000000,
    refreshIntervalSec: 15,
    hosts: [mac, gpu3],
    alerts: [...mac.alerts, ...gpu3.alerts]
  }

  const summary = buildStatusBarSummary(board, true)
  assert.equal(summary.visible, true)
  assert.equal(summary.tone, 'danger')
  assert.ok(summary.text.includes('Mac 13%'))
  // SAMPLE_LINUX_OUTPUT has gpu3 cards 0(inefficient, pool), 1(shareable, pool), 2(saturated, excluded), 3(idle, excluded)
  // Card 3 (idle) MUST NOT leak into schedulable idle! Only 1 shareable out of 2 schedulable.
  assert.ok(summary.text.includes('可支配 1可共享/2'), `unexpected text: ${summary.text}`)
  assert.ok(summary.text.includes('监控2机4卡'))
  assert.ok(summary.tooltip.includes('其余 2卡仅监控'))
  assert.ok(summary.tooltip.length <= 256)
  assert.ok(summary.text.length <= 60)

  // Test monitor-only host (only excluded gpu3:2 card) -> strictly 0 schedulable
  const satHost: HostSnapshot = {
    ...gpu3,
    nvidiaGpus: gpu3.nvidiaGpus!.filter((g) => g.state === 'saturated')
  }
  const satSummary = buildStatusBarSummary(
    { collectedAt: 1796100000000, refreshIntervalSec: 15, hosts: [satHost], alerts: [] },
    true
  )
  assert.ok(satSummary.text.includes('可支配 0卡'))
  assert.ok(satSummary.text.includes('监控1机1卡'))

  const hidden = buildStatusBarSummary(board, false)
  assert.equal(hidden.visible, false)
})
test('LINUX_LOCAL_MOUNTS_AWK selects only local block/ZFS mounts and excludes FUSE, NFS, squashfs, and bind mounts', async () => {
  const sampleProcMounts = [
    'sysfs /sys sysfs rw,nosuid,nodev,noexec,relatime 0 0',
    'proc /proc proc rw,nosuid,nodev,noexec,relatime 0 0',
    'udev /dev devtmpfs rw,nosuid,relatime 0 0',
    'tmpfs /run tmpfs rw,nosuid,nodev,noexec,relatime 0 0',
    '/dev/mapper/ubuntu--vg-ubuntu--lv /var/lib/docker/mounts/root-bind ext4 rw,relatime 0 0',
    '/dev/mapper/ubuntu--vg-ubuntu--lv / ext4 rw,relatime,stripe=64 0 0',
    '/dev/nvme1n1 /mnt/disk1 ext4 rw,relatime 0 0',
    '/dev/nvme2n1 /mnt/zt/local ext4 rw,relatime 0 0',
    '/dev/nvme2n1 /mnt/disk2 ext4 rw,relatime 0 0',
    '/dev/nvme2n1 /mnt/disk2/nested-bind ext4 rw,relatime 0 0',
    '/dev/nvme3n1 /mnt/my\\040data xfs rw,relatime 0 0',
    '/dev/sdb1 /mnt/btrfs-pool btrfs rw,relatime 0 0',
    '/dev/sdb1 /mnt/btrfs-pool/home btrfs rw,relatime 0 0',
    '/dev/sdc1 /mnt/flash f2fs rw,relatime 0 0',
    '/dev/sda1 /boot/efi vfat rw,relatime 0 0',
    'rpool/ROOT/ubuntu /mnt/zfs zfs rw,xattr,noacl 0 0',
    'ceph-fuse /mnt/ceph_data fuse.ceph-fuse rw,nosuid,nodev,relatime,allow_other 0 0',
    'JuiceFS:ucloud-wlcb-juicefs /mnt/data fuse.juicefs rw,relatime,allow_other 0 0',
    'user@host:/remote /mnt/ssh fuse.sshfs rw,nosuid,nodev 0 0',
    's3fs /mnt/s3 fuse.s3fs rw,nosuid,nodev 0 0',
    'ossfs /mnt/oss fuse.ossfs rw,nosuid,nodev 0 0',
    '/dev/fuse /mnt/custom-fuse fuse.custom rw,nosuid,nodev 0 0',
    'fusectl /sys/fs/fuse/connections fusectl rw,nosuid,nodev,noexec,relatime 0 0',
    '172.28.4.16:/mnt/disk3/zengzhitao /mnt/disk3/zengzhitao nfs4 rw,relatime,hard 0 0',
    '172.28.4.16:/export/legacy /mnt/nfs3 nfs rw,relatime 0 0',
    '//10.0.0.5/share /mnt/cifs cifs rw,relatime 0 0',
    '//10.0.0.5/share3 /mnt/smb3 smb3 rw,relatime 0 0',
    'systemd-1 /proc/sys/fs/binfmt_misc autofs rw,relatime 0 0',
    '/dev/loop0 /snap/core22/3129 squashfs ro,nodev,relatime 0 0',
    '/dev/loop1 /mnt/loop-ext4 ext4 ro,relatime 0 0',
    'overlay /var/lib/docker/rootfs/overlayfs/abc overlay rw,relatime 0 0',
    '/dev/sdd1 /mnt/bad\\012line ext4 rw,relatime 0 0'
  ].join('\n')

  const piped = await execFileAsync(
    '/bin/sh',
    ['-c', `printf '%s\n' "$1" | awk '${LINUX_LOCAL_MOUNTS_AWK}'`, '--', sampleProcMounts],
    { timeout: 5000, maxBuffer: 1024 * 1024 }
  )

  const mounts = piped.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)

  assert.deepEqual(mounts, [
    '/',
    '/mnt/disk1',
    '/mnt/disk2',
    '/mnt/my data',
    '/mnt/btrfs-pool',
    '/mnt/flash',
    '/boot/efi',
    '/mnt/zfs'
  ])

  // Verify empty /proc/mounts yields empty list cleanly
  const emptyRes = await execFileAsync(
    '/bin/sh',
    ['-c', `printf '' | awk '${LINUX_LOCAL_MOUNTS_AWK}'`],
    { timeout: 5000, maxBuffer: 1024 * 1024 }
  )
  assert.equal(emptyRes.stdout.trim(), '')
})

test('LINUX_PROBE_SCRIPT never runs bare df -lkP or blocking FUSE commands and guards fallback df', () => {
  assert.equal(LINUX_PROBE_SCRIPT.includes('df -lkP'), false)
  assert.equal(LINUX_PROBE_SCRIPT.includes('lsof'), false)
  assert.equal(LINUX_PROBE_SCRIPT.includes('du '), false)
  assert.ok(LINUX_DISK_PROBE_SCRIPT.includes('/proc/mounts'))
  assert.ok(LINUX_DISK_PROBE_SCRIPT.includes('df -kP -- "$@"'))
  assert.ok(LINUX_DISK_PROBE_SCRIPT.includes(`${LINUX_DF_FALLBACK_EXCLUDE_ARGS} -- /`))
  for (const fsType of [
    'fuse',
    'fuse.ceph-fuse',
    'fuse.juicefs',
    'fuse.sshfs',
    'fuse.s3fs',
    'fuse.ossfs',
    'fusectl',
    'nfs',
    'nfs4',
    'cifs',
    'smb3',
    'autofs',
    'tmpfs',
    'devtmpfs',
    'squashfs',
    'overlay'
  ]) {
    assert.ok(
      LINUX_DF_FALLBACK_EXCLUDE_ARGS.includes(`-x ${fsType}`),
      `fallback should exclude ${fsType}`
    )
  }
})

test('parseLinuxProbeOutput filters non-local disk sources and deduplicates bind mounts', () => {
  assert.equal(isLinuxLocalDiskSource('/dev/nvme2n1'), true)
  assert.equal(isLinuxLocalDiskSource('rpool/ROOT/ubuntu'), true)
  assert.equal(isLinuxLocalDiskSource('ceph-fuse'), false)
  assert.equal(isLinuxLocalDiskSource('JuiceFS:ucloud-wlcb-juicefs'), false)
  assert.equal(isLinuxLocalDiskSource('172.28.4.16:/mnt/disk3/zengzhitao'), false)
  assert.equal(isLinuxLocalDiskSource('//server/share'), false)
  assert.equal(isLinuxLocalDiskSource('/dev/loop0'), false)
  assert.equal(isLinuxLocalDiskSource('overlay'), false)

  const rawWithFuseAndBindMounts = `===OS===
Linux
===HOST===
gpu3-bind-test
===CPU_INFO===
64
Model name: Intel Xeon
===CPU_STAT===
cpu 100 0 100 800 0 0 0 0 0 0
cpu 200 0 150 1450 0 0 0 0 0 0
===LOAD===
1.20 1.10 1.00 1/200 1000
===UPTIME===
3600.0 10000.0
===MEM===
              total        used        free      shared  buff/cache   available
Mem:    549755813888 109951162777 300000000000 1000000 139804651111 420000000000
Swap:     8589930496            0   8589930496
===DISK===
Filesystem                        1024-blocks       Used  Available Capacity Mounted on
/dev/mapper/ubuntu--vg-ubuntu--lv   918663076  192875532  679048296      23% /var/lib/docker/root-bind
/dev/mapper/ubuntu--vg-ubuntu--lv   918663076  192875532  679048296      23% /
/dev/nvme2n1                       7442102488 4619284996 2447727812      66% /mnt/zt/local
/dev/nvme2n1                       7442102488 4619284996 2447727812      66% /mnt/disk2
/dev/nvme3n1                       7442102488 1000000000 6000000000      15% /mnt/my data
ceph-fuse                         75497472000 55038189568 20459282432    73% /mnt/ceph_data
JuiceFS:ucloud-wlcb-juicefs       99999999999 11111111111 88888888888    12% /mnt/data
172.28.4.16:/mnt/disk3/zengzhitao  7442102488 6022242036 1044770772      86% /mnt/disk3/zengzhitao
/dev/loop0                              65536      65536          0     100% /snap/core22/3129
overlay                             918663076  192875532  679048296      23% /var/lib/docker/rootfs/overlayfs/abc
===PS_CPU===
100 root 1.0 0.1 1024 bash
===PS_MEM===
100 root 1.0 0.1 1024 bash
`

  const host = parseLinuxProbeOutput(rawWithFuseAndBindMounts, {
    id: 'remote:gpu3',
    label: 'gpu3',
    isLocal: false,
    connectedVia: 'gpu3_ali',
    collectedAt: 1796100000000,
    durationMs: 200
  })

  assert.deepEqual(
    host.disks.map((d) => ({ mount: d.mount, filesystem: d.filesystem })),
    [
      { mount: '/', filesystem: '/dev/mapper/ubuntu--vg-ubuntu--lv' },
      { mount: '/mnt/disk2', filesystem: '/dev/nvme2n1' },
      { mount: '/mnt/my data', filesystem: '/dev/nvme3n1' }
    ]
  )
})

const SAMPLE_GPU52_OUTPUT = `===OS===
Linux
===HOST===
ucloud-wlcb-gpu-052
===CPU_INFO===
224
Model name:                           Intel(R) Xeon(R) Platinum 8480C
===CPU_STAT===
cpu  2374305357 790460610 1098288938 32421956065 129975498 0 11435282 0 0 0
cpu  2374305704 790460610 1098288982 32421962390 129975545 0 11435285 0 0 0
===LOAD===
1879.90 1885.28 1892.92 13/17260 3015273
===UPTIME===
1647501.03 324219624.65
===MEM===
               total        used        free      shared  buff/cache   available
Mem:     2164149510144 64339820544 81437188096   475947008 2018372501504 2088015073280
Swap:     8589930496   600309760  7989620736
===DISK===
Filesystem                        1024-blocks       Used  Available Capacity Mounted on
/dev/mapper/ubuntu--vg-ubuntu--lv   918695844  716973232  154981724      83% /
/dev/sda2                             1992552     242324    1628988      13% /boot
/dev/nvme0n1                       7499379032 7316441384  182937648      98% /mnt/disk0
/dev/nvme2n1                       7441184984  927844988 6138250316      14% /mnt/disk4
ceph-fuse                         75497472000 55038189568 20459282432    73% /mnt/ceph_data
JuiceFS:ucloud-wlcb-juicefs       99999999999 11111111111 88888888888    12% /mnt/data
172.28.4.16:/mnt/disk1             7442102488 6022242036 1044770772      86% /mnt/disk1
===GPU===
0, GPU-27779b79, NVIDIA H100, 95, 37, 72741, 81559, 35, 220.13, 700.00
1, GPU-8c49c65e, NVIDIA H100, 92, 36, 72291, 81559, 38, 225.50, 700.00
2, GPU-8313dbe6, NVIDIA H100, 0, 0, 0, 81559, 30, 105.40, 700.00
3, GPU-c97f0a7d, NVIDIA H100, 100, 73, 58837, 81559, 50, 415.67, 700.00
4, GPU-b71431b5, NVIDIA H100, 88, 32, 72747, 81559, 40, 241.03, 700.00
5, GPU-62234c35, NVIDIA H100, 46, 18, 80107, 81559, 33, 208.20, 700.00
===GPU_PROCS===
GPU-27779b79, 2916066, VLLM::EngineCore, 72732
GPU-8c49c65e, 2916387, VLLM::EngineCore, 72282
GPU-c97f0a7d, 2528505, python3, 60816
GPU-b71431b5, 1288109, VLLM::EngineCore, 72738
GPU-62234c35, 2531421, python3, 80098
===GPU_PID_INFO===
1288109 zhangzhendong VLLM::EngineCore
2528505 zhangzhendong python3 -u -m experiments.decision_slice.supplement --model TML
2531421 zhangzhendong python3 -u -m experiments.decision_slice.supplement --model TML
2916066 zhangzhendong VLLM::EngineCore
2916387 zhangzhendong VLLM::EngineCore
===PS_CPU===
2531421 zhangzhendong 146.0 0.1 2163296 python3
===PS_MEM===
2916066 zhangzhendong 105.0 0.1 2795180 VLLM::EngineCore
`

test('parseRemoteHostSpecs supports jump>target, primary|fallback>target, and rejects injection attempts', () => {
  const specs = parseRemoteHostSpecs(
    [
      'gpu3=gpu3_ali|gpu3',
      'gpu52=gpu3_ali|gpu3>guohongjie@172.28.4.52',
      'gpu224=gpu3_ali>guohongjie@172.27.128.224|gpu3>guohongjie@172.27.128.224',
      'gpu3_ali>guohongjie@gpu99',
      'evil1=-oProxyCommand=id',
      'evil2=gpu3_ali>-oProxyCommand=id',
      'evil3=gpu3_ali>guohongjie@172.28.4.52&&id',
      'evil4=gpu3_ali>a>b',
      'evil5=gpu3_ali>$(whoami)@172.28.4.52',
      'evil6=bad`id`>guohongjie@172.28.4.52'
    ].join(', ')
  )

  assert.equal(specs.length, 4)
  assert.equal(specs[0].label, 'gpu3')
  assert.deepEqual(specs[0].routes, [
    { target: 'gpu3_ali', display: 'gpu3_ali' },
    { target: 'gpu3', display: 'gpu3' }
  ])

  assert.equal(specs[1].label, 'gpu52')
  assert.deepEqual(specs[1].candidates, [
    'gpu3_ali>guohongjie@172.28.4.52',
    'gpu3>guohongjie@172.28.4.52'
  ])
  assert.deepEqual(specs[1].routes, [
    { jumpHost: 'gpu3_ali', target: 'guohongjie@172.28.4.52', display: 'gpu3_ali → 172.28.4.52' },
    { jumpHost: 'gpu3', target: 'guohongjie@172.28.4.52', display: 'gpu3 → 172.28.4.52' }
  ])

  assert.equal(specs[2].label, 'gpu224')
  assert.equal(specs[2].routes?.length, 2)
  assert.equal(specs[2].routes?.[0].display, 'gpu3_ali → 172.27.128.224')
  assert.equal(specs[2].routes?.[1].display, 'gpu3 → 172.27.128.224')

  assert.equal(specs[3].label, 'gpu99')
  assert.equal(specs[3].routes?.[0].display, 'gpu3_ali → gpu99')

  // Direct validator checks
  assert.equal(isValidSshTarget('guohongjie@172.28.4.52'), true)
  assert.equal(isValidSshTarget('-oProxyCommand=sh'), false)
  assert.equal(isValidSshTarget('user@-host'), false)
  assert.equal(isValidSshTarget('a@b@c'), false)
  assert.equal(isValidSshTarget('host;id'), false)
})

test('probeRemoteHost supports jump-host SSH fallback with stdin piping and clear connectedVia', async () => {
  const invokedArgs: string[][] = []
  const [gpu52Spec] = parseRemoteHostSpecs('gpu52=gpu3_ali|gpu3>guohongjie@172.28.4.52')
  const snap = await probeRemoteHost(
    gpu52Spec,
    6,
    async (bin, args, opts) => {
      assert.equal(bin, 'ssh')
      assert.equal(opts.input, REMOTE_DISPATCH_SCRIPT)
      invokedArgs.push(args)
      if (args.includes('gpu3_ali')) {
        throw Object.assign(new Error('jump timeout'), { stderr: 'ssh: connect to host gpu3_ali timed out' })
      }
      return { stdout: SAMPLE_GPU52_OUTPUT, stderr: '' }
    },
    () => 1796100000000
  )

  assert.equal(invokedArgs.length, 2)
  assert.ok(invokedArgs[0].includes('gpu3_ali'))
  assert.ok(invokedArgs[0].includes('guohongjie@172.28.4.52'))
  assert.deepEqual(invokedArgs[0].slice(-2), ['sh', '-s'])
  assert.ok(invokedArgs[1].includes('gpu3'))
  assert.equal(snap.online, true)
  assert.equal(snap.label, 'gpu52')
  assert.equal(snap.connectedVia, 'gpu3 → 172.28.4.52')
  assert.deepEqual(snap.attemptedTargets, ['gpu3_ali → 172.28.4.52', 'gpu3 → 172.28.4.52'])

  // buildSshProbeArgs rejects unsafe targets even if invoked programmatically
  assert.throws(() =>
    buildSshProbeArgs({ jumpHost: 'gpu3_ali', target: 'host;rm -rf /', display: 'bad' }, 6)
  )
  assert.throws(() =>
    buildSshProbeArgs({ target: '-oProxyCommand=evil', display: 'bad' }, 6)
  )
})

test('parseLinuxProbeOutput accurately parses real gpu52 (6x H100) sample with FUSE-safe df and 5-tier GPU states', () => {
  const host = parseLinuxProbeOutput(SAMPLE_GPU52_OUTPUT, {
    id: 'remote:gpu52',
    label: 'gpu52',
    isLocal: false,
    connectedVia: 'gpu3_ali → 172.28.4.52',
    attemptedTargets: ['gpu3_ali → 172.28.4.52'],
    collectedAt: 1796100000000,
    durationMs: 780
  })

  assert.equal(host.online, true)
  assert.equal(host.hostname, 'ucloud-wlcb-gpu-052')
  assert.equal(host.cpu?.cores, 224)
  assert.equal(host.connectedVia, 'gpu3_ali → 172.28.4.52')

  // FUSE / JuiceFS / NFS / /boot all excluded; only local block mounts kept
  assert.deepEqual(
    host.disks.map((d) => d.mount),
    ['/', '/mnt/disk0', '/mnt/disk4']
  )
  assert.ok(host.alerts.some((a) => a.title.includes('/mnt/disk0 空间紧张') && a.severity === 'danger'))
  assert.ok(host.alerts.some((a) => a.title.includes('Load Avg 极高') && a.severity === 'danger'))

  assert.equal(host.nvidiaGpus?.length, 6)
  const gpus = host.nvidiaGpus!
  assert.equal(gpus[0].state, 'saturated')
  assert.equal(gpus[1].state, 'saturated')
  assert.equal(gpus[2].state, 'idle')
  assert.equal(gpus[3].state, 'high_load')
  assert.equal(gpus[4].state, 'saturated')
  assert.equal(gpus[5].state, 'saturated')

  const counts = countNvidiaGpuStates(gpus)
  assert.equal(counts.total, 6)
  assert.equal(counts.idle, 1)
  assert.equal(counts.highLoad, 1)
  assert.equal(counts.saturated, 4)
  assert.equal(counts.schedulable, 1)
  assert.equal(formatGpuDistribution(counts), '1空闲 · 1高负载 · 4饱和')
})

test('buildStatusBarSummary formats 3-host (Mac + gpu3 + gpu52) and 8-host clusters concisely without overflow or monitor-only leakage', () => {
  const mac = parseMacProbeOutput(SAMPLE_MAC_OUTPUT, {
    id: 'local',
    isLocal: true,
    collectedAt: 1796100000000,
    durationMs: 400
  })
  const gpu3 = parseLinuxProbeOutput(SAMPLE_LINUX_OUTPUT, {
    id: 'remote:gpu3',
    label: 'gpu3',
    isLocal: false,
    connectedVia: 'gpu3_ali',
    collectedAt: 1796100000000,
    durationMs: 500
  })
  const gpu52 = parseLinuxProbeOutput(SAMPLE_GPU52_OUTPUT, {
    id: 'remote:gpu52',
    label: 'gpu52',
    isLocal: false,
    connectedVia: 'gpu3_ali → 172.28.4.52',
    collectedAt: 1796100000000,
    durationMs: 700
  })

  // gpu3 has 2 schedulable (idx 0 inefficient, idx 1 shareable; idx 2,3 excluded); gpu52 is monitor-only (1 idle MUST NOT leak)
  const board3: BoardSnapshot = {
    collectedAt: 1796100000000,
    refreshIntervalSec: 15,
    hosts: [mac, gpu3, gpu52],
    alerts: [...mac.alerts, ...gpu3.alerts, ...gpu52.alerts]
  }
  const s3 = buildStatusBarSummary(board3, true)
  assert.equal(s3.visible, true)
  assert.equal(s3.tone, 'danger')
  assert.ok(s3.text.includes('Mac 13%'))
  assert.ok(s3.text.includes('可支配 1可共享/2'), `unexpected s3.text: ${s3.text}`)
  assert.ok(s3.text.includes('监控3机10卡'))
  assert.ok(s3.text.length <= 60)
  assert.ok(s3.tooltip.includes('Mac mini (M4):'))
  assert.ok(s3.tooltip.includes('gpu3:'))
  assert.ok(s3.tooltip.includes('gpu52[仅监控]:'))

  // 8-host cluster: gpu224 (real hostname m7-model-gpu16, 6 cards -> 5 schedulable with card 1 excluded) + 5 monitor-only hosts
  const gpu224 = parseLinuxProbeOutput(
    SAMPLE_GPU52_OUTPUT.replace('ucloud-wlcb-gpu-052', 'm7-model-gpu16'),
    {
      id: 'remote:gpu224',
      label: 'gpu224',
      isLocal: false,
      connectedVia: 'gpu3_ali → 172.27.128.224',
      collectedAt: 1796100000000,
      durationMs: 650
    }
  )
  const gpu16 = parseLinuxProbeOutput(
    SAMPLE_LINUX_OUTPUT.replace('ucloud-wlcb-gpu-003', 'ucloud-wlcb-gpu-016'),
    {
      id: 'remote:gpu16',
      label: 'gpu16',
      isLocal: false,
      connectedVia: 'gpu3_ali → 172.28.4.16',
      collectedAt: 1796100000000,
      durationMs: 600
    }
  )
  const gpu81 = parseLinuxProbeOutput(
    SAMPLE_LINUX_OUTPUT.replace('ucloud-wlcb-gpu-003', 'ucloud-wlcb-gpu-081'),
    {
      id: 'remote:gpu81',
      label: 'gpu81',
      isLocal: false,
      connectedVia: 'gpu3_ali → 172.28.4.81',
      collectedAt: 1796100000000,
      durationMs: 600
    }
  )
  const gpu11 = parseLinuxProbeOutput(
    SAMPLE_LINUX_OUTPUT.replace('ucloud-wlcb-gpu-003', 'ucloud-wlcb-gpu-011'),
    {
      id: 'remote:gpu11',
      label: 'gpu11',
      isLocal: false,
      connectedVia: 'gpu3_ali → 172.28.4.11',
      collectedAt: 1796100000000,
      durationMs: 600
    }
  )
  const gpu70 = parseLinuxProbeOutput(
    SAMPLE_LINUX_OUTPUT.replace('ucloud-wlcb-gpu-003', 'ucloud-wlcb-gpu-070'),
    {
      id: 'remote:gpu70',
      label: 'gpu70',
      isLocal: false,
      connectedVia: 'gpu3_ali → 172.28.4.70',
      collectedAt: 1796100000000,
      durationMs: 600
    }
  )

  const board8: BoardSnapshot = {
    collectedAt: 1796100000000,
    refreshIntervalSec: 15,
    hosts: [mac, gpu3, gpu224, gpu52, gpu16, gpu81, gpu11, gpu70],
    alerts: [...mac.alerts, ...gpu3.alerts, ...gpu52.alerts]
  }
  const s8 = buildStatusBarSummary(board8, true)
  assert.ok(s8.text.length <= 60, `s8.text too long (${s8.text.length}): ${s8.text}`)
  assert.ok(s8.tooltip.length <= 256, `s8.tooltip too long (${s8.tooltip.length}): ${s8.tooltip}`)
  assert.ok(s8.text.includes('Mac 13%'))
  // gpu3: 0 idle + 1 shareable / 2 schedulable; gpu224 (from SAMPLE_GPU52_OUTPUT): card 5 is idle -> 1 idle / 5 schedulable
  // Total schedulable: 1 idle + 1 shareable / 7; total monitored: 4+6+6+4+4+4+4 = 32
  assert.ok(s8.text.includes('可支配 1空+1共/7') || s8.text.includes('可支配空闲 1/7 (+1共)'), `unexpected s8.text: ${s8.text}`)
  assert.ok(s8.text.includes('监控8机32卡'), `unexpected s8.text: ${s8.text}`)
  assert.ok(s8.tooltip.includes('Mac:'))
  assert.ok(s8.tooltip.includes('gpu3:'))
  assert.ok(s8.tooltip.includes('gpu224:'))
  assert.ok(s8.tooltip.includes('gpu52(6卡)'))
  assert.ok(s8.tooltip.includes('gpu16(4卡)'))
  assert.ok(s8.tooltip.includes('gpu81(4卡)'))
  assert.ok(s8.tooltip.includes('gpu11(4卡)'))
  assert.ok(s8.tooltip.includes('gpu70(4卡)'))
})

test('parseLinuxProbeOutput parses Chinese-locale free output (gpu224 fallback) and mapWithConcurrency caps parallelism', async () => {
  const zhMemSample = SAMPLE_GPU52_OUTPUT.replace(
    'Mem:     2164149510144 64339820544 81437188096   475947008 2018372501504 2088015073280',
    '内存：    270328168448 64790716416 53838577664  2326302720 151698874368 201317691392'
  ).replace(
    'Swap:     8589930496   600309760  7989620736',
    '交换：    65334669312    10022912 65324646400'
  )
  const host = parseLinuxProbeOutput(zhMemSample, {
    id: 'remote:gpu224',
    label: 'gpu224',
    isLocal: false,
    connectedVia: 'gpu3_ali → 172.27.128.224',
    collectedAt: 1796100000000,
    durationMs: 400
  })
  assert.ok(host.memory !== undefined)
  assert.equal(host.memory?.totalBytes, 270328168448)
  assert.equal(host.memory?.swapTotalBytes, 65334669312)
  assert.ok(REMOTE_DISPATCH_SCRIPT.includes('export LC_ALL=C LANG=C'))

  let active = 0
  let maxActive = 0
  const out = await mapWithConcurrency([1, 2, 3, 4, 5, 6], 4, async (n) => {
    active++
    maxActive = Math.max(maxActive, active)
    await new Promise((r) => setTimeout(r, 15))
    active--
    return n * 10
  })
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60])
  assert.ok(maxActive <= 4, `expected concurrency <= 4, saw ${maxActive}`)
})

test('defaultExecRunner pipes stdin cleanly and kills child process group on timeout', async () => {
  const okRes = await defaultExecRunner('/bin/sh', ['-s'], {
    timeout: 3000,
    maxBuffer: 1024 * 1024,
    input: 'echo "STDIN_PIPE_OK"'
  })
  assert.equal(okRes.stdout.trim(), 'STDIN_PIPE_OK')

  let timedOutErr: { code?: string; killed?: boolean } | null = null
  const t0 = Date.now()
  try {
    await defaultExecRunner('/bin/sh', ['-s'], {
      timeout: 250,
      maxBuffer: 1024 * 1024,
      input: 'sleep 10'
    })
  } catch (err) {
    timedOutErr = err as { code?: string; killed?: boolean }
  }
  const elapsed = Date.now() - t0
  assert.ok(timedOutErr !== null, 'expected timeout error')
  assert.equal(timedOutErr?.code, 'ETIMEDOUT')
  assert.equal(timedOutErr?.killed, true)
  assert.ok(elapsed < 3000, `expected quick timeout kill, took ${elapsed}ms`)
})

test('parseMacVmStat and parseMacProbeOutput fast path parse vm_stat and cpuOverride without top', () => {
  assert.equal(MAC_FAST_PROBE_SCRIPT.includes('top -l 2'), false)
  assert.ok(MAC_FAST_PROBE_SCRIPT.includes('vm_stat'))

  const fastMacOutput = `===OS===
Darwin
===SYS===
eggdeMac-mini.local
Mac16,10
Apple M4
10
17179869184
===LOAD===
{ 3.10 2.40 1.95 }
===SWAP===
total = 6144.00M  used = 3072.00M  free = 3072.00M  (encrypted)
===UPTIME===
{ sec = 1796000000, usec = 0 } Tue Dec  1 00:00:00 2026
===PRESSURE===
System-wide memory free percentage: 52%
===VM_STAT===
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               16384.
Pages active:                            262144.
Pages inactive:                          262144.
Pages speculative:                        16384.
Pages wired down:                        196608.
Pages occupied by compressor:            294912.
===GPU===
      "PerformanceStatistics" = {"Alloc system memory"=2147483648,"Tiler Utilization %"=10,"Renderer Utilization %"=12,"Device Utilization %"=15,"In use system memory"=268435456}
      "model" = "Apple M4"
      "gpu-core-count" = 10
===DISK===
Filesystem     1024-blocks      Used Available Capacity iused     ifree %iused  Mounted on
/dev/disk3s5     239362496 169252600  44040192    80% 2506224 378152240    1%   /System/Volumes/Data
===PS_MEM===
  101 egg    2.3  2.7  455680 Orca
===PS_CPU===
  201 egg   14.2  0.7  114688 node
`

  const vm = parseMacVmStat(fastMacOutput.split('===VM_STAT===')[1].split('===GPU===')[0], 17179869184)
  assert.ok(vm !== null)
  assert.equal(vm?.pageSize, 16384)
  assert.equal(vm?.wiredBytes, 196608 * 16384)
  assert.equal(vm?.compressedBytes, 294912 * 16384)
  assert.equal(vm?.freeBytes, (16384 + 16384) * 16384)
  assert.equal(vm?.usedBytes, 17179869184 - 32768 * 16384)

  const cpuFromTicks = computeCpuUsageFromTicks(
    { user: 1000, sys: 500, idle: 8500 },
    { user: 1200, sys: 600, idle: 9200 }
  )
  assert.deepEqual(cpuFromTicks, { usagePct: 30, userPct: 20, sysPct: 10, idlePct: 70 })
  assert.equal(
    computeCpuUsageFromTicks({ user: 10, sys: 10, idle: 10 }, { user: 10, sys: 10, idle: 10 }),
    null
  )

  const host = parseMacProbeOutput(fastMacOutput, {
    id: 'local',
    isLocal: true,
    connectedVia: 'local',
    collectedAt: 1796100000000,
    durationMs: 55,
    cpuOverride: cpuFromTicks!
  })
  assert.equal(host.online, true)
  assert.equal(host.platform, 'macos')
  assert.equal(host.label, 'Mac mini (M4)')
  assert.equal(host.cpu?.usagePct, 30)
  assert.equal(host.cpu?.userPct, 20)
  assert.equal(host.cpu?.sysPct, 10)
  assert.equal(host.memory?.wiredBytes, 196608 * 16384)
  assert.equal(host.memory?.compressedBytes, 294912 * 16384)
  assert.equal(host.memory?.freeBytes, 32768 * 16384)
  assert.equal(host.memory?.pressureFreePct, 52)
  assert.equal(host.appleGpu?.deviceUtilPct, 15)
})

test('buildSshProbeArgs and buildSshHubCacheArgs configure shared ControlMaster, relaxed keepalive, and fallback timeout cap', () => {
  const defaultDir = getSshControlMasterDir()
  if (process.platform !== 'win32') {
    assert.ok(defaultDir && defaultDir.startsWith('/tmp/orca-ssh-cm-'))
  }

  const directArgs = buildSshProbeArgs(
    { target: 'gpu3_ali', display: 'gpu3_ali' },
    6,
    { controlMasterDir: '/tmp/orca-ssh-cm-501' }
  )
  assert.ok(directArgs.includes('ControlMaster=auto'))
  assert.ok(directArgs.includes('ControlPersist=300'))
  assert.ok(directArgs.includes('ControlPath=/tmp/orca-ssh-cm-501/%C'))
  assert.ok(directArgs.includes('ServerAliveInterval=15'))
  assert.ok(directArgs.includes('ServerAliveCountMax=3'))
  assert.ok(directArgs.includes('ConnectTimeout=6'))
  assert.deepEqual(directArgs.slice(-3), ['gpu3_ali', 'sh', '-s'])

  const fallbackDirectArgs = buildSshProbeArgs(
    { target: 'gpu3', display: 'gpu3' },
    8,
    { controlMasterDir: '/tmp/orca-ssh-cm-501', isFallbackRoute: true }
  )
  assert.ok(fallbackDirectArgs.includes('ConnectTimeout=4'))

  const jumpArgs = buildSshProbeArgs(
    { jumpHost: 'gpu3_ali', target: 'guohongjie@172.28.4.52', display: 'gpu3_ali → 172.28.4.52' },
    6,
    { controlMasterDir: '/tmp/orca-ssh-cm-501' }
  )
  const innerSshIdx = jumpArgs.indexOf('ssh')
  assert.ok(innerSshIdx > 0)
  const outerSlice = jumpArgs.slice(0, innerSshIdx)
  const innerSlice = jumpArgs.slice(innerSshIdx)
  assert.ok(outerSlice.includes('ControlPath=/tmp/orca-ssh-cm-501/%C'))
  assert.ok(outerSlice.includes('ControlPersist=300'))
  assert.ok(outerSlice.includes('ServerAliveInterval=15'))
  assert.ok(innerSlice.includes('ServerAliveInterval=15'))
  assert.ok(innerSlice.includes('ServerAliveCountMax=3'))
  assert.equal(innerSlice.some((a) => a.startsWith('ControlPath=')), false)

  const disabledArgs = buildSshProbeArgs(
    { target: 'gpu3_ali', display: 'gpu3_ali' },
    6,
    { disableControlMaster: true }
  )
  assert.equal(disabledArgs.includes('ControlMaster=auto'), false)

  const hubArgs = buildSshHubCacheArgs('gpu3_ali', 6, { controlMasterDir: '/tmp/orca-ssh-cm-501' })
  assert.ok(hubArgs.includes('ControlPath=/tmp/orca-ssh-cm-501/%C'))
  assert.ok(hubArgs.includes('ControlPersist=300'))
  assert.ok(hubArgs.includes('ServerAliveInterval=15'))
  assert.ok(hubArgs.includes('ServerAliveCountMax=3'))
  assert.ok(hubArgs.includes('ConnectTimeout=6'))
  assert.deepEqual(hubArgs.slice(-3), ['gpu3_ali', 'sh', '-s'])

  const fallbackHubArgs = buildSshHubCacheArgs('gpu3', 6, {
    controlMasterDir: '/tmp/orca-ssh-cm-501',
    isFallbackRoute: true
  })
  assert.ok(fallbackHubArgs.includes('ConnectTimeout=4'))
})

test('fetchHubCache uses 8000ms cold timeout without socket, 4000ms hot timeout with socket, and caps fallback hub route', async () => {
  const cmDir = mkdtempSync(join(tmpdir(), 'orca-ssh-cm-test-'))
  const sockPath = join(cmDir, 'abc123sock')
  const server = createServer()

  try {
    // 1. Cold connect: empty dir -> no active socket -> 8000ms timeout on primary
    assert.equal(hasActiveControlMasterSocket(cmDir), false)
    assert.equal(resolveHubCacheTimeoutMs(cmDir), HUB_CACHE_COLD_TIMEOUT_MS)
    assert.equal(HUB_CACHE_COLD_TIMEOUT_MS, 8000)
    assert.equal(HUB_CACHE_HOT_TIMEOUT_MS, 4000)

    const coldTimeouts: number[] = []
    const coldConnectTimeouts: string[] = []
    await fetchHubCache(
      ['gpu3_ali', 'gpu3'],
      6,
      async (_bin, args, opts) => {
        coldTimeouts.push(opts.timeout)
        const ct = args.find((a) => a.startsWith('ConnectTimeout=')) || ''
        coldConnectTimeouts.push(ct)
        throw new Error('simulated fail')
      },
      () => 1796100000000,
      { controlMasterDir: cmDir }
    )
    assert.deepEqual(coldTimeouts, [8000, 5000])
    assert.deepEqual(coldConnectTimeouts, ['ConnectTimeout=6', 'ConnectTimeout=4'])

    // 2. Hot reuse: active Unix socket present -> 4000ms timeout on primary
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(sockPath, () => resolve())
    })
    assert.equal(hasActiveControlMasterSocket(cmDir), true)
    assert.equal(resolveHubCacheTimeoutMs(cmDir), HUB_CACHE_HOT_TIMEOUT_MS)

    const hotTimeouts: number[] = []
    const hubNowMs = 1796100000000
    const hotRes = await fetchHubCache(
      ['gpu3_ali', 'gpu3'],
      6,
      async (_bin, _args, opts) => {
        hotTimeouts.push(opts.timeout)
        return {
          stdout: `===HRB_HUB_NOW_MS===\n${hubNowMs}\n===HRB_HUB_CACHE_JSON===\n${JSON.stringify({
            schemaVersion: 1,
            generatedAt: hubNowMs - 100,
            hosts: {}
          })}`,
          stderr: ''
        }
      },
      () => hubNowMs,
      { controlMasterDir: cmDir }
    )
    assert.ok(hotRes !== null)
    assert.deepEqual(hotTimeouts, [4000])
  } finally {
    await new Promise<void>((resolve) => {
      if (server.listening) {
        server.close(() => resolve())
      } else {
        resolve()
      }
    })
    rmSync(cmDir, { recursive: true, force: true })
  }
})

test('collectBoardSnapshot reads hub cache in 1 SSH call immune to clock skew and falls back per-host on stale/missing entries', async () => {
  const hubNowMs = 1796100000000
  // Simulate +2h local clock skew relative to hub clock
  const localSkewedNow = () => hubNowMs + 2 * 3600 * 1000

  const makeHubOutput = (hostsMap: Record<string, unknown>) =>
    `===HRB_HUB_NOW_MS===\n${hubNowMs}\n===HRB_HUB_CACHE_JSON===\n${JSON.stringify({
      schemaVersion: 1,
      generatedAt: hubNowMs - 500,
      intervalSec: 4,
      hosts: hostsMap
    })}`

  assert.equal(parseHubCacheOutput('===HRB_HUB_NO_CACHE===\n'), null)
  assert.equal(parseHubCacheOutput('not json'), null)
  const parsedOk = parseHubCacheOutput(makeHubOutput({}))
  assert.equal(parsedOk?.hubNowMs, hubNowMs)

  const defaultSettings = {
    remoteHosts:
      'gpu3=gpu3_ali|gpu3, gpu52=gpu3_ali|gpu3>guohongjie@172.28.4.52, gpu16=gpu3_ali|gpu3>root@172.28.4.16',
    refreshIntervalSec: 15,
    sshTimeoutSec: 6,
    localHostLabel: '',
    showStatusBar: true
  }

  // Case A: All 3 remote hosts hit fresh hub cache in 1 SSH call despite +2h local clock skew
  const sshCallsA: string[] = []
  const snapA = await collectBoardSnapshot(
    defaultSettings,
    async (bin, args, opts) => {
      if (bin === '/bin/sh') return { stdout: SAMPLE_MAC_OUTPUT, stderr: '' }
      if (bin === 'ssh') {
        sshCallsA.push(opts.input === HUB_CACHE_READ_SCRIPT ? 'hub-cache' : 'live-probe')
        assert.equal(opts.input, HUB_CACHE_READ_SCRIPT)
        assert.ok(args.includes('gpu3_ali'))
        return {
          stdout: makeHubOutput({
            local: {
              collectedAt: hubNowMs - 2000,
              durationMs: 320,
              ok: true,
              error: null,
              stdout: SAMPLE_LINUX_OUTPUT
            },
            'guohongjie@172.28.4.52': {
              collectedAt: hubNowMs - 3000,
              durationMs: 410,
              ok: true,
              error: null,
              stdout: SAMPLE_GPU52_OUTPUT
            },
            'root@172.28.4.16': {
              collectedAt: hubNowMs - 4000,
              durationMs: 380,
              ok: true,
              error: null,
              stdout: SAMPLE_LINUX_OUTPUT.replace('ucloud-wlcb-gpu-003', 'ucloud-wlcb-gpu-016')
            }
          }),
          stderr: ''
        }
      }
      return { stdout: '', stderr: '' }
    },
    localSkewedNow,
    'darwin',
    { disableControlMaster: true }
  )

  assert.deepEqual(sshCallsA, ['hub-cache'])
  assert.equal(snapA.hosts.length, 4)
  assert.equal(snapA.hosts[1].connectedVia, 'gpu3_ali · cache')
  assert.equal(snapA.hosts[2].connectedVia, 'gpu3_ali → 172.28.4.52 · cache')
  assert.equal(snapA.hosts[3].connectedVia, 'gpu3_ali → 172.28.4.16 · cache')
  assert.equal(snapA.hosts[2].nvidiaGpus?.length, 6)

  // Case B: gpu52 is stale (>30s) -> falls back to live SSH;
  // gpu16 is fresh negative cache (ok=false, No route to host) -> trusted directly as offline without live SSH fallback!
  const liveTargetsB: string[] = []
  const snapB = await collectBoardSnapshot(
    defaultSettings,
    async (bin, args, opts) => {
      if (bin === '/bin/sh') return { stdout: SAMPLE_MAC_OUTPUT, stderr: '' }
      if (bin === 'ssh') {
        if (opts.input === HUB_CACHE_READ_SCRIPT) {
          return {
            stdout: makeHubOutput({
              local: {
                collectedAt: hubNowMs - 2000,
                durationMs: 300,
                ok: true,
                error: null,
                stdout: SAMPLE_LINUX_OUTPUT
              },
              'guohongjie@172.28.4.52': {
                collectedAt: hubNowMs - 45000, // stale > 30s
                durationMs: 410,
                ok: true,
                error: null,
                stdout: SAMPLE_GPU52_OUTPUT
              },
              'root@172.28.4.16': {
                collectedAt: hubNowMs - 1000,
                durationMs: 3000,
                ok: false,
                error: 'ssh: connect to host 172.28.4.16 port 22: No route to host',
                stdout: ''
              }
            }),
            stderr: ''
          }
        }
        assert.equal(opts.input, REMOTE_DISPATCH_SCRIPT)
        const target = args[args.length - 3]
        liveTargetsB.push(target)
        return {
          stdout: SAMPLE_GPU52_OUTPUT,
          stderr: ''
        }
      }
      return { stdout: '', stderr: '' }
    },
    localSkewedNow,
    'darwin',
    { disableControlMaster: true }
  )

  assert.equal(snapB.hosts[1].connectedVia, 'gpu3_ali · cache')
  assert.equal(snapB.hosts[2].connectedVia, 'gpu3_ali → 172.28.4.52')
  assert.equal(snapB.hosts[3].online, false)
  assert.equal(snapB.hosts[3].connectedVia, 'gpu3_ali → 172.28.4.16 · cache')
  assert.equal(snapB.hosts[3].error, 'ssh: connect to host 172.28.4.16 port 22: No route to host')
  assert.ok(snapB.hosts[3].alerts.length > 0)
  assert.deepEqual(liveTargetsB, ['guohongjie@172.28.4.52'])

  // Case B2: stale negative cache (>30s) and missing host entry STILL fall back to live SSH
  const liveTargetsB2: string[] = []
  const snapB2 = await collectBoardSnapshot(
    defaultSettings,
    async (bin, args, opts) => {
      if (bin === '/bin/sh') return { stdout: SAMPLE_MAC_OUTPUT, stderr: '' }
      if (bin === 'ssh') {
        if (opts.input === HUB_CACHE_READ_SCRIPT) {
          return {
            stdout: makeHubOutput({
              local: {
                collectedAt: hubNowMs - 2000,
                durationMs: 300,
                ok: true,
                error: null,
                stdout: SAMPLE_LINUX_OUTPUT
              },
              // gpu52 missing completely
              'root@172.28.4.16': {
                collectedAt: hubNowMs - 45000, // stale negative cache > 30s
                durationMs: 3000,
                ok: false,
                error: 'No route to host',
                stdout: ''
              }
            }),
            stderr: ''
          }
        }
        assert.equal(opts.input, REMOTE_DISPATCH_SCRIPT)
        const target = args[args.length - 3]
        liveTargetsB2.push(target)
        return {
          stdout:
            target === 'guohongjie@172.28.4.52'
              ? SAMPLE_GPU52_OUTPUT
              : SAMPLE_LINUX_OUTPUT.replace('ucloud-wlcb-gpu-003', 'ucloud-wlcb-gpu-016'),
          stderr: ''
        }
      }
      return { stdout: '', stderr: '' }
    },
    () => hubNowMs,
    'darwin',
    { disableControlMaster: true }
  )
  assert.equal(snapB2.hosts[2].online, true)
  assert.equal(snapB2.hosts[3].online, true)
  assert.deepEqual(liveTargetsB2.sort(), ['guohongjie@172.28.4.52', 'root@172.28.4.16'])

  // Case C: Primary hub gpu3_ali fails SSH -> falls back to secondary hub gpu3 cache
  const hubAttemptsC: string[] = []
  const snapC = await collectBoardSnapshot(
    defaultSettings,
    async (bin, args, opts) => {
      if (bin === '/bin/sh') return { stdout: SAMPLE_MAC_OUTPUT, stderr: '' }
      if (bin === 'ssh' && opts.input === HUB_CACHE_READ_SCRIPT) {
        const hub = args[args.length - 3]
        hubAttemptsC.push(hub)
        if (hub === 'gpu3_ali') {
          throw Object.assign(new Error('connect failed'), { stderr: 'ssh: timed out' })
        }
        return {
          stdout: makeHubOutput({
            local: {
              collectedAt: hubNowMs - 1000,
              durationMs: 250,
              ok: true,
              error: null,
              stdout: SAMPLE_LINUX_OUTPUT
            },
            'guohongjie@172.28.4.52': {
              collectedAt: hubNowMs - 1000,
              durationMs: 300,
              ok: true,
              error: null,
              stdout: SAMPLE_GPU52_OUTPUT
            },
            'root@172.28.4.16': {
              collectedAt: hubNowMs - 1000,
              durationMs: 300,
              ok: true,
              error: null,
              stdout: SAMPLE_LINUX_OUTPUT
            }
          }),
          stderr: ''
        }
      }
      throw new Error('should not fall back to live probe when secondary hub cache succeeded')
    },
    () => hubNowMs,
    'darwin',
    { disableControlMaster: true }
  )

  assert.deepEqual(hubAttemptsC, ['gpu3_ali', 'gpu3'])
  assert.equal(snapC.hosts[1].connectedVia, 'gpu3 · cache')
  assert.equal(snapC.hosts[2].connectedVia, 'gpu3 → 172.28.4.52 · cache')
})


test('GPU pool whitelist strictly matches 11 cards (gpu3:0,1,4,5,6,7 + gpu224:0,2,3,4,5), blocks macOS local, and isolates monitor-only hosts', () => {
  // 1. macOS local host NEVER matches gpu3/gpu224 even if mislabeled
  assert.equal(
    resolveGpuPoolHostKey({
      id: 'local',
      label: 'gpu3',
      hostname: 'ucloud-wlcb-gpu-003',
      platform: 'macos',
      isLocal: true
    }),
    null
  )
  assert.equal(
    resolveGpuPoolHostKey({
      id: 'local',
      label: 'Mac mini (M4)',
      hostname: 'eggdeMac-mini.local',
      platform: 'macos',
      isLocal: true
    }),
    null
  )
  // Generic Linux local host with non-gpu3 hostname does NOT match gpu3
  assert.equal(
    resolveGpuPoolHostKey({
      id: 'local',
      label: 'local',
      hostname: 'dev-linux-box',
      platform: 'linux',
      isLocal: true
    }),
    null
  )
  // Jump routes via gpu3_ali -> 172.28.4.11 / .70 / .16 / .81 / .52 MUST NEVER match gpu3!
  for (const [label, ip, hostname] of [
    ['gpu11', '172.28.4.11', 'ucloud-wlcb-gpu-011'],
    ['gpu70', '172.28.4.70', 'ucloud-wlcb-gpu-070'],
    ['gpu33', '172.28.4.33', 'ucloud-wlcb-gpu-033'],
    ['gpu16', '172.28.4.16', 'ucloud-wlcb-gpu-016'],
    ['gpu81', '172.28.4.81', 'ucloud-wlcb-gpu-081'],
    ['gpu52', '172.28.4.52', 'ucloud-wlcb-gpu-052'],
    ['jetson_16', '172.28.4.99', 'jetson_16']
  ] as const) {
    assert.equal(
      resolveGpuPoolHostKey({
        id: `remote:${label}`,
        label,
        hostname,
        platform: 'linux',
        isLocal: false,
        connectedVia: `gpu3_ali → ${ip} · cache`
      }),
      null,
      `${label} must be monitor-only`
    )
  }

  // 2. gpu3 exact whitelist: 0,1,4,5,6,7 schedulable; 2,3 excluded (禁排)
  const gpu3Id = {
    id: 'remote:gpu3',
    label: 'gpu3',
    hostname: 'ucloud-wlcb-gpu-003',
    platform: 'linux',
    isLocal: false,
    connectedVia: 'gpu3_ali · cache'
  }
  assert.equal(resolveGpuPoolHostKey(gpu3Id), 'gpu3')
  for (const i of [0, 1, 4, 5, 6, 7]) {
    const d = resolveGpuPoolPolicy(gpu3Id, i)
    assert.equal(d.poolSchedulable, true, `gpu3:${i} should be schedulable`)
    assert.equal(d.poolPolicyLabel, '可支配')
  }
  for (const i of [2, 3]) {
    const d = resolveGpuPoolPolicy(gpu3Id, i)
    assert.equal(d.poolSchedulable, false, `gpu3:${i} must be excluded`)
    assert.equal(d.poolPolicyLabel, '禁排')
  }

  // 3. gpu224 exact whitelist (even with real hostname m7-model-gpu16): 0,2,3,4,5 schedulable; 1 excluded (常驻 Qwen4)
  const gpu224Id = {
    id: 'remote:gpu224',
    label: 'gpu224',
    hostname: 'm7-model-gpu16',
    platform: 'linux',
    isLocal: false,
    connectedVia: 'gpu3_ali → 172.27.128.224 · cache'
  }
  assert.equal(resolveGpuPoolHostKey(gpu224Id), 'gpu224')
  for (const i of [0, 2, 3, 4, 5]) {
    const d = resolveGpuPoolPolicy(gpu224Id, i)
    assert.equal(d.poolSchedulable, true, `gpu224:${i} should be schedulable`)
    assert.equal(d.poolPolicyLabel, '可支配')
  }
  const qwenCard = resolveGpuPoolPolicy(gpu224Id, 1)
  assert.equal(qwenCard.poolSchedulable, false)
  assert.equal(qwenCard.poolPolicyLabel, '常驻 Qwen4')

  // 4. Full 8-host 52-GPU cluster summary & status bar zero leakage
  const makeLinuxOut = (hostname: string, gpuCount: number, idleIndices: Set<number>) => {
    const gpuLines = Array.from({ length: gpuCount }, (_, i) =>
      idleIndices.has(i)
        ? `${i}, GPU-${hostname}-${i}, NVIDIA A100-SXM4-80GB, 0, 0, 0, 81920, 32, 60.0, 400.0`
        : `${i}, GPU-${hostname}-${i}, NVIDIA A100-SXM4-80GB, 92, 65, 62000, 81920, 68, 310.0, 400.0`
    ).join('\n')
    return `===OS===
Linux
===HOST===
${hostname}
===CPU_INFO===
64
Model name: Intel Xeon
===CPU_STAT===
cpu 100 0 100 800 0 0 0 0 0 0
cpu 200 0 150 1450 0 0 0 0 0 0
===LOAD===
2.0 2.0 2.0 1/200 1000
===UPTIME===
86400.0 100000.0
===MEM===
              total        used        free      shared  buff/cache   available
Mem:    549755813888 109951162777 300000000000 1000000 139804651111 420000000000
Swap:     8589930496            0   8589930496
===DISK===
Filesystem 1024-blocks Used Available Capacity Mounted on
/dev/nvme0n1 100000000 40000000 60000000 40% /
===GPU===
${gpuLines}
===GPU_PROCS===
===GPU_PID_INFO===
===PS_CPU===
===PS_MEM===
`
  }

  const mac = parseMacProbeOutput(SAMPLE_MAC_OUTPUT, {
    id: 'local',
    isLocal: true,
    collectedAt: 1796100000000,
    durationMs: 80
  })
  // Make ALL monitor-only GPUs & excluded GPUs idle, and ONLY 2 schedulable GPUs idle (gpu3:4 + gpu224:5)
  const gpu3 = parseLinuxProbeOutput(makeLinuxOut('ucloud-wlcb-gpu-003', 8, new Set([2, 3, 4])), {
    id: 'remote:gpu3',
    label: 'gpu3',
    isLocal: false,
    connectedVia: 'gpu3_ali · cache',
    collectedAt: 1796100000000,
    durationMs: 200
  })
  const gpu224 = parseLinuxProbeOutput(makeLinuxOut('m7-model-gpu16', 6, new Set([1, 5])), {
    id: 'remote:gpu224',
    label: 'gpu224',
    isLocal: false,
    connectedVia: 'gpu3_ali → 172.27.128.224 · cache',
    collectedAt: 1796100000000,
    durationMs: 200
  })
  const makeMonHost = (label: string, ip: string, hostname: string, count: number) =>
    parseLinuxProbeOutput(
      makeLinuxOut(hostname, count, new Set(Array.from({ length: count }, (_, i) => i))),
      {
        id: `remote:${label}`,
        label,
        isLocal: false,
        connectedVia: `gpu3_ali → ${ip} · cache`,
        collectedAt: 1796100000000,
        durationMs: 200
      }
    )
  const gpu52 = makeMonHost('gpu52', '172.28.4.52', 'ucloud-wlcb-gpu-052', 6)
  const gpu16 = makeMonHost('gpu16', '172.28.4.16', 'ucloud-wlcb-gpu-016', 8)
  const gpu81 = makeMonHost('gpu81', '172.28.4.81', 'ucloud-wlcb-gpu-081', 8)
  const gpu11 = makeMonHost('gpu11', '172.28.4.11', 'ucloud-wlcb-gpu-011', 8)
  const gpu70 = makeMonHost('gpu70', '172.28.4.70', 'ucloud-wlcb-gpu-070', 8)

  const hosts = [mac, gpu3, gpu224, gpu52, gpu16, gpu81, gpu11, gpu70]
  const pool = summarizeGpuPool(hosts)
  assert.equal(pool.monitoredHosts, 8)
  assert.equal(pool.monitoredTotal, 52)
  assert.equal(pool.schedulableTotal, 11)
  assert.equal(pool.monitorOnlyTotal, 41)
  assert.equal(pool.schedulableIdle, 2, 'only gpu3:4 and gpu224:5 must count as schedulable idle')
  assert.equal(pool.schedulableHosts, 2)

  const sb = buildStatusBarSummary(
    { collectedAt: 1796100000000, refreshIntervalSec: 15, hosts, alerts: [], poolSummary: pool },
    true
  )
  assert.ok(sb.text.includes('可支配空闲 2/11'), `unexpected status bar text: ${sb.text}`)
  assert.ok(sb.text.includes('监控8机52卡'), `unexpected status bar text: ${sb.text}`)
  assert.ok(sb.tooltip.includes('其余 41卡仅监控'), `unexpected tooltip: ${sb.tooltip}`)
  assert.ok(sb.tooltip.includes('gpu11(8卡)'))
  assert.ok(sb.tooltip.includes('gpu70(8卡)'))
  assert.ok(sb.tooltip.length <= 256)
  assert.ok(sb.text.length <= 60)

  // All 11 schedulable cards busy while 41 monitor-only cards are ALL idle -> MUST report 11卡占用, ZERO idle leak!
  const gpu3Busy = parseLinuxProbeOutput(makeLinuxOut('ucloud-wlcb-gpu-003', 8, new Set([2, 3])), {
    id: 'remote:gpu3',
    label: 'gpu3',
    isLocal: false,
    connectedVia: 'gpu3_ali · cache',
    collectedAt: 1796100000000,
    durationMs: 200
  })
  const gpu224Busy = parseLinuxProbeOutput(makeLinuxOut('m7-model-gpu16', 6, new Set([1])), {
    id: 'remote:gpu224',
    label: 'gpu224',
    isLocal: false,
    connectedVia: 'gpu3_ali → 172.27.128.224 · cache',
    collectedAt: 1796100000000,
    durationMs: 200
  })
  const busyHosts = [mac, gpu3Busy, gpu224Busy, gpu52, gpu16, gpu81, gpu11, gpu70]
  const busyPool = summarizeGpuPool(busyHosts)
  assert.equal(busyPool.schedulableIdle, 0)
  assert.equal(busyPool.schedulableAvailable, 0)
  const sbBusy = buildStatusBarSummary(
    { collectedAt: 1796100000000, refreshIntervalSec: 15, hosts: busyHosts, alerts: [], poolSummary: busyPool },
    true
  )
  assert.ok(sbBusy.text.includes('可支配 11卡占用'), `expected 11卡占用, got: ${sbBusy.text}`)

  // P2-2: label fallback MUST NOT trust arbitrary non-pool destination hostnames
  assert.equal(
    resolveGpuPoolHostKey({
      id: 'remote:gpu224',
      label: 'gpu224',
      hostname: 'some-random-box',
      platform: 'linux',
      isLocal: false,
      connectedVia: 'gpu3_ali → some-box'
    }),
    null
  )
  assert.equal(
    resolveGpuPoolHostKey({
      id: 'remote:gpu3',
      label: 'gpu3',
      hostname: 'other-box',
      platform: 'linux',
      isLocal: false,
      connectedVia: 'otherhost'
    }),
    null
  )

  // P2-1: duplicate canonical gpu3 (local Linux gpu3 + remote:gpu3) MUST NOT double-count 12 cards
  const localGpu3 = parseLinuxProbeOutput(makeLinuxOut('ucloud-wlcb-gpu-003', 8, new Set([4])), {
    id: 'local',
    label: 'gpu3-local',
    isLocal: true,
    connectedVia: 'local',
    collectedAt: 1796100000000,
    durationMs: 80
  })
  const dedupPool = summarizeGpuPool([localGpu3, gpu3, gpu224])
  assert.equal(dedupPool.schedulableTotal, 11, 'duplicate canonical gpu3 must not double-count')

  // P2-3: offline gpu3 & gpu224 with online monitor-only gpu70 reports outage instead of claiming monitor-only
  const offlineGpu3: HostSnapshot = { ...gpu3, online: false, nvidiaGpus: undefined, error: 'timeout' }
  const offlineGpu224: HostSnapshot = { ...gpu224, online: false, nvidiaGpus: undefined, error: 'timeout' }
  const outagePool = summarizeGpuPool([mac, offlineGpu3, offlineGpu224, gpu70])
  assert.equal(outagePool.schedulableTotal, 0)
  assert.equal(outagePool.offlineSchedulableHosts, 2)
  const sbOutage = buildStatusBarSummary(
    { collectedAt: 1796100000000, refreshIntervalSec: 15, hosts: [mac, offlineGpu3, offlineGpu224, gpu70], alerts: [], poolSummary: outagePool },
    true
  )
  assert.ok(sbOutage.text.includes('可支配节点离线'), `expected 可支配节点离线, got: ${sbOutage.text}`)
})

test('v0.7.0 GPU real launcher resolution covers P1 docker_client, P2 RW=true mounts, :ro anti-misattribution, P3 env/label/user/name, and host_proc/loginuid/sudo_user', () => {
  const hostUsersByUid = new Map<number, string>([
    [1002, 'test'],
    [1003, 'guohongjie'],
    [1007, 'liuyutong'],
    [1008, 'zhangzhendong'],
    [1013, 'work'],
    [2001, 'i-liukejun'],
    [2003, 'liyuhan'],
    [2005, 'lizhuoju'],
    [2009, 'liaoqianqian']
  ])
  const knownUserNames = new Set<string>(hostUsersByUid.values())

  // cgroup extraction across cgroup v1, v2, containerd
  assert.equal(
    extractContainerIdFromCgroup('0::/system.slice/docker-b8f67c29364f7676a1054bf9ead46301899fa89cd57452f33006bca496fc5ef5.scope'),
    'b8f67c29364f7676a1054bf9ead46301899fa89cd57452f33006bca496fc5ef5'
  )
  assert.equal(
    extractContainerIdFromCgroup('12:devices:/docker/4ad9caceba7cb2b12f355d67b02f059020bc9199062405f1acac676fde81b5df'),
    '4ad9caceba7cb2b12f355d67b02f059020bc9199062405f1acac676fde81b5df'
  )
  assert.equal(
    extractContainerIdFromCgroup('0::/system.slice/cri-containerd-abcdef1234567890.scope'),
    'abcdef1234567890'
  )
  assert.equal(extractContainerIdFromCgroup('0::/user.slice/user-1008.slice/session-1.scope'), undefined)

  // Path extraction & generic dir filtering
  assert.equal(extractUserFromHostPath('/mnt/disk3/zhangzhendong/work/p05'), 'zhangzhendong')
  assert.equal(extractUserFromHostPath('/mnt/disk2/guohongjie_home/.local/state'), 'guohongjie')
  assert.equal(extractUserFromHostPath('/mnt/ceph_data/liuyutong/tmp/work'), 'liuyutong')
  assert.equal(extractUserFromHostPath('/mnt/data/i-liukejun/labworker'), 'i-liukejun')
  assert.equal(extractUserFromHostPath('/home/alice/exp'), 'alice')
  assert.equal(extractUserFromHostPath('/data/bob/run'), 'bob')
  assert.equal(extractUserFromHostPath('/workspace/carol/proj'), 'carol')
  assert.equal(extractUserFromHostPath('/mnt/disk4/models/qwen'), undefined)
  assert.equal(extractUserFromHostPath('/mnt/disk4/shared/weights'), undefined)
  assert.equal(extractUserFromHostPath('/mnt/disk4'), undefined)

  const inspectById = new Map([
    // Case 1: gpu11 P1 docker_client + P2 RW=true + :ro trap
    [
      '35cb913755fc0000000000000000000000000000000000000000000000000000',
      {
        id: '35cb913755fc0000000000000000000000000000000000000000000000000000',
        name: 'p05-vllm-Q1_fp8-p34202',
        mounts: [
          { source: '/mnt/data/liaoqianqian/Qwen/Qwen3.6-35B-A3B-FP8', destination: '/model', rw: false, ownerUid: 2009 },
          { source: '/mnt/disk3/zhangzhendong/work/p05/cache', destination: '/cache', rw: true, ownerUid: 1008 }
        ]
      }
    ],
    // Case 2: gpu11 detached (no client) — MUST still resolve to zhangzhendong via RW=true, NEVER liaoqianqian via :ro!
    [
      '01e1f9240c1a0000000000000000000000000000000000000000000000000000',
      {
        id: '01e1f9240c1a0000000000000000000000000000000000000000000000000000',
        name: 'p05-vllm-Q1_fp8-p34203',
        mounts: [
          { source: '/mnt/data/liaoqianqian/Qwen/Qwen3.6-35B-A3B-FP8', destination: '/model', rw: false, ownerUid: 2009 },
          { source: '/mnt/disk3/zhangzhendong/work/p05/cache2', destination: '/cache', rw: true, ownerUid: 1008 }
        ]
      }
    ],
    // Case 3: Pure :ro shared model weights ONLY — MUST NOT misattribute to liaoqianqian, honest container_root!
    [
      'edbf670033f90000000000000000000000000000000000000000000000000000',
      {
        id: 'edbf670033f90000000000000000000000000000000000000000000000000000',
        name: 'darvin-r3-check',
        mounts: [
          { source: '/mnt/data/liaoqianqian/Qwen/Qwen3.6-35B-A3B-FP8', destination: '/model', rw: false, ownerUid: 2009 },
          { source: '/tmp/scratch_dir', destination: '/tmp', rw: true, ownerUid: 1007 }
        ]
      }
    ],
    // Case 4: P2 ownerUid fallback when RW=true path has no username
    [
      'aaaa111122220000000000000000000000000000000000000000000000000000',
      {
        id: 'aaaa111122220000000000000000000000000000000000000000000000000000',
        name: 'anon_job',
        mounts: [
          { source: '/mnt/disk3/shared/exp_out', destination: '/out', rw: true, ownerUid: 1007 }
        ]
      }
    ],
    // Case 5: P3 Env HOME=/mnt/disk4/zhangzhendong/... (gpu52 ghost_fleet_dp0 pattern)
    [
      '8607e93133430000000000000000000000000000000000000000000000000000',
      {
        id: '8607e93133430000000000000000000000000000000000000000000000000000',
        name: 'ghost_fleet_dp0',
        env: ['HOME=/mnt/disk4/zhangzhendong/ghost_work/cache/home'],
        mounts: [
          { source: '/mnt/data', destination: '/mnt/data', rw: false },
          { source: '/mnt/disk4', destination: '/mnt/disk4', rw: true, ownerUid: 0 }
        ]
      }
    ],
    // Case 6: P3 Labels com.orca.owner
    [
      'bbbb111122220000000000000000000000000000000000000000000000000000',
      {
        id: 'bbbb111122220000000000000000000000000000000000000000000000000000',
        name: 'labeled_job',
        labels: { 'com.orca.owner': 'guohongjie' },
        mounts: []
      }
    ],
    // Case 7: P3 numeric Config.User 2003:2003 -> liyuhan
    [
      '34d1478877920000000000000000000000000000000000000000000000000000',
      {
        id: '34d1478877920000000000000000000000000000000000000000000000000000',
        name: 'word-gen-lora',
        user: '2003:2003',
        mounts: [{ source: '/mnt/data/liaoqianqian/model', destination: '/model', rw: false }]
      }
    ],
    // Case 8: P3 docker_name (matches lizhuoju, rejects generic test)
    [
      'cccc111122220000000000000000000000000000000000000000000000000000',
      {
        id: 'cccc111122220000000000000000000000000000000000000000000000000000',
        name: 'lizhuoju_qwen38_lora',
        mounts: []
      }
    ],
    [
      'dddd111122220000000000000000000000000000000000000000000000000000',
      {
        id: 'dddd111122220000000000000000000000000000000000000000000000000000',
        name: 'vllm-test-01',
        mounts: []
      }
    ]
  ])

  const clients = [
    { user: 'root', args: 'docker run --name darvin-r3-check vllm' },
    { user: 'liuyutong', args: 'docker run --name p05-vllm-Q1_fp8-p3420 vllm' }, // prefix trap — must NOT match p34202!
    { user: 'zhangzhendong', args: 'docker run --rm --name p05-vllm-Q1_fp8-p34202 vllm' }
  ]

  // P1 match
  assert.deepEqual(
    resolveGpuPidLauncher({
      osUser: 'root',
      meta: { pid: 1, containerId: '35cb913755fc0000000000000000000000000000000000000000000000000000' },
      clients,
      inspectById,
      hostUsersByUid,
      knownUserNames
    }),
    { launcherUser: 'zhangzhendong', launcherSource: 'docker_client', containerName: 'p05-vllm-Q1_fp8-p34202' }
  )

  // P2 RW=true wins over :ro liaoqianqian
  assert.deepEqual(
    resolveGpuPidLauncher({
      osUser: 'root',
      meta: { pid: 2, containerId: '01e1f9240c1a0000000000000000000000000000000000000000000000000000' },
      clients,
      inspectById,
      hostUsersByUid,
      knownUserNames
    }),
    { launcherUser: 'zhangzhendong', launcherSource: 'docker_rw_mount', containerName: 'p05-vllm-Q1_fp8-p34203' }
  )

  // Pure :ro + /tmp RW -> honest container_root (NEVER liaoqianqian or liuyutong!)
  assert.deepEqual(
    resolveGpuPidLauncher({
      osUser: 'root',
      meta: { pid: 3, containerId: 'edbf670033f90000000000000000000000000000000000000000000000000000' },
      clients,
      inspectById,
      hostUsersByUid,
      knownUserNames
    }),
    { launcherUser: 'root', launcherSource: 'container_root', containerName: 'darvin-r3-check' }
  )

  // P2 ownerUid fallback
  assert.deepEqual(
    resolveGpuPidLauncher({
      osUser: 'root',
      meta: { pid: 4, containerId: 'aaaa111122220000000000000000000000000000000000000000000000000000' },
      clients: [],
      inspectById,
      hostUsersByUid,
      knownUserNames
    }),
    { launcherUser: 'liuyutong', launcherSource: 'docker_rw_mount', containerName: 'anon_job' }
  )

  // P3 Env HOME
  assert.deepEqual(
    resolveGpuPidLauncher({
      osUser: 'root',
      meta: { pid: 5, containerId: '8607e93133430000000000000000000000000000000000000000000000000000' },
      clients: [],
      inspectById,
      hostUsersByUid,
      knownUserNames
    }),
    { launcherUser: 'zhangzhendong', launcherSource: 'docker_env_label', containerName: 'ghost_fleet_dp0' }
  )

  // P3 Label
  assert.deepEqual(
    resolveGpuPidLauncher({
      osUser: 'root',
      meta: { pid: 6, containerId: 'bbbb111122220000000000000000000000000000000000000000000000000000' },
      clients: [],
      inspectById,
      hostUsersByUid,
      knownUserNames
    }),
    { launcherUser: 'guohongjie', launcherSource: 'docker_env_label', containerName: 'labeled_job' }
  )

  // P3 numeric Config.User
  assert.deepEqual(
    resolveGpuPidLauncher({
      osUser: 'liyuhan',
      meta: { pid: 7, containerId: '34d1478877920000000000000000000000000000000000000000000000000000' },
      clients: [],
      inspectById,
      hostUsersByUid,
      knownUserNames
    }),
    { launcherUser: 'liyuhan', launcherSource: 'docker_env_label', containerName: 'word-gen-lora' }
  )

  // P3 docker_name (and rejecting generic user `test`)
  assert.deepEqual(
    resolveGpuPidLauncher({
      osUser: 'root',
      meta: { pid: 8, containerId: 'cccc111122220000000000000000000000000000000000000000000000000000' },
      clients: [],
      inspectById,
      hostUsersByUid,
      knownUserNames
    }),
    { launcherUser: 'lizhuoju', launcherSource: 'docker_name', containerName: 'lizhuoju_qwen38_lora' }
  )
  assert.deepEqual(
    resolveGpuPidLauncher({
      osUser: 'root',
      meta: { pid: 9, containerId: 'dddd111122220000000000000000000000000000000000000000000000000000' },
      clients: [],
      inspectById,
      hostUsersByUid,
      knownUserNames
    }),
    { launcherUser: 'root', launcherSource: 'container_root', containerName: 'vllm-test-01' }
  )

  // Non-container processes: non-root, root+loginuid, root+sudoUser, root fallback
  assert.deepEqual(
    resolveGpuPidLauncher({ osUser: 'work', meta: { pid: 10 }, clients: [], inspectById, hostUsersByUid, knownUserNames }),
    { launcherUser: 'work', launcherSource: 'host_proc' }
  )
  assert.deepEqual(
    resolveGpuPidLauncher({ osUser: 'root', meta: { pid: 11, loginuid: 1003 }, clients: [], inspectById, hostUsersByUid, knownUserNames }),
    { launcherUser: 'guohongjie', launcherSource: 'loginuid' }
  )
  assert.deepEqual(
    resolveGpuPidLauncher({ osUser: 'root', meta: { pid: 12, loginuid: 4294967295, sudoUser: 'liuyutong' }, clients: [], inspectById, hostUsersByUid, knownUserNames }),
    { launcherUser: 'liuyutong', launcherSource: 'sudo_user' }
  )
  assert.deepEqual(
    resolveGpuPidLauncher({ osUser: 'root', meta: { pid: 13, loginuid: 4294967295 }, clients: [], inspectById, hostUsersByUid, knownUserNames }),
    { launcherUser: 'root', launcherSource: 'host_proc' }
  )

  // launcherUsers deduplication sorted by total VRAM descending
  assert.deepEqual(
    computeGpuLauncherUsers([
      { pid: 1, user: 'root', launcherUser: 'liuyutong', name: 'py', command: 'py', usedMiB: 2500 },
      { pid: 2, user: 'root', launcherUser: 'zhangzhendong', name: 'vllm', command: 'vllm', usedMiB: 68000 },
      { pid: 3, user: 'root', launcherUser: 'liuyutong', name: 'py', command: 'py', usedMiB: 2500 }
    ]),
    ['zhangzhendong', 'liuyutong']
  )
})

test('v0.7.0 gpu-pool leases & gpu-gate locks prevent 0-VRAM exclusive & shared-reserved cards from counting as idle or shareable', () => {
  // Short task name normalization
  assert.equal(
    shortenLeaseTaskName('rsi-ntl-w20-bicluster-68g-excl-item697-72ccba0-gpu3-20261225-f37484e72b904991a994ef549511163b'),
    'rsi-ntl-w20-bicluster'
  )
  assert.equal(
    shortenLeaseTaskName('rsi-ntl-w19-gemma3-27b-68g-excl-item686-72ccba0-gpu3-20261225-816e2ac16ddd447c9b35fa1886fca1ed'),
    'rsi-ntl-w19-gemma3-27b'
  )

  // UTC dual-format timestamp parsing & expiration
  const nowMs = Date.parse('2026-12-25T07:00:00Z')
  assert.equal(parseUtcTimestampMs('2026-12-25 08:40:24.054140'), Date.parse('2026-12-25T08:40:24.054Z'))
  assert.equal(parseUtcTimestampMs('2026-12-25T08:40:24Z'), Date.parse('2026-12-25T08:40:24Z'))
  assert.equal(isLeaseActiveAt('2026-12-25 08:40:24.054140', nowMs), true)
  assert.equal(isLeaseActiveAt('2026-12-25 06:59:59.000000', nowMs), false)
  assert.equal(isLeaseActiveAt('2026-12-25T06:00:00Z', nowMs), false)
  assert.equal(normalizePoolServerName('local'), 'gpu3')
  assert.equal(normalizePoolServerName('172.27.128.224'), 'gpu224')

  const rawProbe = [
    '===OS===',
    'Linux',
    '===HOST===',
    'ucloud-wlcb-gpu-003',
    '===CPU_INFO===',
    '128',
    'Model name: AMD EPYC',
    '===CPU_STAT===',
    'cpu  100 0 50 850 0 0 0 0 0 0',
    'cpu  200 0 100 1700 0 0 0 0 0 0',
    '===LOAD===',
    '1.0 1.0 1.0',
    '===UPTIME===',
    '3600.0 0.0',
    '===MEM===',
    'Mem: 1000000000 200000000 800000000 0 0 800000000',
    '===DISK===',
    '/dev/nvme0n1 1000000 100000 900000 10% /',
    '===GPU===',
    // GPU 0: 767 MiB driver baseline / 0% util / 0 procs + active EXCLUSIVE lease -> MUST be 'leased', NOT idle/inefficient!
    '0, GPU-000, NVIDIA A100-SXM4-80GB, 0, 0, 767, 81920, 34, 55, 400',
    // GPU 1: hardware shareable (30% util, 10G VRAM) + active EXCLUSIVE lease -> MUST NOT be 'shareable'!
    '1, GPU-001, NVIDIA A100-SXM4-80GB, 30, 15, 10240, 81920, 48, 130, 400',
    // GPU 4: 0 VRAM idle + active SHARED reservation (24G of 80G) -> 'shareable' (NOT idle!)
    '4, GPU-004, NVIDIA A100-SXM4-80GB, 0, 0, 0, 81920, 32, 50, 400',
    // GPU 5: 0 VRAM idle + active SHARED reservation (64G of 80G -> >=75% reserved) -> 'high_load' (NOT idle/shareable!)
    '5, GPU-005, NVIDIA A100-SXM4-80GB, 0, 0, 0, 81920, 32, 50, 400',
    // GPU 6: 0 VRAM idle + EXPIRED exclusive lease -> truly 'idle'!
    '6, GPU-006, NVIDIA A100-SXM4-80GB, 0, 0, 0, 81920, 31, 48, 400',
    // GPU 7: 0 VRAM idle + lease belonging to gpu224 -> ignored on gpu3, truly 'idle'!
    '7, GPU-007, NVIDIA A100-SXM4-80GB, 0, 0, 0, 81920, 31, 48, 400',
    '===GPU_PROCS===',
    'GPU-001, 5001, python3, 10240',
    '===GPU_PID_INFO===',
    '5001 guohongjie python3 train.py',
    '===GPU_POOL_LEASES===',
    JSON.stringify([
      {
        leaseId: 'lease_excl_0',
        serverName: 'local',
        gpuIndices: [0],
        owner: 'guohongjie',
        taskName: 'rsi-ntl-w20-bicluster-68g-excl-item697-72ccba0-gpu3-20261225',
        exclusive: true,
        vramProfile: 'heavy',
        reservedVramMiB: 65536,
        expiresAt: '2026-12-25 08:40:24.054140'
      },
      {
        leaseId: 'lease_excl_1',
        serverName: 'local',
        gpuIndices: [1],
        owner: 'guohongjie',
        taskName: 'rsi-ntl-w19-gemma3-27b-68g-excl-item686-72ccba0-gpu3-20261225',
        exclusive: true,
        vramProfile: 'heavy',
        reservedVramMiB: 65536,
        expiresAt: '2026-12-25T08:29:39Z'
      },
      {
        leaseId: 'lease_shared_4',
        serverName: 'gpu3',
        gpuIndices: [4],
        owner: 'liuyutong',
        taskName: 'eval-small-24g-shared',
        exclusive: false,
        reservedVramMiB: 24576,
        expiresAt: '2026-12-25 09:00:00'
      },
      {
        leaseId: 'lease_shared_5',
        serverName: 'gpu3',
        gpuIndices: [5],
        owner: 'zhangzhendong',
        taskName: 'big-shared-reserve',
        exclusive: false,
        reservedVramMiB: 65536,
        expiresAt: '2026-12-25 09:00:00'
      },
      {
        leaseId: 'lease_expired_6',
        serverName: 'local',
        gpuIndices: [6],
        owner: 'guohongjie',
        taskName: 'old-expired-job',
        exclusive: true,
        reservedVramMiB: 65536,
        expiresAt: '2026-12-25 06:00:00.000000'
      },
      {
        leaseId: 'lease_other_host_7',
        serverName: 'gpu224',
        gpuIndices: [7],
        owner: 'maqiancheng',
        taskName: 'gpu224-only-job',
        exclusive: true,
        reservedVramMiB: 40960,
        expiresAt: '2026-12-25 09:00:00'
      }
    ]),
    '===GPU_GATE_LOCKS===',
    JSON.stringify([
      { minor: 0, allowUid: 1003, allowUser: 'guohongjie', authSlice: 'gpu-pool-auth.slice' }
    ])
  ].join('\n')

  const host = parseLinuxProbeOutput(rawProbe, {
    id: 'remote:gpu3',
    label: 'gpu3',
    isLocal: false,
    connectedVia: 'gpu3_ali',
    collectedAt: nowMs,
    durationMs: 200
  })

  const byIdx = new Map(host.nvidiaGpus!.map((g) => [g.index, g]))
  // GPU 0: 0-proc / 767 MiB + exclusive -> leased, owner included, gate lock attached
  assert.equal(byIdx.get(0)?.state, 'leased')
  assert.equal(byIdx.get(0)?.stateLabel, '独占租约')
  assert.ok(byIdx.get(0)?.statusReason.includes('gpu-pool 独占（暂无显存）· guohongjie · rsi-ntl-w20-bicluster'))
  assert.deepEqual(byIdx.get(0)?.launcherUsers, ['guohongjie'])
  assert.equal(byIdx.get(0)?.processSummary, '独占租约（暂无显存）· guohongjie · rsi-ntl-w20-bicluster')
  assert.deepEqual(byIdx.get(0)?.gateLock, { allowUid: 1003, allowUser: 'guohongjie', authSlice: 'gpu-pool-auth.slice' })

  // GPU 1: active hardware shareable + exclusive -> leased (NOT shareable!)
  assert.equal(byIdx.get(1)?.state, 'leased')
  assert.ok(byIdx.get(1)?.statusReason.includes('gpu-pool 独占（禁共享）'))

  // GPU 4: idle hardware + 24G shared reserve -> shareable (NOT idle!)
  assert.equal(byIdx.get(4)?.state, 'shareable')
  assert.ok(byIdx.get(4)?.statusReason.includes('共享预留'))
  assert.deepEqual(byIdx.get(4)?.launcherUsers, ['liuyutong'])

  // GPU 5: idle hardware + 64G/80G shared reserve (>=75%) -> high_load (NOT idle/shareable!)
  assert.equal(byIdx.get(5)?.state, 'high_load')
  assert.ok(byIdx.get(5)?.statusReason.includes('共享预留余量不足'))

  // GPU 6 (expired lease) & GPU 7 (gpu224 lease) -> truly idle!
  assert.equal(byIdx.get(6)?.state, 'idle')
  assert.equal(byIdx.get(6)?.poolLeases, undefined)
  assert.equal(byIdx.get(7)?.state, 'idle')
  assert.equal(byIdx.get(7)?.poolLeases, undefined)

  // Pool summary strictly excludes leased & reserved from idle; counts 2 leased, 2 idle, 1 shareable
  assert.equal(host.gpuPool?.schedulableTotal, 6)
  assert.equal(host.gpuPool?.schedulableIdle, 2)
  assert.equal(host.gpuPool?.schedulableLeased, 2)
  assert.equal(host.gpuPool?.schedulableShareable, 1)
  assert.equal(host.gpuPool?.schedulableAvailable, 3)

  // GpuHistoryTracker preserves leased state across rolling updates
  const tracker = new GpuHistoryTracker()
  tracker.applyToHost(host)
  assert.equal(byIdx.get(0)?.state, 'leased')
  assert.equal(byIdx.get(1)?.state, 'leased')
  assert.equal(host.gpuPool?.schedulableIdle, 2)
  assert.equal(host.gpuPool?.schedulableLeased, 2)
})

test('v0.7.0 hrb-cache-daemon.py matches src/gpu-launcher.ts resolution 100%, enforces TTL=45s inspect cache, and degrades safely on missing SQLite/gpu-gate', async () => {
  const { execFileSync } = await import('node:child_process')
  const { dirname, resolve } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const daemonPath = resolve(rootDir, 'scripts/hrb-cache-daemon.py')

  const pyScript = [
    'import importlib.util, json, sys',
    'spec = importlib.util.spec_from_file_location("hrb_daemon", sys.argv[1])',
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'host_users = {1002: "test", 1003: "guohongjie", 1007: "liuyutong", 1008: "zhangzhendong", 2003: "liyuhan", 2005: "lizhuoju", 2009: "liaoqianqian"}',
    'known = set(host_users.values())',
    'clients = [{"user": "zhangzhendong", "args": "docker run --rm --name p05-vllm-Q1_fp8-p34202 vllm"}]',
    'inspect = {',
    '  "35cb913755fc": {"id": "35cb913755fc0000", "name": "p05-vllm-Q1_fp8-p34202", "mounts": [{"source": "/mnt/data/liaoqianqian/Qwen", "rw": False}, {"source": "/mnt/disk3/zhangzhendong/cache", "rw": True}]},',
    '  "01e1f9240c1a": {"id": "01e1f9240c1a0000", "name": "p05-vllm-Q1_fp8-p34203", "mounts": [{"source": "/mnt/data/liaoqianqian/Qwen", "rw": False}, {"source": "/mnt/disk3/zhangzhendong/cache2", "rw": True}]},',
    '  "edbf670033f9": {"id": "edbf670033f90000", "name": "darvin-r3-check", "mounts": [{"source": "/mnt/data/liaoqianqian/Qwen", "rw": False}]},',
    '  "8607e9313343": {"id": "8607e93133430000", "name": "ghost_fleet_dp0", "env": ["HOME=/mnt/disk4/zhangzhendong/ghost_work/cache/home"], "mounts": [{"source": "/mnt/disk4", "rw": True, "ownerUid": 0}]},',
    '  "34d147887792": {"id": "34d1478877920000", "name": "word-gen-lora", "user": "2003:2003", "mounts": []},',
    '  "cccc11112222": {"id": "cccc111122220000", "name": "lizhuoju_qwen38_lora", "mounts": []}',
    '}',
    'pid_users = {1: "root", 2: "root", 3: "root", 4: "root", 5: "liyuhan", 6: "root", 7: "root"}',
    'pid_meta = {',
    '  1: {"pid": 1, "containerId": "35cb913755fc0000"},',
    '  2: {"pid": 2, "containerId": "01e1f9240c1a0000"},',
    '  3: {"pid": 3, "containerId": "edbf670033f90000"},',
    '  4: {"pid": 4, "containerId": "8607e93133430000"},',
    '  5: {"pid": 5, "containerId": "34d1478877920000"},',
    '  6: {"pid": 6, "containerId": "cccc111122220000"},',
    '  7: {"pid": 7, "loginuid": 1003}',
    '}',
    'res = mod.resolve_gpu_process_launchers(pid_users, pid_meta, clients, inspect, host_users, known)',
    '# TTL=45s DockerInspectCache verification',
    'cache = mod.DockerInspectCache(ttl_sec=45.0)',
    'calls = []',
    'def fake_fetch(cids): calls.append(list(cids)); return [{"id": c, "name": "c-" + c[:4], "startedAt": "2026-12-25T01:00:00Z"} for c in cids]',
    'r1 = cache.get_records("gpu11", ["35cb913755fc0000"], fake_fetch, now_mono=100.0)',
    'r2 = cache.get_records("gpu11", ["35cb913755fc0000"], fake_fetch, now_mono=140.0)',
    'r3 = cache.get_records("gpu11", ["35cb913755fc0000"], fake_fetch, now_mono=146.0)',
    '# Safe degradation on missing SQLite DB & missing /run/gpu-gate',
    'missing_leases = mod.read_gpu_pool_leases("/nonexistent/path/adcc.sqlite3")',
    'missing_locks = mod.read_gpu_gate_locks("/nonexistent/path/gpu-gate")',
    'print(json.dumps({"res": res, "fetchCalls": len(calls), "r1": bool(r1), "r2": bool(r2), "r3": bool(r3), "missingLeases": missing_leases, "missingLocks": missing_locks}))'
  ].join('\n')

  const rawOut = execFileSync('python3', ['-c', pyScript, daemonPath], { encoding: 'utf8' })
  const out = JSON.parse(rawOut) as {
    res: Record<string, { launcherUser: string; launcherSource: string; containerName?: string }>
    fetchCalls: number
    r1: boolean
    r2: boolean
    r3: boolean
    missingLeases: Record<string, unknown>
    missingLocks: unknown[]
  }

  assert.deepEqual(out.res['1'], { launcherUser: 'zhangzhendong', launcherSource: 'docker_client', containerName: 'p05-vllm-Q1_fp8-p34202' })
  assert.deepEqual(out.res['2'], { launcherUser: 'zhangzhendong', launcherSource: 'docker_rw_mount', containerName: 'p05-vllm-Q1_fp8-p34203' })
  assert.deepEqual(out.res['3'], { launcherUser: 'root', launcherSource: 'container_root', containerName: 'darvin-r3-check' })
  assert.deepEqual(out.res['4'], { launcherUser: 'zhangzhendong', launcherSource: 'docker_env_label', containerName: 'ghost_fleet_dp0' })
  assert.deepEqual(out.res['5'], { launcherUser: 'liyuhan', launcherSource: 'docker_env_label', containerName: 'word-gen-lora' })
  assert.deepEqual(out.res['6'], { launcherUser: 'lizhuoju', launcherSource: 'docker_name', containerName: 'lizhuoju_qwen38_lora' })
  assert.deepEqual(out.res['7'], { launcherUser: 'guohongjie', launcherSource: 'loginuid' })
  assert.equal(out.fetchCalls, 2, 'TTL=45s cache must hit at t+40s and refresh at t+46s')
  assert.equal(out.r1 && out.r2 && out.r3, true)
  assert.deepEqual(out.missingLeases, {})
  assert.deepEqual(out.missingLocks, [])
})

test('v0.7.0 Codex blind-review regressions: gateLock fail-closed without SQLite, restart invalidation within TTL=45s, and SharedLeaseSnapshotCache transient-error retention', async () => {
  const rawGateOnly = [
    '===OS===',
    'Linux',
    '===HOST===',
    'ucloud-wlcb-gpu-003',
    '===CPU_INFO===',
    '128',
    'Model name: AMD EPYC',
    '===CPU_STAT===',
    'cpu  100 0 50 850 0 0 0 0 0 0',
    'cpu  200 0 100 1700 0 0 0 0 0 0',
    '===LOAD===',
    '1.0 1.0 1.0',
    '===UPTIME===',
    '3600.0 0.0',
    '===MEM===',
    'Mem: 1000000000 200000000 800000000 0 0 800000000',
    '===DISK===',
    '/dev/nvme0n1 1000000 100000 900000 10% /',
    '===GPU===',
    '0, GPU-000, NVIDIA A100-SXM4-80GB, 0, 0, 767, 81920, 34, 55, 400',
    '===GPU_PROCS===',
    '',
    '===GPU_PID_INFO===',
    '',
    '===GPU_GATE_LOCKS===',
    JSON.stringify([{ minor: 0, allowUid: 1003, allowUser: 'guohongjie', authSlice: 'gpu-pool-auth.slice' }])
  ].join('\n')

  const host = parseLinuxProbeOutput(rawGateOnly, {
    id: 'remote:gpu3',
    label: 'gpu3',
    isLocal: false,
    connectedVia: 'gpu3_ali',
    collectedAt: Date.parse('2026-12-25T07:00:00Z'),
    durationMs: 120
  })
  assert.equal(host.nvidiaGpus?.[0].state, 'leased')
  assert.equal(host.gpuPool?.schedulableIdle, 0)
  assert.equal(host.gpuPool?.schedulableLeased, 1)
  assert.deepEqual(host.nvidiaGpus?.[0].launcherUsers, ['guohongjie'])

  const { execFileSync } = await import('node:child_process')
  const { dirname, resolve } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const daemonPath = resolve(rootDir, 'scripts/hrb-cache-daemon.py')

  const pyScript = [
    'import datetime, importlib.util, json, sys',
    'spec = importlib.util.spec_from_file_location("hrb_daemon", sys.argv[1])',
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'cache = mod.DockerInspectCache(ttl_sec=45.0)',
    'calls = []',
    'def fetcher(cids): calls.append(list(cids)); return [{"id": c, "name": "c", "startedAt": f"t{len(calls)}"} for c in cids]',
    'cid = "35cb913755fc0000"',
    'r1 = cache.get_records("gpu11", [cid], fetcher, now_mono=100.0, observed_epochs={cid: "1000"})',
    'r2 = cache.get_records("gpu11", [cid], fetcher, now_mono=110.0, observed_epochs={cid: "1000"})',
    'r3 = cache.get_records("gpu11", [cid], fetcher, now_mono=115.0, observed_epochs={cid: "2000"})',
    'lc = mod.SharedLeaseSnapshotCache("/tmp/fake-db.sqlite3", ttl_sec=2.0)',
    'now_u = datetime.datetime(2026, 12, 25, 7, 0, 0, tzinfo=datetime.timezone.utc)',
    'orig_raw = mod._read_gpu_pool_leases_raw',
    'state = {"mode": "ok"}',
    'def fake_raw(path, now_utc=None):',
    '  if state["mode"] == "ok":',
    '    return {"gpu3": [{"leaseId": "l1", "serverName": "gpu3", "gpuIndices": [0], "owner": "guohongjie", "taskName": "rsi-a", "exclusive": True, "expiresAt": "2026-12-25 08:00:00"}]}',
    '  return None',
    'mod._read_gpu_pool_leases_raw = fake_raw',
    's1 = lc.get_by_server(now_mono=10.0, now_utc=now_u)',
    'state["mode"] = "err"',
    's2 = lc.get_by_server(now_mono=15.0, now_utc=now_u)',
    's3 = lc.get_by_server(now_mono=20.0, now_utc=datetime.datetime(2026, 12, 25, 9, 0, 0, tzinfo=datetime.timezone.utc))',
    'mod._read_gpu_pool_leases_raw = orig_raw',
    'print(json.dumps({"calls": len(calls), "s1": len(s1.get("gpu3", [])), "s2": len(s2.get("gpu3", [])), "s3": len(s3.get("gpu3", []))}))'
  ].join('\n')

  const res = JSON.parse(execFileSync('python3', ['-c', pyScript, daemonPath], { encoding: 'utf8' })) as {
    calls: number
    s1: number
    s2: number
    s3: number
  }
  assert.equal(res.calls, 2, 'epoch change at t+15s must immediately invalidate cached inspect before TTL=45s')
  assert.equal(res.s1, 1)
  assert.equal(res.s2, 1, 'transient SQLite read error must retain last-known-good unexpired lease')
  assert.equal(res.s3, 0, 'retained lease must still expire once expiresAt <= now_utc')
})

test('v0.8.0 gpu33 monitor-only policy, dropped-GPU5 fault tolerance in ===GPU===/===GPU_PROCS===/===GPU_APPS===, and physical index alignment', () => {
  assert.equal(MAX_REMOTE_CONCURRENCY, 8)
  assert.equal(normalizePoolServerName('gpu33'), 'gpu33')
  assert.equal(normalizePoolServerName('172.28.4.33'), 'gpu33')
  assert.equal(normalizePoolServerName('ucloud-wlcb-gpu-033'), 'gpu33')

  // Real gpu33 output with GPU 5 hardware-dropout error lines, [Unknown Error], non-numeric/empty indices, truncated rows, and duplicate index
  const gpu33Raw = [
    '===OS===',
    'Linux',
    '===HOST===',
    'ucloud-wlcb-gpu-033',
    '===CPU_INFO===',
    '128',
    'Model name: Intel(R) Xeon(R) Platinum 8468',
    '===CPU_STAT===',
    'cpu  1000 0 200 8800 0 0 0 0 0 0',
    'cpu  1200 0 250 10550 0 0 0 0 0 0',
    '===LOAD===',
    '1.50 1.40 1.20 1/500 999',
    '===UPTIME===',
    '2419200.0 9999999.0',
    '===MEM===',
    'Mem: 1081847758848 108184775884 800000000000 1000000 173662982964 960000000000',
    'Swap: 8589930496 0 8589930496',
    '===DISK===',
    'Filesystem 1024-blocks Used Available Capacity Mounted on',
    '/dev/nvme0n1p2 500000000 120000000 380000000 24% /',
    '===GPU===',
    'Unable to determine the device handle for GPU5: 0000:AB:00.0: Unknown Error',
    ', GPU-empty-idx, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 27, 76.0, 700.0',
    '5, [Unknown Error], [Unknown Error], [Unknown Error], [Unknown Error], [Unknown Error], [Unknown Error], [Unknown Error], [Unknown Error], [Unknown Error]',
    '0, GPU-d048aa2c-c7e2-5aa9-92a1-1842983db03b, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 27, 97.74, 700.00',
    '1, GPU-e2321520-e239-d6e8-589d-f5ce182f97ae, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 27, 76.07, 700.00',
    '2, GPU-90b1b309-76c4-795b-5ad1-d94c1f789a85, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 27, 76.38, 700.00',
    '3, GPU-19a2e76f-1510-c7ba-9036-9d4d6350ece3, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 42, 75.79, 700.00',
    '4, GPU-82e31d4c-a4d7-fc7b-e8c2-10eb0e56137f, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 31, 77.77, 700.00',
    'truncated, line, only, four',
    '6, GPU-2680e383-1a4a-9c24-6f74-33a82fa93ccd, NVIDIA H100 80GB HBM3, 82, 48, 52000, 81559, 58, 340.00, 700.00',
    '6, GPU-2680e383-1a4a-9c24-6f74-33a82fa93ccd, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 27, 77.32, 700.00',
    '7, GPU-846f537a-961e-8ec9-2a3d-f77c5d9b671f, NVIDIA H100 80GB HBM3, 60, 35, 30000, 81559, 50, 260.00, 700.00',
    '===GPU_PROCS===',
    'Unable to determine the device handle for GPU5: 0000:AB:00.0: Unknown Error',
    'Unable to determine, 9999, fake, 100',
    'GPU-2680e383-1a4a-9c24-6f74-33a82fa93ccd, 41001, /usr/bin/python3, 52000',
    '===GPU_APPS===',
    'Unable to determine the device handle for GPU5: 0000:AB:00.0: Unknown Error',
    'GPU-846f537a-961e-8ec9-2a3d-f77c5d9b671f, 41002, /usr/bin/python3, 30000',
    '===GPU_PID_INFO===',
    '41001 root /usr/bin/python3 serve_vllm.py',
    '41002 root /usr/bin/python3 train_h100.py',
    '===GPU_PID_LAUNCHERS===',
    JSON.stringify({
      '41001': { launcherUser: 'lizhuoju', launcherSource: 'docker_rw_mount', containerName: 'ljy_ppt_v6.5_fix' },
      '41002': { launcherUser: 'liujingyi', launcherSource: 'docker_name', containerName: 'liujingyi_env_v2' }
    }),
    '===PS_CPU===',
    '41001 root 100.0 2.0 500000 python3',
    '===PS_MEM===',
    '41001 root 100.0 2.0 500000 python3'
  ].join('\n')

  const gpu33 = parseLinuxProbeOutput(gpu33Raw, {
    id: 'remote:gpu33',
    label: 'gpu33',
    isLocal: false,
    connectedVia: 'gpu3_ali → 172.28.4.33 · cache',
    collectedAt: Date.parse('2026-12-25T08:00:00Z'),
    durationMs: 240
  })

  assert.equal(gpu33.online, true)
  assert.equal(gpu33.hostname, 'ucloud-wlcb-gpu-033')
  assert.equal(gpu33.nvidiaGpus?.length, 7)
  assert.deepEqual(gpu33.nvidiaGpus?.map((g) => g.index), [0, 1, 2, 3, 4, 6, 7])
  assert.equal(gpu33.nvidiaGpus?.every((g) => g.poolSchedulable === false && g.poolPolicyLabel === '仅监控'), true)
  assert.equal(gpu33.gpuPool?.canonicalHost, null)
  assert.equal(gpu33.gpuPool?.schedulableTotal, 0)
  assert.equal(gpu33.gpuPool?.monitorOnlyTotal, 7)

  const byIdx = new Map(gpu33.nvidiaGpus!.map((g) => [g.index, g]))
  assert.equal(byIdx.has(5), false)
  // Processes & real launcher users must bind strictly to GPU 6 and GPU 7 (never shifted to 5/6)
  assert.deepEqual(byIdx.get(6)?.launcherUsers, ['lizhuoju'])
  assert.equal(byIdx.get(6)?.processes[0]?.containerName, 'ljy_ppt_v6.5_fix')
  assert.deepEqual(byIdx.get(7)?.launcherUsers, ['liujingyi'])
  assert.equal(byIdx.get(7)?.processes[0]?.containerName, 'liujingyi_env_v2')
  assert.equal(byIdx.get(4)?.processes.length, 0)

  // Verify gpu-pool lease & gateLock matching uses real physical index when a card is missing
  const gpu3Dropped5Raw = gpu33Raw
    .replace('ucloud-wlcb-gpu-033', 'ucloud-wlcb-gpu-003')
    .replace('41001 root /usr/bin/python3 serve_vllm.py\n', '')
    .replace('GPU-2680e383-1a4a-9c24-6f74-33a82fa93ccd, 41001, /usr/bin/python3, 52000\n', '')
    .replace('6, GPU-2680e383-1a4a-9c24-6f74-33a82fa93ccd, NVIDIA H100 80GB HBM3, 82, 48, 52000, 81559, 58, 340.00, 700.00',
      '6, GPU-2680e383-1a4a-9c24-6f74-33a82fa93ccd, NVIDIA A100-SXM4-80GB, 0, 0, 0, 81920, 32, 55.00, 400.00') +
    '\n===GPU_POOL_LEASES===\n' +
    JSON.stringify([
      {
        leaseId: 'lease_idx6_exact',
        serverName: 'gpu3',
        gpuIndices: [6],
        owner: 'guohongjie',
        taskName: 'rsi-exact-idx6',
        exclusive: true,
        reservedVramMiB: 65536,
        expiresAt: '2026-12-25 10:00:00'
      }
    ]) +
    '\n===GPU_GATE_LOCKS===\n' +
    JSON.stringify([{ minor: 6, allowUid: 1003, allowUser: 'guohongjie', authSlice: 'gpu-pool-auth.slice' }])

  const gpu3Dropped5 = parseLinuxProbeOutput(gpu3Dropped5Raw, {
    id: 'remote:gpu3',
    label: 'gpu3',
    isLocal: false,
    connectedVia: 'gpu3_ali · cache',
    collectedAt: Date.parse('2026-12-25T08:00:00Z'),
    durationMs: 200
  })
  const g3ByIdx = new Map(gpu3Dropped5.nvidiaGpus!.map((g) => [g.index, g]))
  assert.deepEqual(gpu3Dropped5.nvidiaGpus?.map((g) => g.index), [0, 1, 2, 3, 4, 6, 7])
  assert.equal(g3ByIdx.get(6)?.state, 'leased', 'lease for index 6 must hit physical GPU 6 even when GPU 5 is missing')
  assert.equal(g3ByIdx.get(6)?.gateLock?.allowUser, 'guohongjie')
  assert.equal(g3ByIdx.get(4)?.state, 'idle')
})

test('v0.8.0 hrb-cache-daemon.py includes gpu33, sanitizes GPU 5 dropout noise, and tolerates non-zero nvidia-smi exit codes', async () => {
  const { execFileSync } = await import('node:child_process')
  const { dirname, resolve } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const daemonPath = resolve(rootDir, 'scripts/hrb-cache-daemon.py')

  const pyScript = [
    'import importlib.util, json, subprocess, sys',
    'spec = importlib.util.spec_from_file_location("hrb_daemon", sys.argv[1])',
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'hosts = mod.parse_hosts_env(mod.DEFAULT_HOSTS)',
    'nl = chr(10)',
    'raw = nl.join([',
    '  "===OS===", "Linux",',
    '  "===HOST===", "ucloud-wlcb-gpu-033",',
    '  "===GPU===",',
    '  "Unable to determine the device handle for GPU5: 0000:AB:00.0: Unknown Error",',
    '  "5, [Unknown Error], [Unknown Error], [Unknown Error], [Unknown Error], [Unknown Error], [Unknown Error], [Unknown Error], [Unknown Error], [Unknown Error]",',
    '  "0, GPU-0, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 27, 97.74, 700.00",',
    '  "4, GPU-4, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 31, 77.77, 700.00",',
    '  "6, GPU-6, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 27, 77.32, 700.00",',
    '  "6, GPU-6-dup, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 27, 77.32, 700.00",',
    '  "7, GPU-7, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 25, 78.81, 700.00",',
    '  "===GPU_PROCS===",',
    '  "Unable to determine the device handle for GPU5: 0000:AB:00.0: Unknown Error",',
    '  "Unable to determine, 1234, fake, 100",',
    '  "GPU-6, 42001, /usr/bin/python3, 40960",',
    '  "===PS_CPU===", "42001 root 10.0 1.0 100000 python3"',
    ']) + nl',
    'clean = mod.sanitize_gpu_probe_sections(raw)',
    'secs = mod.split_sections(clean)',
    'gpu_lines = [l for l in secs.get("GPU", "").splitlines() if l.strip()]',
    'proc_lines = [l for l in secs.get("GPU_PROCS", "").splitlines() if l.strip()]',
    'awk_prog = \'{gsub(/^[ \\t]+|[ \\t]+$/, "", $1); gsub(/^[ \\t]+|[ \\t]+$/, "", $2); if (NF >= 4 && $1 != "" && index($1, "[") == 0 && $1 !~ /[ \\t:]/ && $2 ~ /^[1-9][0-9]*$/) print $2}\'',
    'gp_sample = nl.join([',
    '  "Unable to determine the device handle for GPU5: 0000:AB:00.0: Unknown Error",',
    '  "Unable to determine, 9999, fake, 100",',
    '  "GPU-6, 42001, /usr/bin/python3, 40960"',
    ']) + nl',
    'awk_test = subprocess.run(["awk", "-F,", awk_prog], input=gp_sample, capture_output=True, text=True, check=True)',
    'pids = ",".join(sorted({x.strip() for x in awk_test.stdout.splitlines() if x.strip()}))',
    'print(json.dumps({"hosts": hosts, "norm33": mod.normalize_pool_server_name("172.28.4.33"), "gpuCount": len(gpu_lines), "gpuIndices": [int(l.split(",")[0].strip()) for l in gpu_lines], "procLines": proc_lines, "awkPids": pids}))'
  ].join('\n')

  const res = JSON.parse(execFileSync('python3', ['-c', pyScript, daemonPath], { encoding: 'utf8' })) as {
    hosts: string[]
    norm33: string
    gpuCount: number
    gpuIndices: number[]
    procLines: string[]
    awkPids: string
  }

  assert.equal(res.hosts.length, 8)
  assert.ok(res.hosts.includes('guohongjie@172.28.4.33'))
  assert.equal(res.norm33, 'gpu33')
  assert.equal(res.gpuCount, 4)
  assert.deepEqual(res.gpuIndices, [0, 4, 6, 7])
  assert.deepEqual(res.procLines, ['GPU-6, 42001, /usr/bin/python3, 40960'])
  assert.equal(res.awkPids, '42001')
  assert.ok(LINUX_PROBE_SCRIPT.includes('2>/dev/null || true'))
})

test('v0.8.0 Codex blind-review regressions: reject unreadable util/VRAM GPUs, keep [bracket] proc names, deduplicate GPU_PROCS/GPU_APPS, match gate locks by gpuUuid, and survive nonzero unterminated nvidia-smi', async () => {
  const { execFileSync } = await import('node:child_process')
  const { chmodSync, writeFileSync } = await import('node:fs')
  const { dirname, resolve } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const daemonPath = resolve(rootDir, 'scripts/hrb-cache-daemon.py')

  // P1: GPU row with [Unknown Error]/[N/A] util or memory.used MUST be rejected (NEVER misclassified as idle!)
  // P2-2: process name starting with '[' like '[worker] trainer' MUST be preserved
  // P2-3: duplicate (uuid, pid) across ===GPU_PROCS=== and ===GPU_APPS=== MUST be deduplicated
  // P2-4: gate lock with gpuUuid MUST match physical GPU by UUID even when minor != index
  const raw = [
    '===OS===',
    'Linux',
    '===HOST===',
    'ucloud-wlcb-gpu-003',
    '===CPU_INFO===',
    '128',
    'Model name: AMD EPYC',
    '===CPU_STAT===',
    'cpu  100 0 50 850 0 0 0 0 0 0',
    'cpu  200 0 100 1700 0 0 0 0 0 0',
    '===LOAD===',
    '1.0 1.0 1.0',
    '===UPTIME===',
    '3600.0 0.0',
    '===MEM===',
    'Mem: 1000000000 200000000 800000000 0 0 800000000',
    '===DISK===',
    '/dev/nvme0n1 1000000 100000 900000 10% /',
    '===GPU===',
    // P1 repro: valid totalMiB 81920, but [Unknown Error] / [N/A] util & memory.used -> MUST be dropped!
    '5, GPU-bad-5, NVIDIA H100 80GB HBM3, [Unknown Error], [N/A], [N/A], 81920, [N/A], [N/A], [N/A]',
    // Another P1 repro: [N/A] memory.used without [Unknown Error] -> MUST be dropped!
    '4, GPU-bad-4, NVIDIA H100 80GB HBM3, 0, 0, [N/A], 81920, 30, 50, 400',
    // Healthy GPU 6 with valid util/VRAM and [N/A] optional power -> MUST be kept!
    '6, GPU-good-6, NVIDIA A100-SXM4-80GB, 45, [N/A], 20480, 81920, 52, [N/A], [N/A]',
    // Healthy GPU 7 idle hardware + gate lock matched via gpuUuid (minor=8 != index=7)
    '7, GPU-good-7, NVIDIA A100-SXM4-80GB, 0, 0, 0, 81920, 32, 55, 400',
    '===GPU_PROCS===',
    'GPU-good-6, 4321, [worker] trainer, 20480',
    '===GPU_APPS===',
    'GPU-good-6, 4321, [worker] trainer, 20480',
    '===GPU_PID_INFO===',
    '4321 alice [worker] trainer --lr 1e-4',
    '===GPU_GATE_LOCKS===',
    JSON.stringify([
      { minor: 8, gpuUuid: 'GPU-good-7', allowUid: 1003, allowUser: 'guohongjie', authSlice: 'gpu-pool-auth.slice' },
      { minor: 6, gpuUuid: 'GPU-other-card', allowUid: 1008, allowUser: 'zhangzhendong', authSlice: 'gpu-pool-auth.slice' }
    ])
  ].join('\n')

  const host = parseLinuxProbeOutput(raw, {
    id: 'remote:gpu3',
    label: 'gpu3',
    isLocal: false,
    connectedVia: 'gpu3_ali',
    collectedAt: Date.parse('2026-12-25T08:00:00Z'),
    durationMs: 120
  })

  assert.deepEqual(host.nvidiaGpus?.map((g) => g.index), [6, 7], 'unreadable GPUs 4 & 5 must be dropped, never idle')
  const gpu6 = host.nvidiaGpus!.find((g) => g.index === 6)!
  const gpu7 = host.nvidiaGpus!.find((g) => g.index === 7)!
  assert.equal(gpu6.processes.length, 1, 'duplicate (uuid, pid) across GPU_PROCS & GPU_APPS must be deduplicated')
  assert.equal(gpu6.processes[0].name, '[worker] trainer', 'bracket-prefixed valid process name must be preserved')
  assert.equal(gpu6.gateLock, undefined, 'lock with different gpuUuid must NOT misbind onto index 6')
  assert.equal(gpu7.state, 'leased', 'lock with matching gpuUuid must bind to GPU 7 even when minor=8 != index=7')
  assert.equal(gpu7.gateLock?.allowUser, 'guohongjie')
  assert.equal(host.gpuPool?.schedulableIdle, 0)
  assert.equal(host.gpuPool?.schedulableLeased, 1)

  // Real shell execution test with stub nvidia-smi returning exit code 6 + unterminated partial line (no trailing \n)
  const stubDir = mkdtempSync(join(tmpdir(), 'hrb-stub-nv-'))
  try {
    const stubPath = join(stubDir, 'nvidia-smi')
    writeFileSync(
      stubPath,
      [
        '#!/bin/sh',
        'case "$*" in',
        '  *--query-gpu=*)',
        '    printf "Unable to determine the device handle for GPU5: 0000:AB:00.0: Unknown Error\\n"',
        '    printf "0, GPU-stub-0, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 27, 97.7, 700.0\\n"',
        '    printf "6, GPU-stub-6, NVIDIA H100 80GB HBM3, 50, 20, 20480, 81559, 55, 250.0, 700.0\\n"',
        '    printf "7, truncated_without_newline"',
        '    exit 6',
        '    ;;',
        '  *--query-compute-apps=*)',
        '    printf "Unable to determine the device handle for GPU5: 0000:AB:00.0: Unknown Error\\n"',
        '    printf "GPU-stub-6, 4321, [worker] trainer, 20480"',
        '    exit 6',
        '    ;;',
        'esac',
        'exit 6',
        ''
      ].join('\n'),
      'utf8'
    )
    chmodSync(stubPath, 0o755)

    // 1. Test src/probes.ts LINUX_PROBE_SCRIPT directly against stub nvidia-smi
    const tsProbeOut = execFileSync('/bin/sh', ['-s'], {
      input: LINUX_PROBE_SCRIPT,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${stubDir}:${process.env.PATH || '/usr/bin:/bin'}` }
    })
    assert.ok(tsProbeOut.includes('\n===GPU_PROCS===\n'), '===GPU_PROCS=== must start on its own line despite unterminated GPU row')
    const tsHost = parseLinuxProbeOutput(tsProbeOut, {
      id: 'remote:gpu33',
      label: 'gpu33',
      isLocal: false,
      connectedVia: 'gpu3_ali → 172.28.4.33',
      collectedAt: Date.parse('2026-12-25T08:00:00Z'),
      durationMs: 100
    })
    assert.deepEqual(tsHost.nvidiaGpus?.map((g) => g.index), [0, 6])
    assert.equal(tsHost.nvidiaGpus?.[1].processes.length, 1)
    assert.equal(tsHost.nvidiaGpus?.[1].processes[0].name, '[worker] trainer')

    // 2. Test scripts/hrb-cache-daemon.py PROBE_SCRIPT_WARM + sanitize_gpu_probe_sections against stub nvidia-smi
    const pyCheck = [
      'import importlib.util, json, os, subprocess, sys',
      'spec = importlib.util.spec_from_file_location("hrb_daemon", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(mod)',
      'env = os.environ.copy()',
      'env["PATH"] = sys.argv[2] + ":" + env.get("PATH", "/usr/bin:/bin")',
      'r = subprocess.run(["/bin/sh", "-s"], input=mod.PROBE_SCRIPT_WARM, text=True, capture_output=True, env=env)',
      'clean = mod.sanitize_gpu_probe_sections(r.stdout)',
      'secs = mod.split_sections(clean)',
      'gpu_lines = [l for l in secs.get("GPU", "").splitlines() if l.strip()]',
      'proc_lines = [l for l in secs.get("GPU_PROCS", "").splitlines() if l.strip()]',
      'print(json.dumps({"rc": r.returncode, "hasProcHeader": (chr(10) + "===GPU_PROCS===" + chr(10)) in r.stdout, "hasPidHeader": (chr(10) + "===GPU_PID_INFO===" + chr(10)) in r.stdout, "gpuIndices": [int(l.split(",")[0].strip()) for l in gpu_lines], "procLines": proc_lines}))'
    ].join('\n')
    const pyRes = JSON.parse(execFileSync('python3', ['-c', pyCheck, daemonPath, stubDir], { encoding: 'utf8' })) as {
      rc: number
      hasProcHeader: boolean
      hasPidHeader: boolean
      gpuIndices: number[]
      procLines: string[]
    }
    assert.equal(pyRes.rc, 0, 'daemon probe script must exit 0 even when nvidia-smi exits 6')
    assert.equal(pyRes.hasProcHeader, true)
    assert.equal(pyRes.hasPidHeader, true)
    assert.deepEqual(pyRes.gpuIndices, [0, 6])
    assert.deepEqual(pyRes.procLines, ['GPU-stub-6, 4321, [worker] trainer, 20480'])
  } finally {
    rmSync(stubDir, { recursive: true, force: true })
  }
})
