;(function () {
  'use strict'

  const REQUEST_TIMEOUT_MS = 20000

  const state = {
    snapshot: null,
    loading: false,
    error: null,
    selectedView: 'all', // 'all' | host.id
    gpuViewModes: Object.create(null), // host.id -> 'cards' | 'table'
    openDetails: Object.create(null), // detailKey -> boolean
    paused: false,
    watchdogTimer: null,
    lastRenderSig: ''
  }

  function escapeHtml(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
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

  function fmtGiBPair(usedBytes, totalBytes) {
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) return '--'
    const u = usedBytes / 1073741824
    const t = totalBytes / 1073741824
    if (t >= 1024) return `${u.toFixed(0)} GB / ${(t / 1024).toFixed(1)} TB`
    const uStr = u >= 10 ? u.toFixed(1).replace(/\.0$/, '') : u.toFixed(2)
    const tStr = t >= 10 ? t.toFixed(0) : t.toFixed(1)
    return `${uStr} / ${tStr} GB`
  }

  function fmtMiBToGB(mib) {
    return (mib / 1024).toFixed(1)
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

  function hostSeverity(host) {
    if (!host.online) return 'danger'
    if (host.alerts && host.alerts.some((a) => a.severity === 'danger')) return 'danger'
    if (host.alerts && host.alerts.some((a) => a.severity === 'warn')) return 'warn'
    return 'ok'
  }

  function clampPct(n) {
    return Math.max(0, Math.min(100, Number(n) || 0))
  }

  function gpuBadgeClass(stateName) {
    if (stateName === 'saturated') return 'badge-saturated'
    if (stateName === 'high_load') return 'badge-high-load'
    if (stateName === 'shareable') return 'badge-shareable'
    if (stateName === 'inefficient') return 'badge-inefficient'
    return 'badge-idle'
  }

  function gpuDotClass(stateName) {
    if (stateName === 'saturated') return 'dot-saturated'
    if (stateName === 'high_load') return 'dot-high-load'
    if (stateName === 'shareable') return 'dot-shareable'
    if (stateName === 'inefficient') return 'dot-inefficient'
    return 'dot-idle'
  }

  function gpuBarClass(stateName) {
    if (stateName === 'saturated') return 'c-saturated'
    if (stateName === 'high_load') return 'c-high-load'
    if (stateName === 'shareable') return 'c-shareable'
    if (stateName === 'inefficient') return 'c-inefficient'
    return 'c-idle'
  }

  function countGpuStates(gpus) {
    const counts = {
      total: gpus.length,
      idle: 0,
      inefficient: 0,
      shareable: 0,
      highLoad: 0,
      saturated: 0,
      schedulable: 0
    }
    for (const g of gpus) {
      if (g.state === 'idle') counts.idle++
      else if (g.state === 'inefficient') counts.inefficient++
      else if (g.state === 'shareable') counts.shareable++
      else if (g.state === 'high_load') counts.highLoad++
      else if (g.state === 'saturated') counts.saturated++
    }
    counts.schedulable = counts.idle + counts.shareable
    return counts
  }

  function formatGpuDist(counts) {
    const parts = []
    if (counts.idle > 0) parts.push(`${counts.idle}空闲`)
    if (counts.shareable > 0) parts.push(`${counts.shareable}可共享`)
    if (counts.inefficient > 0) parts.push(`${counts.inefficient}低效`)
    if (counts.highLoad > 0) parts.push(`${counts.highLoad}高负载`)
    if (counts.saturated > 0) parts.push(`${counts.saturated}饱和`)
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

  function renderTopbar(snap) {
    const hosts = snap.hosts || []
    const intervalSec = snap.refreshIntervalSec || 15
    const subtitle = `更新 ${fmtTime(snap.collectedAt)} · ${hosts.filter((h) => h.online).length}/${hosts.length} 台在线`
    const overviewLabel = hosts.length >= 3 ? '多机总览' : hosts.length === 2 ? '双机总览' : '总览'

    const compactTabs = hosts.length >= 4
    const tabsHtml = [
      `<button class="tab-btn ${state.selectedView === 'all' ? 'active' : ''}" data-morph-key="tab:all" data-view="all">${overviewLabel}</button>`
    ]
    for (const h of hosts) {
      const sev = hostSeverity(h)
      const dotCls = sev === 'danger' ? 'dot-danger' : sev === 'warn' ? 'dot-warn' : 'dot-ok'
      const gpuSuffix =
        h.nvidiaGpus && h.nvidiaGpus.length > 0
          ? compactTabs
            ? ` (${h.nvidiaGpus.length})`
            : ` (${h.nvidiaGpus.length}GPU)`
          : ''
      tabsHtml.push(
        `<button class="tab-btn ${state.selectedView === h.id ? 'active' : ''}" data-morph-key="tab:${escapeHtml(h.id)}" data-view="${escapeHtml(h.id)}"><span class="dot ${dotCls}"></span>${escapeHtml(h.label)}${escapeHtml(gpuSuffix)}</button>`
      )
    }

    return `
      <div class="topbar" data-morph-key="topbar">
        <div class="topbar-row">
          <div class="title-wrap">
            <h1>Host Resources</h1>
            <div class="subtitle mono">${escapeHtml(subtitle)}</div>
          </div>
          <div class="controls">
            <button class="ctrl-btn ${state.paused ? 'paused' : ''}" data-action="toggle-pause" title="${state.paused ? '点击恢复自动轮询' : '点击暂停自动轮询'}">
              ${state.paused ? '⏸ 已暂停' : `⏱ ${intervalSec}s`}
            </button>
            <button class="ctrl-btn" data-action="refresh" ${state.loading ? 'disabled' : ''} title="立即强制刷新全部主机">
              <span class="refresh-icon ${state.loading ? 'icon-spin' : ''}">↻</span><span class="refresh-label">${state.loading ? '采集中' : '刷新'}</span>
            </button>
          </div>
        </div>
        <div class="tabs ${compactTabs ? 'tabs-compact' : ''}" role="tablist">${tabsHtml.join('')}</div>
      </div>
    `
  }

  function renderClusterSummary(hosts) {
    const gpuHosts = hosts.filter((h) => h.online && h.nvidiaGpus && h.nvidiaGpus.length > 0)
    if (gpuHosts.length < 2) return ''

    const allGpus = gpuHosts.flatMap((h) => h.nvidiaGpus || [])
    const counts = countGpuStates(allGpus)
    if (counts.total === 0) return ''

    const usedMiB = allGpus.reduce((s, g) => s + g.usedMiB, 0)
    const totalMiB = allGpus.reduce((s, g) => s + g.totalMiB, 0)
    const vramPct = totalMiB > 0 ? ((usedMiB / totalMiB) * 100).toFixed(0) : '0'
    const pct = (n) => ((n / counts.total) * 100).toFixed(2)

    const pills = [
      `<span class="badge mono" title="完全空闲 + 活跃计算·可尝试共享">可调度 ${counts.schedulable}/${counts.total}</span>`
    ]
    if (counts.idle > 0) {
      pills.push(`<span class="badge badge-idle"><span class="dot dot-idle"></span>${counts.idle} 完全空闲</span>`)
    }
    if (counts.shareable > 0) {
      pills.push(`<span class="badge badge-shareable"><span class="dot dot-shareable"></span>${counts.shareable} 可共享</span>`)
    }
    if (counts.inefficient > 0) {
      pills.push(`<span class="badge badge-inefficient"><span class="dot dot-inefficient"></span>${counts.inefficient} 低效</span>`)
    }
    if (counts.highLoad > 0) {
      pills.push(`<span class="badge badge-high-load"><span class="dot dot-high-load"></span>${counts.highLoad} 高负载</span>`)
    }
    if (counts.saturated > 0) {
      pills.push(`<span class="badge badge-saturated"><span class="dot dot-saturated"></span>${counts.saturated} 饱和</span>`)
    }

    return `
      <div class="panel cluster-banner" data-morph-key="cluster-banner">
        <div class="cluster-banner-head">
          <div class="cluster-banner-title">
            <span>集群 GPU 总览</span>
            <span class="badge mono">${gpuHosts.length} 机 · ${counts.total} 卡</span>
          </div>
          <div class="cluster-banner-meta mono">
            <span>显存 ${(usedMiB / 1024).toFixed(0)} / ${(totalMiB / 1024).toFixed(0)} GB (${vramPct}%)</span>
          </div>
        </div>
        <div class="cluster-bar" title="${escapeHtml(formatGpuDist(counts))}">
          ${counts.idle > 0 ? `<div class="bar-fill c-idle" style="width:${pct(counts.idle)}%"></div>` : ''}
          ${counts.shareable > 0 ? `<div class="bar-fill c-shareable" style="width:${pct(counts.shareable)}%"></div>` : ''}
          ${counts.inefficient > 0 ? `<div class="bar-fill c-inefficient" style="width:${pct(counts.inefficient)}%"></div>` : ''}
          ${counts.highLoad > 0 ? `<div class="bar-fill c-high-load" style="width:${pct(counts.highLoad)}%"></div>` : ''}
          ${counts.saturated > 0 ? `<div class="bar-fill c-saturated" style="width:${pct(counts.saturated)}%"></div>` : ''}
        </div>
        <div class="cluster-pills">${pills.join('')}</div>
      </div>
    `
  }

  function renderKpis(hosts) {
    const cards = []
    const isMultiHost = hosts.length >= 3
    const compactLocalMac = hosts.length >= 6

    for (const h of hosts) {
      if (!h.online) {
        cards.push(`
          <div class="panel kpi-card kpi-card-link" data-view="${escapeHtml(h.id)}" title="点击查看 ${escapeHtml(h.label)} 详情">
            <div class="kpi-label"><span>${escapeHtml(h.label)}</span><span class="dot dot-danger"></span></div>
            <div class="kpi-val mono text-danger">离线</div>
            <div class="kpi-sub">${escapeHtml(h.error || 'SSH 不可达')}</div>
          </div>
        `)
        continue
      }

      if (h.platform === 'macos') {
        const cpuDot = h.cpu && h.cpu.usagePct >= 85 ? 'dot-warn' : 'dot-ok'
        const memWarn = h.alerts.some((a) => a.title.includes('内存'))
        if (isMultiHost && (!h.isLocal || compactLocalMac)) {
          const sev = hostSeverity(h)
          const dotCls = sev === 'danger' ? 'dot-danger' : sev === 'warn' ? 'dot-warn' : 'dot-ok'
          const gpuPart = h.appleGpu ? ` · GPU ${h.appleGpu.deviceUtilPct}%` : ''
          const pressurePart =
            h.memory && h.memory.pressureFreePct !== undefined
              ? `可用 ${h.memory.pressureFreePct}%`
              : ''
          const swapPart =
            h.memory && h.memory.swapTotalBytes > 0 ? `Swap ${Math.round(h.memory.swapUsedPct)}%` : ''
          cards.push(`
            <div class="panel kpi-card kpi-card-link" data-view="${escapeHtml(h.id)}" title="点击查看 ${escapeHtml(h.label)} 详情">
              <div class="kpi-label"><span>${escapeHtml(h.label)}</span><span class="dot ${dotCls}"></span></div>
              <div class="kpi-val-row">
                <div class="kpi-val mono">${h.cpu ? `CPU ${h.cpu.usagePct.toFixed(0)}%` : '--'}</div>
                <span class="badge kpi-pill mono">${h.memory ? escapeHtml(fmtGiBPair(h.memory.usedBytes, h.memory.totalBytes)) : '--'}</span>
              </div>
              <div class="kpi-sub">${escapeHtml([pressurePart, swapPart].filter(Boolean).join(' · ') + gpuPart)}</div>
              <div class="kpi-sub kpi-sub-secondary mono">${h.cpu ? `${h.cpu.cores}核 · Load ${h.cpu.loadAvg[0].toFixed(1)}/${h.cpu.loadAvg[1].toFixed(1)}` : ''}</div>
            </div>
          `)
          continue
        }

        cards.push(`
          <div class="panel kpi-card kpi-card-link" data-view="${escapeHtml(h.id)}" title="点击查看 ${escapeHtml(h.label)} 详情">
            <div class="kpi-label"><span>${escapeHtml(h.label)} CPU</span><span class="dot ${cpuDot}"></span></div>
            <div class="kpi-val mono">${h.cpu ? h.cpu.usagePct.toFixed(1) + '%' : '--'}</div>
            <div class="kpi-sub">${h.cpu ? `${h.cpu.cores}核 · Load ${h.cpu.loadAvg[0].toFixed(1)}/${h.cpu.loadAvg[1].toFixed(1)}` : ''}</div>
          </div>
        `)
        const gpuPart = h.appleGpu ? ` · GPU ${h.appleGpu.deviceUtilPct}%` : ''
        const pressurePart =
          h.memory && h.memory.pressureFreePct !== undefined
            ? `可用 ${h.memory.pressureFreePct}%`
            : ''
        const swapPart =
          h.memory && h.memory.swapTotalBytes > 0 ? `Swap ${Math.round(h.memory.swapUsedPct)}%` : ''
        cards.push(`
          <div class="panel kpi-card kpi-card-link" data-view="${escapeHtml(h.id)}" title="点击查看 ${escapeHtml(h.label)} 详情">
            <div class="kpi-label"><span>${escapeHtml(h.label)} 内存${h.appleGpu ? ' / GPU' : ''}</span><span class="dot ${memWarn ? 'dot-warn' : 'dot-ok'}"></span></div>
            <div class="kpi-val mono">${h.memory ? fmtGiBPair(h.memory.usedBytes, h.memory.totalBytes) : '--'}</div>
            <div class="kpi-sub">${escapeHtml([pressurePart, swapPart].filter(Boolean).join(' · ') + gpuPart)}</div>
          </div>
        `)
      } else {
        const cpuMemSev = hostSeverity(h)
        const cpuDot = cpuMemSev === 'danger' ? 'dot-danger' : cpuMemSev === 'warn' ? 'dot-warn' : 'dot-ok'
        const hasGpus = Boolean(h.nvidiaGpus && h.nvidiaGpus.length > 0)

        if (isMultiHost && hasGpus) {
          const gpus = h.nvidiaGpus
          const usedMiB = gpus.reduce((s, g) => s + g.usedMiB, 0)
          const totalMiB = gpus.reduce((s, g) => s + g.totalMiB, 0)
          const counts = countGpuStates(gpus)
          const modelShort = shortGpuModel(gpus[0].name)
          const gpuDotCls =
            counts.idle > 0
              ? 'dot-idle'
              : counts.shareable > 0
                ? 'dot-shareable'
                : counts.inefficient > 0
                  ? 'dot-inefficient'
                  : counts.highLoad > 0
                    ? 'dot-high-load'
                    : 'dot-saturated'
          const pillCls =
            counts.idle > 0
              ? 'badge-idle'
              : counts.shareable > 0
                ? 'badge-shareable'
                : counts.inefficient > 0
                  ? 'badge-inefficient'
                  : counts.highLoad > 0
                    ? 'badge-high-load'
                    : 'badge-saturated'
          const cpuSummary = h.cpu ? `CPU ${h.cpu.usagePct.toFixed(0)}%` : ''
          const memSummary = h.memory
            ? `RAM ${h.memory.usedPct.toFixed(0)}% (${fmtGiB(h.memory.usedBytes)}/${fmtGiB(h.memory.totalBytes)})`
            : ''
          const kpiTooltip = `${h.label} (${gpus.length}×${modelShort}) · 可调度 ${counts.schedulable}/${counts.total} (${counts.idle} 完全空闲 + ${counts.shareable} 可尝试共享) · ${counts.inefficient} 低效占卡 · ${counts.highLoad} 高负载 · ${counts.saturated} 饱和 · ${[cpuSummary, memSummary].filter(Boolean).join(' · ')}`

          cards.push(`
            <div class="panel kpi-card kpi-card-link" data-view="${escapeHtml(h.id)}" title="${escapeHtml(kpiTooltip)}">
              <div class="kpi-label">
                <span>${escapeHtml(h.label)} · ${gpus.length}×${escapeHtml(modelShort)}</span>
                <span class="dot ${gpuDotCls}"></span>
              </div>
              <div class="kpi-val-row">
                <div class="kpi-val mono">${(usedMiB / 1024).toFixed(0)} / ${(totalMiB / 1024).toFixed(0)} GB</div>
                <span class="badge kpi-pill mono ${pillCls}">可调 ${counts.schedulable}/${counts.total}</span>
              </div>
              <div class="kpi-sub">${escapeHtml(formatGpuDist(counts))}</div>
              <div class="kpi-sub kpi-sub-secondary mono">${escapeHtml([cpuSummary, memSummary].filter(Boolean).join(' · '))}</div>
            </div>
          `)
          continue
        }

        cards.push(`
          <div class="panel kpi-card kpi-card-link" data-view="${escapeHtml(h.id)}" title="点击查看 ${escapeHtml(h.label)} 详情">
            <div class="kpi-label"><span>${escapeHtml(h.label)} CPU / 内存</span><span class="dot ${cpuDot}"></span></div>
            <div class="kpi-val mono">${h.cpu ? h.cpu.usagePct.toFixed(1) + '%' : '--'} / ${h.memory ? h.memory.usedPct.toFixed(1) + '%' : '--'}</div>
            <div class="kpi-sub">${h.cpu ? `${h.cpu.cores}核` : ''}${h.memory ? ` · RAM ${fmtGiB(h.memory.usedBytes)}/${fmtGiB(h.memory.totalBytes)}` : ''}</div>
          </div>
        `)
        if (hasGpus) {
          const usedMiB = h.nvidiaGpus.reduce((s, g) => s + g.usedMiB, 0)
          const totalMiB = h.nvidiaGpus.reduce((s, g) => s + g.totalMiB, 0)
          const counts = countGpuStates(h.nvidiaGpus)
          const gpuDotCls =
            counts.idle > 0
              ? 'dot-idle'
              : counts.shareable > 0
                ? 'dot-shareable'
                : counts.inefficient > 0
                  ? 'dot-inefficient'
                  : counts.highLoad > 0
                    ? 'dot-high-load'
                    : 'dot-saturated'
          const kpiTooltip = `可调度 ${counts.schedulable}/${counts.total} (${counts.idle} 完全空闲 + ${counts.shareable} 活跃计算·可尝试共享) · ${counts.inefficient} 低效占卡 · ${counts.highLoad} 高负载计算 · ${counts.saturated} 资源饱和`
          cards.push(`
            <div class="panel kpi-card kpi-card-link" data-view="${escapeHtml(h.id)}" title="${escapeHtml(kpiTooltip)}">
              <div class="kpi-label"><span>${escapeHtml(h.label)} ${h.nvidiaGpus.length}×GPU 显存</span><span class="dot ${gpuDotCls}"></span></div>
              <div class="kpi-val mono">${(usedMiB / 1024).toFixed(0)} / ${(totalMiB / 1024).toFixed(0)} GB</div>
              <div class="kpi-sub">${escapeHtml(formatGpuDist(counts))}</div>
            </div>
          `)
        }
      }
    }
    const gridCls = cards.length === 3 || cards.length === 6 ? 'kpi-grid kpi-grid-3' : 'kpi-grid'
    return `${renderClusterSummary(hosts)}<div class="${gridCls}" data-morph-key="kpi-grid">${cards.join('')}</div>`
  }

  function renderAlerts(alerts) {
    if (!alerts || alerts.length === 0) return ''
    const chips = alerts.map((a) => {
      const dotCls = a.severity === 'danger' ? 'dot-danger' : a.severity === 'warn' ? 'dot-warn' : 'dot-info'
      return `
        <div class="alert-chip sev-${escapeHtml(a.severity)}">
          <span class="dot ${dotCls}"></span>
          <span><strong>${escapeHtml(a.title)}：</strong>${escapeHtml(a.detail)}</span>
        </div>
      `
    })
    return `<div class="alerts" data-morph-key="alerts">${chips.join('')}</div>`
  }

  function renderDetailsSection(host) {
    const detailKey = `details:${host.id}`
    const isOpen = Boolean(state.openDetails[detailKey])
    const hasProcs =
      (host.topMemProcesses && host.topMemProcesses.length > 0) ||
      (host.topCpuProcesses && host.topCpuProcesses.length > 0)
    const hasDisks = host.disks && host.disks.length > 0
    if (!hasProcs && !hasDisks) return ''

    const memRows = (host.topMemProcesses || [])
      .map(
        (p) => `
        <tr>
          <td title="${escapeHtml(p.user + ' · PID ' + p.pid)}">${escapeHtml(p.name)}</td>
          <td class="right mono">${escapeHtml(fmtGiB(p.rssBytes))}</td>
          <td class="right mono">${p.memPct.toFixed(1)}%</td>
        </tr>`
      )
      .join('')

    const cpuRows = (host.topCpuProcesses || [])
      .map(
        (p) => `
        <tr>
          <td title="${escapeHtml(p.user + ' · PID ' + p.pid)}">${escapeHtml(p.name)}</td>
          <td class="right mono">${p.cpuPct.toFixed(1)}%</td>
          <td class="right mono">${escapeHtml(fmtGiB(p.rssBytes))}</td>
        </tr>`
      )
      .join('')

    const diskRows = (host.disks || [])
      .map(
        (d) => `
        <tr>
          <td class="mono">${escapeHtml(d.mount)}</td>
          <td class="right mono ${d.usedPct >= 90 ? 'text-danger' : d.usedPct >= 85 ? 'text-warn' : ''}">${d.usedPct}%</td>
          <td class="right mono">${escapeHtml(fmtGiB(d.availBytes))} 余</td>
          <td class="right mono">${escapeHtml(fmtGiB(d.totalBytes))}</td>
        </tr>`
      )
      .join('')

    return `
      <details data-detail-key="${escapeHtml(detailKey)}" ${isOpen ? 'open' : ''}>
        <summary>展开 ${escapeHtml(host.label)} Top 进程与磁盘明细</summary>
        <div class="details-grid">
          ${
            memRows
              ? `<div class="subcard table-wrap">
                  <div class="subcard-title" style="margin-bottom:6px;">内存 Top 进程</div>
                  <table>
                    <thead><tr><th>进程</th><th class="right">RSS</th><th class="right">占比</th></tr></thead>
                    <tbody>${memRows}</tbody>
                  </table>
                </div>`
              : ''
          }
          ${
            cpuRows
              ? `<div class="subcard table-wrap">
                  <div class="subcard-title" style="margin-bottom:6px;">CPU Top 进程</div>
                  <table>
                    <thead><tr><th>进程</th><th class="right">CPU</th><th class="right">RSS</th></tr></thead>
                    <tbody>${cpuRows}</tbody>
                  </table>
                </div>`
              : ''
          }
        </div>
        ${
          diskRows
            ? `<div class="subcard table-wrap" style="margin-top:8px;">
                <div class="subcard-title" style="margin-bottom:6px;">磁盘空间</div>
                <table>
                  <thead><tr><th>挂载点</th><th class="right">已用%</th><th class="right">可用</th><th class="right">总计</th></tr></thead>
                  <tbody>${diskRows}</tbody>
                </table>
              </div>`
            : ''
        }
      </details>
    `
  }

  function renderMacHost(host) {
    const cpu = host.cpu
    const mem = host.memory
    const gpu = host.appleGpu
    const rootDisk =
      host.disks.find((d) => d.mount === '/System/Volumes/Data') ||
      host.disks.find((d) => d.mount === '/')
    const diskBadge = rootDisk
      ? `<span class="badge mono">${escapeHtml(rootDisk.mount === '/System/Volumes/Data' ? '数据盘' : '/')} ${rootDisk.usedPct}%（余 ${escapeHtml(fmtGiB(rootDisk.availBytes))}）</span>`
      : ''

    const wiredPct = mem && mem.totalBytes > 0 ? clampPct(((mem.wiredBytes || 0) / mem.totalBytes) * 100) : 0
    const compPct = mem && mem.totalBytes > 0 ? clampPct(((mem.compressedBytes || 0) / mem.totalBytes) * 100) : 0
    const activePct = mem ? clampPct(mem.usedPct - wiredPct - compPct) : 0

    const gpuInUsePct =
      gpu && mem && mem.totalBytes > 0 ? clampPct((gpu.inUseBytes / mem.totalBytes) * 100) : 0
    const gpuAllocExtraPct =
      gpu && mem && mem.totalBytes > 0
        ? clampPct(((Math.max(0, gpu.allocBytes - gpu.inUseBytes)) / mem.totalBytes) * 100)
        : 0

    return `
      <section class="panel" data-host-id="${escapeHtml(host.id)}">
        <div class="section-head">
          <div class="section-title">
            <span>${escapeHtml(host.label)}</span>
            <span class="badge mono">${escapeHtml(host.hostname)}</span>
            ${host.connectedVia && host.connectedVia !== 'local' ? `<span class="badge mono">via ${escapeHtml(host.connectedVia)}</span>` : '<span class="badge">本机</span>'}
          </div>
          ${diskBadge}
        </div>

        <div class="metrics-grid ${gpu ? 'cols-3' : 'cols-2'}">
          ${
            cpu
              ? `<div class="subcard">
                  <div class="subcard-head">
                    <span class="subcard-title">CPU 使用率</span>
                    <span class="subcard-metric mono">${cpu.usagePct.toFixed(1)}%</span>
                  </div>
                  <div class="bar-row">
                    <div class="bar-meta">
                      <span>User ${(cpu.userPct || 0).toFixed(1)}% · Sys ${(cpu.sysPct || 0).toFixed(1)}%</span>
                      <span class="mono">Idle ${cpu.idlePct.toFixed(1)}%</span>
                    </div>
                    <div class="bar-track">
                      <div class="bar-fill c1" style="width:${clampPct(cpu.userPct)}%"></div>
                      <div class="bar-fill c3" style="width:${clampPct(cpu.sysPct)}%"></div>
                    </div>
                  </div>
                  <div class="kv-list">
                    <div class="kv"><span>芯片 / 核心</span><span class="mono">${cpu.cores}核 · ${escapeHtml(cpu.model)}</span></div>
                    <div class="kv"><span>Load (1/5/15m)</span><span class="mono">${cpu.loadAvg.map((v) => v.toFixed(2)).join(' / ')}</span></div>
                  </div>
                </div>`
              : ''
          }

          ${
            mem
              ? `<div class="subcard">
                  <div class="subcard-head">
                    <span class="subcard-title">统一内存 &amp; Swap</span>
                    <span class="subcard-metric mono">${mem.usedPct.toFixed(1)}%</span>
                  </div>
                  <div class="bar-row">
                    <div class="bar-meta">
                      <span>已用 ${escapeHtml(fmtGiB(mem.usedBytes))} / ${escapeHtml(fmtGiB(mem.totalBytes))}</span>
                      <span class="mono">${mem.pressureFreePct !== undefined ? `压力可用 ${mem.pressureFreePct}%` : ''}</span>
                    </div>
                    <div class="bar-track">
                      <div class="bar-fill c1" style="width:${wiredPct}%" title="Wired ${escapeHtml(fmtGiB(mem.wiredBytes || 0))}"></div>
                      <div class="bar-fill c4" style="width:${compPct}%" title="压缩 ${escapeHtml(fmtGiB(mem.compressedBytes || 0))}"></div>
                      <div class="bar-fill c2" style="width:${activePct}%" title="Active/Cache"></div>
                    </div>
                  </div>
                  ${
                    mem.swapTotalBytes > 0
                      ? `<div class="bar-row">
                          <div class="bar-meta">
                            <span>Swap 已用</span>
                            <span class="mono ${mem.swapUsedPct >= 75 ? 'text-warn' : ''}">${escapeHtml(fmtGiB(mem.swapUsedBytes))} / ${escapeHtml(fmtGiB(mem.swapTotalBytes))} (${mem.swapUsedPct.toFixed(0)}%)</span>
                          </div>
                          <div class="bar-track">
                            <div class="bar-fill ${mem.swapUsedPct >= 85 ? 'c5' : 'c3'}" style="width:${clampPct(mem.swapUsedPct)}%"></div>
                          </div>
                        </div>`
                      : ''
                  }
                  <div class="kv-list">
                    <div class="kv"><span>Wired / 压缩</span><span class="mono">${escapeHtml(fmtGiB(mem.wiredBytes || 0))} / ${escapeHtml(fmtGiB(mem.compressedBytes || 0))}</span></div>
                    <div class="kv"><span>完全空闲</span><span class="mono">${escapeHtml(fmtGiB(mem.freeBytes))}</span></div>
                  </div>
                </div>`
              : ''
          }

          ${
            gpu
              ? `<div class="subcard">
                  <div class="subcard-head">
                    <span class="subcard-title">${escapeHtml(gpu.model)} GPU</span>
                    <span class="subcard-metric mono">${gpu.deviceUtilPct}%</span>
                  </div>
                  <div class="bar-row">
                    <div class="bar-meta">
                      <span>Dev / Ren / Til</span>
                      <span class="mono">${gpu.deviceUtilPct}% / ${gpu.rendererUtilPct}% / ${gpu.tilerUtilPct}%</span>
                    </div>
                    <div class="bar-track">
                      <div class="bar-fill c4" style="width:${clampPct(gpu.deviceUtilPct)}%"></div>
                    </div>
                  </div>
                  <div class="bar-row">
                    <div class="bar-meta">
                      <span>统一显存</span>
                      <span class="mono">${escapeHtml(fmtGiB(gpu.inUseBytes))} 在用 / ${escapeHtml(fmtGiB(gpu.allocBytes))} 分配</span>
                    </div>
                    <div class="bar-track">
                      <div class="bar-fill c1" style="width:${gpuInUsePct}%"></div>
                      <div class="bar-fill c2" style="width:${gpuAllocExtraPct}%; opacity: 0.4"></div>
                    </div>
                  </div>
                  <div class="kv-list">
                    <div class="kv"><span>GPU 核心</span><span class="mono">${gpu.cores ? `${gpu.cores} 核 · Metal` : 'Apple Silicon GPU'}</span></div>
                    <div class="kv"><span>采集耗时</span><span class="mono">${host.durationMs} ms</span></div>
                  </div>
                </div>`
              : ''
          }
        </div>

        ${renderDetailsSection(host)}
      </section>
    `
  }

  function renderLinuxHost(host) {
    const cpu = host.cpu
    const mem = host.memory
    const gpus = host.nvidiaGpus || []
    const mode = state.gpuViewModes[host.id] || 'cards'
    const uptimeStr = fmtUptime(host.uptimeSec)
    const rootDisk = host.disks.find((d) => d.mount === '/')
    const dataDisk = host.disks.find((d) => d.mount === '/mnt/disk2') || host.disks.find((d) => d.mount.startsWith('/mnt/'))
    const highLoad = cpu && (cpu.loadAvg[0] >= Math.max(cpu.cores * 2.5, 32) || cpu.loadAvg[0] >= 150)

    const buffCachePct =
      mem && mem.totalBytes > 0 ? clampPct(((mem.buffCacheBytes || 0) / mem.totalBytes) * 100) : 0

    let gpuSectionHtml = ''
    if (gpus.length > 0) {
      const totalUsedMiB = gpus.reduce((s, g) => s + g.usedMiB, 0)
      const totalCapMiB = gpus.reduce((s, g) => s + g.totalMiB, 0)
      const totalPct = totalCapMiB > 0 ? ((totalUsedMiB / totalCapMiB) * 100).toFixed(1) : '0.0'
      const totalPower = gpus.reduce((s, g) => s + g.powerW, 0)
      const totalLimit = gpus.reduce((s, g) => s + g.powerLimitW, 0)
      const modelName = gpus[0].name.replace(/^NVIDIA\s+/i, '')
      const counts = countGpuStates(gpus)

      const distPills = [
        `<span class="badge mono" title="完全空闲 + 活跃计算·可尝试共享">可调度 ${counts.schedulable}/${counts.total}</span>`
      ]
      if (counts.idle > 0) {
        distPills.push(`<span class="badge badge-idle"><span class="dot dot-idle"></span>${counts.idle} 完全空闲</span>`)
      }
      if (counts.shareable > 0) {
        distPills.push(`<span class="badge badge-shareable"><span class="dot dot-shareable"></span>${counts.shareable} 可尝试共享</span>`)
      }
      if (counts.inefficient > 0) {
        distPills.push(`<span class="badge badge-inefficient"><span class="dot dot-inefficient"></span>${counts.inefficient} 低效占卡</span>`)
      }
      if (counts.highLoad > 0) {
        distPills.push(`<span class="badge badge-high-load"><span class="dot dot-high-load"></span>${counts.highLoad} 高负载</span>`)
      }
      if (counts.saturated > 0) {
        distPills.push(`<span class="badge badge-saturated"><span class="dot dot-saturated"></span>${counts.saturated} 资源饱和</span>`)
      }

      const cardsHtml = gpus
        .map((g) => {
          const badgeCls = gpuBadgeClass(g.state)
          const dotCls = gpuDotClass(g.state)
          const stateBarCls = gpuBarClass(g.state)
          const memUtilPct = Number.isFinite(g.memUtilPct) ? Math.round(g.memUtilPct) : 0
          const powerPct =
            Number.isFinite(g.powerPct) && g.powerPct > 0
              ? Math.round(g.powerPct)
              : g.powerLimitW > 0
                ? Math.round((g.powerW / g.powerLimitW) * 100)
                : 0
          const reason = g.statusReason || g.stateLabel
          const procTooltip = g.processes.length
            ? g.processes
                .map((p) => `[${p.user}] PID ${p.pid} ${p.name} (${(p.usedMiB / 1024).toFixed(1)}G)`)
                .join('\n')
            : '空闲'
          return `
            <div class="gpu-card ${escapeHtml(g.state)}" data-morph-key="gpu:${escapeHtml(host.id)}:${g.index}">
              <div class="gpu-head">
                <span class="gpu-id mono">GPU ${g.index}</span>
                <span class="gpu-head-meta mono ${g.tempC >= 82 ? 'text-danger' : ''}">${g.tempC}°C</span>
              </div>
              <div class="gpu-state-row">
                <span class="badge gpu-state-badge ${badgeCls}" title="${escapeHtml(reason)}"><span class="dot ${dotCls}"></span>${escapeHtml(g.stateLabel)}</span>
              </div>
              <div>
                <div class="bar-meta" title="算力 Util ${g.utilPct}% · 访存控制器 Util ${memUtilPct}%">
                  <span>算力 · 访存</span>
                  <span class="mono">${g.utilPct}% · ${memUtilPct}%</span>
                </div>
                <div class="bar-track"><div class="bar-fill ${stateBarCls}" style="width:${clampPct(g.utilPct)}%"></div></div>
                <div class="bar-track bar-thin" title="访存控制器利用率 ${memUtilPct}%"><div class="bar-fill c4" style="width:${clampPct(memUtilPct)}%"></div></div>
              </div>
              <div>
                <div class="bar-meta"><span>显存</span><span class="mono">${fmtMiBToGB(g.usedMiB)}/${(g.totalMiB / 1024).toFixed(0)}G (${g.memPct.toFixed(0)}%)</span></div>
                <div class="bar-track"><div class="bar-fill ${stateBarCls}" style="width:${clampPct(g.memPct)}%"></div></div>
              </div>
              <div class="gpu-stats mono">
                <span>功耗 ${Math.round(g.powerW)}/${Math.round(g.powerLimitW)}W</span>
                <span>${g.powerLimitW > 0 ? `${powerPct}%` : '--'}</span>
              </div>
              <div class="gpu-reason" title="${escapeHtml(reason)}">${escapeHtml(reason)}</div>
              <div class="gpu-proc" title="${escapeHtml(procTooltip)}">${escapeHtml(g.processSummary)}</div>
            </div>
          `
        })
        .join('')

      const tableRows = gpus
        .map((g) => {
          const badgeCls = gpuBadgeClass(g.state)
          const dotCls = gpuDotClass(g.state)
          const memUtilPct = Number.isFinite(g.memUtilPct) ? Math.round(g.memUtilPct) : 0
          const powerPct =
            Number.isFinite(g.powerPct) && g.powerPct > 0
              ? Math.round(g.powerPct)
              : g.powerLimitW > 0
                ? Math.round((g.powerW / g.powerLimitW) * 100)
                : 0
          const reason = g.statusReason || ''
          return `
            <tr data-morph-key="gpu-row:${escapeHtml(host.id)}:${g.index}">
              <td class="mono" style="font-weight:650;">GPU ${g.index}</td>
              <td>
                <span class="badge ${badgeCls}" title="${escapeHtml(reason)}"><span class="dot ${dotCls}"></span>${escapeHtml(g.stateLabel)}</span>
              </td>
              <td class="right mono" title="算力 ${g.utilPct}% · 访存 ${memUtilPct}%">${g.utilPct}% / ${memUtilPct}%</td>
              <td class="right mono">${fmtMiBToGB(g.usedMiB)} / ${(g.totalMiB / 1024).toFixed(0)}G (${g.memPct.toFixed(0)}%)</td>
              <td class="right mono ${g.tempC >= 82 ? 'text-danger' : ''}">${g.tempC}°C</td>
              <td class="right mono">${Math.round(g.powerW)}/${Math.round(g.powerLimitW)}W${g.powerLimitW > 0 ? ` (${powerPct}%)` : ''}</td>
              <td class="proc-cell">
                <div>${escapeHtml(g.processSummary)}</div>
                ${reason ? `<div class="table-reason">${escapeHtml(reason)}</div>` : ''}
              </td>
            </tr>
          `
        })
        .join('')

      gpuSectionHtml = `
        <div class="gpu-toolbar">
          <div class="section-title" style="font-size:12px;">
            <span>${gpus.length}× ${escapeHtml(modelName)}</span>
            <span class="badge mono">${(totalUsedMiB / 1024).toFixed(1)}/${(totalCapMiB / 1024).toFixed(0)} GB (${totalPct}%)</span>
            ${totalLimit > 0 ? `<span class="badge mono">${Math.round(totalPower)}/${Math.round(totalLimit)} W</span>` : ''}
          </div>
          <div class="tabs">
            <button class="tab-btn ${mode === 'cards' ? 'active' : ''}" data-gpu-host="${escapeHtml(host.id)}" data-gpu-mode="cards">卡片矩阵</button>
            <button class="tab-btn ${mode === 'table' ? 'active' : ''}" data-gpu-host="${escapeHtml(host.id)}" data-gpu-mode="table">明细表格</button>
          </div>
        </div>
        <div class="gpu-dist-pills">${distPills.join('')}</div>
        ${
          mode === 'cards'
            ? `<div class="gpu-grid">${cardsHtml}</div>`
            : `<div class="subcard table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>GPU</th>
                      <th>状态</th>
                      <th class="right">算力 / 访存</th>
                      <th class="right">显存占用</th>
                      <th class="right">温度</th>
                      <th class="right">功耗</th>
                      <th>主要进程 &amp; 判定依据</th>
                    </tr>
                  </thead>
                  <tbody>${tableRows}</tbody>
                </table>
              </div>`
        }
      `
    }

    return `
      <section class="panel" data-host-id="${escapeHtml(host.id)}">
        <div class="section-head">
          <div class="section-title">
            <span>${escapeHtml(host.label)}</span>
            <span class="badge mono">${escapeHtml(host.hostname)}</span>
            ${host.connectedVia && host.connectedVia !== 'local' ? `<span class="badge mono">via ${escapeHtml(host.connectedVia)}</span>` : ''}
          </div>
          ${uptimeStr ? `<span class="badge mono">Up ${escapeHtml(uptimeStr)}</span>` : ''}
        </div>

        <div class="metrics-grid cols-2">
          ${
            cpu
              ? `<div class="subcard">
                  <div class="subcard-head">
                    <span class="subcard-title">CPU (${cpu.cores} 核)</span>
                    <span class="subcard-metric mono">${cpu.usagePct.toFixed(1)}%</span>
                  </div>
                  <div class="bar-row">
                    <div class="bar-meta">
                      <span>User ${(cpu.userPct || 0).toFixed(1)}% · Sys ${(cpu.sysPct || 0).toFixed(1)}%</span>
                      <span class="mono">Idle ${cpu.idlePct.toFixed(1)}%</span>
                    </div>
                    <div class="bar-track">
                      <div class="bar-fill c1" style="width:${clampPct(cpu.userPct)}%"></div>
                      <div class="bar-fill c3" style="width:${clampPct(cpu.sysPct)}%"></div>
                    </div>
                  </div>
                  <div class="kv-list">
                    <div class="kv"><span>型号</span><span class="mono" title="${escapeHtml(cpu.model)}">${escapeHtml(cpu.model)}</span></div>
                    <div class="kv">
                      <span>Load (1/5/15m)</span>
                      <span class="mono ${highLoad ? 'text-danger' : ''}">${cpu.loadAvg.map((v) => (v >= 100 ? v.toFixed(0) : v.toFixed(2))).join(' / ')}</span>
                    </div>
                  </div>
                </div>`
              : ''
          }

          ${
            mem
              ? `<div class="subcard">
                  <div class="subcard-head">
                    <span class="subcard-title">系统内存 (${escapeHtml(fmtGiB(mem.totalBytes))})</span>
                    <span class="subcard-metric mono">${mem.usedPct.toFixed(1)}%</span>
                  </div>
                  <div class="bar-row">
                    <div class="bar-meta">
                      <span>Used ${escapeHtml(fmtGiB(mem.usedBytes))} · Cache ${escapeHtml(fmtGiB(mem.buffCacheBytes || 0))}</span>
                      <span class="mono">可用 ${mem.availablePct !== undefined ? mem.availablePct.toFixed(0) + '%' : ''}</span>
                    </div>
                    <div class="bar-track">
                      <div class="bar-fill c1" style="width:${clampPct(mem.usedPct)}%"></div>
                      <div class="bar-fill c2" style="width:${buffCachePct}%; opacity: 0.35"></div>
                    </div>
                  </div>
                  <div class="kv-list">
                    <div class="kv">
                      <span>Swap 已用</span>
                      <span class="mono">${mem.swapTotalBytes > 0 ? `${escapeHtml(fmtGiB(mem.swapUsedBytes))} / ${escapeHtml(fmtGiB(mem.swapTotalBytes))} (${mem.swapUsedPct.toFixed(0)}%)` : '无'}</span>
                    </div>
                    <div class="kv">
                      <span>磁盘 / ${dataDisk ? `· ${escapeHtml(dataDisk.mount)}` : ''}</span>
                      <span class="mono ${(rootDisk && rootDisk.usedPct >= 90) || (dataDisk && dataDisk.usedPct >= 95) ? 'text-danger' : (rootDisk && rootDisk.usedPct >= 85) || (dataDisk && dataDisk.usedPct >= 90) ? 'text-warn' : ''}">
                        ${rootDisk ? `${rootDisk.usedPct}% (余${escapeHtml(fmtGiB(rootDisk.availBytes))})` : '--'}
                        ${dataDisk ? ` · ${dataDisk.usedPct}% (余${escapeHtml(fmtGiB(dataDisk.availBytes))})` : ''}
                      </span>
                    </div>
                  </div>
                </div>`
              : ''
          }
        </div>

        ${gpuSectionHtml}
        ${renderDetailsSection(host)}
      </section>
    `
  }

  function renderOfflineHost(host) {
    const targets =
      host.attemptedTargets && host.attemptedTargets.length
        ? host.attemptedTargets.join(
            host.attemptedTargets.some((t) => t.includes('→')) ? ' / ' : ' → '
          )
        : host.label
    return `
      <section class="panel" data-host-id="${escapeHtml(host.id)}">
        <div class="section-head">
          <div class="section-title">
            <span class="dot dot-danger"></span>
            <span>${escapeHtml(host.label)}</span>
            <span class="badge badge-hot">离线</span>
          </div>
          <span class="badge mono">${escapeHtml(targets)}</span>
        </div>
        <div class="offline-box">
          <div class="offline-err">${escapeHtml(host.error || 'SSH 连接超时或认证失败')}</div>
          <div class="offline-hint">请检查本机 ~/.ssh/config 与免密 SSH 连通性（支持 primary|fallback 与 jump&gt;target 跳板语法），或在 Orca Settings → Plugins → Host Resource Board 调整 remoteHosts / sshTimeoutSec。</div>
        </div>
      </section>
    `
  }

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

    // Remove stale attributes
    const existingAttrs = existing.attributes
    for (let i = existingAttrs.length - 1; i >= 0; i--) {
      const name = existingAttrs[i].name
      if (isDetails && name === 'open') continue
      if (isRefreshBtn && name === 'disabled') continue
      if (!next.hasAttribute(name)) {
        existing.removeAttribute(name)
      }
    }

    // Set changed or new attributes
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

      // Drop any obsolete keyed node at cursor that won't be used later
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
    const label = btn.querySelector('.refresh-label')
    if (label) label.textContent = state.loading ? '采集中' : '刷新'
  }

  function computeRenderSig() {
    const snap = state.snapshot
    const gpuModes = Object.keys(state.gpuViewModes)
      .sort()
      .map((k) => `${k}:${state.gpuViewModes[k]}`)
      .join(',')
    const hostSummary = snap && Array.isArray(snap.hosts)
      ? snap.hosts.map((h) => `${h.id}:${h.online ? 1 : 0}:${h.collectedAt}`).join('|')
      : ''
    return JSON.stringify([
      snap ? snap.collectedAt : null,
      snap ? snap.refreshIntervalSec : null,
      hostSummary,
      state.error || '',
      state.selectedView,
      state.paused,
      gpuModes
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
            <div class="boot-title text-danger">采集失败</div>
            <div class="boot-sub">${escapeHtml(state.error)}</div>
            <button class="ctrl-btn" data-action="refresh">重试刷新</button>
          </div>
          `
        )
        syncLoadingUi()
      }
      return
    }

    const snap = state.snapshot
    const hosts = snap.hosts || []
    if (state.selectedView !== 'all' && !hosts.some((h) => h.id === state.selectedView)) {
      state.selectedView = 'all'
    }

    const sig = computeRenderSig()
    if (!forceRender && sig === state.lastRenderSig) {
      syncLoadingUi()
      return
    }
    state.lastRenderSig = sig

    const visibleHosts =
      state.selectedView === 'all' ? hosts : hosts.filter((h) => h.id === state.selectedView)
    const visibleAlerts =
      state.selectedView === 'all'
        ? snap.alerts || []
        : (snap.alerts || []).filter((a) => a.hostId === state.selectedView)

    const hostSections = visibleHosts
      .map((h) => {
        if (!h.online) return renderOfflineHost(h)
        if (h.platform === 'macos') return renderMacHost(h)
        return renderLinuxHost(h)
      })
      .join('')

    morphHtml(
      root,
      `
      ${renderTopbar(snap)}
      ${state.selectedView === 'all' ? renderKpis(hosts) : ''}
      ${renderAlerts(visibleAlerts)}
      ${hostSections}
      <div class="footer-note" data-morph-key="footer">
        <div class="footer-legend">
          <span class="legend-item"><span class="dot dot-idle"></span><strong>完全空闲</strong>(无任务)</span>
          <span class="legend-item"><span class="dot dot-inefficient"></span><strong>低效占卡</strong>(占卡低算力)</span>
          <span class="legend-item"><span class="dot dot-shareable"></span><strong>活跃计算 · 可尝试共享</strong>(活跃有余量)</span>
          <span class="legend-item"><span class="dot dot-high-load"></span><strong>高负载计算</strong>(算力/访存繁忙)</span>
          <span class="legend-item"><span class="dot dot-saturated"></span><strong>资源饱和</strong>(接近瓶颈)</span>
        </div>
        <div class="footer-meta">
          <span>综合算力 · 访存(紫条) · 显存 · 功耗 · 温度 · 持续特征判定</span>
          <span class="mono">Host Resource Board v0.4.0</span>
        </div>
      </div>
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
        ev.target && ev.target.closest ? ev.target.closest('button, [data-view]') : null
      if (!target) return

      const action = target.getAttribute('data-action')
      if (action === 'refresh') {
        void fetchSnapshot(true)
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

      const view = target.getAttribute('data-view')
      if (view) {
        state.selectedView = view
        render()
        return
      }

      const gpuHost = target.getAttribute('data-gpu-host')
      const gpuMode = target.getAttribute('data-gpu-mode')
      if (gpuHost && (gpuMode === 'cards' || gpuMode === 'table')) {
        state.gpuViewModes[gpuHost] = gpuMode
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
        if (document.visibilityState !== 'hidden') {
          scheduleWatchdog(snap.refreshIntervalSec)
        }
        render()
      })
      window.orca.plugin.on('ui.view', (payload) => {
        if (!payload || typeof payload !== 'object') return
        if (typeof payload.view === 'string' && payload.view) {
          state.selectedView = payload.view
        }
        if (
          typeof payload.hostId === 'string' &&
          (payload.gpuMode === 'cards' || payload.gpuMode === 'table')
        ) {
          state.gpuViewModes[payload.hostId] = payload.gpuMode
        }
        render()
      })
    }

    if (window.orca && typeof window.orca.on === 'function') {
      window.orca.on('theme', () => {
        // CSS variables & html.dark/light class update automatically
      })
    }
  }

  bindEvents()
  void fetchSnapshot(false)
})()
