import { access } from 'node:fs/promises'
import type { OrcaWorkerApi } from 'orca/worker'
import './protocol'
import { buildStatusBarSummary, clampNumber, GpuHistoryTracker } from './parsers'
import {
  buildExecEnv,
  collectBoardSnapshot,
  defaultExecRunner,
  type CommandExecFn
} from './probes'
import type { BoardSnapshot, PluginSettings } from './types'

export const PANEL_ID = 'board'
export const STATUS_BAR_ITEM_ID = 'summary'
export const OPEN_COMMAND_ID = 'host-resource-board.open'
export const REFRESH_COMMAND_ID = 'host-resource-board.refresh'

const PLUGIN_KEY_CANDIDATES = ['aprilvkuo.host-resource-board', 'local.host-resource-board']
const CACHE_TTL_MS = 4000

export const DEFAULT_SETTINGS: PluginSettings = {
  remoteHosts:
    'gpu3=gpu3_ali|gpu3, gpu52=gpu3_ali|gpu3>guohongjie@172.28.4.52, gpu16=gpu3_ali|gpu3>root@172.28.4.16, gpu224=gpu3_ali|gpu3>root@172.27.128.224, gpu81=gpu3_ali|gpu3>guohongjie@172.28.4.81',
  refreshIntervalSec: 15,
  sshTimeoutSec: 6,
  localHostLabel: '',
  showStatusBar: true
}

export interface WorkerDeps {
  runner?: CommandExecFn
  now?: () => number
  platform?: string
  disableBackgroundPolling?: boolean
}

let activeCleanup: (() => void) | null = null

export async function readPluginSettings(orca: OrcaWorkerApi): Promise<PluginSettings> {
  try {
    const [remoteHosts, refreshIntervalSec, sshTimeoutSec, localHostLabel, showStatusBar] =
      await Promise.all([
        orca.settings.get('remoteHosts'),
        orca.settings.get('refreshIntervalSec'),
        orca.settings.get('sshTimeoutSec'),
        orca.settings.get('localHostLabel'),
        orca.settings.get('showStatusBar')
      ])

    return {
      remoteHosts: typeof remoteHosts === 'string' ? remoteHosts : DEFAULT_SETTINGS.remoteHosts,
      refreshIntervalSec: clampNumber(
        refreshIntervalSec,
        DEFAULT_SETTINGS.refreshIntervalSec,
        5,
        300
      ),
      sshTimeoutSec: clampNumber(sshTimeoutSec, DEFAULT_SETTINGS.sshTimeoutSec, 2, 30),
      localHostLabel:
        typeof localHostLabel === 'string' ? localHostLabel : DEFAULT_SETTINGS.localHostLabel,
      showStatusBar:
        typeof showStatusBar === 'boolean' ? showStatusBar : DEFAULT_SETTINGS.showStatusBar
    }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

async function resolveOrcaBinary(): Promise<string> {
  const candidates = [
    process.env.ORCA_CLI_COMMAND,
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    '/opt/homebrew/bin/orca',
    '/usr/local/bin/orca'
  ].filter((c): c is string => Boolean(c && c.trim()))

  for (const bin of candidates) {
    try {
      await access(bin)
      return bin
    } catch {
      // try next candidate
    }
  }
  return 'orca'
}

function settingsKey(s: PluginSettings): string {
  return JSON.stringify([s.remoteHosts, s.refreshIntervalSec, s.sshTimeoutSec, s.localHostLabel, s.showStatusBar])
}

function toStrictJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function activateWithDeps(orca: OrcaWorkerApi, deps: WorkerDeps = {}): () => void {
  const runner = deps.runner ?? defaultExecRunner
  const now = deps.now ?? Date.now

  let disposed = false
  let lastSnapshot: BoardSnapshot | null = null
  let lastSettingsKey = ''
  let lastStatusBarSig = ''
  let inFlight: Promise<BoardSnapshot> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let bootTimer: ReturnType<typeof setTimeout> | null = null
  let currentPollMs = DEFAULT_SETTINGS.refreshIntervalSec * 1000
  const gpuHistory = new GpuHistoryTracker()

  const log = (msg: string) => {
    try {
      orca.log(`[host-resource-board] ${msg}`)
    } catch {
      // ignore logging failures
    }
  }

  async function updateStatusBar(snapshot: BoardSnapshot, settings: PluginSettings): Promise<void> {
    if (disposed) return
    const summary = buildStatusBarSummary(snapshot, settings.showStatusBar)
    const sig = JSON.stringify(summary)
    if (sig === lastStatusBarSig) return
    lastStatusBarSig = sig

    try {
      if (typeof orca.host?.call === 'function') {
        await orca.host.call('statusBar.update', {
          id: STATUS_BAR_ITEM_ID,
          text: summary.text,
          tone: summary.tone,
          tooltip: summary.tooltip,
          visible: summary.visible
        })
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log(`statusBar.update skipped: ${msg}`)
    }
  }

  function broadcastSnapshot(snapshot: BoardSnapshot): void {
    if (disposed) return
    try {
      orca.panels?.post('resources.updated', snapshot)
    } catch {
      // non-fatal when no panel is currently open
    }
  }

  async function collect(force = false): Promise<BoardSnapshot> {
    const settings = await readPluginSettings(orca)
    const nextSettingsKey = settingsKey(settings)

    // Stale-While-Revalidate: return lastSnapshot in 0ms when settings match,
    // and silently refresh in background if older than CACHE_TTL_MS.
    if (!force && lastSnapshot && lastSettingsKey === nextSettingsKey) {
      if (now() - lastSnapshot.collectedAt >= CACHE_TTL_MS && !inFlight && !disposed) {
        void collect(true).catch((err) => {
          log(`background revalidate error: ${err instanceof Error ? err.message : String(err)}`)
        })
      }
      return lastSnapshot
    }

    if (inFlight) {
      return inFlight
    }

    let run: Promise<BoardSnapshot> | null = null
    run = (async () => {
      try {
        const rawSnapshot = await collectBoardSnapshot(settings, runner, now, deps.platform)
        gpuHistory.applyToSnapshot(rawSnapshot)
        const snapshot = toStrictJson(rawSnapshot)
        if (!disposed) {
          lastSnapshot = snapshot
          lastSettingsKey = nextSettingsKey
          await updateStatusBar(snapshot, settings)
          broadcastSnapshot(snapshot)
        }
        return snapshot
      } finally {
        if (inFlight === run) {
          inFlight = null
        }
      }
    })()

    inFlight = run
    return run
  }

  function reschedulePolling(intervalSec: number): void {
    if (disposed || deps.disableBackgroundPolling) return
    const nextMs = Math.max(5000, Math.round(intervalSec * 1000))
    if (pollTimer && currentPollMs === nextMs) return
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    currentPollMs = nextMs
    pollTimer = setInterval(() => {
      if (disposed) return
      void collect(true).catch((err) => {
        log(`poll error: ${err instanceof Error ? err.message : String(err)}`)
      })
    }, nextMs)
    const timerObj = pollTimer as unknown as { unref?: () => void }
    if (typeof timerObj?.unref === 'function') {
      timerObj.unref()
    }
  }

  orca.panels.handle('resources.snapshot', async (input) => {
    return collect(Boolean(input?.force))
  })

  orca.panels.handle('resources.settings', async () => {
    return readPluginSettings(orca)
  })

  orca.panels.handle('ui.view', async (input) => {
    try {
      orca.panels?.post('ui.view', input || {})
    } catch {
      // non-fatal if no panel open
    }
    return { ok: true }
  })

  orca.commands.register(OPEN_COMMAND_ID, async () => {
    const orcaBin = await resolveOrcaBinary()
    const env = buildExecEnv()
    for (const pluginKey of PLUGIN_KEY_CANDIDATES) {
      try {
        const { stdout } = await runner(
          orcaBin,
          ['plugin', 'open', pluginKey, '--panel', PANEL_ID, '--json'],
          { timeout: 4000, maxBuffer: 1024 * 1024, env }
        )
        const parsed = JSON.parse(stdout || '{}') as { ok?: boolean }
        if (parsed.ok !== false) {
          void collect(false).catch(() => {})
          return 'Opened Host Resource Board panel.'
        }
      } catch {
        // try next key candidate
      }
    }
    return 'Open Host Resources from Orca right sidebar.'
  })

  orca.commands.register(REFRESH_COMMAND_ID, async () => {
    const snap = await collect(true)
    const onlineCount = snap.hosts.filter((h) => h.online).length
    return `Refreshed ${onlineCount}/${snap.hosts.length} hosts.`
  })

  const settingsSub = orca.settings.onDidChange(() => {
    if (disposed) return
    lastSettingsKey = ''
    void readPluginSettings(orca)
      .then((s) => {
        reschedulePolling(s.refreshIntervalSec)
        return collect(true)
      })
      .catch((err) => {
        log(`settings refresh error: ${err instanceof Error ? err.message : String(err)}`)
      })
  })

  if (!deps.disableBackgroundPolling) {
    bootTimer = setTimeout(() => {
      if (disposed) return
      void readPluginSettings(orca)
        .then((s) => {
          reschedulePolling(s.refreshIntervalSec)
          return collect(true)
        })
        .catch((err) => {
          log(`initial poll error: ${err instanceof Error ? err.message : String(err)}`)
        })
    }, 150)
    const timerObj = bootTimer as unknown as { unref?: () => void }
    if (typeof timerObj?.unref === 'function') {
      timerObj.unref()
    }
  }

  const cleanup = () => {
    disposed = true
    gpuHistory.clear()
    if (bootTimer) {
      clearTimeout(bootTimer)
      bootTimer = null
    }
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    const sub = settingsSub as unknown as (() => void) | { dispose?: () => void } | undefined
    if (typeof sub === 'function') {
      sub()
    } else if (sub && typeof sub.dispose === 'function') {
      sub.dispose()
    }
  }

  activeCleanup = cleanup
  return cleanup
}

export default function activate(orca: OrcaWorkerApi): void {
  activateWithDeps(orca)
}

export function deactivate(): void {
  if (activeCleanup) {
    activeCleanup()
    activeCleanup = null
  }
}
