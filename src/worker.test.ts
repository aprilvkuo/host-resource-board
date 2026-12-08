import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { activateWithDeps, OPEN_COMMAND_ID, REFRESH_COMMAND_ID } from './worker'
import type { BoardSnapshot, PluginSettings } from './types'

const MOCK_MAC_OUT = `===OS===
Darwin
===SYS===
test-mac.local
Mac16,10
Apple M4
10
17179869184
===LOAD===
{ 2.10 1.85 1.40 }
===SWAP===
total = 2048.00M  used = 128.00M  free = 1920.00M
===PRESSURE===
System-wide memory free percentage: 72%
===TOP===
CPU usage: 10.0% user, 5.0% sys, 85.0% idle
PhysMem: 8G used (2048M wired, 1024M compressor), 8G unused.
===GPU===
      "PerformanceStatistics" = {"Alloc system memory"=2147483648,"Tiler Utilization %"=10,"Renderer Utilization %"=12,"Device Utilization %"=14,"In use system memory"=268435456}
      "model" = "Apple M4"
      "gpu-core-count" = 10
===DISK===
Filesystem     1024-blocks      Used Available Capacity iused     ifree %iused  Mounted on
/dev/disk3s1s1   239362496  40000000 180000000    18%  453019 378152240    0%   /
===PS_MEM===
  101 egg 1.0 2.0 300000 Orca
===PS_CPU===
  101 egg 5.0 2.0 300000 Orca
`

const MOCK_LINUX_OUT = `===OS===
Linux
===HOST===
gpu3-test
===CPU_INFO===
64
Model name: AMD EPYC 7763
===CPU_STAT===
cpu 100 0 100 800 0 0 0 0 0 0
cpu 200 0 150 1450 0 0 0 0 0 0
===LOAD===
4.20 3.80 3.10 2/400 1234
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
0, GPU-1, NVIDIA A100-SXM4-80GB, 85, 50, 40960, 81920, 62, 280.0, 400.0
1, GPU-2, NVIDIA A100-SXM4-80GB, 0, 0, 0, 81920, 31, 60.0, 400.0
===GPU_PROCS===
GPU-1, 5001, /usr/bin/python3, 40960
===GPU_PID_INFO===
5001 alice /usr/bin/python3 train.py
===PS_CPU===
5001 alice 120.0 5.0 500000 python3
===PS_MEM===
5001 alice 120.0 5.0 500000 python3
`

const MOCK_LINUX_LOW_COMPUTE_OUT = MOCK_LINUX_OUT.replace(
  '0, GPU-1, NVIDIA A100-SXM4-80GB, 85, 50, 40960, 81920, 62, 280.0, 400.0',
  '0, GPU-1, NVIDIA A100-SXM4-80GB, 1, 0, 40960, 81920, 36, 72.0, 400.0'
)

test('worker handles resources.snapshot, resources.settings, refresh command, and updates status bar', async () => {
  let cleanup: (() => void) | null = null
  const host = mockHost({
    capabilities: ['settings:own'],
    settings: {
      remoteHosts: 'gpu3_ali|gpu3',
      refreshIntervalSec: 20,
      sshTimeoutSec: 5,
      localHostLabel: '',
      showStatusBar: true
    }
  })

  const mockMain = {
    default(orca: OrcaWorkerApi) {
      cleanup = activateWithDeps(orca, {
        platform: 'darwin',
        disableBackgroundPolling: true,
        now: () => 1796100000000,
        runner: async (bin, args) => {
          if (bin === '/bin/sh') return { stdout: MOCK_MAC_OUT, stderr: '' }
          if (bin === 'ssh') return { stdout: MOCK_LINUX_OUT, stderr: '' }
          if (args.includes('open')) return { stdout: '{"ok":true}', stderr: '' }
          return { stdout: '', stderr: '' }
        }
      })
    },
    deactivate() {
      cleanup?.()
    }
  }

  const worker = await mountWorker(mockMain, { host })

  const settings = (await worker.request('resources.settings', {})) as PluginSettings
  assert.equal(settings.remoteHosts, 'gpu3_ali|gpu3')
  assert.equal(settings.refreshIntervalSec, 20)

  const snap = (await worker.request('resources.snapshot', { force: true })) as BoardSnapshot
  assert.equal(snap.hosts.length, 2)
  assert.equal(snap.hosts[0].isLocal, true)
  assert.equal(snap.hosts[0].online, true)
  assert.equal(snap.hosts[1].label, 'gpu3')
  assert.equal(snap.hosts[1].nvidiaGpus?.length, 2)
  assert.equal(snap.hosts[1].nvidiaGpus?.[0].state, 'high_load')
  assert.equal(snap.hosts[1].nvidiaGpus?.[1].state, 'idle')

  const sbCalls = worker.host.callsOf('statusBar.update')
  assert.equal(sbCalls.length, 1)
  assert.equal(worker.posts.some((p) => p.event === 'resources.updated'), true)

  const refreshMsg = await worker.command(REFRESH_COMMAND_ID)
  assert.equal(refreshMsg, 'Refreshed 2/2 hosts.')

  const openMsg = await worker.command(OPEN_COMMAND_ID)
  assert.equal(openMsg, 'Opened Host Resource Board panel.')

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker maintains per-GPU rolling history to track sustained inefficient duration across polls', async () => {
  let cleanup: (() => void) | null = null
  let currentNow = 1796100000000
  let linuxOutput = MOCK_LINUX_LOW_COMPUTE_OUT

  const host = mockHost({
    capabilities: ['settings:own'],
    settings: {
      remoteHosts: 'gpu3_ali|gpu3',
      refreshIntervalSec: 15,
      sshTimeoutSec: 5,
      localHostLabel: '',
      showStatusBar: true
    }
  })

  const mockMain = {
    default(orca: OrcaWorkerApi) {
      cleanup = activateWithDeps(orca, {
        platform: 'darwin',
        disableBackgroundPolling: true,
        now: () => currentNow,
        runner: async (bin) => {
          if (bin === '/bin/sh') return { stdout: MOCK_MAC_OUT, stderr: '' }
          return { stdout: linuxOutput, stderr: '' }
        }
      })
    },
    deactivate() {
      cleanup?.()
    }
  }

  const worker = await mountWorker(mockMain, { host })

  const snap1 = (await worker.request('resources.snapshot', { force: true })) as BoardSnapshot
  const gpu0First = snap1.hosts[1].nvidiaGpus![0]
  assert.equal(gpu0First.state, 'inefficient')
  assert.ok(gpu0First.statusReason.includes('几乎无计算'))

  currentNow += 240_000 // +4 minutes
  const snap2 = (await worker.request('resources.snapshot', { force: true })) as BoardSnapshot
  const gpu0Second = snap2.hosts[1].nvidiaGpus![0]
  assert.equal(gpu0Second.state, 'inefficient')
  assert.equal(gpu0Second.lowComputeDurationSec, 240)
  assert.ok(gpu0Second.statusReason.includes('低效占卡 4m'))

  // Ramp up to active high_load -> resets low-compute tracking
  currentNow += 60_000
  linuxOutput = MOCK_LINUX_OUT
  const snap3 = (await worker.request('resources.snapshot', { force: true })) as BoardSnapshot
  const gpu0Third = snap3.hosts[1].nvidiaGpus![0]
  assert.equal(gpu0Third.state, 'high_load')
  assert.equal(gpu0Third.lowComputeDurationSec, undefined)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker isolates offline remote host without failing local host snapshot', async () => {
  let cleanup: (() => void) | null = null
  const host = mockHost({
    capabilities: ['settings:own'],
    settings: {
      remoteHosts: 'broken-host',
      refreshIntervalSec: 15,
      sshTimeoutSec: 3,
      localHostLabel: 'My Mac',
      showStatusBar: true
    }
  })

  const mockMain = {
    default(orca: OrcaWorkerApi) {
      cleanup = activateWithDeps(orca, {
        platform: 'darwin',
        disableBackgroundPolling: true,
        now: () => 1796100000000,
        runner: async (bin) => {
          if (bin === '/bin/sh') return { stdout: MOCK_MAC_OUT, stderr: '' }
          throw Object.assign(new Error('Connection refused'), { stderr: 'ssh: Connection refused' })
        }
      })
    },
    deactivate() {
      cleanup?.()
    }
  }

  const worker = await mountWorker(mockMain, { host })
  const snap = (await worker.request('resources.snapshot', { force: true })) as BoardSnapshot
  assert.equal(snap.hosts.length, 2)
  assert.equal(snap.hosts[0].online, true)
  assert.equal(snap.hosts[0].label, 'My Mac')
  assert.equal(snap.hosts[1].online, false)
  assert.ok(snap.hosts[1].error?.includes('Connection refused'))
  assert.ok(snap.alerts.some((a) => a.title.includes('离线')))
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
