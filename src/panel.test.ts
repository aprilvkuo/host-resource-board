import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('orca-plugin.json stays on minimal settings:own capability with exact 5 settings and 8 remote hosts for v0.8.0', async () => {
  const raw = await readFile(resolve(ROOT_DIR, 'orca-plugin.json'), 'utf8')
  const manifest = JSON.parse(raw) as {
    version: string
    capabilities: Array<{ kind: string }>
    contributes: { settings: Array<{ key: string; default?: unknown }> }
  }

  assert.equal(manifest.version, '0.8.0')
  assert.deepEqual(manifest.capabilities, [{ kind: 'settings:own' }])
  assert.deepEqual(
    manifest.contributes.settings.map((s) => s.key),
    ['remoteHosts', 'refreshIntervalSec', 'sshTimeoutSec', 'localHostLabel', 'showStatusBar']
  )
  const remoteHostsDefault = String(manifest.contributes.settings[0]?.default || '')
  for (const token of [
    'gpu3=gpu3_ali|gpu3',
    'gpu224=gpu3_ali|gpu3>root@172.27.128.224',
    'gpu52=gpu3_ali|gpu3>guohongjie@172.28.4.52',
    'gpu16=gpu3_ali|gpu3>root@172.28.4.16',
    'gpu81=gpu3_ali|gpu3>guohongjie@172.28.4.81',
    'gpu11=gpu3_ali|gpu3>guohongjie@172.28.4.11',
    'gpu70=gpu3_ali|gpu3>guohongjie@172.28.4.70',
    'gpu33=gpu3_ali|gpu3>guohongjie@172.28.4.33'
  ]) {
    assert.ok(remoteHostsDefault.includes(token), `remoteHosts default must include ${token}`)
  }
})

test('panel assets are pure offline CSP compliant (zero external URLs and zero inline style attrs)', async () => {
  const [html, css, js] = await Promise.all([
    readFile(resolve(ROOT_DIR, 'panel/index.html'), 'utf8'),
    readFile(resolve(ROOT_DIR, 'panel/styles.css'), 'utf8'),
    readFile(resolve(ROOT_DIR, 'panel/app.js'), 'utf8')
  ])

  for (const [name, content] of [
    ['panel/index.html', html],
    ['panel/styles.css', css],
    ['panel/app.js', js]
  ] as const) {
    assert.ok(!/https?:\/\//i.test(content), `${name} must not reference external URLs`)
  }

  assert.ok(!/\sstyle\s*=/i.test(html), 'panel/index.html must not contain inline style attributes')
  assert.ok(!/\sstyle\s*=/i.test(js), 'panel/app.js must not generate inline style attributes')

  // Quantified width utility classes w-0 .. w-100 present for CSP-safe Tremor bars
  assert.ok(css.includes('.w-0 { width: 0%; }'))
  assert.ok(css.includes('.w-100 { width: 100%; }'))
})

test('panel implements Plan A Linear declutter architecture and Matte Obsidian dark tokens', async () => {
  const [css, js] = await Promise.all([
    readFile(resolve(ROOT_DIR, 'panel/styles.css'), 'utf8'),
    readFile(resolve(ROOT_DIR, 'panel/app.js'), 'utf8')
  ])

  // Matte Obsidian tokens strictly scoped inside html.dark
  const darkBlockStart = css.indexOf('html.dark {')
  assert.ok(darkBlockStart > 0, 'html.dark block must exist')
  const darkBlockEnd = css.indexOf('}', darkBlockStart)
  const darkBlock = css.slice(darkBlockStart, darkBlockEnd)
  assert.ok(darkBlock.includes('--hrb-canvas: #0b0c0e'))
  assert.ok(darkBlock.includes('--hrb-surface-1: #121417'))
  assert.ok(darkBlock.includes('--hrb-surface-2: #181a1f'))
  assert.ok(darkBlock.includes('--hrb-inset: #0e1013'))

  // Plan A components & Keyed DOM Morphing preserved
  for (const token of [
    'status-banner',
    'host-list',
    'gpu-matrix',
    'tremor-track',
    'gpu-table',
    'legend-bar',
    'A2 4s 缓存',
    'morphHtml',
    'data-morph-key',
    'syncLoadingUi',
    'SNAPSHOT_STORAGE_KEY',
    'readCachedSnapshot',
    'writeCachedSnapshot',
    'localStorage',
    'v0.8.0',
    'policy-pill',
    'is-monitor-only',
    'is-excluded',
    'gpu-policy-tag',
    '全部节点',
    '仅可支配',
    'summarizeClusterPool',
    'hrb.snapshot.v2'
  ]) {
    assert.ok(js.includes(token), `panel/app.js should include ${token}`)
  }
})

test('panel runtime renders 8-host 52-GPU pool policy DOM cleanly with zero inline style= and zero monitor-only leakage', async () => {
  const js = await readFile(resolve(ROOT_DIR, 'panel/app.js'), 'utf8')
  const { runInNewContext } = await import('node:vm')

  const makeGpu = (
    index: number,
    state: string,
    poolSchedulable: boolean,
    poolPolicyLabel: string,
    poolPolicyReason: string
  ) => ({
    index,
    name: 'NVIDIA A100-SXM4-80GB',
    utilPct: state === 'idle' ? 0 : 88,
    memUtilPct: state === 'idle' ? 0 : 50,
    usedMiB: state === 'idle' ? 0 : 40960,
    totalMiB: 81920,
    memPct: state === 'idle' ? 0 : 50,
    tempC: state === 'idle' ? 32 : 64,
    powerW: state === 'idle' ? 60 : 280,
    powerLimitW: 400,
    powerPct: state === 'idle' ? 15 : 70,
    state,
    stateLabel: state === 'idle' ? '完全空闲' : '高负载计算',
    statusReason: state === 'idle' ? '无任务运行 · 显存余 100%' : '算力 88%',
    poolSchedulable,
    poolPolicyLabel,
    poolPolicyReason,
    processes: [],
    processSummary: state === 'idle' ? '空闲' : 'train.py'
  })

  // gpu3: 0,1,4,5,6,7 schedulable (0,4 idle = 2 idle); 2,3 excluded (both idle -> must NOT leak!)
  const gpu3Gpus = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => {
    const excluded = i === 2 || i === 3
    const st = i === 0 || i === 4 || excluded ? 'idle' : 'high_load'
    return makeGpu(i, st, !excluded, excluded ? '禁排' : '可支配', excluded ? 'gpu3:2,3 禁排 · 仅监控不调度' : 'GPU 池白名单 · 允许发起新任务')
  })
  // gpu224: 0,2,3,4,5 schedulable (all high_load = 0 idle); 1 Qwen4 excluded (idle -> must NOT leak!)
  const gpu224Gpus = [0, 1, 2, 3, 4, 5].map((i) => {
    const excluded = i === 1
    return makeGpu(i, excluded ? 'idle' : 'high_load', !excluded, excluded ? '常驻 Qwen4' : '可支配', excluded ? 'gpu224:1 常驻 Qwen4 推理 · 禁排仅监控' : 'GPU 池白名单 · 允许发起新任务')
  })
  // gpu11 & gpu70: all 8 idle, monitor-only -> must NOT leak into schedulable idle!
  const makeMonOnly = (n: number) =>
    Array.from({ length: n }, (_, i) => makeGpu(i, 'idle', false, '仅监控', '整机仅监控不调度 · 禁止发起新任务'))

  const mockSnapshot = {
    collectedAt: 1796100000000,
    refreshIntervalSec: 15,
    alerts: [],
    hosts: [
      {
        id: 'local',
        label: 'Mac mini (M4)',
        isLocal: true,
        platform: 'macos',
        online: true,
        hostname: 'mac-mini.local',
        collectedAt: 1796100000000,
        durationMs: 90,
        cpu: { usagePct: 12, idlePct: 88, cores: 10, model: 'Apple M4', loadAvg: [1.2, 1.1, 1.0] },
        memory: { totalBytes: 17179869184, usedBytes: 8589934592, usedPct: 50, freeBytes: 8589934592, swapTotalBytes: 0, swapUsedBytes: 0, swapUsedPct: 0 },
        disks: [],
        topCpuProcesses: [],
        topMemProcesses: [],
        alerts: []
      },
      { id: 'remote:gpu70', label: 'gpu70', isLocal: false, platform: 'linux', online: true, hostname: 'ucloud-wlcb-gpu-070', connectedVia: 'gpu3_ali → 172.28.4.70 · cache', collectedAt: 1796100000000, durationMs: 220, nvidiaGpus: makeMonOnly(8), disks: [], topCpuProcesses: [], topMemProcesses: [], alerts: [] },
      { id: 'remote:gpu11', label: 'gpu11', isLocal: false, platform: 'linux', online: true, hostname: 'ucloud-wlcb-gpu-011', connectedVia: 'gpu3_ali → 172.28.4.11 · cache', collectedAt: 1796100000000, durationMs: 220, nvidiaGpus: makeMonOnly(8), disks: [], topCpuProcesses: [], topMemProcesses: [], alerts: [] },
      { id: 'remote:gpu3', label: 'gpu3', isLocal: false, platform: 'linux', online: true, hostname: 'ucloud-wlcb-gpu-003', connectedVia: 'gpu3_ali · cache', collectedAt: 1796100000000, durationMs: 210, nvidiaGpus: gpu3Gpus, disks: [], topCpuProcesses: [], topMemProcesses: [], alerts: [] },
      { id: 'remote:gpu224', label: 'gpu224', isLocal: false, platform: 'linux', online: true, hostname: 'm7-model-gpu16', connectedVia: 'gpu3_ali → 172.27.128.224 · cache', collectedAt: 1796100000000, durationMs: 230, nvidiaGpus: gpu224Gpus, disks: [], topCpuProcesses: [], topMemProcesses: [], alerts: [] },
      { id: 'remote:gpu52', label: 'gpu52', isLocal: false, platform: 'linux', online: true, hostname: 'ucloud-wlcb-gpu-052', connectedVia: 'gpu3_ali → 172.28.4.52 · cache', collectedAt: 1796100000000, durationMs: 215, nvidiaGpus: makeMonOnly(6), disks: [], topCpuProcesses: [], topMemProcesses: [], alerts: [] },
      { id: 'remote:gpu16', label: 'gpu16', isLocal: false, platform: 'linux', online: true, hostname: 'ucloud-wlcb-gpu-016', connectedVia: 'gpu3_ali → 172.28.4.16 · cache', collectedAt: 1796100000000, durationMs: 225, nvidiaGpus: makeMonOnly(8), disks: [], topCpuProcesses: [], topMemProcesses: [], alerts: [] },
      { id: 'remote:gpu81', label: 'gpu81', isLocal: false, platform: 'linux', online: true, hostname: 'ucloud-wlcb-gpu-081', connectedVia: 'gpu3_ali → 172.28.4.81 · cache', collectedAt: 1796100000000, durationMs: 225, nvidiaGpus: makeMonOnly(8), disks: [], topCpuProcesses: [], topMemProcesses: [], alerts: [] }
    ]
  }

  let capturedHtml = ''
  const clickListeners: Array<(ev: unknown) => void> = []
  const fakeRoot = {
    firstChild: null,
    addEventListener(evt: string, fn: (ev: unknown) => void) {
      if (evt === 'click') clickListeners.push(fn)
    },
    insertBefore() {},
    removeChild() {}
  }
  const fakeDocument = {
    visibilityState: 'visible',
    getElementById(id: string) {
      return id === 'app' ? fakeRoot : null
    },
    querySelector() {
      return null
    },
    createElement(tag: string) {
      if (tag === 'template') {
        return {
          set innerHTML(v: string) {
            capturedHtml = v
          },
          content: { childNodes: [] }
        }
      }
      return {}
    },
    addEventListener() {}
  }
  const fakeWindow: Record<string, unknown> = {
    localStorage: { getItem: () => null, setItem: () => {} },
    orca: {
      on() {},
      plugin: {
        on() {},
        async request() {
          return mockSnapshot
        }
      }
    }
  }
  const ctx = {
    window: fakeWindow,
    document: fakeDocument,
    setTimeout: () => 1,
    clearTimeout: () => {},
    console
  }
  runInNewContext(js, ctx)
  await new Promise((r) => setTimeout(r, 15))

  assert.ok(capturedHtml.length > 0, 'panel must render HTML')
  assert.ok(!/\sstyle\s*=/i.test(capturedHtml), 'rendered HTML must have zero inline style= attributes')
  // Strictly 2 schedulable idle out of 11 (NOT 38 from monitor-only + excluded cards!)
  assert.ok(capturedHtml.includes('可支配空闲 2/11'), `expected 可支配空闲 2/11 in banner, got: ${capturedHtml.slice(0, 600)}`)
  assert.ok(capturedHtml.includes('监控 8 机 52 卡 · 其余 41 卡仅监控'))
  assert.ok(capturedHtml.includes('可支配 6/8'))
  assert.ok(capturedHtml.includes('可支配 5/6'))
  assert.ok(capturedHtml.includes('仅监控'))
  // Schedulable hosts gpu3 & gpu224 sorted BEFORE monitor-only gpu70/gpu11 even though gpu70 came first in input
  assert.ok(capturedHtml.indexOf('data-host-id="remote:gpu3"') < capturedHtml.indexOf('data-host-id="remote:gpu70"'))
  assert.ok(capturedHtml.indexOf('data-host-id="remote:gpu224"') < capturedHtml.indexOf('data-host-id="remote:gpu11"'))

  // Expand gpu3 & gpu224 and verify per-GPU policy badges (可支配 / 禁排 / 常驻 Qwen4)
  for (const hostId of ['remote:gpu3', 'remote:gpu224']) {
    const fakeTarget = {
      closest: () => ({
        getAttribute: (k: string) => (k === 'data-toggle-host' ? hostId : null)
      })
    }
    for (const fn of clickListeners) fn({ target: fakeTarget })
  }
  assert.ok(!/\sstyle\s*=/i.test(capturedHtml), 'expanded HTML must have zero inline style= attributes')
  assert.ok(capturedHtml.includes('禁排'))
  assert.ok(capturedHtml.includes('常驻 Qwen4'))
  assert.ok(capturedHtml.includes('可支配'))

  // Switch filter to 'pool' (仅可支配) -> only gpu3 & gpu224 remain visible
  const filterClick = {
    closest: () => ({
      getAttribute: (k: string) => (k === 'data-filter-mode' ? 'pool' : null)
    })
  }
  for (const fn of clickListeners) fn({ target: filterClick })
  assert.ok(capturedHtml.includes('data-host-id="remote:gpu3"'))
  assert.ok(capturedHtml.includes('data-host-id="remote:gpu224"'))
  assert.ok(!capturedHtml.includes('data-host-id="remote:gpu70"'))
  assert.ok(!capturedHtml.includes('data-host-id="remote:gpu11"'))
  assert.ok(!capturedHtml.includes('data-host-id="local"'))
})

test('panel runtime renders penetrated Docker launcher users, host user summary, gpu-pool exclusive leases & gate locks with zero inline style=', async () => {
  const js = await readFile(resolve(ROOT_DIR, 'panel/app.js'), 'utf8')
  const { runInNewContext } = await import('node:vm')

  const gpu11Cards = Array.from({ length: 8 }, (_, idx) => ({
    index: idx,
    name: 'NVIDIA A100-SXM4-80GB',
    utilPct: 85,
    memUtilPct: 45,
    usedMiB: 72356,
    totalMiB: 81920,
    memPct: 88.3,
    tempC: 62,
    powerW: 260,
    powerLimitW: 400,
    powerPct: 65,
    state: 'saturated',
    stateLabel: '资源饱和',
    statusReason: '显存 88%',
    poolSchedulable: false,
    poolPolicyLabel: '仅监控',
    poolPolicyReason: '整机仅监控不调度 · 禁止发起新任务',
    launcherUsers: ['zhangzhendong'],
    processes: [
      {
        pid: 19482 + idx,
        user: 'root',
        name: 'VLLM::EngineCore',
        command: 'VLLM::EngineCore',
        usedMiB: 72356,
        launcherUser: 'zhangzhendong',
        launcherSource: 'docker_client',
        containerName: `p05-vllm-Q0_fp8-p3410${idx}`
      }
    ],
    processSummary: `VLLM::EngineCore (zhangzhendong · p05-vllm-Q0_fp8-p3410${idx}, 70.7G)`
  }))

  const gpu3Cards = [
    {
      index: 0,
      name: 'NVIDIA A100-SXM4-80GB',
      utilPct: 0,
      memUtilPct: 0,
      usedMiB: 767,
      totalMiB: 81920,
      memPct: 0.9,
      tempC: 34,
      powerW: 55,
      powerLimitW: 400,
      powerPct: 13.8,
      state: 'leased',
      stateLabel: '独占租约',
      statusReason: 'gpu-pool 独占（暂无显存）· guohongjie · rsi-ntl-w20-bicluster',
      poolSchedulable: true,
      poolPolicyLabel: '可支配',
      poolPolicyReason: 'GPU 池白名单 · 允许发起新任务',
      launcherUsers: ['guohongjie'],
      poolLeases: [
        {
          leaseId: 'lease_7db8a7f83c9c3f6e',
          owner: 'guohongjie',
          taskName: 'rsi-ntl-w20-bicluster-68g-excl-item697-72ccba0-gpu3-20261225',
          shortTaskName: 'rsi-ntl-w20-bicluster',
          exclusive: true,
          vramProfile: 'heavy',
          reservedVramMiB: 65536,
          expiresAt: '2026-12-25 08:40:24.054140'
        }
      ],
      gateLock: { allowUid: 1003, allowUser: 'guohongjie', authSlice: 'gpu-pool-auth.slice' },
      processes: [],
      processSummary: '独占租约（暂无显存）· guohongjie · rsi-ntl-w20-bicluster'
    },
    {
      index: 1,
      name: 'NVIDIA A100-SXM4-80GB',
      utilPct: 0,
      memUtilPct: 0,
      usedMiB: 767,
      totalMiB: 81920,
      memPct: 0.9,
      tempC: 35,
      powerW: 56,
      powerLimitW: 400,
      powerPct: 14,
      state: 'leased',
      stateLabel: '独占租约',
      statusReason: 'gpu-pool 独占（暂无显存）· guohongjie · rsi-ntl-w19-gemma3-27b',
      poolSchedulable: true,
      poolPolicyLabel: '可支配',
      poolPolicyReason: 'GPU 池白名单 · 允许发起新任务',
      launcherUsers: ['guohongjie'],
      poolLeases: [
        {
          leaseId: 'lease_84359c91d9208b83',
          owner: 'guohongjie',
          taskName: 'rsi-ntl-w19-gemma3-27b-68g-excl-item686-72ccba0-gpu3-20261225',
          shortTaskName: 'rsi-ntl-w19-gemma3-27b',
          exclusive: true,
          vramProfile: 'heavy',
          reservedVramMiB: 65536,
          expiresAt: '2026-12-25 08:29:39.116191'
        }
      ],
      gateLock: { allowUid: 1003, allowUser: 'guohongjie', authSlice: 'gpu-pool-auth.slice' },
      processes: [],
      processSummary: '独占租约（暂无显存）· guohongjie · rsi-ntl-w19-gemma3-27b'
    }
  ]

  const mockSnapshot = {
    collectedAt: 1798180000000,
    refreshIntervalSec: 15,
    alerts: [],
    hosts: [
      {
        id: 'remote:gpu3',
        label: 'gpu3',
        isLocal: false,
        platform: 'linux',
        online: true,
        hostname: 'ucloud-wlcb-gpu-003',
        connectedVia: 'gpu3_ali · cache',
        collectedAt: 1798180000000,
        durationMs: 180,
        gpuPool: { canonicalHost: 'gpu3' },
        nvidiaGpus: gpu3Cards,
        disks: [],
        topCpuProcesses: [],
        topMemProcesses: [],
        alerts: []
      },
      {
        id: 'remote:gpu11',
        label: 'gpu11',
        isLocal: false,
        platform: 'linux',
        online: true,
        hostname: 'ucloud-wlcb-gpu-011',
        connectedVia: 'gpu3_ali → 172.28.4.11 · cache',
        collectedAt: 1798180000000,
        durationMs: 220,
        nvidiaGpus: gpu11Cards,
        disks: [],
        topCpuProcesses: [],
        topMemProcesses: [],
        alerts: []
      }
    ]
  }

  let capturedHtml = ''
  const clickListeners: Array<(ev: unknown) => void> = []
  const fakeRoot = {
    firstChild: null,
    addEventListener(evt: string, fn: (ev: unknown) => void) {
      if (evt === 'click') clickListeners.push(fn)
    },
    insertBefore() {},
    removeChild() {}
  }
  const fakeDocument = {
    visibilityState: 'visible',
    getElementById(id: string) {
      return id === 'app' ? fakeRoot : null
    },
    querySelector() {
      return null
    },
    createElement(tag: string) {
      if (tag === 'template') {
        return {
          set innerHTML(v: string) {
            capturedHtml = v
          },
          content: { childNodes: [] }
        }
      }
      return {}
    },
    addEventListener() {}
  }
  const fakeWindow: Record<string, unknown> = {
    localStorage: { getItem: () => null, setItem: () => {} },
    orca: {
      on() {},
      plugin: {
        on() {},
        async request() {
          return mockSnapshot
        }
      }
    }
  }
  runInNewContext(js, { window: fakeWindow, document: fakeDocument, setTimeout: () => 1, clearTimeout: () => {}, console })
  await new Promise((r) => setTimeout(r, 15))

  // Collapsed state checks
  assert.ok(!/\sstyle\s*=/i.test(capturedHtml), 'collapsed HTML must have zero inline style=')
  assert.ok(capturedHtml.includes('可支配 2 卡占用'), 'leased cards must NOT count as idle')
  assert.ok(capturedHtml.includes('2 独占'), 'banner must display 2 独占')
  assert.ok(capturedHtml.includes('seg-leased'), 'leased GPU segments must use seg-leased class')
  assert.ok(capturedHtml.includes('sq-leased'), 'legend must include sq-leased swatch')
  assert.ok(capturedHtml.includes('真实启动：zhangzhendong（docker_client） · 容器：p05-vllm-Q0_fp8-p34100 · 容器内进程：root'))
  assert.ok(capturedHtml.includes('独占租约（暂无显存） · guohongjie · rsi-ntl-w20-bicluster-68g-excl-item697-72ccba0-gpu3-20261225'))
  assert.ok(capturedHtml.includes('门禁锁：允许 guohongjie (uid 1003) · gpu-pool-auth.slice'))

  // Expand both gpu3 and gpu11
  for (const hostId of ['remote:gpu3', 'remote:gpu11']) {
    const fakeTarget = {
      closest: () => ({ getAttribute: (k: string) => (k === 'data-toggle-host' ? hostId : null) })
    }
    for (const fn of clickListeners) fn({ target: fakeTarget })
  }
  assert.ok(!/\sstyle\s*=/i.test(capturedHtml), 'expanded HTML must have zero inline style=')
  assert.ok(capturedHtml.includes('占用用户：'))
  assert.ok(capturedHtml.includes('zhangzhendong (8卡)'))
  assert.ok(capturedHtml.includes('guohongjie (2卡)'))
  assert.ok(capturedHtml.includes('gpu-lease-badge is-exclusive'))
  assert.ok(capturedHtml.includes('rsi-ntl-w20-bicluster'))
  assert.ok(capturedHtml.includes('rsi-ntl-w19-gemma3-27b'))
  assert.ok(capturedHtml.includes('gpu-gate-badge'))
})

test('v0.8.0 panel runtime renders 9-host 58-GPU cluster including gpu33 7xH100 with non-contiguous indices [0,1,2,3,4,6,7]', async () => {
  const js = await readFile(resolve(ROOT_DIR, 'panel/app.js'), 'utf8')
  const { runInNewContext } = await import('node:vm')

  const makeGpu = (
    index: number,
    name: string,
    state: string,
    poolSchedulable: boolean,
    poolPolicyLabel: string
  ) => ({
    index,
    name,
    utilPct: state === 'idle' ? 0 : 88,
    memUtilPct: state === 'idle' ? 0 : 50,
    usedMiB: state === 'idle' ? 0 : 40960,
    totalMiB: 81559,
    memPct: state === 'idle' ? 0 : 50.2,
    tempC: state === 'idle' ? 27 : 64,
    powerW: state === 'idle' ? 76 : 320,
    powerLimitW: 700,
    powerPct: state === 'idle' ? 10.9 : 45.7,
    state,
    stateLabel: state === 'idle' ? '完全空闲' : '高负载计算',
    statusReason: state === 'idle' ? '无任务运行 · 显存余 100%' : '算力 88%',
    poolSchedulable,
    poolPolicyLabel,
    poolPolicyReason: poolSchedulable ? 'GPU 池白名单 · 允许发起新任务' : '整机仅监控不调度 · 禁止发起新任务',
    processes: [],
    processSummary: state === 'idle' ? '空闲' : 'train.py'
  })

  const gpu3Gpus = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => {
    const excluded = i === 2 || i === 3
    const st = i === 0 || i === 4 || excluded ? 'idle' : 'high_load'
    return makeGpu(i, 'NVIDIA A100-SXM4-80GB', st, !excluded, excluded ? '禁排' : '可支配')
  })
  const gpu224Gpus = [0, 1, 2, 3, 4, 5].map((i) =>
    makeGpu(i, 'NVIDIA GeForce RTX 3090', i === 1 ? 'idle' : 'high_load', i !== 1, i === 1 ? '常驻 Qwen4' : '可支配')
  )
  const makeMon = (indices: number[], model = 'NVIDIA A100-SXM4-80GB') =>
    indices.map((i) => makeGpu(i, model, 'idle', false, '仅监控'))
  const gpu33Gpus = makeMon([0, 1, 2, 3, 4, 6, 7], 'NVIDIA H100 80GB HBM3')

  const mockSnapshot = {
    collectedAt: 1798200000000,
    refreshIntervalSec: 15,
    alerts: [],
    hosts: [
      { id: 'local', label: 'Mac mini (M4)', isLocal: true, platform: 'macos', online: true, hostname: 'mac-mini.local', collectedAt: 1798200000000, durationMs: 80, cpu: { usagePct: 10, idlePct: 90, cores: 10, model: 'Apple M4', loadAvg: [1.0, 1.0, 1.0] }, memory: { totalBytes: 17179869184, usedBytes: 8589934592, usedPct: 50, freeBytes: 8589934592, swapTotalBytes: 0, swapUsedBytes: 0, swapUsedPct: 0 }, disks: [], topCpuProcesses: [], topMemProcesses: [], alerts: [] },
      { id: 'remote:gpu3', label: 'gpu3', isLocal: false, platform: 'linux', online: true, hostname: 'ucloud-wlcb-gpu-003', connectedVia: 'gpu3_ali · cache', collectedAt: 1798200000000, durationMs: 200, nvidiaGpus: gpu3Gpus, disks: [], topCpuProcesses: [], topMemProcesses: [], alerts: [] },
      { id: 'remote:gpu224', label: 'gpu224', isLocal: false, platform: 'linux', online: true, hostname: 'm7-model-gpu16', connectedVia: 'gpu3_ali → 172.27.128.224 · cache', collectedAt: 1798200000000, durationMs: 210, nvidiaGpus: gpu224Gpus, disks: [], topCpuProcesses: [], topMemProcesses: [], alerts: [] },
      { id: 'remote:gpu52', label: 'gpu52', isLocal: false, platform: 'linux', online: true, hostname: 'ucloud-wlcb-gpu-052', connectedVia: 'gpu3_ali → 172.28.4.52 · cache', collectedAt: 1798200000000, durationMs: 210, nvidiaGpus: makeMon([0, 1, 2, 3, 4, 5], 'NVIDIA H100 80GB HBM3'), disks: [], topCpuProcesses: [], topMemProcesses: [], alerts: [] },
      { id: 'remote:gpu16', label: 'gpu16', isLocal: false, platform: 'linux', online: true, hostname: 'ucloud-wlcb-gpu-016', connectedVia: 'gpu3_ali → 172.28.4.16 · cache', collectedAt: 1798200000000, durationMs: 210, nvidiaGpus: makeMon([0, 1, 2, 3, 4, 5, 6]), disks: [], topCpuProcesses: [], topMemProcesses: [], alerts: [] },
      { id: 'remote:gpu81', label: 'gpu81', isLocal: false, platform: 'linux', online: true, hostname: 'ucloud-wlcb-gpu-081', connectedVia: 'gpu3_ali → 172.28.4.81 · cache', collectedAt: 1798200000000, durationMs: 210, nvidiaGpus: makeMon([0, 1, 2, 3, 4, 5, 6, 7]), disks: [], topCpuProcesses: [], topMemProcesses: [], alerts: [] },
      { id: 'remote:gpu11', label: 'gpu11', isLocal: false, platform: 'linux', online: true, hostname: 'ucloud-wlcb-gpu-011', connectedVia: 'gpu3_ali → 172.28.4.11 · cache', collectedAt: 1798200000000, durationMs: 210, nvidiaGpus: makeMon([0, 1, 2, 3, 4, 5, 6, 7]), disks: [], topCpuProcesses: [], topMemProcesses: [], alerts: [] },
      { id: 'remote:gpu70', label: 'gpu70', isLocal: false, platform: 'linux', online: true, hostname: 'ucloud-wlcb-gpu-070', connectedVia: 'gpu3_ali → 172.28.4.70 · cache', collectedAt: 1798200000000, durationMs: 210, nvidiaGpus: makeMon([0, 1, 2, 3, 4, 5, 6, 7]), disks: [], topCpuProcesses: [], topMemProcesses: [], alerts: [] },
      { id: 'remote:gpu33', label: 'gpu33', isLocal: false, platform: 'linux', online: true, hostname: 'ucloud-wlcb-gpu-033', connectedVia: 'gpu3_ali → 172.28.4.33 · cache', collectedAt: 1798200000000, durationMs: 210, nvidiaGpus: gpu33Gpus, disks: [], topCpuProcesses: [], topMemProcesses: [], alerts: [] }
    ]
  }

  let capturedHtml = ''
  const clickListeners: Array<(ev: unknown) => void> = []
  const fakeRoot = {
    firstChild: null,
    addEventListener(evt: string, fn: (ev: unknown) => void) {
      if (evt === 'click') clickListeners.push(fn)
    },
    insertBefore() {},
    removeChild() {}
  }
  const fakeDocument = {
    visibilityState: 'visible',
    getElementById(id: string) {
      return id === 'app' ? fakeRoot : null
    },
    querySelector() {
      return null
    },
    createElement(tag: string) {
      if (tag === 'template') {
        return {
          set innerHTML(v: string) {
            capturedHtml = v
          },
          content: { childNodes: [] }
        }
      }
      return {}
    },
    addEventListener() {}
  }
  const fakeWindow: Record<string, unknown> = {
    localStorage: { getItem: () => null, setItem: () => {} },
    orca: {
      on() {},
      plugin: {
        on() {},
        async request() {
          return mockSnapshot
        }
      }
    }
  }

  runInNewContext(js, { window: fakeWindow, document: fakeDocument, setTimeout: () => 1, clearTimeout: () => {}, console })
  await new Promise((r) => setTimeout(r, 15))

  assert.ok(!/\sstyle\s*=/i.test(capturedHtml), 'collapsed HTML must have zero inline style=')
  assert.ok(capturedHtml.includes('可支配空闲 2/11'), 'gpu33 idle cards must NOT leak into schedulable idle')
  assert.ok(capturedHtml.includes('监控 9 机 58 卡 · 其余 47 卡仅监控'))
  assert.ok(capturedHtml.includes('data-host-id="remote:gpu33"'))
  assert.ok(capturedHtml.includes('7×H100'))
  assert.ok(capturedHtml.includes('data-morph-key="seg:remote:gpu33:4"'))
  assert.ok(!capturedHtml.includes('data-morph-key="seg:remote:gpu33:5"'), 'dropped GPU 5 must not have a fake segment')
  assert.ok(capturedHtml.includes('data-morph-key="seg:remote:gpu33:6"'))
  assert.ok(capturedHtml.includes('data-morph-key="seg:remote:gpu33:7"'))

  // Expand gpu33 and verify non-contiguous table row indices [0,1,2,3,4,6,7]
  const fakeTarget = {
    closest: () => ({ getAttribute: (k: string) => (k === 'data-toggle-host' ? 'remote:gpu33' : null) })
  }
  for (const fn of clickListeners) fn({ target: fakeTarget })
  assert.ok(!/\sstyle\s*=/i.test(capturedHtml), 'expanded HTML must have zero inline style=')
  for (const idx of [0, 1, 2, 3, 4, 6, 7]) {
    assert.ok(capturedHtml.includes(`data-morph-key="gpur:remote:gpu33:${idx}"`), `missing row for GPU ${idx}`)
  }
  assert.ok(!capturedHtml.includes('data-morph-key="gpur:remote:gpu33:5"'), 'GPU 5 row must remain absent')
})
