import type { BoardSnapshot, PluginSettings } from './types'

declare module 'orca' {
  interface PluginRequests {
    'resources.snapshot': {
      input: { force?: boolean }
      output: BoardSnapshot
    }
    'resources.settings': {
      input: Record<string, never>
      output: PluginSettings
    }
    'ui.view': {
      input: { view?: string; hostId?: string; gpuMode?: 'cards' | 'table' }
      output: { ok: boolean }
    }
  }

  interface PluginPanelEvents {
    'resources.updated': BoardSnapshot
    'ui.view': { view?: string; hostId?: string; gpuMode?: 'cards' | 'table' }
  }
}

export {}
