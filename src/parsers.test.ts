import { assert, test } from 'orca/testing'
import {
  buildStatusBarSummary,
  classifyNvidiaGpu,
  friendlyMacModel,
  parseLinuxProbeOutput,
  parseMacProbeOutput,
  parseRemoteHostSpecs
} from './parsers'
import { probeRemoteHost } from './probes'
import type { BoardSnapshot } from './types'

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
1, GPU-bbb, NVIDIA A100-SXM4-80GB, 25, 10, 10240, 81920, 44, 130.00, 400.00
2, GPU-ccc, NVIDIA A100-SXM4-80GB, 98, 70, 72543, 81920, 84, 362.90, 400.00
3, GPU-ddd, NVIDIA A100-SXM4-80GB, 0, 0, 0, 81920, 33, 65.00, 400.00
===GPU_PROCS===
GPU-aaa, 1499962, VLLM::EngineCore, 60341
GPU-bbb, 1640600, /usr/bin/python3, 10240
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

test('classifyNvidiaGpu categorizes hot, light, hold, and free states', () => {
  assert.equal(classifyNvidiaGpu(95, 32000).state, 'hot')
  assert.equal(classifyNvidiaGpu(50, 1000).state, 'hot')
  assert.equal(classifyNvidiaGpu(25, 10240).state, 'light')
  assert.equal(classifyNvidiaGpu(0, 60341).state, 'hold')
  assert.equal(classifyNvidiaGpu(0, 0).state, 'free')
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

test('parseLinuxProbeOutput parses /proc/stat CPU, RAM, disks, NVIDIA GPUs, processes and alerts', () => {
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
  assert.equal(g0.state, 'hold')
  assert.ok(g0.processSummary.includes('VLLM::EngineCore'))
  assert.equal(g1.state, 'light')
  assert.ok(g1.processSummary.includes('train_sft.py'))
  assert.ok(g1.processSummary.includes('liuyutong'))
  assert.equal(g2.state, 'hot')
  assert.ok(g2.processSummary.includes('2× santa_gpu_lns5'))
  assert.ok(g2.processSummary.includes('guohongjie'))
  assert.equal(g3.state, 'free')
  assert.equal(g3.processSummary, '空闲')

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

test('buildStatusBarSummary formats compact text, tone, and respects showStatusBar=false', () => {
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
  assert.ok(summary.text.includes('gpu3 3/4 GPU'))
  assert.ok(summary.tooltip.length <= 256)
  assert.ok(summary.text.length <= 64)

  const hidden = buildStatusBarSummary(board, false)
  assert.equal(hidden.visible, false)
})
