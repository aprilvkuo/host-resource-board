import { assert, test } from 'orca/testing'
import {
  buildStatusBarSummary,
  classifyNvidiaGpu,
  countNvidiaGpuStates,
  formatGpuDistribution,
  friendlyMacModel,
  GpuHistoryTracker,
  parseLinuxProbeOutput,
  parseMacProbeOutput,
  parseRemoteHostSpecs
} from './parsers'
import { probeRemoteHost } from './probes'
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

test('probeRemoteHost falls back from primary to secondary SSH target', async () => {
  const calls: string[] = []
  const spec = { id: 'remote:gpu3', label: 'gpu3', candidates: ['gpu3_ali', 'gpu3'] }
  const snap = await probeRemoteHost(
    spec,
    5,
    async (_bin, args) => {
      const target = args[args.length - 2]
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
  assert.ok(summary.text.includes('gpu3 1空+1共享/4'))
  assert.ok(summary.tooltip.includes('可调度 2/4'))
  assert.ok(summary.tooltip.length <= 256)
  assert.ok(summary.text.length <= 64)

  // Test all-saturated status bar formatting
  const satHost: HostSnapshot = {
    ...gpu3,
    nvidiaGpus: gpu3.nvidiaGpus!.filter((g) => g.state === 'saturated')
  }
  const satSummary = buildStatusBarSummary(
    { collectedAt: 1796100000000, refreshIntervalSec: 15, hosts: [satHost], alerts: [] },
    true
  )
  assert.equal(satSummary.text, 'gpu3 1/1 饱和')

  const hidden = buildStatusBarSummary(board, false)
  assert.equal(hidden.visible, false)
})
