# Host Resource Board (Orca Plugin)

A standalone Orca sidebar & status bar plugin for live, zero-`sudo` multi-host resource monitoring across local macOS/Linux machines and remote SSH hosts (NVIDIA GPU servers & remote Macs).

独立 Orca 侧边栏与状态栏双机/多机资源监控插件：零 `sudo` 并发采集本机与远端 SSH 主机（NVIDIA GPU 算力机与远端 macOS）的 CPU、内存/Swap、磁盘、进程与 GPU 实时指标。

## Features

- **Zero-`sudo` Fast Local Probe (macOS & Linux)**:
  - macOS (Apple Silicon & Intel): sub-150ms local probe using Node `os.cpus()` tick deltas + `vm_stat` + `sysctl` + `memory_pressure -Q` + parallel `ioreg`/`ps` (no slow `top -l 2 -s 1`), capturing CPU user/sys/idle %, cores, Load Avg, Unified Memory (Wired / Compressed / Free), Swap usage, Apple Silicon GPU (`ioreg IOAccelerator`), Top CPU/Memory processes, and disk usage.
- **Hub Cluster Cache (Plan A2) + SSH ControlMaster + Seamless Fallback**:
  - Optional zero-dependency hub cache daemon (`scripts/hrb-cache-daemon.py` + `scripts/install-gpu3-cache.sh`) runs on the SSH jump hub (`gpu3`), polling local + intranet hosts every ~4s over daemon-private SSH ControlMaster sockets and atomically publishing `/dev/shm/hrb-cache-<user>/cluster-v1.json`.
  - Plugin automatically detects host groups sharing a hub, reads the full 5-host / 36-GPU cluster snapshot in **1 multiplexed SSH roundtrip (~220ms)** with hub-clock freshness validation (`<= 30s`, immune to client-hub clock skew), and transparently falls back to live SSH probes whenever the cache is missing, stale, or not deployed.
  - Auto-detects remote OS (`uname -s`): supports both **Linux + NVIDIA (`nvidia-smi`)** and **remote macOS** hosts.
  - Real-time CPU % via `/proc/stat` delta sampling, Load Avg anomaly detection, RAM/Cache/Swap, safe block-filesystem `df` (avoids hanging on stale NFS/FUSE mounts), and per-GPU compute utilization, memory controller utilization (`utilization.memory`), VRAM, temperature, power/TDP %, **5-tier shared-scheduling GPU states** (`完全空闲` / `低效占卡` / `活跃计算 · 可尝试共享` / `高负载计算` / `资源饱和`) with rolling low-compute duration tracking, plus PID/user/command process attribution.
  - Supports direct `primary|fallback` SSH routing (e.g. `gpu3=gpu3_ali|gpu3`), **jump-host SSH routing (`jump>target`)** with fallback (e.g. `gpu52=gpu3_ali|gpu3>guohongjie@172.28.4.52`) using stdin-piped `sh -s` execution with plugin-scoped SSH `ControlMaster` reuse, strict target validation, and per-host fault isolation.
- **Smooth, Jank-Free Orca Sidebar Panel (`Host Resources`)**:
  - Instant 0ms panel open via worker Stale-While-Revalidate caching + background refresh.
  - Zero-dependency in-place DOM morphing (replaces full `innerHTML` rebuilds), render deduplication, isolated button-only loading state updates, and single worker-driven push rhythm with passive watchdog fallback — preserving scroll position, `<details>` open state, hover, and focus across live refreshes.
  - Native Orca light/dark theme adaptation (`--orca-*` variables).
  - Switch between Overview / Local Host / Each Remote Host.
  - Toggle NVIDIA GPU view between **Card Matrix** and **Detail Table**.
  - Manual refresh, auto-refresh pause/resume (ignoring pushes while paused without impacting status bar), and automatic pause on `visibilitychange`.
- **Live Status Bar Item**:
  - Compact real-time shared-scheduling summary (e.g. `Mac 24% · gpu3 1空+4共/8 · gpu52 1空/6`, automatically switching to cluster overview `Mac 24% · 5机GPU 7空+8共享/36` when monitoring 3+ GPU hosts) with full per-host 5-tier breakdown in the hover tooltip and warning/danger tone on tight memory, high load, full disk, hot GPU, or offline host. Click to open the sidebar panel.

## 5-Tier GPU Status Model (Shared-Scheduling View)

NVIDIA GPUs are classified across **compute utilization (`utilization.gpu`), memory-bandwidth utilization (`utilization.memory`), VRAM ratio, power/TDP ratio, temperature, active processes, and rolling low-compute history** so parallel workloads can safely spot shareable capacity:

| State Key | Display Label | Meaning | Color |
| --- | --- | --- | --- |
| `idle` | **完全空闲** | No compute process, negligible VRAM (<2% & <512 MiB) and util <5% | Green |
| `inefficient` | **低效占卡** | Occupied (process or VRAM) with persistently low compute, memory bandwidth, and power | Amber |
| `shareable` | **活跃计算 · 可尝试共享** | Actively computing while retaining substantial VRAM, power, or memory-bandwidth headroom | Sky / Cyan |
| `high_load` | **高负载计算** | High memory bandwidth, high power + compute, or high VRAM + active compute | Orange |
| `saturated` | **资源饱和** | Critical resource near bottleneck (VRAM ≥88% or ≥85%+high util, TDP ≥90%+high util, compute+memUtil dual saturation, or thermal throttling) | Red |

## Minimal Permissions

- Execution profile: `trusted-worker`
- Capabilities: `settings:own` (only reads its own plugin settings; no terminal injection, no workspace write, no secrets access).

## Installation (Mac mini / MacBook Pro / Any Orca Desktop)

1. In Orca Desktop, enable **Settings → Plugins → Turn on plugins**.
2. Install directly from GitHub:
   ```bash
   orca plugin install https://github.com/aprilvkuo/host-resource-board.git
   ```
   On first install, Orca prints the exact permission summary and an `--approve <fingerprint>` command. Review and re-run with that `--approve` flag.
3. Open the sidebar panel:
   ```bash
   orca plugin open aprilvkuo.host-resource-board --panel board
   ```
4. Update later:
   ```bash
   orca plugin update aprilvkuo.host-resource-board
   ```

## Settings & Multi-Host Examples

Configure under **Settings → Plugins → Host Resource Board**:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `remoteHosts` | string | `gpu3=gpu3_ali\|gpu3, gpu224=gpu3_ali\|gpu3>root@172.27.128.224, gpu52=gpu3_ali\|gpu3>guohongjie@172.28.4.52, gpu16=gpu3_ali\|gpu3>root@172.28.4.16, gpu81=gpu3_ali\|gpu3>guohongjie@172.28.4.81, gpu11=gpu3_ali\|gpu3>guohongjie@172.28.4.11, gpu70=gpu3_ali\|gpu3>guohongjie@172.28.4.70, gpu33=gpu3_ali\|gpu3>guohongjie@172.28.4.33` | Comma-separated SSH hosts. Supports `Label=primary\|fallback` and jump-host `Label=jump1\|jump2>user@target` syntax. Leave blank for local host only. |
| `refreshIntervalSec` | number | `15` | Polling interval in seconds (`5`–`300`). |
| `sshTimeoutSec` | number | `6` | Per-host SSH connection timeout in seconds (`2`–`30`). |
| `localHostLabel` | string | `""` | Custom display name for the local machine (auto-detects e.g. `Mac mini (M4)` or `MacBook Pro` when blank). |
| `showStatusBar` | boolean | `true` | Show/hide the bottom status bar summary item. |

### Example Configurations

- **Default (9-host / 58-GPU cluster: local Mac + `gpu3` + `gpu224` + `gpu52` + `gpu16` + `gpu81` + `gpu11` + `gpu70` + `gpu33`)**:
  - `remoteHosts`: `gpu3=gpu3_ali|gpu3, gpu224=gpu3_ali|gpu3>root@172.27.128.224, gpu52=gpu3_ali|gpu3>guohongjie@172.28.4.52, gpu16=gpu3_ali|gpu3>root@172.28.4.16, gpu81=gpu3_ali|gpu3>guohongjie@172.28.4.81, gpu11=gpu3_ali|gpu3>guohongjie@172.28.4.11, gpu70=gpu3_ali|gpu3>guohongjie@172.28.4.70, gpu33=gpu3_ali|gpu3>guohongjie@172.28.4.33`
  - **GPU Pool Schedulable Whitelist (11 cards)**: `gpu3` (`0,1,4,5,6,7`; `2,3` excluded) and `gpu224` (`0,2,3,4,5`; `1` reserved for Qwen4 inference). Remaining 47 cards (`gpu52`/`gpu16`/`gpu81`/`gpu11`/`gpu70`/`gpu33`, `gpu3:2,3`, `gpu224:1`) remain monitored (`poolSchedulable=false`) and are never counted as schedulable idle capacity.
  - Works out of the box on any Mac mini / MacBook Pro that has `gpu3_ali`/`gpu3` SSH access — no separate SSH config or keys for internal GPU nodes needed on the client.
- **MacBook Pro monitoring local MBP + 8 GPU nodes + Mac mini**:
  - `remoteHosts`: `gpu3=gpu3_ali|gpu3, gpu224=gpu3_ali|gpu3>root@172.27.128.224, gpu52=gpu3_ali|gpu3>guohongjie@172.28.4.52, gpu16=gpu3_ali|gpu3>root@172.28.4.16, gpu81=gpu3_ali|gpu3>guohongjie@172.28.4.81, gpu11=gpu3_ali|gpu3>guohongjie@172.28.4.11, gpu70=gpu3_ali|gpu3>guohongjie@172.28.4.70, gpu33=gpu3_ali|gpu3>guohongjie@172.28.4.33, Mac mini=mac-mini`
- **Dual-host lightweight setup (`local` + `gpu3` only)**:
  - `remoteHosts`: `gpu3=gpu3_ali|gpu3`

## Commands

- `Host Resource Board: Open Panel` (`host-resource-board.open`)
- `Host Resource Board: Refresh All Hosts` (`host-resource-board.refresh`)

## Optional Hub Cache Daemon (Plan A2, `gpu3`)

To cut 9-host / 58-GPU cluster collection latency from ~4s to ~230ms without installing anything on internal GPU nodes (`gpu224`/`gpu52`/`gpu16`/`gpu81`/`gpu11`/`gpu70`/`gpu33`), deploy the lightweight user systemd service on the SSH hub (`gpu3`):

```bash
bash scripts/install-gpu3-cache.sh
```

The daemon (`scripts/hrb-cache-daemon.py`) uses only the Python 3 standard library, maintains private SSH ControlMaster connections to intranet nodes, eliminates `sleep 0.3` via in-memory `/proc/stat` deltas, runs `nvidia-smi` queries in parallel, and atomically publishes `/dev/shm/hrb-cache-<user>/cluster-v1.json` (`0700` dir / `0600` file). Clients automatically read it when fresh (`<= 30s` on hub clock) and fall back to live SSH probes otherwise.

## Changelog

### v0.8.0
- Added `gpu33` (`ucloud-wlcb-gpu-033`, `gpu33=gpu3_ali|gpu3>guohongjie@172.28.4.33`, 7× healthy H100 80GB HBM3 with GPU 5 dropped) to default `remoteHosts` and `scripts/hrb-cache-daemon.py` for **9-host / 58-GPU** cluster monitoring (`MAX_REMOTE_CONCURRENCY = 8`), strictly fail-closed as monitor-only (`poolSchedulable = false`) while keeping the 11-card schedulable whitelist unchanged (`gpu3:0,1,4,5,6,7` + `gpu224:0,2,3,4,5`).
- Hardened partial-GPU-dropout fault tolerance across `scripts/hrb-cache-daemon.py`, `src/probes.ts`, and `src/parsers.ts`: non-zero `nvidia-smi` exit codes never abort host collection; `Unable to determine...` error lines, non-numeric indices, `[Unknown Error]` rows, and truncated CSV rows are strictly skipped in `===GPU===` and `===GPU_PROCS===` / `===GPU_APPS===`; non-contiguous physical GPU indices (e.g. `0, 1, 2, 3, 4, 6, 7`) are preserved end-to-end across Docker launcher penetration, `gpu-pool` lease matching, and panel rendering.

### v0.6.0
- Added `gpu11` (`8×A100-SXM4-80GB`, `gpu11=gpu3_ali|gpu3>guohongjie@172.28.4.11`) and `gpu70` (`8×A100-SXM4-80GB`, `gpu70=gpu3_ali|gpu3>guohongjie@172.28.4.70`) to default `remoteHosts` and `scripts/hrb-cache-daemon.py` for **8-host / 52-GPU** cluster monitoring, with `MAX_REMOTE_CONCURRENCY = 7` and staggered cold SSH daemon launch.
- Introduced orthogonal GPU pool scheduling policy fields (`poolSchedulable`, `poolPolicyLabel`, `poolPolicyReason`) and separated primary schedulable capacity (**11 cards**: `gpu3:0,1,4,5,6,7` + `gpu224:0,2,3,4,5`) from full-cluster monitoring (**52 cards**, 41 monitor-only including `gpu3:2,3`, `gpu224:1` Qwen4, and `gpu52`/`gpu16`/`gpu81`/`gpu11`/`gpu70`).
- Updated status banner, bottom status bar, collapsed host matrix (`可支配 6/8` / `可支配 5/6` / `仅监控`, dashed muted slots for monitor-only/excluded GPUs), expanded per-GPU policy badges, and filter drawer (`全部节点 | 仅可支配`) while keeping `capabilities` strictly unchanged (`settings:own`) and 100% zero inline `style=`.

### v0.5.1
- **Shared SSH ControlMaster & Resilient Keepalive**: Switched SSH ControlMaster socket directory to `/tmp/orca-ssh-cm-<uid>/%C` (`ControlPersist=300`) with relaxed `ServerAliveInterval=15` / `ServerAliveCountMax=3`, and capped non-primary fallback route `ConnectTimeout` to `4s`.
- **Cold/Hot Hub Cache Timeout & Fresh Negative Cache**: Relaxed `fetchHubCache()` timeout to `8s` on cold connect (no active socket) while keeping `4s` on hot socket reuse; trusted fresh negative entries (`ok: false`, `ageMs <= 30s`) directly from `cluster-v1.json` without falling back to live 2-hop SSH probes.
- **3-Tier SWR Instant Open**: Added atomic L2 disk snapshot caching (`~/.cache/orca-host-resource-board/snapshot-v1.json`) with synchronous worker boot warm-up, L3 panel `localStorage` pre-render with Keyed DOM morphing, and `150ms` staggered background boot polling.

### v0.5.0
- Redesigned sidebar panel UI into **Plan A · Linear Minimal One-Screen List** with the **Matte Obsidian Dark Design System** (`#0B0C0E` canvas, `#121417` / `#181A1F` surfaces, `#0E1013` inset detail drawers, 1px hairline borders, zero heavy shadows, tabular monospace alignment, and crisp Light mode parity).
- Collapsed top chrome to 2 minimal layers: single-line header (`集群算力监控` + live status dot + collection latency/A2 badge + collapsible `筛选` drawer + `↻` refresh button) and a Linear Status-style matte schedulability banner (`■ N / 36 卡可调度`).
- Replaced nested per-host and per-GPU card boxes with a unified 6-host click-to-expand Linear accordion matrix: 2 lines per collapsed host (bold monospace hostname + spec + right-aligned schedulable/VRAM or Mac CPU/Mem readout over a 5-tier matte segmented GPU matrix strip or 4px Tremor capacity bar), expanding in place via Keyed DOM Morphing to reveal CPU/RAM bars, per-GPU detail table, local disk mounts, and collapsible Top processes.
- Eliminated all inline `style=` attributes using quantified CSS width classes (`.w-0`..`.w-100`) for strict offline CSP compliance, while keeping Plan A2 hub caching, SSH ControlMaster, 5-tier GPU classification, status bar summary, and `orca-plugin.json` permissions (`settings:own`) & settings 100% unchanged.

### v0.4.0
- **Hub Cluster Cache (Plan A2) + SSH ControlMaster**: Added `scripts/hrb-cache-daemon.py`, `scripts/host-resource-board-cache.service`, and `scripts/install-gpu3-cache.sh` for zero-dependency hub-side caching on `gpu3` (zero intrusion on internal GPU nodes). Added plugin-scoped short-path SSH `ControlMaster` reuse (`/tmp/hrb-cm-<uid>/%C`) and single-roundtrip hub cache reading with hub-clock freshness check (`<= 30s`, immune to clock skew) and seamless per-host fallback to live SSH probes, cutting 6-host / 36-GPU refresh latency from ~4s to ~230ms.
- **Sub-150ms Local macOS Probe**: Replaced the blocking `top -l 2 -n 0 -s 1` (~1.9s) call on local macOS hosts with Node `os.cpus()` tick deltas + `vm_stat` + parallel `ioreg`/`ps` (`MAC_FAST_PROBE_SCRIPT`), cutting local Mac probing to ~50–120ms while maintaining 100% backward compatibility with legacy `===TOP===` outputs.
- **Instant Open & Jank-Free Panel Rendering**: Added Stale-While-Revalidate in `src/worker.ts` (0ms cached return + background refresh), removed the competing 15s frontend poll timer in favor of worker-driven `resources.updated` pushes with a passive watchdog, isolated refresh-button loading updates, added render deduplication, and replaced full `root.innerHTML` rebuilds with a zero-dependency keyed DOM morpher preserving scroll position, `<details>` state, hover, and focus.
- Strictly preserved `capabilities: ["settings:own"]` and existing `settings` schema for zero-approval updates.

### v0.3.1
- Added `gpu81` (`8×A100-SXM4-80GB`, `gpu81=gpu3_ali|gpu3>guohongjie@172.28.4.81`) to the default `remoteHosts` cluster for **6-host / 36-GPU** monitoring out of the box (`local` + `gpu3` + `gpu52` + `gpu16` + `gpu224` + `gpu81`), keeping `capabilities` strictly unchanged (`settings:own`).
- Raised `MAX_REMOTE_CONCURRENCY` to `5` so all 5 remote GPU servers complete in a single parallel probe wave with strict timeout & process-group cleanup.
- Refined 6-host UI layout (symmetric 3×2 KPI grid using a compact local Mac card alongside all 5 GPU node cards) and 6-host status bar tooltip packing (`<= 256` chars with all 6 hosts + alert count).

### v0.3.0
- Added native **jump-host SSH probing (`jump>target` and `primary|fallback>target`)** so internal GPU nodes (`gpu52` 6×H100, `gpu16` 8×A100, `gpu224` 6×RTX 3090) work out of the box via `gpu3_ali|gpu3` without per-client `~/.ssh/config` setup.
- Switched remote probe execution to `spawn` + stdin piping (`sh -s`) with `LC_ALL=C LANG=C` locale normalization (fixing non-English hosts like `gpu224` `zh_CN` `free -b`), strict SSH target validation, bounded remote concurrency (`MAX_REMOTE_CONCURRENCY = 4`), and process-group `SIGKILL` cleanup on timeout.
- Updated default `remoteHosts` to monitor all 4 GPU nodes (5 hosts / 28 GPUs total: `gpu3`, `gpu52`, `gpu16`, `gpu224`), keeping `capabilities` strictly unchanged (`settings:own`) for seamless zero-approval updates.
- Upgraded UI and status bar for 5-host clusters: compact top tabs (`多机总览`, `Mac mini (M4)`, `gpu3 (8)`, `gpu52 (6)`, `gpu16 (8)`, `gpu224 (6)`), 28-GPU cluster summary banner with stacked 5-tier bar, clickable per-host KPI cards, `via jump → target` badges, and automatic cluster-compact status bar (`Mac 24% · 4机GPU 5空+8共享/28`) with full per-host 5-tier tooltip details.

### v0.2.1
- Hardened remote Linux disk probing to select only local block devices (`/dev/*` excluding `/dev/loop*`, plus local ZFS datasets) from `/proc/mounts` via POSIX `awk`, deduplicating bind mounts per device and invoking `timeout 3 df -kP -- <mountpoints>` so `df` never calls `statfs()` on `fuse.ceph-fuse`, `fuse.juicefs`, `fuse.*`, `nfs`/`nfs4`, `cifs`/`smb3`, `autofs`, `squashfs`, or `overlay` mounts (preventing unkillable `D`-state `df` leaks when FUSE mounts hang).
- Added explicit FUSE/network/virtual `-x` exclusion flags on the `/` fallback path and defense-in-depth source filtering + bind-mount deduplication in `parseLinuxProbeOutput`.
- Kept `orca-plugin.json` capabilities strictly unchanged (`settings:own`) for seamless zero-approval updates.

### v0.2.0
- Upgraded NVIDIA GPU classification to a 5-tier shared-scheduling model (`完全空闲` / `低效占卡` / `活跃计算 · 可尝试共享` / `高负载计算` / `资源饱和`) using compute util, memory-controller util (`utilization.memory`), VRAM %, power/TDP %, temperature, and per-GPU rolling low-compute duration tracking.
- Added concise per-GPU headroom/bottleneck diagnosis (`statusReason`) and memory-bandwidth visualization across GPU Card Matrix and Detail Table views.
- Updated Overview KPIs, GPU toolbar summary pills, bottom status bar (`1空+4共享/8`), and footer legend for instant shared-scheduling visibility while keeping permissions strictly unchanged (`settings:own`).

### v0.1.0
- Initial standalone release with zero-`sudo` local macOS/Linux probe, SSH `primary|fallback` remote probe, sidebar panel, and live status bar summary.

## License

MIT

## v0.7.0 Highlights

- **Real GPU Launcher Penetration**: Resolves real human launcher users across Docker containers (`docker_client` -> `RW=true` mounts with strict `:ro` anti-misattribution -> `Labels`/`Env`/`Config.User` -> container name -> honest `container_root` fallback) with a 45s TTL `(host, containerId, startedAt)` `docker inspect` cache.
- **`gpu-pool` Lease & `gpu-gate` Lock Integration**: Read-only integration with `adcc-public.sqlite3` active leases and `/run/gpu-gate/lock-*.json` so 0-VRAM exclusively leased GPUs display as `独占租约` (`leased`) instead of `idle` and are strictly excluded from schedulable idle/shareable counts.
