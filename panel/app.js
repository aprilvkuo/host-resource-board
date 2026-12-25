;(function () {
  'use strict'

  const REQUEST_TIMEOUT_MS = 20000
  const SNAPSHOT_STORAGE_KEY = 'hrb.snapshot.v2'

  const state = {
    snapshot: null,
    loading: false,
    error: null,
    expandedHosts: Object.create(null), // host.id -> boolean
    openDetails: Object.create(null), // detailKey -> boolean
    filterOpen: false,
    filterMode: 'all', // 'all' | 'pool' | 'schedulable' | 'alert'
    sortMode: 'default', // 'default' | 'idle' | 'vram'
    paused: false,
    watchdogTimer: null,
    lastRenderSig: ''
  }

  function isUsableSnapshot(snap) {
    return Boolean(
      snap &&
        typeof snap === 'object' &&
        typeof snap.collectedAt === 'number' &&
        Number.isFinite(snap.collectedAt) &&
        Array.isArray(snap.hosts) &&
        snap.hosts.length > 0
    )
  }

  function readCachedSnapshot() {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return null
      try {
        if (typeof window.localStorage.removeItem === 'function') {
          window.localStorage.removeItem('hrb.snapshot.v1')
        }
      } catch {
        // ignore legacy key cleanup errors
      }
      const raw = window.localStorage.getItem(SNAPSHOT_STORAGE_KEY)
      if (!raw) return null
      const parsed = JSON.parse(raw)
      const snap =
        parsed && parsed.schemaVersion === 1 && parsed.snapshot ? parsed.snapshot : parsed
      return isUsableSnapshot(snap) ? snap : null
    } catch {
      return null
    }
  }

  function writeCachedSnapshot(snap) {
    if (!isUsableSnapshot(snap)) return
    try {
      if (typeof window === 'undefined' || !window.localStorage) return
      window.localStorage.setItem(
        SNAPSHOT_STORAGE_KEY,
        JSON.stringify({
          schemaVersion: 1,
          savedAt: Date.now(),
          snapshot: snap
        })
      )
    } catch {
      // ignore storage quota or privacy mode errors
    }
  }

  function escapeHtml(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  function clampPct(n) {
    return Math.max(0, Math.min(100, Number(n) || 0))
  }

  function widthClass(pct) {
    return 'w-' + Math.round(clampPct(pct))
  }

  function fmtGiB(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 GB'
    const gib = bytes / 1073741824
    if (gib >= 1024) return (gib / 1024).toFixed(1) + ' TB'
    if (gib >= 100) return gib.toFixed(0) + ' GB'
    if (gib >= 10) return gib.toFixed(1) + ' GB'
    if (gib >= 1) return gib.toFixed(2) + ' GB'
    return Math.round(bytes / 1048576) + ' MB'
  }

  function fmtCompactGiB(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0.0'
    const gib = bytes / 1073741824
    if (gib >= 100) return gib.toFixed(0)
    return gib.toFixed(1)
  }

  function fmtCompactTotalGiB(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0'
    const gib = bytes / 1073741824
    if (gib >= 10) return Math.round(gib).toString()
    return gib.toFixed(1)
  }

  function fmtVramPair(usedMiB, totalMiB) {
    const u = (Number(usedMiB) || 0) / 1024
    const t = Math.round((Number(totalMiB) || 0) / 1024)
    const uStr = u >= 100 ? u.toFixed(0) : u.toFixed(1)
    return `${uStr}/${t}G`
  }

  function fmtUptime(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return ''
    const days = Math.floor(sec / 86400)
    const hours = Math.floor((sec % 86400) / 3600)
    const mins = Math.floor((sec % 3600) / 60)
    if (days > 0) return `${days}d ${hours}h`
    if (hours > 0) return `${hours}h ${mins}m`
    return `${mins}m`
  }

  function fmtTime(ms) {
    if (!ms) return '--:--:--'
    const d = new Date(ms)
    const pad = (n) => String(n).padStart(2, '0')
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  }

  function gpuSegClass(stateName) {
    if (stateName === 'saturated') return 'seg-saturated'
    if (stateName === 'high_load') return 'seg-high-load'
    if (stateName === 'leased') return 'seg-leased'
    if (stateName === 'shareable') return 'seg-shareable'
    if (stateName === 'inefficient') return 'seg-inefficient'
    return 'seg-idle'
  }

  function gpuSqClass(stateName) {
    if (stateName === 'saturated') return 'sq-saturated'
    if (stateName === 'high_load') return 'sq-high-load'
    if (stateName === 'leased') return 'sq-leased'
    if (stateName === 'shareable') return 'sq-shareable'
    if (stateName === 'inefficient') return 'sq-inefficient'
    return 'sq-idle'
  }

  function countGpuStates(gpus) {
    const counts = {
      total: gpus.length,
      idle: 0,
      leased: 0,
      inefficient: 0,
      shareable: 0,
      highLoad: 0,
      saturated: 0,
      schedulable: 0
    }
    for (const g of gpus) {
      if (g.state === 'idle') counts.idle++
      else if (g.state === 'leased') counts.leased++
      else if (g.state === 'inefficient') counts.inefficient++
      else if (g.state === 'shareable') counts.shareable++
      else if (g.state === 'high_load') counts.highLoad++
      else if (g.state === 'saturated') counts.saturated++
    }
    counts.schedulable = counts.idle + counts.shareable
    return counts
  }

  function isGpuPoolSchedulable(g) {
    return Boolean(g && g.poolSchedulable === true)
  }

  function getGpuPolicyLabel(g) {
    if (g && typeof g.poolPolicyLabel === 'string' && g.poolPolicyLabel.trim()) {
      return g.poolPolicyLabel.trim()
    }
    return isGpuPoolSchedulable(g) ? '可支配' : '仅监控'
  }

  function summarizeHostPool(host) {
    const gpus = (host && host.online && Array.isArray(host.nvidiaGpus)) ? host.nvidiaGpus : []
    let schedulableTotal = 0
    let schedulableIdle = 0
    let schedulableLeased = 0
    let schedulableInefficient = 0
    let schedulableShareable = 0
    let schedulableHighLoad = 0
    let schedulableSaturated = 0

    for (const g of gpus) {
      if (!isGpuPoolSchedulable(g)) continue
      schedulableTotal++
      if (g.state === 'idle') schedulableIdle++
      else if (g.state === 'leased') schedulableLeased++
      else if (g.state === 'inefficient') schedulableInefficient++
      else if (g.state === 'shareable') schedulableShareable++
      else if (g.state === 'high_load') schedulableHighLoad++
      else if (g.state === 'saturated') schedulableSaturated++
    }

    return {
      monitoredTotal: gpus.length,
      schedulableTotal,
      schedulableIdle,
      schedulableLeased,
      schedulableInefficient,
      schedulableShareable,
      schedulableHighLoad,
      schedulableSaturated,
      schedulableAvailable: schedulableIdle + schedulableShareable,
      monitorOnlyTotal: Math.max(0, gpus.length - schedulableTotal),
      hasPoolGpus: schedulableTotal > 0
    }
  }

  function isOfflinePoolHostLike(h) {
    if (!h || h.online || h.isLocal || h.platform === 'macos') return false
    const id = String(h.id || '').trim().toLowerCase()
    const label = String(h.label || '').trim().toLowerCase()
    return id === 'remote:gpu3' || id === 'remote:gpu224' || label === 'gpu3' || label === 'gpu224'
  }

  function summarizeClusterPool(hosts) {
    let schedulableTotal = 0
    let schedulableIdle = 0
    let schedulableLeased = 0
    let schedulableInefficient = 0
    let schedulableShareable = 0
    let schedulableHighLoad = 0
    let schedulableSaturated = 0
    let monitoredTotal = 0
    let onlineHosts = 0
    let gpuHosts = 0
    let schedulableHosts = 0
    let offlineSchedulableHosts = 0
    const seenCanonical = new Set()

    for (const h of hosts) {
      if (!h.online) {
        if (isOfflinePoolHostLike(h)) offlineSchedulableHosts++
        continue
      }
      onlineHosts++
      if (!Array.isArray(h.nvidiaGpus) || h.nvidiaGpus.length === 0) continue
      gpuHosts++
      const hp = summarizeHostPool(h)
      monitoredTotal += hp.monitoredTotal
      const canonical = h.gpuPool && h.gpuPool.canonicalHost
      if (canonical && seenCanonical.has(canonical)) continue
      if (canonical) seenCanonical.add(canonical)
      schedulableTotal += hp.schedulableTotal
      schedulableIdle += hp.schedulableIdle
      schedulableLeased += hp.schedulableLeased
      schedulableInefficient += hp.schedulableInefficient
      schedulableShareable += hp.schedulableShareable
      schedulableHighLoad += hp.schedulableHighLoad
      schedulableSaturated += hp.schedulableSaturated
      if (hp.hasPoolGpus) schedulableHosts++
    }

    return {
      schedulableTotal,
      schedulableIdle,
      schedulableLeased,
      schedulableInefficient,
      schedulableShareable,
      schedulableHighLoad,
      schedulableSaturated,
      schedulableAvailable: schedulableIdle + schedulableShareable,
      monitoredTotal,
      monitorOnlyTotal: Math.max(0, monitoredTotal - schedulableTotal),
      monitoredHosts: hosts.length,
      onlineHosts,
      gpuHosts,
      schedulableHosts,
      offlineSchedulableHosts
    }
  }

  function formatGpuDist(counts) {
    const parts = []
    if (counts.idle > 0) parts.push(`${counts.idle} 空闲`)
    if (counts.shareable > 0) parts.push(`${counts.shareable} 可共享`)
    if (counts.leased > 0) parts.push(`${counts.leased} 独占`)
    if (counts.inefficient > 0) parts.push(`${counts.inefficient} 低效占卡`)
    if (counts.highLoad > 0) parts.push(`${counts.highLoad} 高载`)
    if (counts.saturated > 0) parts.push(`${counts.saturated} 饱和`)
    return parts.join(' · ') || '无 GPU'
  }

  function shortGpuModel(name) {
    const clean = String(name || '')
      .replace(/^NVIDIA\s+/i, '')
      .replace(/^GeForce\s+/i, '')
      .trim()
    const m = clean.match(
      /^(H100|H200|H800|A100|A800|A10G?|L40S?|L4|V100|T4|B200|B100|RTX\s*\d{4}(?:\s*(?:Ti|SUPER))?)/i
    )
    return m ? m[1].replace(/\s+/g, ' ') : clean.split(/[\s-]+/)[0] || 'GPU'
  }

  function parseHostDisplay(host, allHosts) {
    const gpus = host.nvidiaGpus || []
    if (host.isLocal && host.platform === 'macos') {
      const rawLabel = String(host.label || 'Mac').trim()
      const parenMatch = rawLabel.match(/^(.+?)\s*\(([^)]+)\)$/)
      const name = parenMatch ? parenMatch[1].trim() : rawLabel
      let chip = parenMatch ? parenMatch[2].trim() : ''
      if (!chip) {
        const modelStr = (host.appleGpu && host.appleGpu.model) || (host.cpu && host.cpu.model) || ''
        const m = modelStr.match(/Apple\s+(M\d+(?:\s+(?:Pro|Max|Ultra))?)/i)
        if (m) chip = m[1]
      }
      const spec = chip ? `${chip} · 本地` : '本地'
      return { name, spec }
    }

    if (gpus.length > 0) {
      const hasJumpPeers = allHosts.some(
        (h) => h.id !== host.id && typeof h.connectedVia === 'string' && h.connectedVia.includes('→')
      )
      const isHub =
        !host.isLocal &&
        typeof host.connectedVia === 'string' &&
        !host.connectedVia.includes('→') &&
        hasJumpPeers
      const spec = `${gpus.length}×${shortGpuModel(gpus[0].name)}${isHub ? ' · Hub' : ''}`
      return { name: host.label, spec }
    }

    if (!host.online) {
      return { name: host.label, spec: '离线' }
    }

    if (host.isLocal) {
      return { name: host.label, spec: host.cpu ? `${host.cpu.cores}C · 本地` : '本地' }
    }

    return { name: host.label, spec: host.cpu ? `${host.cpu.cores}C` : host.platform }
  }

  function hostVramPct(host) {
    const gpus = host.nvidiaGpus || []
    if (gpus.length > 0) {
      const used = gpus.reduce((s, g) => s + (g.usedMiB || 0), 0)
      const cap = gpus.reduce((s, g) => s + (g.totalMiB || 0), 0)
      return cap > 0 ? Math.round((used / cap) * 100) : 0
    }
    return host.memory ? Math.round(host.memory.usedPct || 0) : 0
  }

  function hasHostAlert(host) {
    if (!host.online) return true
    if (host.alerts && host.alerts.length > 0) return true
    const gpus = host.nvidiaGpus || []
    return gpus.some((g) => g.state === 'saturated' || g.state === 'high_load')
  }

  function hostDefaultTier(host) {
    const hp = summarizeHostPool(host)
    if (hp.hasPoolGpus) return 0
    if (host.isLocal && !(host.nvidiaGpus && host.nvidiaGpus.length > 0)) return 2
    return 1
  }

  function orderAndFilterHosts(hosts) {
    // Default order: schedulable pool hosts first -> monitor-only GPU/remote hosts -> local non-GPU host
    const indexed = hosts.map((host, idx) => ({ host, idx }))
    let filtered = indexed

    if (state.filterMode === 'pool') {
      filtered = indexed.filter(({ host }) => summarizeHostPool(host).hasPoolGpus)
    } else if (state.filterMode === 'schedulable') {
      filtered = indexed.filter(({ host }) => summarizeHostPool(host).schedulableAvailable > 0)
    } else if (state.filterMode === 'alert') {
      filtered = indexed.filter(({ host }) => hasHostAlert(host))
    }

    if (state.sortMode === 'default') {
      filtered.sort((a, b) => {
        const aTier = hostDefaultTier(a.host)
        const bTier = hostDefaultTier(b.host)
        if (aTier !== bTier) return aTier - bTier
        return a.idx - b.idx
      })
    } else if (state.sortMode === 'idle') {
      filtered.sort((a, b) => {
        const ap = summarizeHostPool(a.host)
        const bp = summarizeHostPool(b.host)
        if (bp.schedulableIdle !== ap.schedulableIdle) return bp.schedulableIdle - ap.schedulableIdle
        if (bp.schedulableAvailable !== ap.schedulableAvailable) {
          return bp.schedulableAvailable - ap.schedulableAvailable
        }
        if (Number(bp.hasPoolGpus) !== Number(ap.hasPoolGpus)) {
          return Number(bp.hasPoolGpus) - Number(ap.hasPoolGpus)
        }
        const ac = countGpuStates(a.host.nvidiaGpus || [])
        const bc = countGpuStates(b.host.nvidiaGpus || [])
        if (bc.idle !== ac.idle) return bc.idle - ac.idle
        return a.idx - b.idx
      })
    } else if (state.sortMode === 'vram') {
      filtered.sort((a, b) => {
        const diff = hostVramPct(b.host) - hostVramPct(a.host)
        if (diff !== 0) return diff
        return a.idx - b.idx
      })
    }

    return filtered.map((x) => x.host)
  }

  function computeHeaderLatency(hosts) {
    const remoteOnline = hosts.filter((h) => !h.isLocal && h.online && Number.isFinite(h.durationMs))
    if (remoteOnline.length > 0) {
      return Math.max(...remoteOnline.map((h) => Math.round(h.durationMs)))
    }
    const online = hosts.filter((h) => h.online && Number.isFinite(h.durationMs))
    if (online.length > 0) {
      return Math.max(...online.map((h) => Math.round(h.durationMs)))
    }
    return 0
  }

  function isUsingA2Cache(hosts) {
    return hosts.some(
      (h) => h.online && typeof h.connectedVia === 'string' && h.connectedVia.includes('· cache')
    )
  }

  function hasActiveFilter() {
    return state.filterMode !== 'all' || state.sortMode !== 'default' || state.paused
  }

  function renderTopbar(snap, hosts) {
    const offlineCount = hosts.filter((h) => !h.online).length
    const dotCls = state.paused
      ? 'paused'
      : offlineCount === hosts.length && hosts.length > 0
        ? 'danger'
        : offlineCount > 0
          ? 'warn'
          : ''
    const latencyMs = computeHeaderLatency(hosts)
    const a2 = isUsingA2Cache(hosts)
    const latencyHtml =
      latencyMs > 0
        ? `${latencyMs}ms${a2 ? '<span class="sep-dot">·</span>A2' : ''}`
        : a2
          ? 'A2'
          : '--'
    const filterActive = state.filterOpen || hasActiveFilter()

    return `
      <header class="topbar" data-morph-key="topbar">
        <div class="topbar-left">
          <h1 class="app-title">集群算力监控</h1>
          <span class="live-dot ${dotCls}" title="${state.paused ? '自动刷新已暂停' : offlineCount > 0 ? `${offlineCount} 台离线` : '全部节点在线'}"></span>
          <span class="latency-meta mono" title="采集耗时 · 最近同步 ${escapeHtml(fmtTime(snap.collectedAt))}">${latencyHtml}</span>
        </div>
        <div class="topbar-actions">
          <button type="button" class="icon-btn ${filterActive ? 'is-active' : ''}" data-action="toggle-filter" title="筛选、排序与刷新控制">
            <span>筛选</span>
            ${hasActiveFilter() ? '<span class="filter-indicator"></span>' : ''}
          </button>
          <button type="button" class="icon-btn square" data-action="refresh" title="立即刷新全部节点" ${state.loading ? 'disabled' : ''}>
            <span class="refresh-icon ${state.loading ? 'icon-spin' : ''}">↻</span>
          </button>
        </div>
      </header>
    `
  }

  function renderFilterDrawer(snap, hosts) {
    if (!state.filterOpen) return ''
    const anyExpanded = hosts.some((h) => Boolean(state.expandedHosts[h.id]))
    const filters = [
      { id: 'all', label: '全部节点' },
      { id: 'pool', label: '仅可支配' },
      { id: 'schedulable', label: '可支配空卡' },
      { id: 'alert', label: '高载/告警' }
    ]
    const sorts = [
      { id: 'default', label: '默认' },
      { id: 'idle', label: '空闲优先' },
      { id: 'vram', label: '显存降序' }
    ]
    return `
      <div class="filter-drawer" data-morph-key="filter-drawer">
        <div class="filter-row">
          <div class="filter-group">
            <span class="filter-label">范围</span>
            ${filters
              .map(
                (f) =>
                  `<button type="button" class="chip-btn ${state.filterMode === f.id ? 'is-active' : ''}" data-filter-mode="${f.id}">${f.label}</button>`
              )
              .join('')}
          </div>
        </div>
        <div class="filter-row">
          <div class="filter-group">
            <span class="filter-label">排序</span>
            ${sorts
              .map(
                (s) =>
                  `<button type="button" class="chip-btn ${state.sortMode === s.id ? 'is-active' : ''}" data-sort-mode="${s.id}">${s.label}</button>`
              )
              .join('')}
          </div>
          <div class="filter-group">
            <button type="button" class="chip-btn ${state.paused ? 'is-active' : ''}" data-action="toggle-pause">${state.paused ? '已暂停' : '自动中'}</button>
            <button type="button" class="chip-btn" data-action="toggle-all-expand">${anyExpanded ? '收起全部' : '展开全部'}</button>
          </div>
        </div>
        <div class="filter-row">
          <span class="filter-meta mono">更新 ${escapeHtml(fmtTime(snap.collectedAt))} · 周期 ${snap.refreshIntervalSec || 15}s</span>
          <span class="filter-meta mono">v0.7.0</span>
        </div>
      </div>
    `
  }

  function renderStatusBanner(hosts) {
    const pool = summarizeClusterPool(hosts)
    const offlineCount = hosts.filter((h) => !h.online).length
    const onlineCount = hosts.length - offlineCount

    if (pool.monitoredTotal > 0) {
      const sqCls =
        offlineCount > 0
          ? 'sq-saturated'
          : pool.schedulableTotal === 0
            ? 'sq-muted'
            : pool.schedulableIdle > 0
              ? 'sq-idle'
              : pool.schedulableShareable > 0
                ? 'sq-shareable'
                : pool.schedulableLeased > 0
                  ? 'sq-leased'
                  : pool.schedulableInefficient > 0
                    ? 'sq-inefficient'
                    : 'sq-high-load'

      let headline = ''
      if (pool.schedulableTotal === 0) {
        headline =
          pool.offlineSchedulableHosts > 0 ? '可支配节点离线' : '可支配 0 卡（均仅监控）'
      } else if (pool.schedulableIdle > 0) {
        headline = `可支配空闲 ${pool.schedulableIdle}/${pool.schedulableTotal}`
      } else if (pool.schedulableShareable > 0) {
        headline = `可支配 0 空 · ${pool.schedulableShareable} 可共享/${pool.schedulableTotal}`
      } else {
        headline = `可支配 ${pool.schedulableTotal} 卡占用`
      }

      const rightParts = []
      if (pool.schedulableIdle > 0 && pool.schedulableShareable > 0) {
        rightParts.push(`+${pool.schedulableShareable} 可共享`)
      }
      if (pool.schedulableLeased > 0) {
        rightParts.push(`${pool.schedulableLeased} 独占`)
      }
      if (pool.schedulableInefficient > 0) {
        rightParts.push(`${pool.schedulableInefficient} 低效`)
      }
      const rightHtml = rightParts.map((p) => escapeHtml(p)).join('<span class="sep-dot">·</span>')
      const offlineHtml =
        offlineCount > 0
          ? `${rightHtml ? '<span class="sep-dot">·</span>' : ''}<span class="status-offline-tag">${offlineCount} 离线</span>`
          : ''
      const pausedHtml = state.paused
        ? `${rightHtml || offlineHtml ? '<span class="sep-dot">·</span>' : ''}<span>已暂停</span>`
        : ''

      const metaText =
        pool.monitorOnlyTotal > 0
          ? `监控 ${pool.monitoredHosts} 机 ${pool.monitoredTotal} 卡 · 其余 ${pool.monitorOnlyTotal} 卡仅监控`
          : `监控 ${pool.monitoredHosts} 机 ${pool.monitoredTotal} 卡`

      const bannerTip =
        `可支配白名单：${pool.schedulableIdle} 空闲 · ${pool.schedulableShareable} 可共享 · ${pool.schedulableLeased} 独占 · ${pool.schedulableInefficient} 低效 · ${pool.schedulableHighLoad} 高载 · ${pool.schedulableSaturated} 饱和（共 ${pool.schedulableTotal} 卡）` +
        `\n全集群监控：${pool.monitoredHosts} 机 ${pool.monitoredTotal} 卡（其余 ${pool.monitorOnlyTotal} 卡仅监控不调度）`

      return `
        <section class="status-banner" data-morph-key="status-banner" title="${escapeHtml(bannerTip)}">
          <div class="status-banner-top">
            <div class="status-banner-left">
              <span class="status-sq ${sqCls}"></span>
              <span class="status-headline mono">${escapeHtml(headline)}</span>
            </div>
            <div class="status-sub mono">${rightHtml}${offlineHtml}${pausedHtml}</div>
          </div>
          <div class="status-banner-meta mono">${escapeHtml(metaText)}</div>
        </section>
      `
    }

    const local = hosts.find((h) => h.online)
    const sqCls = offlineCount > 0 ? 'sq-saturated' : 'sq-idle'
    const rightMeta =
      local && local.cpu && local.memory
        ? `CPU ${Math.round(local.cpu.usagePct)}% · ${fmtCompactGiB(local.memory.usedBytes)}/${fmtCompactTotalGiB(local.memory.totalBytes)}G`
        : `${onlineCount} 在线`
    return `
      <section class="status-banner" data-morph-key="status-banner">
        <div class="status-banner-top">
          <div class="status-banner-left">
            <span class="status-sq ${sqCls}"></span>
            <span class="status-headline mono">${onlineCount} / ${hosts.length} 主机在线</span>
          </div>
          <div class="status-sub mono">${escapeHtml(rightMeta)}</div>
        </div>
      </section>
    `
  }

  function renderHostSummaryRight(host) {
    if (!host.online) {
      return `<span class="t-danger">连接失败</span>`
    }

    const gpus = host.nvidiaGpus || []
    if (gpus.length > 0) {
      const counts = countGpuStates(gpus)
      const hp = summarizeHostPool(host)
      const vramPct = hostVramPct(host)

      if (hp.hasPoolGpus) {
        let primary = ''
        if (hp.schedulableIdle > 0) {
          primary = `<span class="t-idle">${hp.schedulableIdle} 空闲</span>`
        } else if (hp.schedulableShareable > 0) {
          primary = `<span class="t-shareable">${hp.schedulableShareable} 可共享</span>`
        } else if (hp.schedulableLeased > 0) {
          primary = `<span class="t-leased">${hp.schedulableLeased} 独占</span>`
        } else if (hp.schedulableInefficient > 0) {
          primary = `<span class="t-inefficient">${hp.schedulableInefficient} 低效</span>`
        } else {
          const cls = hp.schedulableSaturated > 0 ? 't-danger' : 't-warn'
          primary = `<span class="${cls}">0 空闲</span>`
        }
        return `${primary}<span class="sep-dot">·</span><span>显存 ${vramPct}%</span>`
      }

      const busyCount = Math.max(0, counts.total - counts.idle)
      return `<span class="t-muted">${busyCount}/${counts.total} 占</span><span class="sep-dot">·</span><span>显存 ${vramPct}%</span>`
    }

    const cpuStr = host.cpu ? `CPU ${Math.round(host.cpu.usagePct)}%` : 'CPU --'
    const memStr = host.memory
      ? `${fmtCompactGiB(host.memory.usedBytes)}/${fmtCompactTotalGiB(host.memory.totalBytes)}G`
      : '--'
    return `<span>${escapeHtml(cpuStr)}</span><span class="sep-dot">·</span><span>${escapeHtml(memStr)}</span>`
  }

  function getProcessLauncherUser(p) {
    if (!p || typeof p !== 'object') return ''
    const lu = typeof p.launcherUser === 'string' ? p.launcherUser.trim() : ''
    if (lu && lu !== 'unknown') return lu
    const u = typeof p.user === 'string' ? p.user.trim() : ''
    return u && u !== 'unknown' ? u : ''
  }

  function getGpuLauncherUsers(g) {
    if (g && Array.isArray(g.launcherUsers) && g.launcherUsers.length > 0) {
      return g.launcherUsers.filter((u) => typeof u === 'string' && u.trim() && u !== 'unknown')
    }
    if (!g || !Array.isArray(g.processes) || g.processes.length === 0) return []
    const seen = new Set()
    const users = []
    for (const p of g.processes) {
      const u = getProcessLauncherUser(p)
      if (u && !seen.has(u)) {
        seen.add(u)
        users.push(u)
      }
    }
    return users
  }

  function summarizeHostLauncherUsers(gpus) {
    if (!Array.isArray(gpus) || gpus.length === 0) return { text: '', fullText: '' }
    const stats = Object.create(null)
    for (const g of gpus) {
      const users = getGpuLauncherUsers(g)
      if (users.length === 0) continue
      const gpuSeen = new Set()
      for (const u of users) {
        if (gpuSeen.has(u)) continue
        gpuSeen.add(u)
        if (!stats[u]) stats[u] = { user: u, cards: 0, vramMiB: 0 }
        stats[u].cards += 1
        stats[u].vramMiB += Number(g.usedMiB) || 0
      }
    }
    const list = Object.values(stats).sort((a, b) => {
      if (b.cards !== a.cards) return b.cards - a.cards
      if (b.vramMiB !== a.vramMiB) return b.vramMiB - a.vramMiB
      return a.user.localeCompare(b.user)
    })
    if (list.length === 0) return { text: '', fullText: '' }
    const fmt = (item) => `${item.user} (${item.cards}卡)`
    const fullText = list.map(fmt).join(' · ')
    if (list.length <= 3) return { text: fullText, fullText }
    return {
      text: `${list.slice(0, 3).map(fmt).join(' · ')} +${list.length - 3}人`,
      fullText
    }
  }

  function formatProcessProvenance(p) {
    const launcher = getProcessLauncherUser(p)
    const rawUser = p && typeof p.user === 'string' ? p.user.trim() : ''
    const source = p && typeof p.launcherSource === 'string' ? p.launcherSource.trim() : ''
    const container = p && typeof p.containerName === 'string' ? p.containerName.trim() : ''
    if (!launcher) return ''
    if (container) {
      const srcPart = source ? `（${source}）` : ''
      const innerPart = rawUser && rawUser !== launcher ? ` · 容器内进程：${rawUser}` : ''
      return `真实启动：${launcher}${srcPart} · 容器：${container}${innerPart}`
    }
    if (rawUser && rawUser !== launcher) {
      const srcPart = source ? `（${source}）` : ''
      return `真实启动：${launcher}${srcPart} · 进程用户：${rawUser}`
    }
    return `启动: ${launcher}${source && source !== 'host_proc' ? `（${source}）` : ''}`
  }

  function buildGpuTooltip(g) {
    const memUtilPct = Number.isFinite(g.memUtilPct) ? Math.round(g.memUtilPct) : 0
    const pwrPct =
      Number.isFinite(g.powerPct) && g.powerPct > 0
        ? Math.round(g.powerPct)
        : g.powerLimitW > 0
          ? Math.round((g.powerW / g.powerLimitW) * 100)
          : 0
    const policyLabel = getGpuPolicyLabel(g)
    const lines = [
      `GPU ${g.index} · ${g.stateLabel || g.state} · ${policyLabel}`,
      g.poolPolicyReason
        ? `策略：${g.poolPolicyReason}`
        : isGpuPoolSchedulable(g)
          ? '策略：GPU 池白名单 · 允许发起新任务'
          : '策略：仅监控不调度'
    ]
    if (g.poolLeases && g.poolLeases.length > 0) {
      for (const l of g.poolLeases.slice(0, 3)) {
        const noVram = !g.processes || g.processes.length === 0
        const modeText = l.exclusive
          ? noVram
            ? '独占租约（暂无显存）'
            : '独占租约'
          : l.reservedVramMiB
            ? `共享预留 ${(l.reservedVramMiB / 1024).toFixed(0)}G`
            : '共享租约'
        lines.push(`${modeText} · ${l.owner} · ${l.taskName} (${l.leaseId})`)
      }
    }
    if (g.gateLock && typeof g.gateLock.allowUid === 'number') {
      const who = g.gateLock.allowUser
        ? `${g.gateLock.allowUser} (uid ${g.gateLock.allowUid})`
        : `uid ${g.gateLock.allowUid}`
      const slicePart = g.gateLock.authSlice ? ` · ${g.gateLock.authSlice}` : ''
      lines.push(`门禁锁：允许 ${who}${slicePart}`)
    }
    if (g.processes && g.processes.length > 0) {
      const primaryProv = formatProcessProvenance(g.processes[0])
      if (primaryProv) lines.push(primaryProv)
    } else {
      const users = getGpuLauncherUsers(g)
      if (users.length > 0) lines.push(`启动: ${users.join(', ')}`)
    }
    lines.push(
      `算力 ${Math.round(g.utilPct)}% · 访存 ${memUtilPct}% · 显存 ${fmtVramPair(g.usedMiB, g.totalMiB)} (${Math.round(g.memPct)}%)`,
      `功耗 ${Math.round(g.powerW)}/${Math.round(g.powerLimitW)}W (${pwrPct}%) · 温度 ${Math.round(g.tempC)}°C`
    )
    if (g.statusReason) lines.push(g.statusReason)
    if (g.processes && g.processes.length > 0) {
      for (const p of g.processes.slice(0, 4)) {
        const launcher = getProcessLauncherUser(p) || p.user || 'unknown'
        const cTag = p.containerName ? `/${p.containerName}` : ''
        const innerTag = p.user && p.user !== launcher ? ` ← ${p.user}` : ''
        lines.push(`• [${launcher}${cTag}${innerTag}] PID ${p.pid} ${p.name} (${(p.usedMiB / 1024).toFixed(1)}G)`)
      }
    } else {
      lines.push('• 无计算进程')
    }
    return lines.join('\n')
  }

  function renderHostLine2(host) {
    if (!host.online) {
      return `
        <div class="tremor-wrap">
          <div class="tremor-track">
            <div class="tremor-fill fill-offline w-100"></div>
          </div>
        </div>
      `
    }

    const gpus = host.nvidiaGpus || []
    if (gpus.length > 0) {
      const hp = summarizeHostPool(host)
      return `
        <div class="gpu-matrix" aria-label="${gpus.length} GPUs">
          ${gpus
            .map((g) => {
              const schedulable = isGpuPoolSchedulable(g)
              const policyCls = schedulable
                ? ''
                : hp.hasPoolGpus
                  ? ' is-excluded'
                  : ' is-monitor-only'
              return `<span class="gpu-seg ${gpuSegClass(g.state)}${policyCls}" data-morph-key="seg:${escapeHtml(host.id)}:${g.index}" title="${escapeHtml(buildGpuTooltip(g))}"></span>`
            })
            .join('')}
        </div>
      `
    }

    const mem = host.memory
    const cpu = host.cpu
    const memPct = mem ? clampPct(mem.usedPct) : cpu ? clampPct(cpu.usagePct) : 0
    const fillCls = memPct >= 90 ? 'fill-danger' : memPct >= 80 ? 'fill-warn' : 'fill-primary'
    const tipParts = []
    if (cpu) tipParts.push(`CPU ${cpu.usagePct.toFixed(1)}% (Load ${cpu.loadAvg[0].toFixed(2)})`)
    if (mem) {
      tipParts.push(
        `内存 ${fmtCompactGiB(mem.usedBytes)}/${fmtCompactTotalGiB(mem.totalBytes)}G (${mem.usedPct.toFixed(0)}%)`
      )
      if (mem.pressureFreePct !== undefined) tipParts.push(`压力可用 ${mem.pressureFreePct}%`)
    }
    if (host.appleGpu) tipParts.push(`${host.appleGpu.model} GPU ${host.appleGpu.deviceUtilPct}%`)

    return `
      <div class="tremor-wrap" title="${escapeHtml(tipParts.join(' · '))}">
        <div class="tremor-track">
          <div class="tremor-fill ${fillCls} ${widthClass(memPct)}"></div>
        </div>
      </div>
    `
  }

  function renderGpuProcCell(g) {
    const leases = Array.isArray(g.poolLeases) ? g.poolLeases : []
    const exclLease = leases.find((l) => l && l.exclusive)
    const sharedLease = !exclLease ? leases.find((l) => l && !l.exclusive) : null
    const gateHtml =
      g.gateLock && typeof g.gateLock.allowUid === 'number'
        ? `<span class="gpu-gate-badge" title="门禁锁：允许 ${escapeHtml(g.gateLock.allowUser || `uid ${g.gateLock.allowUid}`)}">🔒</span>`
        : ''
    const leaseBadgeHtml = exclLease
      ? `<span class="gpu-lease-badge is-exclusive">独占</span>`
      : sharedLease
        ? `<span class="gpu-lease-badge is-shared">预留</span>`
        : ''

    if (g.processes && g.processes.length > 0) {
      const top = g.processes[0]
      const extra = g.processes.length > 1 ? ` +${g.processes.length - 1}` : ''
      const user = getProcessLauncherUser(top)
      if (user) {
        const rootCls = top.launcherSource === 'container_root' ? ' is-root' : ''
        return `${leaseBadgeHtml}${gateHtml}<span class="gpu-user-name mono${rootCls}">${escapeHtml(user)}</span><span class="gpu-proc-sep">·</span><span class="gpu-proc-cmd">${escapeHtml(top.name + extra)}</span>`
      }
      return `${leaseBadgeHtml}${gateHtml}${escapeHtml(`${top.name}${extra}`)}`
    }

    if (exclLease) {
      const taskLabel = exclLease.shortTaskName || exclLease.taskName || exclLease.leaseId
      return `${leaseBadgeHtml}${gateHtml}<span class="gpu-user-name mono">${escapeHtml(exclLease.owner)}</span><span class="gpu-proc-sep">·</span><span class="gpu-proc-cmd">${escapeHtml(taskLabel)}</span>`
    }

    if (sharedLease) {
      const taskLabel = sharedLease.shortTaskName || sharedLease.taskName || sharedLease.leaseId
      return `${leaseBadgeHtml}${gateHtml}<span class="gpu-user-name mono">${escapeHtml(sharedLease.owner)}</span><span class="gpu-proc-sep">·</span><span class="gpu-proc-cmd">${escapeHtml(taskLabel)}</span>`
    }

    const users = getGpuLauncherUsers(g)
    if (users.length > 0) {
      return `${gateHtml}<span class="gpu-user-name mono">${escapeHtml(users.join(', '))}</span>`
    }
    if (g.processSummary && g.processSummary !== '空闲' && g.processSummary !== '—') {
      return `${gateHtml}${escapeHtml(g.processSummary)}`
    }
    if (g.state === 'idle') return `${gateHtml}空闲`
    return `${gateHtml}${escapeHtml(g.statusReason || g.stateLabel || '占用')}`
  }

  function renderDisksBlock(host) {
    const disks = host.disks || []
    if (disks.length === 0) return ''
    return `
      <div class="sub-block" data-morph-key="disks:${escapeHtml(host.id)}">
        <div class="sub-block-head">
          <span>本地磁盘 (${disks.length})</span>
          <span class="mono">已用 / 可用</span>
        </div>
        <div class="disk-list">
          ${disks
            .map((d) => {
              const fillCls = d.usedPct >= 90 ? 'fill-danger' : d.usedPct >= 80 ? 'fill-warn' : 'fill-primary'
              const pctCls = d.usedPct >= 90 ? 't-danger' : d.usedPct >= 80 ? 't-warn' : ''
              return `
                <div class="disk-row" data-morph-key="disk:${escapeHtml(host.id)}:${escapeHtml(d.mount)}" title="${escapeHtml(d.filesystem)} → ${escapeHtml(d.mount)}">
                  <div class="disk-meta">
                    <span class="disk-mount mono">${escapeHtml(d.mount)}</span>
                    <span class="disk-stat mono">${escapeHtml(fmtGiB(d.usedBytes))} / 余 ${escapeHtml(fmtGiB(d.availBytes))} · <span class="${pctCls}">${Math.round(d.usedPct)}%</span></span>
                  </div>
                  <div class="tremor-track slim">
                    <div class="tremor-fill ${fillCls} ${widthClass(d.usedPct)}"></div>
                  </div>
                </div>
              `
            })
            .join('')}
        </div>
      </div>
    `
  }

  function renderTopProcessesBlock(host) {
    const cpuProcs = (host.topCpuProcesses || []).slice(0, 4)
    const memProcs = (host.topMemProcesses || []).slice(0, 4)
    if (cpuProcs.length === 0 && memProcs.length === 0) return ''

    const key = `proc:${host.id}`
    const isOpen = Boolean(state.openDetails[key])
    const rows = cpuProcs.length > 0 ? cpuProcs : memProcs

    return `
      <details class="proc-details" data-detail-key="${escapeHtml(key)}" ${isOpen ? 'open' : ''}>
        <summary>
          <span>Top 进程 (CPU / 内存)</span>
          <span class="mono">${rows.length} 项 ▾</span>
        </summary>
        <div class="proc-body">
          ${rows
            .map(
              (p) => `
                <div class="proc-row">
                  <span class="proc-name mono" title="[${escapeHtml(p.user)}] PID ${p.pid} ${escapeHtml(p.name)}">${escapeHtml(p.user)}:${escapeHtml(p.name)}</span>
                  <span class="proc-val mono">${p.cpuPct.toFixed(0)}% · ${escapeHtml(fmtGiB(p.rssBytes))}</span>
                </div>
              `
            )
            .join('')}
        </div>
      </details>
    `
  }

  function renderExpandedLinux(host) {
    const cpu = host.cpu
    const mem = host.memory
    const gpus = host.nvidiaGpus || []
    const uptimeStr = fmtUptime(host.uptimeSec)
    const cpuFillCls = cpu && cpu.usagePct >= 90 ? 'fill-danger' : cpu && cpu.usagePct >= 75 ? 'fill-warn' : 'fill-primary'
    const memFillCls = mem && mem.usedPct >= 90 ? 'fill-danger' : mem && mem.usedPct >= 80 ? 'fill-warn' : 'fill-primary'

    const hostUsers = summarizeHostLauncherUsers(gpus)
    const hostUsersBarHtml = hostUsers.text
      ? `
          <div class="host-users-bar" data-morph-key="users:${escapeHtml(host.id)}" title="占用用户：${escapeHtml(hostUsers.fullText)}">
            <span class="host-users-label">占用用户：</span>
            <span class="host-users-val mono">${escapeHtml(hostUsers.text)}</span>
          </div>
        `
      : ''

    const gpuTableHtml =
      gpus.length > 0
        ? `
          ${hostUsersBarHtml}
          <table class="gpu-table" data-morph-key="gputbl:${escapeHtml(host.id)}">
            <thead>
              <tr>
                <th class="col-idx">卡</th>
                <th class="col-policy">策略</th>
                <th class="col-util">算力</th>
                <th class="col-vram">显存</th>
                <th class="col-pwr">功耗</th>
                <th class="col-tmp">温度</th>
                <th class="col-proc">用户 / 进程</th>
              </tr>
            </thead>
            <tbody>
              ${gpus
                .map((g) => {
                  const tempCls = g.tempC >= 82 ? 't-danger' : g.tempC >= 74 ? 't-warn' : ''
                  const procHtml = renderGpuProcCell(g)
                  const procCls = g.state === 'idle' && (!g.processes || g.processes.length === 0) ? 'gpu-proc-idle' : 'gpu-proc-text'
                  const schedulable = isGpuPoolSchedulable(g)
                  const policyLabel = getGpuPolicyLabel(g)
                  const policyTagCls = schedulable
                    ? 'is-pool'
                    : policyLabel === '仅监控'
                      ? 'is-monitor'
                      : 'is-excluded'
                  const rowCls = schedulable ? '' : 'gpu-row-monitor'
                  const sqExtra = schedulable ? '' : ' is-monitor-only'
                  return `
                    <tr class="${rowCls}" data-morph-key="gpur:${escapeHtml(host.id)}:${g.index}" title="${escapeHtml(buildGpuTooltip(g))}">
                      <td class="col-idx mono"><span class="gpu-idx-cell"><span class="micro-sq ${gpuSqClass(g.state)}${sqExtra}"></span>${g.index}</span></td>
                      <td class="col-policy"><span class="gpu-policy-tag ${policyTagCls}">${escapeHtml(policyLabel)}</span></td>
                      <td class="col-util mono">${Math.round(g.utilPct)}%</td>
                      <td class="col-vram mono">${escapeHtml(fmtVramPair(g.usedMiB, g.totalMiB))}</td>
                      <td class="col-pwr mono">${Math.round(g.powerW)}W</td>
                      <td class="col-tmp mono ${tempCls}">${Math.round(g.tempC)}°</td>
                      <td class="col-proc ${procCls}">${procHtml}</td>
                    </tr>
                  `
                })
                .join('')}
            </tbody>
          </table>
        `
        : ''

    return `
      <div class="host-detail" data-morph-key="detail:${escapeHtml(host.id)}">
        <div class="metric-pair">
          <div class="metric-cell">
            <div class="metric-head">
              <span class="metric-k">CPU</span>
              <span class="metric-v mono">${cpu ? `${cpu.usagePct.toFixed(1)}%` : '--'}</span>
            </div>
            <div class="tremor-track slim">
              <div class="tremor-fill ${cpuFillCls} ${widthClass(cpu ? cpu.usagePct : 0)}"></div>
            </div>
            <div class="metric-foot mono">${cpu ? `${cpu.cores}C · Load ${cpu.loadAvg[0].toFixed(1)}` : '--'}</div>
          </div>
          <div class="metric-cell">
            <div class="metric-head">
              <span class="metric-k">内存</span>
              <span class="metric-v mono">${mem ? `${fmtCompactGiB(mem.usedBytes)}/${fmtCompactTotalGiB(mem.totalBytes)}G (${Math.round(mem.usedPct)}%)` : '--'}</span>
            </div>
            <div class="tremor-track slim">
              <div class="tremor-fill ${memFillCls} ${widthClass(mem ? mem.usedPct : 0)}"></div>
            </div>
            <div class="metric-foot mono">${
              mem
                ? `Cache ${fmtGiB(mem.buffCacheBytes || 0)}${mem.swapTotalBytes > 0 ? ` · Swap ${Math.round(mem.swapUsedPct)}%` : ''}`
                : '--'
            }</div>
          </div>
        </div>
        ${gpuTableHtml}
        ${renderDisksBlock(host)}
        ${renderTopProcessesBlock(host)}
        <div class="detail-meta mono">
          <span class="detail-route" title="${escapeHtml(host.connectedVia || '')}">${escapeHtml(host.connectedVia || host.hostname)}</span>
          <span>${uptimeStr ? `up ${escapeHtml(uptimeStr)} · ` : ''}${Math.round(host.durationMs || 0)}ms</span>
        </div>
      </div>
    `
  }

  function renderExpandedMac(host) {
    const cpu = host.cpu
    const mem = host.memory
    const gpu = host.appleGpu
    const cpuFillCls = cpu && cpu.usagePct >= 85 ? 'fill-danger' : cpu && cpu.usagePct >= 70 ? 'fill-warn' : 'fill-primary'
    const memFillCls = mem && mem.usedPct >= 90 ? 'fill-danger' : mem && mem.usedPct >= 80 ? 'fill-warn' : 'fill-primary'

    return `
      <div class="host-detail" data-morph-key="detail:${escapeHtml(host.id)}">
        <div class="metric-pair">
          <div class="metric-cell">
            <div class="metric-head">
              <span class="metric-k">CPU</span>
              <span class="metric-v mono">${cpu ? `${cpu.usagePct.toFixed(1)}%` : '--'}</span>
            </div>
            <div class="tremor-track slim">
              <div class="tremor-fill ${cpuFillCls} ${widthClass(cpu ? cpu.usagePct : 0)}"></div>
            </div>
            <div class="metric-foot mono">${cpu ? `${cpu.cores}C · Load ${cpu.loadAvg[0].toFixed(2)}` : '--'}</div>
          </div>
          <div class="metric-cell">
            <div class="metric-head">
              <span class="metric-k">统一内存</span>
              <span class="metric-v mono">${mem ? `${fmtCompactGiB(mem.usedBytes)}/${fmtCompactTotalGiB(mem.totalBytes)}G (${Math.round(mem.usedPct)}%)` : '--'}</span>
            </div>
            <div class="tremor-track slim">
              <div class="tremor-fill ${memFillCls} ${widthClass(mem ? mem.usedPct : 0)}"></div>
            </div>
            <div class="metric-foot mono">${
              mem
                ? `Wired ${fmtGiB(mem.wiredBytes || 0)} · 压缩 ${fmtGiB(mem.compressedBytes || 0)}${mem.pressureFreePct !== undefined ? ` · 压力余 ${mem.pressureFreePct}%` : ''}`
                : '--'
            }</div>
          </div>
        </div>
        ${
          gpu
            ? `
              <div class="sub-block" data-morph-key="agpu:${escapeHtml(host.id)}">
                <div class="metric-head">
                  <span class="metric-k">${escapeHtml(gpu.model)}${gpu.cores ? ` (${gpu.cores}C)` : ''} GPU</span>
                  <span class="metric-v mono">Dev ${gpu.deviceUtilPct}% · 显存 ${escapeHtml(fmtGiB(gpu.inUseBytes))}</span>
                </div>
                <div class="tremor-track slim">
                  <div class="tremor-fill fill-primary ${widthClass(gpu.deviceUtilPct)}"></div>
                </div>
                <div class="metric-foot mono">Ren ${gpu.rendererUtilPct}% · Til ${gpu.tilerUtilPct}% · 分配 ${escapeHtml(fmtGiB(gpu.allocBytes))}${mem && mem.swapTotalBytes > 0 ? ` · Swap ${fmtGiB(mem.swapUsedBytes)}/${fmtGiB(mem.swapTotalBytes)}` : ''}</div>
              </div>
            `
            : ''
        }
        ${renderDisksBlock(host)}
        ${renderTopProcessesBlock(host)}
        <div class="detail-meta mono">
          <span class="detail-route">${escapeHtml(host.hostname || 'local')}</span>
          <span>${Math.round(host.durationMs || 0)}ms</span>
        </div>
      </div>
    `
  }

  function renderExpandedOffline(host) {
    const targets =
      host.attemptedTargets && host.attemptedTargets.length > 0
        ? host.attemptedTargets.join(' / ')
        : host.label
    return `
      <div class="host-detail" data-morph-key="detail:${escapeHtml(host.id)}">
        <div class="offline-err">${escapeHtml(host.error || 'SSH 连接超时或认证失败')}</div>
        <div class="offline-hint">路由：<span class="mono">${escapeHtml(targets)}</span>。请检查 ~/.ssh/config 免密连通性或调整插件设置。</div>
      </div>
    `
  }

  function renderHostItem(host, allHosts) {
    const expanded = Boolean(state.expandedHosts[host.id])
    const { name, spec } = parseHostDisplay(host, allHosts)
    const gpus = host.online && Array.isArray(host.nvidiaGpus) ? host.nvidiaGpus : []
    const hp = summarizeHostPool(host)
    const isMonitorOnlyGpuHost = gpus.length > 0 && !hp.hasPoolGpus

    let policyPillHtml = ''
    if (gpus.length > 0) {
      if (hp.hasPoolGpus) {
        policyPillHtml = `<span class="policy-pill is-pool mono" title="可支配 ${hp.schedulableTotal} 张 · 仅监控/禁排 ${hp.monitorOnlyTotal} 张">可支配 ${hp.schedulableTotal}/${gpus.length}</span>`
      } else {
        policyPillHtml = `<span class="policy-pill is-monitor" title="整机仅监控不调度，不计入可支配空闲口径">仅监控</span>`
      }
    }

    const rightSummaryTip =
      gpus.length > 0
        ? hp.hasPoolGpus
          ? `可支配 ${hp.schedulableIdle} 空闲 · ${hp.schedulableShareable} 可共享（共 ${hp.schedulableTotal}/${gpus.length} 卡）｜全机 ${formatGpuDist(countGpuStates(gpus))}`
          : `仅监控不调度｜全机 ${formatGpuDist(countGpuStates(gpus))}`
        : host.hostname || host.label

    const detailHtml = expanded
      ? !host.online
        ? renderExpandedOffline(host)
        : host.platform === 'macos'
          ? renderExpandedMac(host)
          : renderExpandedLinux(host)
      : ''

    return `
      <article class="host-item ${expanded ? 'is-expanded' : ''} ${isMonitorOnlyGpuHost ? 'is-monitor-only' : ''}" data-morph-key="host:${escapeHtml(host.id)}" data-host-id="${escapeHtml(host.id)}">
        <button type="button" class="host-row-btn" data-toggle-host="${escapeHtml(host.id)}" aria-expanded="${expanded ? 'true' : 'false'}">
          <div class="host-line1">
            <div class="host-ident">
              <span class="host-chevron">${expanded ? '▾' : '▸'}</span>
              <span class="host-name mono">${escapeHtml(name)}</span>
              <span class="host-spec">${escapeHtml(spec)}</span>
              ${policyPillHtml}
            </div>
            <div class="host-summary mono" title="${escapeHtml(rightSummaryTip)}">
              ${renderHostSummaryRight(host)}
            </div>
          </div>
          ${renderHostLine2(host)}
        </button>
        ${detailHtml}
      </article>
    `
  }

  function renderLegendBar(hosts) {
    const a2 = isUsingA2Cache(hosts)
    return `
      <footer class="legend-bar" data-morph-key="legend-bar">
        <div class="legend-items">
          <span class="legend-item"><span class="micro-sq sq-idle"></span>空闲</span>
          <span class="legend-item"><span class="micro-sq sq-leased"></span>独占</span>
          <span class="legend-item"><span class="micro-sq sq-inefficient"></span>低效</span>
          <span class="legend-item"><span class="micro-sq sq-shareable"></span>共享</span>
          <span class="legend-item"><span class="micro-sq sq-high-load"></span>高载</span>
          <span class="legend-item"><span class="micro-sq sq-saturated"></span>饱和</span>
          <span class="legend-item"><span class="micro-sq sq-monitor-legend"></span>仅监控</span>
        </div>
        <span class="legend-source mono">${a2 ? 'A2 4s 缓存' : '实时探针'}</span>
      </footer>
    `
  }

  /* ========================================================================
     Keyed In-Place DOM Morphing (Zero Flicker, Preserves Scroll & Details)
     ======================================================================== */
  function getNodeKey(node) {
    if (!node || node.nodeType !== 1) return null
    return (
      node.getAttribute('data-morph-key') ||
      node.getAttribute('data-detail-key') ||
      node.getAttribute('data-host-id') ||
      node.id ||
      null
    )
  }

  function syncAttributes(existing, next) {
    const isDetails = existing.tagName === 'DETAILS'
    const isRefreshBtn =
      existing.tagName === 'BUTTON' && existing.getAttribute('data-action') === 'refresh'

    const existingAttrs = existing.attributes
    for (let i = existingAttrs.length - 1; i >= 0; i--) {
      const name = existingAttrs[i].name
      if (isDetails && name === 'open') continue
      if (isRefreshBtn && name === 'disabled') continue
      if (!next.hasAttribute(name)) {
        existing.removeAttribute(name)
      }
    }

    const nextAttrs = next.attributes
    for (let i = 0; i < nextAttrs.length; i++) {
      const { name, value } = nextAttrs[i]
      if (isDetails && name === 'open') continue
      if (isRefreshBtn && name === 'disabled') continue
      if (existing.getAttribute(name) !== value) {
        existing.setAttribute(name, value)
      }
    }

    if (isDetails) {
      const detailKey = existing.getAttribute('data-detail-key')
      const desiredOpen = detailKey ? Boolean(state.openDetails[detailKey]) : next.hasAttribute('open')
      if (existing.open !== desiredOpen) {
        existing.open = desiredOpen
      }
    }

    if (isRefreshBtn) {
      existing.disabled = Boolean(state.loading)
    }
  }

  function morphElement(existing, next) {
    syncAttributes(existing, next)
    morphChildren(existing, next)
  }

  function morphChildren(parent, nextParent) {
    const nextNodes = Array.from(nextParent.childNodes)
    const nextKeySet = new Set()
    for (let i = 0; i < nextNodes.length; i++) {
      const k = getNodeKey(nextNodes[i])
      if (k) nextKeySet.add(k)
    }

    const keyedExisting = new Map()
    for (let child = parent.firstChild; child; child = child.nextSibling) {
      const k = getNodeKey(child)
      if (k && !keyedExisting.has(k)) {
        keyedExisting.set(k, child)
      }
    }

    let cursor = parent.firstChild
    for (let i = 0; i < nextNodes.length; i++) {
      const nextChild = nextNodes[i]
      const nextKey = getNodeKey(nextChild)

      if (nextKey && keyedExisting.has(nextKey)) {
        const match = keyedExisting.get(nextKey)
        keyedExisting.delete(nextKey)
        if (match.tagName === nextChild.tagName) {
          if (match === cursor) {
            cursor = cursor.nextSibling
          } else {
            parent.insertBefore(match, cursor)
          }
          morphElement(match, nextChild)
          continue
        }
      }

      while (cursor) {
        const cursorKey = getNodeKey(cursor)
        if (!cursorKey || nextKeySet.has(cursorKey)) break
        const toRemove = cursor
        cursor = cursor.nextSibling
        parent.removeChild(toRemove)
      }

      if (cursor && !getNodeKey(cursor) && cursor.nodeType === nextChild.nodeType) {
        if (nextChild.nodeType === 3) {
          if (cursor.nodeValue !== nextChild.nodeValue) {
            cursor.nodeValue = nextChild.nodeValue
          }
          cursor = cursor.nextSibling
          continue
        }
        if (nextChild.nodeType === 1 && cursor.tagName === nextChild.tagName) {
          morphElement(cursor, nextChild)
          cursor = cursor.nextSibling
          continue
        }
      }

      parent.insertBefore(nextChild, cursor)
    }

    while (cursor) {
      const toRemove = cursor
      cursor = cursor.nextSibling
      parent.removeChild(toRemove)
    }
  }

  function morphHtml(root, html) {
    const tpl = document.createElement('template')
    tpl.innerHTML = html
    morphChildren(root, tpl.content)
  }

  function syncLoadingUi() {
    const btn = document.querySelector('#app button[data-action="refresh"]')
    if (!btn) return
    btn.disabled = Boolean(state.loading)
    const icon = btn.querySelector('.refresh-icon')
    if (icon) icon.classList.toggle('icon-spin', Boolean(state.loading))
  }

  function computeRenderSig() {
    const snap = state.snapshot
    const expandedKey = Object.keys(state.expandedHosts)
      .filter((k) => state.expandedHosts[k])
      .sort()
      .join(',')
    const hostSummary =
      snap && Array.isArray(snap.hosts)
        ? snap.hosts.map((h) => `${h.id}:${h.online ? 1 : 0}:${h.collectedAt}`).join('|')
        : ''
    return JSON.stringify([
      snap ? snap.collectedAt : null,
      snap ? snap.refreshIntervalSec : null,
      hostSummary,
      state.error || '',
      state.filterOpen,
      state.filterMode,
      state.sortMode,
      state.paused,
      expandedKey
    ])
  }

  function render(forceRender) {
    const root = document.getElementById('app')
    if (!root) return

    if (!state.snapshot) {
      if (state.error) {
        const errSig = `err:${state.error}`
        if (!forceRender && state.lastRenderSig === errSig) {
          syncLoadingUi()
          return
        }
        state.lastRenderSig = errSig
        morphHtml(
          root,
          `
          <div class="boot-state" data-morph-key="boot-error">
            <div class="boot-title t-danger">采集失败</div>
            <div class="boot-sub">${escapeHtml(state.error)}</div>
            <button type="button" class="icon-btn" data-action="refresh">重试刷新</button>
          </div>
          `
        )
        syncLoadingUi()
      }
      return
    }

    const snap = state.snapshot
    const hosts = snap.hosts || []
    const sig = computeRenderSig()
    if (!forceRender && sig === state.lastRenderSig) {
      syncLoadingUi()
      return
    }
    state.lastRenderSig = sig

    const visibleHosts = orderAndFilterHosts(hosts)
    const listHtml =
      visibleHosts.length > 0
        ? visibleHosts.map((h) => renderHostItem(h, hosts)).join('')
        : `<div class="empty-state">当前筛选条件下无匹配节点</div>`

    morphHtml(
      root,
      `
      ${renderTopbar(snap, hosts)}
      ${renderFilterDrawer(snap, hosts)}
      ${renderStatusBanner(hosts)}
      ${state.error ? `<div class="error-strip" data-morph-key="err-strip">${escapeHtml(state.error)}</div>` : ''}
      <main class="host-list" data-morph-key="host-list">
        ${listHtml}
      </main>
      ${renderLegendBar(hosts)}
      `
    )
    syncLoadingUi()
  }

  async function fetchSnapshot(force) {
    if (!window.orca || !window.orca.plugin || typeof window.orca.plugin.request !== 'function') {
      state.error = 'Orca plugin worker bridge unavailable'
      render()
      return
    }
    state.loading = true
    syncLoadingUi()

    try {
      const snap = await window.orca.plugin.request(
        'resources.snapshot',
        { force: Boolean(force) },
        { timeoutMs: REQUEST_TIMEOUT_MS }
      )
      if (!state.paused || force || !state.snapshot) {
        state.snapshot = snap
        state.error = null
        writeCachedSnapshot(snap)
      }
      scheduleWatchdog(snap && snap.refreshIntervalSec)
    } catch (err) {
      state.error = err && err.message ? err.message : String(err)
    } finally {
      state.loading = false
      render()
      syncLoadingUi()
    }
  }

  function clearWatchdog() {
    if (state.watchdogTimer) {
      clearTimeout(state.watchdogTimer)
      state.watchdogTimer = null
    }
  }

  function scheduleWatchdog(intervalSec) {
    clearWatchdog()
    if (state.paused || document.visibilityState === 'hidden') return
    const sec = Number(intervalSec) || (state.snapshot && state.snapshot.refreshIntervalSec) || 15
    const watchdogMs = Math.max(25000, Math.round(sec * 2500))
    state.watchdogTimer = setTimeout(() => {
      state.watchdogTimer = null
      if (document.visibilityState === 'hidden' || state.paused || state.loading) return
      void fetchSnapshot(false)
    }, watchdogMs)
  }

  function bindEvents() {
    const root = document.getElementById('app')
    if (!root) return

    root.addEventListener('click', (ev) => {
      const target =
        ev.target && ev.target.closest
          ? ev.target.closest('button, [data-toggle-host], [data-filter-mode], [data-sort-mode]')
          : null
      if (!target) return

      const action = target.getAttribute('data-action')
      if (action === 'refresh') {
        void fetchSnapshot(true)
        return
      }
      if (action === 'toggle-filter') {
        state.filterOpen = !state.filterOpen
        render()
        return
      }
      if (action === 'toggle-pause') {
        state.paused = !state.paused
        if (state.paused) {
          clearWatchdog()
          render()
        } else {
          render()
          scheduleWatchdog(state.snapshot && state.snapshot.refreshIntervalSec)
          void fetchSnapshot(false)
        }
        return
      }
      if (action === 'toggle-all-expand') {
        const hosts = (state.snapshot && state.snapshot.hosts) || []
        const anyExpanded = hosts.some((h) => Boolean(state.expandedHosts[h.id]))
        for (const h of hosts) {
          state.expandedHosts[h.id] = !anyExpanded
        }
        render()
        return
      }

      const toggleHostId = target.getAttribute('data-toggle-host')
      if (toggleHostId) {
        state.expandedHosts[toggleHostId] = !state.expandedHosts[toggleHostId]
        render()
        return
      }

      const fMode = target.getAttribute('data-filter-mode')
      if (fMode) {
        state.filterMode = fMode
        render()
        return
      }

      const sMode = target.getAttribute('data-sort-mode')
      if (sMode) {
        state.sortMode = sMode
        render()
      }
    })

    root.addEventListener(
      'toggle',
      (ev) => {
        const detailsEl = ev.target
        if (!detailsEl || detailsEl.tagName !== 'DETAILS') return
        const key = detailsEl.getAttribute('data-detail-key')
        if (key) state.openDetails[key] = Boolean(detailsEl.open)
      },
      true
    )

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        clearWatchdog()
      } else if (!state.paused) {
        void fetchSnapshot(false)
        scheduleWatchdog(state.snapshot && state.snapshot.refreshIntervalSec)
      }
    })

    if (window.orca && window.orca.plugin && typeof window.orca.plugin.on === 'function') {
      window.orca.plugin.on('resources.updated', (snap) => {
        if (!snap || typeof snap !== 'object') return
        if (state.paused) return
        state.snapshot = snap
        state.error = null
        writeCachedSnapshot(snap)
        if (document.visibilityState !== 'hidden') {
          scheduleWatchdog(snap.refreshIntervalSec)
        }
        render()
      })
      window.orca.plugin.on('ui.view', (payload) => {
        if (!payload || typeof payload !== 'object') return
        if (typeof payload.view === 'string' && payload.view) {
          if (payload.view === 'all') {
            for (const k of Object.keys(state.expandedHosts)) {
              state.expandedHosts[k] = false
            }
          } else {
            state.expandedHosts[payload.view] = true
          }
        }
        render()
      })
    }

    if (window.orca && typeof window.orca.on === 'function') {
      window.orca.on('theme', () => {
        // html.dark / light theme tokens update automatically
      })
    }
  }

  bindEvents()
  const cachedSnapshot = readCachedSnapshot()
  if (cachedSnapshot) {
    state.snapshot = cachedSnapshot
    render(true)
  }
  void fetchSnapshot(false)
})()
