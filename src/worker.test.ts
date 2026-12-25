import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { activateWithDeps, BOOT_POLL_DELAY_MS, getDefaultSnapshotCachePath, OPEN_COMMAND_ID, readDiskSnapshotCache, REFRESH_COMMAND_ID } from './worker'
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
        diskCachePath: null,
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
        diskCachePath: null,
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
        diskCachePath: null,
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

test('worker collects 9 hosts by default (local + gpu3 + gpu224 + gpu52 + gpu16 + gpu81 + gpu11 + gpu70 + gpu33) and applies GPU pool policy with dropped-GPU tolerance', async () => {
  let cleanup: (() => void) | null = null
  const host = mockHost({
    capabilities: ['settings:own'],
    settings: {
      remoteHosts:
        'gpu3=gpu3_ali|gpu3, gpu224=gpu3_ali|gpu3>root@172.27.128.224, gpu52=gpu3_ali|gpu3>guohongjie@172.28.4.52, gpu16=gpu3_ali|gpu3>root@172.28.4.16, gpu81=gpu3_ali|gpu3>guohongjie@172.28.4.81, gpu11=gpu3_ali|gpu3>guohongjie@172.28.4.11, gpu70=gpu3_ali|gpu3>guohongjie@172.28.4.70, gpu33=gpu3_ali|gpu3>guohongjie@172.28.4.33',
      refreshIntervalSec: 15,
      sshTimeoutSec: 6,
      localHostLabel: '',
      showStatusBar: true
    }
  })

  const mockMain = {
    default(orca: OrcaWorkerApi) {
      cleanup = activateWithDeps(orca, {
        platform: 'darwin',
        disableBackgroundPolling: true,
        diskCachePath: null,
        now: () => 1796100000000,
        runner: async (bin, args) => {
          if (bin === '/bin/sh') return { stdout: MOCK_MAC_OUT, stderr: '' }
          if (bin === 'ssh') {
            if (args.includes('root@172.27.128.224')) {
              return {
                stdout: MOCK_LINUX_OUT.replace('gpu3-test', 'm7-model-gpu16').replaceAll(
                  'NVIDIA A100-SXM4-80GB',
                  'NVIDIA GeForce RTX 3090'
                ),
                stderr: ''
              }
            }
            if (args.includes('guohongjie@172.28.4.52')) {
              return {
                stdout: MOCK_LINUX_OUT.replace('gpu3-test', 'ucloud-wlcb-gpu-052').replaceAll(
                  'NVIDIA A100-SXM4-80GB',
                  'NVIDIA H100'
                ),
                stderr: ''
              }
            }
            if (args.includes('root@172.28.4.16')) {
              return {
                stdout: MOCK_LINUX_OUT.replace('gpu3-test', 'ucloud-wlcb-gpu-016'),
                stderr: ''
              }
            }
            if (args.includes('guohongjie@172.28.4.81')) {
              return {
                stdout: MOCK_LINUX_OUT.replace('gpu3-test', 'ucloud-wlcb-gpu-081'),
                stderr: ''
              }
            }
            if (args.includes('guohongjie@172.28.4.11')) {
              return {
                stdout: MOCK_LINUX_OUT.replace('gpu3-test', 'ucloud-wlcb-gpu-011'),
                stderr: ''
              }
            }
            if (args.includes('guohongjie@172.28.4.70')) {
              return {
                stdout: MOCK_LINUX_OUT.replace('gpu3-test', 'ucloud-wlcb-gpu-070'),
                stderr: ''
              }
            }
            if (args.includes('guohongjie@172.28.4.33')) {
              const gpu33GpuBlock = [
                'Unable to determine the device handle for GPU5: 0000:AB:00.0: Unknown Error',
                '0, GPU-33-0, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 27, 97.7, 700.0',
                '1, GPU-33-1, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 27, 76.1, 700.0',
                '2, GPU-33-2, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 27, 76.4, 700.0',
                '3, GPU-33-3, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 42, 75.8, 700.0',
                '4, GPU-33-4, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 31, 77.8, 700.0',
                '6, GPU-33-6, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 27, 77.3, 700.0',
                '7, GPU-33-7, NVIDIA H100 80GB HBM3, 0, 0, 0, 81559, 25, 78.8, 700.0'
              ].join('\n')
              return {
                stdout: MOCK_LINUX_OUT.replace('gpu3-test', 'ucloud-wlcb-gpu-033')
                  .replace(
                    '0, GPU-1, NVIDIA A100-SXM4-80GB, 85, 50, 40960, 81920, 62, 280.0, 400.0\n1, GPU-2, NVIDIA A100-SXM4-80GB, 0, 0, 0, 81920, 31, 60.0, 400.0',
                    gpu33GpuBlock
                  )
                  .replace(
                    'GPU-1, 5001, /usr/bin/python3, 40960',
                    'Unable to determine the device handle for GPU5: 0000:AB:00.0: Unknown Error'
                  ),
                stderr: ''
              }
            }
            return { stdout: MOCK_LINUX_OUT.replace('gpu3-test', 'ucloud-wlcb-gpu-003'), stderr: '' }
          }
          return { stdout: '', stderr: '' }
        }
      })
    },
    deactivate() {
      cleanup?.()
    }
  }

  const worker = await mountWorker(mockMain, { host })
  const snap = (await worker.request('resources.snapshot', { force: true })) as BoardSnapshot
  assert.equal(snap.hosts.length, 9)
  assert.equal(snap.hosts[0].isLocal, true)
  assert.equal(snap.hosts[1].label, 'gpu3')
  assert.equal(snap.hosts[1].connectedVia, 'gpu3_ali')
  assert.equal(snap.hosts[2].label, 'gpu224')
  assert.equal(snap.hosts[2].connectedVia, 'gpu3_ali → 172.27.128.224')
  assert.equal(snap.hosts[3].label, 'gpu52')
  assert.equal(snap.hosts[4].label, 'gpu16')
  assert.equal(snap.hosts[5].label, 'gpu81')
  assert.equal(snap.hosts[6].label, 'gpu11')
  assert.equal(snap.hosts[6].hostname, 'ucloud-wlcb-gpu-011')
  assert.equal(snap.hosts[6].connectedVia, 'gpu3_ali → 172.28.4.11')
  assert.equal(snap.hosts[7].label, 'gpu70')
  assert.equal(snap.hosts[7].hostname, 'ucloud-wlcb-gpu-070')
  assert.equal(snap.hosts[7].connectedVia, 'gpu3_ali → 172.28.4.70')
  assert.equal(snap.hosts[8].label, 'gpu33')
  assert.equal(snap.hosts[8].hostname, 'ucloud-wlcb-gpu-033')
  assert.equal(snap.hosts[8].connectedVia, 'gpu3_ali → 172.28.4.33')
  assert.equal(snap.hosts[8].online, true)
  assert.deepEqual(snap.hosts[8].nvidiaGpus?.map((g) => g.index), [0, 1, 2, 3, 4, 6, 7])
  assert.equal(snap.hosts[8].nvidiaGpus?.every((g) => g.poolSchedulable === false && g.poolPolicyLabel === '仅监控'), true)

  // MOCK_LINUX_OUT has 2 cards per host for 7 hosts (14) + 7 H100 cards on gpu33 = 21 monitored total
  // Schedulable cards: gpu3:0 (high_load), gpu3:1 (idle), gpu224:0 (high_load); gpu224:1 is Qwen4 excluded!
  // All 6 monitor-only hosts (gpu52/16/81/11/70/33) have 0 schedulable cards.
  assert.equal(snap.poolSummary?.monitoredTotal, 21)
  assert.equal(snap.poolSummary?.schedulableTotal, 3)
  assert.equal(snap.poolSummary?.schedulableIdle, 1)
  assert.equal(snap.poolSummary?.monitorOnlyTotal, 18)
  assert.equal(snap.hosts[2].nvidiaGpus?.[1].poolSchedulable, false)
  assert.equal(snap.hosts[2].nvidiaGpus?.[1].poolPolicyLabel, '常驻 Qwen4')
  assert.equal(snap.hosts[6].nvidiaGpus?.[1].poolSchedulable, false)
  assert.equal(snap.hosts[7].nvidiaGpus?.[1].poolSchedulable, false)

  const sbCalls = worker.host.callsOf('statusBar.update')
  assert.equal(sbCalls.length, 1)
  const sbCall = sbCalls[0] as unknown as {
    params?: { text?: string; tooltip?: string }
    input?: { text?: string; tooltip?: string }
    args?: { text?: string; tooltip?: string }
    text?: string
    tooltip?: string
  }
  const sbPayload = sbCall.params ?? sbCall.input ?? sbCall.args ?? sbCall
  assert.ok(String(sbPayload.text || '').includes('可支配空闲 1/3'), `unexpected text: ${String(sbPayload.text || '')}`)
  assert.ok(String(sbPayload.text || '').includes('监控9机21卡'))
  assert.ok(String(sbPayload.tooltip || '').length <= 256)
  assert.ok(String(sbPayload.tooltip || '').includes('gpu3:'))
  assert.ok(String(sbPayload.tooltip || '').includes('gpu224:'))
  assert.ok(String(sbPayload.tooltip || '').includes('gpu11(2卡)'))
  assert.ok(String(sbPayload.tooltip || '').includes('gpu70(2卡)'))
  assert.ok(String(sbPayload.tooltip || '').includes('gpu33(7卡)'))
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker implements Stale-While-Revalidate on resources.snapshot(force=false) for instant 0ms panel open', async () => {
  let cleanup: (() => void) | null = null
  let currentNow = 1796100000000
  const gate: { release: (() => void) | null } = { release: null }
  let pollCount = 0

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
        diskCachePath: null,
        now: () => currentNow,
        runner: async (bin) => {
          if (bin === '/bin/sh') {
            pollCount++
            if (pollCount === 2) {
              await new Promise<void>((resolve) => {
                gate.release = resolve
              })
            }
            return { stdout: MOCK_MAC_OUT, stderr: '' }
          }
          return { stdout: MOCK_LINUX_OUT, stderr: '' }
        }
      })
    },
    deactivate() {
      cleanup?.()
    }
  }

  const worker = await mountWorker(mockMain, { host })

  // 1. Prime cache at t0
  const first = (await worker.request('resources.snapshot', { force: true })) as BoardSnapshot
  assert.equal(first.collectedAt, 1796100000000)

  // 2. Advance past CACHE_TTL_MS and request with force=false -> must return stale snapshot IMMEDIATELY
  currentNow += 20_000
  const swrSnap = (await worker.request('resources.snapshot', { force: false })) as BoardSnapshot
  assert.equal(swrSnap.collectedAt, 1796100000000)

  // Wait a microtask so background revalidation reaches the deferred promise
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(gate.release !== null, 'expected background revalidation to be in flight')

  // 3. Release background revalidation -> broadcasts updated snapshot
  gate.release?.()
  await new Promise((r) => setTimeout(r, 20))
  const updatedEvents = worker.posts.filter((p) => p.event === 'resources.updated')
  const latestPayload = updatedEvents[updatedEvents.length - 1]?.payload as BoardSnapshot | undefined
  assert.equal(latestPayload?.collectedAt, 1796100020000)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker persists snapshot atomically to disk cache, warms lastSnapshot on boot, and returns immediately on force=false SWR', async () => {
  assert.equal(BOOT_POLL_DELAY_MS, 150)
  assert.ok(getDefaultSnapshotCachePath().endsWith(join('.cache', 'orca-host-resource-board', 'snapshot-v1.json')))

  const tempDir = mkdtempSync(join(tmpdir(), 'hrb-disk-swr-'))
  const cachePath = join(tempDir, 'snapshot-v1.json')
  let cleanup1: (() => void) | null = null
  let cleanup2: (() => void) | null = null
  let cleanup3: (() => void) | null = null

  try {
    const settingsObj = {
      remoteHosts: 'gpu3_ali|gpu3',
      refreshIntervalSec: 15,
      sshTimeoutSec: 5,
      localHostLabel: '',
      showStatusBar: true
    }

    // 1. First worker collects snapshot and atomically writes snapshot-v1.json
    const host1 = mockHost({ capabilities: ['settings:own'], settings: settingsObj })
    const worker1 = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          cleanup1 = activateWithDeps(orca, {
            platform: 'darwin',
            disableBackgroundPolling: true,
            diskCachePath: cachePath,
            now: () => 1796100000000,
            runner: async (bin) =>
              bin === '/bin/sh'
                ? { stdout: MOCK_MAC_OUT, stderr: '' }
                : { stdout: MOCK_LINUX_OUT, stderr: '' }
          })
        },
        deactivate() {
          cleanup1?.()
        }
      },
      { host: host1 }
    )

    const snap1 = (await worker1.request('resources.snapshot', { force: true })) as BoardSnapshot
    assert.equal(snap1.collectedAt, 1796100000000)
    await worker1.deactivate()

    // Confirm atomic write left no .tmp.<pid> files and persisted valid JSON
    const filesInCacheDir = readdirSync(tempDir)
    assert.deepEqual(filesInCacheDir, ['snapshot-v1.json'])
    const persisted = readDiskSnapshotCache(cachePath)
    assert.ok(persisted !== null)
    assert.equal(persisted?.snapshot.collectedAt, 1796100000000)

    // 2. Second worker boots fresh -> synchronously warms lastSnapshot -> returns <10ms on force=false while live refresh is gated
    const gate: { release: (() => void) | null } = { release: null }
    let liveProbeCalled = 0
    const host2 = mockHost({ capabilities: ['settings:own'], settings: settingsObj })
    const worker2 = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          cleanup2 = activateWithDeps(orca, {
            platform: 'darwin',
            disableBackgroundPolling: true,
            diskCachePath: cachePath,
            now: () => 1796100030000, // 30s later -> stale
            runner: async (bin) => {
              if (bin === '/bin/sh') {
                liveProbeCalled++
                await new Promise<void>((resolve) => {
                  gate.release = resolve
                })
                return { stdout: MOCK_MAC_OUT, stderr: '' }
              }
              return { stdout: MOCK_LINUX_OUT, stderr: '' }
            }
          })
        },
        deactivate() {
          cleanup2?.()
        }
      },
      { host: host2 }
    )

    const t0 = Date.now()
    const instantSnap = (await worker2.request('resources.snapshot', { force: false })) as BoardSnapshot
    const elapsedMs = Date.now() - t0
    assert.equal(instantSnap.collectedAt, 1796100000000)
    assert.equal(instantSnap.hosts.length, 2)
    assert.ok(elapsedMs < 250, `expected instant disk-warmed SWR return, took ${elapsedMs}ms`)

    // Background async refresh should be triggered because disk snapshot is stale
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(liveProbeCalled, 1)
    assert.ok(gate.release !== null)

    // Release live refresh -> pushes resources.updated and updates disk snapshot
    gate.release?.()
    await new Promise((r) => setTimeout(r, 25))
    const pushed = worker2.posts.filter((p) => p.event === 'resources.updated')
    const latest = pushed[pushed.length - 1]?.payload as BoardSnapshot | undefined
    assert.equal(latest?.collectedAt, 1796100030000)
    assert.equal(readDiskSnapshotCache(cachePath)?.snapshot.collectedAt, 1796100030000)
    await worker2.deactivate()

    // 3. Raw snapshot-v1.json without settingsKey still warms and returns immediately while refreshing in background
    const rawCachePath = join(tempDir, 'raw-snapshot-v1.json')
    writeFileSync(rawCachePath, JSON.stringify(snap1), 'utf8')
    let rawRefreshCount = 0
    const host3 = mockHost({ capabilities: ['settings:own'], settings: settingsObj })
    const worker3 = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          cleanup3 = activateWithDeps(orca, {
            platform: 'darwin',
            disableBackgroundPolling: true,
            diskCachePath: rawCachePath,
            now: () => 1796100001000,
            runner: async (bin) => {
              if (bin === '/bin/sh') rawRefreshCount++
              return bin === '/bin/sh'
                ? { stdout: MOCK_MAC_OUT, stderr: '' }
                : { stdout: MOCK_LINUX_OUT, stderr: '' }
            }
          })
        },
        deactivate() {
          cleanup3?.()
        }
      },
      { host: host3 }
    )
    const rawInstant = (await worker3.request('resources.snapshot', { force: false })) as BoardSnapshot
    assert.equal(rawInstant.collectedAt, 1796100000000)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(rawRefreshCount, 1)
    await worker3.deactivate()
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})
