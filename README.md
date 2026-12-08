# Host Resource Board (Orca Plugin)

A standalone Orca sidebar & status bar plugin for live, zero-`sudo` multi-host resource monitoring across local macOS/Linux machines and remote SSH hosts (NVIDIA GPU servers & remote Macs).

独立 Orca 侧边栏与状态栏双机/多机资源监控插件：零 `sudo` 并发采集本机与远端 SSH 主机（NVIDIA GPU 算力机与远端 macOS）的 CPU、内存/Swap、磁盘、进程与 GPU 实时指标。

## Features

- **Zero-`sudo` Local Probe (macOS & Linux)**:
  - macOS (Apple Silicon & Intel): CPU user/sys/idle %, cores, Load Avg, Unified Memory (Wired / Compressed / Free), `memory_pressure`, Swap usage, Apple Silicon GPU (`ioreg IOAccelerator` Device/Renderer/Tiler % & unified GPU memory), Top CPU/Memory processes, and disk usage.
- **Single-Roundtrip SSH Remote Probe**:
  - Auto-detects remote OS (`uname -s`): supports both **Linux + NVIDIA (`nvidia-smi`)** and **remote macOS** hosts.
  - Real-time CPU % via dual `/proc/stat` sampling, Load Avg anomaly detection, RAM/Cache/Swap, safe block-filesystem `df` (avoids hanging on stale NFS/FUSE mounts), and per-GPU utilization, VRAM, temperature, power, status badges (`满载计算` / `轻载` / `常驻待机` / `完全空闲`), plus PID/user/command process attribution.
  - Supports `primary|fallback` SSH routing (e.g. `gpu3_ali|gpu3`) and per-host fault isolation.
- **Interactive Orca Sidebar Panel (`Host Resources`)**:
  - Native Orca light/dark theme adaptation (`--orca-*` variables).
  - Switch between Overview / Local Host / Each Remote Host.
  - Toggle NVIDIA GPU view between **Card Matrix** and **Detail Table**.
  - Collapsible Top CPU/Memory processes & disk usage (preserves expanded state across live refreshes).
  - Manual refresh, auto-refresh pause/resume, and automatic polling pause on `visibilitychange`.
- **Live Status Bar Item**:
  - Compact real-time summary (e.g. `Mac 24% · gpu3 7/8 GPU`) with warning/danger tone on tight memory, high load, full disk, hot GPU, or offline host. Click to open the sidebar panel.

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
| `remoteHosts` | string | `gpu3_ali\|gpu3` | Comma-separated SSH hosts. Supports `primary\|fallback` and optional `Label=primary\|fallback`. Leave blank for local host only. |
| `refreshIntervalSec` | number | `15` | Polling interval in seconds (`5`–`300`). |
| `sshTimeoutSec` | number | `6` | Per-host SSH connection timeout in seconds (`2`–`30`). |
| `localHostLabel` | string | `""` | Custom display name for the local machine (auto-detects e.g. `Mac mini (M4)` or `MacBook Pro` when blank). |
| `showStatusBar` | boolean | `true` | Show/hide the bottom status bar summary item. |

### Example Configurations

- **Mac mini monitoring `gpu3` (default)**:
  - `remoteHosts`: `gpu3_ali|gpu3`
- **MacBook Pro monitoring local MBP + `gpu3` + Mac mini**:
  - Ensure `gpu3_ali` / `gpu3` and `mac-mini` are reachable via key-based SSH in `~/.ssh/config`.
  - `remoteHosts`: `gpu3_ali|gpu3, Mac mini=mac-mini`
- **Multi-GPU cluster monitoring**:
  - `remoteHosts`: `gpu3_ali|gpu3, gpu52, gpu224`

## Commands

- `Host Resource Board: Open Panel` (`host-resource-board.open`)
- `Host Resource Board: Refresh All Hosts` (`host-resource-board.refresh`)

## License

MIT
