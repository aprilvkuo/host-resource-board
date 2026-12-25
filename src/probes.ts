import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { cpus as osCpus, type CpuInfo } from 'node:os'
import {
  evaluateHostAlerts,
  isValidSshTarget,
  parseLinuxProbeOutput,
  parseMacProbeOutput,
  parseRemoteHostSpecs,
  resolveSpecRoutes,
  round1,
  splitSections,
  stripSshUser,
  summarizeGpuPool,
  type MacCpuOverride
} from './parsers'
import type {
  BoardSnapshot,
  HostSnapshot,
  PluginSettings,
  RemoteHostRoute,
  RemoteHostSpec
} from './types'

export interface CommandExecOptions {
  timeout: number
  maxBuffer: number
  env?: Record<string, string | undefined>
  input?: string
}

export type CommandExecFn = (
  file: string,
  args: string[],
  options: CommandExecOptions
) => Promise<{ stdout: string; stderr: string }>

const DEFAULT_MAX_BUFFER = 4 * 1024 * 1024
export const MAX_REMOTE_CONCURRENCY = 8
export const HUB_CACHE_MAX_AGE_MS = 30_000
export const HUB_CACHE_COLD_TIMEOUT_MS = 8_000
export const HUB_CACHE_HOT_TIMEOUT_MS = 4_000
export const FALLBACK_CONNECT_TIMEOUT_SEC = 4
export const SSH_CONTROL_PERSIST_SEC = 300
export const SSH_SERVER_ALIVE_INTERVAL_SEC = 15
export const SSH_SERVER_ALIVE_COUNT_MAX = 3
const MAC_COLD_CPU_SAMPLE_MS = 120

export interface CpuTickTotals {
  user: number
  sys: number
  idle: number
}

let prevLocalCpuTicks: CpuTickTotals | null = null

export function resetLocalCpuTickCache(): void {
  prevLocalCpuTicks = null
}

export function readLocalCpuTickTotals(cpuList: CpuInfo[] = osCpus()): CpuTickTotals {
  let user = 0
  let sys = 0
  let idle = 0
  for (const cpu of cpuList) {
    user += (cpu.times.user || 0) + (cpu.times.nice || 0)
    sys += (cpu.times.sys || 0) + (cpu.times.irq || 0)
    idle += cpu.times.idle || 0
  }
  return { user, sys, idle }
}

export function computeCpuUsageFromTicks(
  prev: CpuTickTotals,
  curr: CpuTickTotals
): MacCpuOverride | null {
  const dUser = Math.max(0, curr.user - prev.user)
  const dSys = Math.max(0, curr.sys - prev.sys)
  const dIdle = Math.max(0, curr.idle - prev.idle)
  const dTotal = dUser + dSys + dIdle
  if (dTotal <= 0) return null
  const userPct = round1((dUser / dTotal) * 100)
  const sysPct = round1((dSys / dTotal) * 100)
  const idlePct = round1(Math.max(0, Math.min(100, (dIdle / dTotal) * 100)))
  const usagePct = round1(Math.max(0, Math.min(100, 100 - idlePct)))
  return { usagePct, userPct, sysPct, idlePct }
}

export const MAC_FAST_PROBE_SCRIPT = [
  'export LC_ALL=C LANG=C',
  '_td=$(mktemp -d 2>/dev/null || echo "")',
  'if [ -n "$_td" ]; then',
  '  trap \'rm -rf "$_td"\' EXIT',
  '  ioreg -r -d 1 -w 0 -c IOAccelerator 2>/dev/null | grep -E \'"(model|PerformanceStatistics|gpu-core-count)"\' >"$_td/gpu" &',
  '  _p1=$!',
  '  ps -amcwwwxo pid=,user=,pcpu=,pmem=,rss=,comm= 2>/dev/null | head -n 8 >"$_td/pmem" &',
  '  _p2=$!',
  '  ps -arcwwwxo pid=,user=,pcpu=,pmem=,rss=,comm= 2>/dev/null | head -n 8 >"$_td/pcpu" &',
  '  _p3=$!',
  'fi',
  'echo "===OS==="',
  'echo "Darwin"',
  'echo "===SYS==="',
  'hostname',
  'sysctl -n hw.model 2>/dev/null || echo ""',
  'sysctl -n machdep.cpu.brand_string 2>/dev/null || echo ""',
  'sysctl -n hw.ncpu 2>/dev/null || echo "1"',
  'sysctl -n hw.memsize 2>/dev/null || echo "0"',
  'echo "===LOAD==="',
  'sysctl -n vm.loadavg 2>/dev/null || echo ""',
  'echo "===SWAP==="',
  'sysctl -n vm.swapusage 2>/dev/null || echo ""',
  'echo "===UPTIME==="',
  'sysctl -n kern.boottime 2>/dev/null || echo ""',
  'echo "===PRESSURE==="',
  'memory_pressure -Q 2>/dev/null || true',
  'echo "===VM_STAT==="',
  'vm_stat 2>/dev/null || true',
  'echo "===DISK==="',
  'df -k / /System/Volumes/Data 2>/dev/null || df -k / 2>/dev/null || true',
  'if [ -n "$_td" ]; then',
  '  wait "$_p1" "$_p2" "$_p3" 2>/dev/null || true',
  '  echo "===GPU==="',
  '  cat "$_td/gpu" 2>/dev/null || true',
  '  echo "===PS_MEM==="',
  '  cat "$_td/pmem" 2>/dev/null || true',
  '  echo "===PS_CPU==="',
  '  cat "$_td/pcpu" 2>/dev/null || true',
  'else',
  '  echo "===GPU==="',
  '  ioreg -r -d 1 -w 0 -c IOAccelerator 2>/dev/null | grep -E \'"(model|PerformanceStatistics|gpu-core-count)"\' || true',
  '  echo "===PS_MEM==="',
  '  ps -amcwwwxo pid=,user=,pcpu=,pmem=,rss=,comm= 2>/dev/null | head -n 8 || true',
  '  echo "===PS_CPU==="',
  '  ps -arcwwwxo pid=,user=,pcpu=,pmem=,rss=,comm= 2>/dev/null | head -n 8 || true',
  'fi'
].join('\n')

export const HUB_CACHE_READ_SCRIPT = [
  'export LC_ALL=C LANG=C',
  '_f="/dev/shm/hrb-cache-$(id -un)/cluster-v1.json"',
  'if [ -r "$_f" ]; then',
  '  _ms=$(date +%s%3N 2>/dev/null)',
  '  case "$_ms" in *[!0-9]*|\'\') _ms=$(python3 -c \'import time; print(int(time.time()*1000))\' 2>/dev/null || echo 0) ;; esac',
  '  printf "===HRB_HUB_NOW_MS===\\n%s\\n===HRB_HUB_CACHE_JSON===\\n" "$_ms"',
  '  cat "$_f"',
  'else',
  '  printf "===HRB_HUB_NO_CACHE===\\n"',
  'fi'
].join('\n')

export const MAC_PROBE_SCRIPT = [
  'export LC_ALL=C LANG=C',
  'echo "===OS==="',
  'echo "Darwin"',
  'echo "===SYS==="',
  'hostname',
  'sysctl -n hw.model 2>/dev/null || echo ""',
  'sysctl -n machdep.cpu.brand_string 2>/dev/null || echo ""',
  'sysctl -n hw.ncpu 2>/dev/null || echo "1"',
  'sysctl -n hw.memsize 2>/dev/null || echo "0"',
  'echo "===LOAD==="',
  'sysctl -n vm.loadavg 2>/dev/null || echo ""',
  'echo "===SWAP==="',
  'sysctl -n vm.swapusage 2>/dev/null || echo ""',
  'echo "===UPTIME==="',
  'sysctl -n kern.boottime 2>/dev/null || echo ""',
  'echo "===PRESSURE==="',
  'memory_pressure -Q 2>/dev/null || true',
  'echo "===TOP==="',
  'top -l 2 -n 0 -s 1 2>/dev/null | grep -E "CPU usage:|PhysMem:|Load Avg:" || true',
  'echo "===GPU==="',
  'ioreg -r -d 1 -w 0 -c IOAccelerator 2>/dev/null | grep -E \'"(model|PerformanceStatistics|gpu-core-count)"\' || true',
  'echo "===DISK==="',
  'df -k / /System/Volumes/Data 2>/dev/null || df -k / 2>/dev/null || true',
  'echo "===PS_MEM==="',
  'ps -amcwwwxo pid=,user=,pcpu=,pmem=,rss=,comm= 2>/dev/null | head -n 8 || true',
  'echo "===PS_CPU==="',
  'ps -arcwwwxo pid=,user=,pcpu=,pmem=,rss=,comm= 2>/dev/null | head -n 8 || true'
].join('\n')

export const LINUX_LOCAL_MOUNTS_AWK = [
  'NF >= 3 {',
  '  dev = $1; mp = $2; fs = $3',
  '  if (fs ~ /^(fuse(\\..*)?|fusectl|nfs4?|cifs|smb3?|autofs|tmpfs|devtmpfs|squashfs|overlay|sshfs|glusterfs|ceph|lustre|9p|rpc_pipefs|nsfs|proc|sysfs|cgroup2?|debugfs|tracefs|ramfs)$/) next',
  '  if (fs !~ /^(ext[234]|xfs|btrfs|zfs|f2fs|vfat|jfs|reiserfs|bcachefs|ntfs3|exfat)$/) next',
  '  if (!((dev ~ /^\\/dev\\// && dev !~ /^\\/dev\\/loop/) || (fs == "zfs" && dev !~ /:/))) next',
  '  if (mp ~ /\\\\01[12]/) next',
  '  gsub(/\\\\040/, " ", mp)',
  '  depth = (mp == "/") ? 0 : split(mp, _p, "/")',
  '  if (!(dev in best) || depth < best_d[dev] || (depth == best_d[dev] && length(mp) < length(best[dev]))) {',
  '    if (!(dev in best)) order[++n] = dev',
  '    best[dev] = mp',
  '    best_d[dev] = depth',
  '  }',
  '}',
  'END {',
  '  for (i = 1; i <= n; i++) {',
  '    m = best[order[i]]',
  '    if (!seen_mp[m]++) print m',
  '  }',
  '}'
].join('\n')

export const LINUX_DF_FALLBACK_EXCLUDE_ARGS =
  '-x fuse -x fuse.ceph-fuse -x fuse.juicefs -x fuse.sshfs -x fuse.s3fs -x fuse.ossfs -x fusectl -x nfs -x nfs4 -x cifs -x smb3 -x autofs -x tmpfs -x devtmpfs -x squashfs -x overlay'

export const LINUX_DISK_PROBE_SCRIPT = [
  `awk '${LINUX_LOCAL_MOUNTS_AWK}' /proc/mounts 2>/dev/null | (`,
  '  set --',
  '  while IFS= read -r _m; do',
  '    [ -n "$_m" ] && set -- "$@" "$_m"',
  '  done',
  '  if [ "$#" -gt 0 ]; then',
  '    if command -v timeout >/dev/null 2>&1; then',
  '      timeout 3 df -kP -- "$@" 2>/dev/null || true',
  '    else',
  '      df -kP -- "$@" 2>/dev/null || true',
  '    fi',
  '  else',
  '    if command -v timeout >/dev/null 2>&1; then',
  `      timeout 3 df -kP ${LINUX_DF_FALLBACK_EXCLUDE_ARGS} -- / 2>/dev/null || true`,
  '    else',
  `      df -kP ${LINUX_DF_FALLBACK_EXCLUDE_ARGS} -- / 2>/dev/null || true`,
  '    fi',
  '  fi',
  ')'
].join('\n')

export const LINUX_PROBE_SCRIPT = [
  'export LC_ALL=C LANG=C',
  'echo "===OS==="',
  'echo "Linux"',
  'echo "===HOST==="',
  'hostname',
  'echo "===CPU_INFO==="',
  'nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo 2>/dev/null || echo 1',
  '(lscpu 2>/dev/null | grep -i "Model name:" | head -n 1) || (grep -m1 "model name" /proc/cpuinfo 2>/dev/null | sed "s/.*: *//") || echo ""',
  'echo "===CPU_STAT==="',
  'head -n 1 /proc/stat 2>/dev/null',
  'sleep 0.3',
  'head -n 1 /proc/stat 2>/dev/null',
  'echo "===LOAD==="',
  'cat /proc/loadavg 2>/dev/null || echo ""',
  'echo "===UPTIME==="',
  'cat /proc/uptime 2>/dev/null || echo ""',
  'echo "===MEM==="',
  'free -b 2>/dev/null || true',
  'echo "===DISK==="',
  LINUX_DISK_PROBE_SCRIPT,
  'if command -v nvidia-smi >/dev/null 2>&1; then',
  '  echo "===GPU==="',
  '  nvidia-smi --query-gpu=index,uuid,name,utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu,power.draw,power.limit --format=csv,noheader,nounits 2>/dev/null || true',
  '  printf "\n"',
  '  echo "===GPU_PROCS==="',
  '  GP=$(nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits 2>/dev/null || true)',
  '  printf "%s\\n" "$GP"',
  '  PIDS=$(printf "%s\\n" "$GP" | awk -F"," \'{gsub(/^[ \t]+|[ \t]+$/, "", $1); gsub(/^[ \t]+|[ \t]+$/, "", $2); if (NF >= 4 && $1 != "" && index($1, "[") == 0 && $1 !~ /[ \t:]/ && $2 ~ /^[1-9][0-9]*$/) print $2}\' | sort -u | paste -sd, - || true)',
  "  echo \"===GPU_PID_INFO===\"",
  "  if [ -n \"$PIDS\" ]; then",
  "    ps -o pid=,user:32=,args= -p \"$PIDS\" 2>/dev/null || true",
  "    echo \"===HOST_USERS===\"",
  "    awk -F: '($3 >= 1000 && $3 < 65534) || ($3 >= 500 && $3 < 1000 && $7 !~ /(nologin|false|sync)$/) {print $3 \":\" $1}' /etc/passwd 2>/dev/null || true",
  "    echo \"===GPU_PID_META===\"",
  "    _cids=\"\"",
  "    for _p in $(printf \"%s\" \"$PIDS\" | tr ',' ' '); do",
  "      [ -n \"$_p\" ] || continue",
  "      _st=$(awk '/^PPid:/{pp=$2} /^Uid:/{u=$2} END{printf \"%s %s\", pp, u}' \"/proc/$_p/status\" 2>/dev/null || echo \"\")",
  "      _ppid=${_st%% *}",
  "      _puid=${_st#* }",
  "      _luid=$(cat \"/proc/$_p/loginuid\" 2>/dev/null || echo \"\")",
  "      _cid=$(awk 'match($0, /(docker|cri-containerd|containerd|libpod)[-\\/][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]+/) {s=substr($0, RSTART, RLENGTH); sub(/^(docker|cri-containerd|containerd|libpod)[-\\/]/, \"\", s); print tolower(substr(s, 1, 64)); exit}' \"/proc/$_p/cgroup\" 2>/dev/null || echo \"\")",
  "      _su=\"\"",
  "      if [ -z \"$_cid\" ] && [ \"$_puid\" = \"0\" ]; then",
  "        if [ -r \"/proc/$_p/environ\" ]; then",
  "          _su=$(tr '\\0' '\\n' < \"/proc/$_p/environ\" 2>/dev/null | awk -F= '$1==\"SUDO_USER\"{print $2; exit}' || echo \"\")",
  "        fi",
  "        if [ -z \"$_su\" ] && [ -n \"$_ppid\" ] && [ -r \"/proc/$_ppid/environ\" ]; then",
  "          _su=$(tr '\\0' '\\n' < \"/proc/$_ppid/environ\" 2>/dev/null | awk -F= '$1==\"SUDO_USER\"{print $2; exit}' || echo \"\")",
  "        fi",
  "      elif [ -n \"$_cid\" ]; then",
  "        case \" $_cids \" in *\" $_cid \"*) ;; *) _cids=\"$_cids $_cid\" ;; esac",
  "      fi",
  "      printf \"%s\\t%s\\t%s\\t%s\\t%s\\n\" \"$_p\" \"$_ppid\" \"$_luid\" \"$_su\" \"$_cid\" ",
  "    done",
  "    if [ -n \"$_cids\" ]; then",
  "      echo \"===DOCKER_CLIENTS===\"",
  "      ps -eo user:32=,args= 2>/dev/null | grep -E '(^|[[:space:]/])docker[[:space:]]+(run|start|exec)\\b' | grep -v grep | head -n 60 | cut -c1-1000 || true",
  "      echo \"===GPU_DOCKER_INSPECT===\"",
  "      if command -v python3 >/dev/null 2>&1; then",
  "        python3 - $_cids <<'HRB_DOCKER_PY' 2>/dev/null || echo \"[]\" ",
  "import json, os, subprocess, sys",
  "",
  "cids = [c for c in sys.argv[1:] if c]",
  "if not cids:",
  "    print(\"[]\")",
  "    sys.exit(0)",
  "",
  "env_k = {\"OWNER\", \"USER\", \"LOGNAME\", \"SUDO_USER\", \"LAUNCHED_BY\", \"CREATED_BY\", \"USERNAME\", \"HOME\"}",
  "lbl_k = {",
  "    \"owner\", \"user\", \"username\",",
  "    \"launched_by\", \"launched-by\",",
  "    \"created_by\", \"created-by\",",
  "    \"started_by\", \"started-by\",",
  "    \"com.orca.owner\", \"orca.owner\",",
  "    \"app.owner\", \"job.owner\", \"run.owner\", \"task.owner\",",
  "}",
  "sys_p = (\"/tmp\", \"/var\", \"/etc\", \"/dev\", \"/proc\", \"/sys\", \"/run\", \"/usr\", \"/lib\", \"/lib64\", \"/opt\", \"/bin\", \"/sbin\", \"/boot\", \"/root\")",
  "",
  "def is_sys(p):",
  "    norm = (p or \"\").strip().rstrip(\"/\") or \"/\"",
  "    if norm == \"/\" or norm == \"/var/run/docker.sock\":",
  "        return True",
  "    return any(norm == x or norm.startswith(x + \"/\") for x in sys_p)",
  "",
  "raw = None",
  "for cmd in ([\"docker\", \"inspect\", \"--\"] + cids, [\"sudo\", \"-n\", \"docker\", \"inspect\", \"--\"] + cids):",
  "    try:",
  "        r = subprocess.run(cmd, capture_output=True, timeout=2.5)",
  "        if r.returncode == 0 and r.stdout.strip():",
  "            raw = r.stdout",
  "            break",
  "    except Exception:",
  "        pass",
  "",
  "if not raw:",
  "    print(\"[]\")",
  "    sys.exit(0)",
  "",
  "out = []",
  "try:",
  "    for c in json.loads(raw.decode(\"utf-8\", \"replace\")):",
  "        cfg = c.get(\"Config\") or {}",
  "        st = c.get(\"State\") or {}",
  "        lbls = {}",
  "        for k, v in (cfg.get(\"Labels\") or {}).items():",
  "            if isinstance(v, str) and k.strip().lower() in lbl_k:",
  "                lbls[k] = v",
  "        envs = [",
  "            e for e in (cfg.get(\"Env\") or [])",
  "            if isinstance(e, str) and \"=\" in e and e.split(\"=\", 1)[0].strip() in env_k",
  "        ]",
  "        mnts = []",
  "        for m in (c.get(\"Mounts\") or []):",
  "            src = m.get(\"Source\") or \"\"",
  "            rw = bool(m.get(\"RW\") is True)",
  "            item = {\"source\": src, \"destination\": m.get(\"Destination\") or \"\", \"rw\": rw}",
  "            if rw and src and not is_sys(src):",
  "                try:",
  "                    item[\"ownerUid\"] = os.stat(src).st_uid",
  "                except Exception:",
  "                    pass",
  "            mnts.append(item)",
  "        out.append({",
  "            \"id\": (c.get(\"Id\") or \"\").lower(),",
  "            \"name\": (c.get(\"Name\") or \"\").lstrip(\"/\"),",
  "            \"startedAt\": st.get(\"StartedAt\") or \"\",",
  "            \"user\": cfg.get(\"User\") or \"\",",
  "            \"labels\": lbls,",
  "            \"env\": envs,",
  "            \"mounts\": mnts,",
  "        })",
  "except Exception:",
  "    out = []",
  "",
  "print(json.dumps(out, ensure_ascii=False, separators=(\",\", \":\")))",
  "HRB_DOCKER_PY",
  "      fi",
  "    fi",
  "  fi",
  "  if command -v python3 >/dev/null 2>&1 && ( [ -r /mnt/disk2/guohongjie_home/Projects/system_dashboard/backend/adcc-public.sqlite3 ] || [ -d /run/gpu-gate ] ); then",
  "    python3 - <<'HRB_POOL_PY' 2>/dev/null || true",
  "import datetime, glob, json, os, pwd, sqlite3",
  "",
  "db_path = \"/mnt/disk2/guohongjie_home/Projects/system_dashboard/backend/adcc-public.sqlite3\"",
  "leases = []",
  "if os.path.isfile(db_path) and os.access(db_path, os.R_OK):",
  "    try:",
  "        conn = sqlite3.connect(f\"file:{db_path}?mode=ro\", uri=True, timeout=0.5)",
  "        conn.execute(\"PRAGMA query_only = ON\")",
  "        now_utc = datetime.datetime.now(datetime.timezone.utc)",
  "        rows = conn.execute(",
  "            \"SELECT l.lease_id, s.name AS server_name, l.gpu_indices, l.owner, l.task_name, \"",
  "            \"l.exclusive, l.vram_profile, l.reserved_vram_mb, l.heartbeat_at, l.expires_at \"",
  "            \"FROM gpu_leases l JOIN servers s ON l.server_id = s.id WHERE l.status = 'active'\"",
  "        ).fetchall()",
  "        conn.close()",
  "        for r in rows:",
  "            exp_raw = (r[9] or \"\").strip() if isinstance(r[9], str) else \"\"",
  "            if not exp_raw:",
  "                continue",
  "            iso = exp_raw if \"T\" in exp_raw else exp_raw.replace(\" \", \"T\")",
  "            if iso.endswith(\"Z\"):",
  "                iso = iso[:-1] + \"+00:00\"",
  "            try:",
  "                dt = datetime.datetime.fromisoformat(iso)",
  "                if dt.tzinfo is None:",
  "                    dt = dt.replace(tzinfo=datetime.timezone.utc)",
  "                else:",
  "                    dt = dt.astimezone(datetime.timezone.utc)",
  "                if dt <= now_utc:",
  "                    continue",
  "            except Exception:",
  "                continue",
  "            try:",
  "                idxs = json.loads(r[2]) if isinstance(r[2], str) else list(r[2] or [])",
  "                idxs = [int(x) for x in idxs if isinstance(x, int) and x >= 0]",
  "            except Exception:",
  "                idxs = []",
  "            if not idxs:",
  "                continue",
  "            srv = (r[1] or \"\").strip().lower()",
  "            if srv == \"local\":",
  "                srv = \"gpu3\"",
  "            leases.append({",
  "                \"leaseId\": str(r[0] or \"\"),",
  "                \"serverName\": srv,",
  "                \"gpuIndices\": idxs,",
  "                \"owner\": str(r[3] or \"\"),",
  "                \"taskName\": str(r[4] or \"\"),",
  "                \"exclusive\": bool(r[5]),",
  "                \"vramProfile\": r[6] or \"\",",
  "                \"reservedVramMiB\": int(r[7]) if r[7] is not None else 0,",
  "                \"expiresAt\": exp_raw,",
  "            })",
  "    except Exception:",
  "        leases = []",
  "",
  "minor_to_uuid = {}",
  "for info_fp in sorted(glob.glob(\"/proc/driver/nvidia/gpus/*/information\")):",
  "    try:",
  "        g_uuid = \"\"",
  "        g_minor = None",
  "        with open(info_fp, \"r\", encoding=\"utf-8\", errors=\"replace\") as f:",
  "            for ln in f:",
  "                if ln.startswith(\"GPU UUID:\"):",
  "                    g_uuid = ln.split(\":\", 1)[1].strip()",
  "                elif ln.startswith(\"Device Minor:\"):",
  "                    raw_m = ln.split(\":\", 1)[1].strip()",
  "                    if raw_m.isdigit():",
  "                        g_minor = int(raw_m)",
  "        if g_minor is not None and g_uuid:",
  "            minor_to_uuid[g_minor] = g_uuid",
  "    except Exception:",
  "        pass",
  "",
  "locks = []",
  "for fp in sorted(glob.glob(\"/run/gpu-gate/lock-*.json\")):",
  "    try:",
  "        with open(fp, \"r\", encoding=\"utf-8\") as f:",
  "            obj = json.load(f)",
  "        minor = obj.get(\"minor\")",
  "        allow_uid = obj.get(\"allow_uid\")",
  "        if not isinstance(minor, int) or not isinstance(allow_uid, int):",
  "            continue",
  "        allow_user = \"\"",
  "        try:",
  "            allow_user = pwd.getpwuid(allow_uid).pw_name",
  "        except Exception:",
  "            pass",
  "        lock_item = {",
  "            \"minor\": minor,",
  "            \"allowUid\": allow_uid,",
  "            \"allowUser\": allow_user,",
  "            \"authSlice\": str(obj.get(\"auth_slice\") or \"\"),",
  "        }",
  "        if minor in minor_to_uuid:",
  "            lock_item[\"gpuUuid\"] = minor_to_uuid[minor]",
  "        locks.append(lock_item)",
  "    except Exception:",
  "        pass",
  "",
  "if leases:",
  "    print(\"===GPU_POOL_LEASES===\")",
  "    print(json.dumps(leases, ensure_ascii=False, separators=(\",\", \":\")))",
  "if locks:",
  "    print(\"===GPU_GATE_LOCKS===\")",
  "    print(json.dumps(locks, ensure_ascii=False, separators=(\",\", \":\")))",
  "HRB_POOL_PY",
  "  fi",
  "fi",
  'echo "===PS_CPU==="',
  'ps -eo pid=,user:20=,pcpu=,pmem=,rss=,comm= --sort=-pcpu 2>/dev/null | head -n 8 || true',
  'echo "===PS_MEM==="',
  'ps -eo pid=,user:20=,pcpu=,pmem=,rss=,comm= --sort=-rss 2>/dev/null | head -n 8 || true'
].join('\n')

export const REMOTE_DISPATCH_SCRIPT = [
  'export LC_ALL=C LANG=C',
  'OS=$(uname -s 2>/dev/null || echo Linux)',
  'if [ "$OS" = "Darwin" ]; then',
  MAC_PROBE_SCRIPT,
  'else',
  LINUX_PROBE_SCRIPT,
  'fi'
].join('\n')

export function buildExecEnv(): Record<string, string | undefined> {
  const basePath = process.env.PATH || ''
  const extraPaths = ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin', '/usr/local/bin']
  const parts = basePath.split(':').filter(Boolean)
  for (const p of extraPaths) {
    if (!parts.includes(p)) parts.push(p)
  }
  return {
    ...process.env,
    PATH: parts.join(':'),
    LC_ALL: 'C'
  }
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (pid && process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL')
      return
    } catch {
      // fall through to direct child kill
    }
  }
  try {
    child.kill('SIGKILL')
  } catch {
    // ignore if already exited
  }
}

export const defaultExecRunner: CommandExecFn = (file, args, options) => {
  return new Promise((resolve, reject) => {
    const useProcessGroup = process.platform !== 'win32'
    const child = spawn(file, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: options.env,
      detached: useProcessGroup
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutLen = 0
    let stderrLen = 0
    let settled = false
    let timedOut = false
    let bufferExceeded = false

    const finishReject = (
      err: Error & { killed?: boolean; signal?: string; code?: string | number; stderr?: string }
    ) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      reject(err)
    }

    const finishResolve = () => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8')
      })
    }

    const timer =
      options.timeout > 0
        ? setTimeout(() => {
            timedOut = true
            killProcessTree(child)
            const stderr = Buffer.concat(stderrChunks).toString('utf8')
            finishReject(
              Object.assign(new Error(`Command timed out after ${options.timeout}ms`), {
                killed: true,
                signal: 'SIGKILL',
                code: 'ETIMEDOUT',
                stderr
              })
            )
          }, options.timeout)
        : null

    if (timer && typeof (timer as unknown as { unref?: () => void }).unref === 'function') {
      ;(timer as unknown as { unref: () => void }).unref()
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutLen += chunk.length
      if (stdoutLen > options.maxBuffer) {
        bufferExceeded = true
        killProcessTree(child)
        const stderr = Buffer.concat(stderrChunks).toString('utf8')
        finishReject(
          Object.assign(new Error('stdout maxBuffer length exceeded'), {
            killed: true,
            code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
            stderr
          })
        )
        return
      }
      stdoutChunks.push(chunk)
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrLen += chunk.length
      if (stderrLen <= options.maxBuffer) {
        stderrChunks.push(chunk)
      }
    })

    child.on('error', (err) => {
      killProcessTree(child)
      finishReject(err as Error)
    })

    child.on('close', (code, signal) => {
      if (settled || timedOut || bufferExceeded) return
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      if (code === 0) {
        finishResolve()
        return
      }
      finishReject(
        Object.assign(
          new Error(
            signal
              ? `Command terminated by signal ${signal}`
              : `Command exited with code ${code ?? 'unknown'}`
          ),
          {
            code: code ?? undefined,
            signal: signal ?? undefined,
            killed: Boolean(signal),
            stderr
          }
        )
      )
    })

    if (child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE when remote SSH exits before consuming stdin
      })
      if (options.input !== undefined) {
        const payload = options.input.endsWith('\n') ? options.input : `${options.input}\n`
        child.stdin.end(payload)
      } else {
        child.stdin.end()
      }
    }
  })
}

export interface SshProbeOptions {
  controlMasterDir?: string | null
  disableControlMaster?: boolean
  isFallbackRoute?: boolean
}

export function getSshControlMasterDir(): string | null {
  if (process.platform === 'win32') return null
  if (process.env.HRB_DISABLE_SSH_CONTROL_MASTER === '1') return null
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u'
  return `/tmp/orca-ssh-cm-${uid}`
}

export function hasActiveControlMasterSocket(controlMasterDir: string | null): boolean {
  if (!controlMasterDir) return false
  try {
    const entries = readdirSync(controlMasterDir)
    for (const name of entries) {
      if (!name || name.startsWith('.')) continue
      try {
        if (lstatSync(join(controlMasterDir, name)).isSocket()) {
          return true
        }
      } catch {
        // ignore race when socket is removed concurrently
      }
    }
  } catch {
    return false
  }
  return false
}

export function resolveHubCacheTimeoutMs(
  controlMasterDir: string | null,
  hasActiveSocket: boolean = hasActiveControlMasterSocket(controlMasterDir)
): number {
  return hasActiveSocket ? HUB_CACHE_HOT_TIMEOUT_MS : HUB_CACHE_COLD_TIMEOUT_MS
}

function ensureControlMasterDir(dir: string | null): string | null {
  if (!dir) return null
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
    return dir
  } catch {
    return null
  }
}

function resolveSshControlMasterDir(
  options?: SshProbeOptions,
  ensureDir = false
): string | null {
  if (options?.disableControlMaster) return null
  const dir =
    options?.controlMasterDir !== undefined ? options.controlMasterDir : getSshControlMasterDir()
  if (!dir) return null
  return ensureDir ? ensureControlMasterDir(dir) : dir
}

function buildSshBaseOpts(connectTimeout: number, controlMasterDir: string | null): string[] {
  const opts = [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${connectTimeout}`,
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    `ServerAliveInterval=${SSH_SERVER_ALIVE_INTERVAL_SEC}`,
    '-o',
    `ServerAliveCountMax=${SSH_SERVER_ALIVE_COUNT_MAX}`
  ]
  if (controlMasterDir) {
    opts.push(
      '-o',
      'ControlMaster=auto',
      '-o',
      `ControlPersist=${SSH_CONTROL_PERSIST_SEC}`,
      '-o',
      `ControlPath=${controlMasterDir}/%C`
    )
  }
  return opts
}

export function buildSshProbeArgs(
  route: RemoteHostRoute,
  sshTimeoutSec: number,
  options?: SshProbeOptions
): string[] {
  const baseConnectTimeout = Math.max(2, Math.round(sshTimeoutSec))
  const outerConnectTimeout = options?.isFallbackRoute
    ? Math.min(FALLBACK_CONNECT_TIMEOUT_SEC, baseConnectTimeout)
    : baseConnectTimeout
  const cmDir = resolveSshControlMasterDir(options, false)
  const outerOpts = buildSshBaseOpts(outerConnectTimeout, cmDir)
  const innerOpts = buildSshBaseOpts(baseConnectTimeout, null)

  if (route.jumpHost) {
    if (!isValidSshTarget(route.jumpHost) || !isValidSshTarget(route.target)) {
      throw new Error(`Unsafe SSH route rejected: ${route.jumpHost}>${route.target}`)
    }
    return [...outerOpts, '--', route.jumpHost, 'ssh', ...innerOpts, '--', route.target, 'sh', '-s']
  }

  if (!isValidSshTarget(route.target)) {
    throw new Error(`Unsafe SSH target rejected: ${route.target}`)
  }
  return [...outerOpts, '--', route.target, 'sh', '-s']
}

export function buildSshHubCacheArgs(
  hubTarget: string,
  sshTimeoutSec: number,
  options?: SshProbeOptions
): string[] {
  if (!isValidSshTarget(hubTarget)) {
    throw new Error(`Unsafe SSH hub target rejected: ${hubTarget}`)
  }
  const baseConnectTimeout = Math.max(2, Math.round(sshTimeoutSec))
  const connectTimeout = options?.isFallbackRoute
    ? Math.min(FALLBACK_CONNECT_TIMEOUT_SEC, baseConnectTimeout)
    : baseConnectTimeout
  const cmDir = resolveSshControlMasterDir(options, false)
  const outerOpts = buildSshBaseOpts(connectTimeout, cmDir)
  return [...outerOpts, '--', hubTarget, 'sh', '-s']
}

export interface HubCacheHostEntry {
  collectedAt: number
  durationMs: number
  ok: boolean
  error?: string | null
  stdout: string
}

export interface HubCachePayload {
  schemaVersion: number
  generatedAt: number
  intervalSec?: number
  hosts: Record<string, HubCacheHostEntry>
}

export interface ParsedHubCacheResponse {
  hubNowMs: number
  payload: HubCachePayload
}

export function parseHubCacheOutput(stdout: string): ParsedHubCacheResponse | null {
  if (!stdout || stdout.includes('===HRB_HUB_NO_CACHE===')) return null
  const nowMarker = '===HRB_HUB_NOW_MS==='
  const jsonMarker = '===HRB_HUB_CACHE_JSON==='
  const nowIdx = stdout.indexOf(nowMarker)
  const jsonIdx = stdout.indexOf(jsonMarker)
  if (nowIdx < 0 || jsonIdx < 0 || jsonIdx <= nowIdx) return null

  const nowStr = stdout.slice(nowIdx + nowMarker.length, jsonIdx).trim()
  const hubNowMs = Number(nowStr)
  if (!Number.isFinite(hubNowMs) || hubNowMs <= 0) return null

  const jsonText = stdout.slice(jsonIdx + jsonMarker.length).trim()
  if (!jsonText) return null

  try {
    const parsed = JSON.parse(jsonText) as Partial<HubCachePayload>
    if (
      !parsed ||
      parsed.schemaVersion !== 1 ||
      !parsed.hosts ||
      typeof parsed.hosts !== 'object'
    ) {
      return null
    }
    return {
      hubNowMs,
      payload: parsed as HubCachePayload
    }
  } catch {
    return null
  }
}

function summarizeExecError(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err || 'Unknown error')
  const e = err as { killed?: boolean; signal?: string; code?: string | number; stderr?: string; message?: string }
  if (e.killed || e.signal === 'SIGKILL' || e.code === 'ETIMEDOUT') {
    return '连接或采集超时'
  }
  const stderr = typeof e.stderr === 'string' ? e.stderr.trim() : ''
  if (stderr) {
    const firstLine = stderr
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('Warning: Permanently added'))
    if (firstLine) return firstLine.slice(0, 140)
  }
  return (e.message || '执行失败').split('\n')[0].slice(0, 140)
}

function makeOfflineHost(params: {
  id: string
  label: string
  isLocal: boolean
  error: string
  connectedVia?: string
  attemptedTargets?: string[]
  collectedAt: number
  durationMs: number
}): HostSnapshot {
  const host: HostSnapshot = {
    id: params.id,
    label: params.label,
    isLocal: params.isLocal,
    platform: 'unknown',
    online: false,
    error: params.error,
    connectedVia: params.connectedVia,
    attemptedTargets: params.attemptedTargets,
    collectedAt: params.collectedAt,
    durationMs: params.durationMs,
    hostname: params.label,
    disks: [],
    topCpuProcesses: [],
    topMemProcesses: [],
    alerts: []
  }
  host.alerts = evaluateHostAlerts(host)
  return host
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    const timerObj = t as unknown as { unref?: () => void }
    if (typeof timerObj?.unref === 'function') {
      timerObj.unref()
    }
  })
}

export async function probeLocalHost(
  settings: PluginSettings,
  runner: CommandExecFn = defaultExecRunner,
  now: () => number = Date.now,
  platformOverride?: string
): Promise<HostSnapshot> {
  const startedAt = now()
  const platform = platformOverride ?? process.platform
  const isDarwin = platform === 'darwin'
  const script = isDarwin ? MAC_FAST_PROBE_SCRIPT : LINUX_PROBE_SCRIPT
  const env = buildExecEnv()
  const sampleNativeCpu = isDarwin && runner === defaultExecRunner
  const coldStartTicks = sampleNativeCpu && !prevLocalCpuTicks ? readLocalCpuTickTotals() : null
  const coldStartWallMs = coldStartTicks ? Date.now() : 0

  try {
    const { stdout } = await runner('/bin/sh', ['-c', script], {
      timeout: 8000,
      maxBuffer: DEFAULT_MAX_BUFFER,
      env
    })

    let cpuOverride: MacCpuOverride | undefined
    if (sampleNativeCpu) {
      if (coldStartTicks) {
        const elapsed = Date.now() - coldStartWallMs
        if (elapsed < MAC_COLD_CPU_SAMPLE_MS) {
          await sleepMs(MAC_COLD_CPU_SAMPLE_MS - elapsed)
        }
        const currTicks = readLocalCpuTickTotals()
        cpuOverride = computeCpuUsageFromTicks(coldStartTicks, currTicks) ?? undefined
        prevLocalCpuTicks = currTicks
      } else if (prevLocalCpuTicks) {
        const currTicks = readLocalCpuTickTotals()
        cpuOverride = computeCpuUsageFromTicks(prevLocalCpuTicks, currTicks) ?? undefined
        prevLocalCpuTicks = currTicks
      }
    }

    const collectedAt = now()
    const durationMs = Math.max(0, collectedAt - startedAt)
    const sec = splitSections(stdout)
    const detectedOs = (sec.OS || '').trim().toLowerCase()
    if (detectedOs === 'darwin' || isDarwin) {
      return parseMacProbeOutput(stdout, {
        id: 'local',
        labelOverride: settings.localHostLabel,
        isLocal: true,
        connectedVia: 'local',
        collectedAt,
        durationMs,
        cpuOverride
      })
    }
    return parseLinuxProbeOutput(stdout, {
      id: 'local',
      label: settings.localHostLabel.trim() || 'Local Linux',
      isLocal: true,
      connectedVia: 'local',
      collectedAt,
      durationMs
    })
  } catch (err) {
    const collectedAt = now()
    return makeOfflineHost({
      id: 'local',
      label: settings.localHostLabel.trim() || 'Local Host',
      isLocal: true,
      error: summarizeExecError(err),
      collectedAt,
      durationMs: Math.max(0, collectedAt - startedAt)
    })
  }
}

export async function probeRemoteHost(
  spec: RemoteHostSpec,
  sshTimeoutSec: number,
  runner: CommandExecFn = defaultExecRunner,
  now: () => number = Date.now,
  sshOptions?: SshProbeOptions
): Promise<HostSnapshot> {
  const startedAt = now()
  const env = buildExecEnv()
  const routes = resolveSpecRoutes(spec)
  const attemptedTargets: string[] = []
  const errors: string[] = []
  const effectiveCmDir =
    runner === defaultExecRunner
      ? resolveSshControlMasterDir(sshOptions, true)
      : resolveSshControlMasterDir(sshOptions, false)
  const resolvedSshOpts: SshProbeOptions = {
    controlMasterDir: effectiveCmDir,
    disableControlMaster: !effectiveCmDir
  }

  if (routes.length === 0) {
    const collectedAt = now()
    return makeOfflineHost({
      id: spec.id,
      label: spec.label,
      isLocal: false,
      error: '未配置合法 SSH 目标（已拦截非法字符）',
      attemptedTargets,
      collectedAt,
      durationMs: Math.max(0, collectedAt - startedAt)
    })
  }

  for (let routeIdx = 0; routeIdx < routes.length; routeIdx++) {
    const route = routes[routeIdx]
    const isFallbackRoute = routeIdx > 0
    const effectiveTimeoutSec = isFallbackRoute
      ? Math.min(FALLBACK_CONNECT_TIMEOUT_SEC, sshTimeoutSec)
      : sshTimeoutSec
    attemptedTargets.push(route.display)
    const execTimeoutMs = Math.max(4000, (effectiveTimeoutSec + (route.jumpHost ? 6 : 4)) * 1000)
    try {
      const args = buildSshProbeArgs(route, sshTimeoutSec, {
        ...resolvedSshOpts,
        isFallbackRoute
      })
      const { stdout } = await runner('ssh', args, {
        timeout: execTimeoutMs,
        maxBuffer: DEFAULT_MAX_BUFFER,
        env,
        input: REMOTE_DISPATCH_SCRIPT
      })

      const collectedAt = now()
      const durationMs = Math.max(0, collectedAt - startedAt)
      const sec = splitSections(stdout)
      const detectedOs = (sec.OS || '').trim().toLowerCase()

      if (detectedOs === 'darwin') {
        return parseMacProbeOutput(stdout, {
          id: spec.id,
          labelOverride: spec.label,
          isLocal: false,
          connectedVia: route.display,
          attemptedTargets,
          collectedAt,
          durationMs
        })
      }

      return parseLinuxProbeOutput(stdout, {
        id: spec.id,
        label: spec.label,
        isLocal: false,
        connectedVia: route.display,
        attemptedTargets,
        collectedAt,
        durationMs
      })
    } catch (err) {
      errors.push(`${route.display}: ${summarizeExecError(err)}`)
    }
  }

  const collectedAt = now()
  return makeOfflineHost({
    id: spec.id,
    label: spec.label,
    isLocal: false,
    error: errors.join(' | ') || 'SSH 探测失败',
    attemptedTargets,
    collectedAt,
    durationMs: Math.max(0, collectedAt - startedAt)
  })
}

interface HubGroup {
  candidates: string[]
}

interface SpecHubBinding {
  groupIndex: number
  cacheKeys: string[]
  isDirectHub: boolean
}

function discoverHubBindings(remoteSpecs: RemoteHostSpec[]): {
  groups: HubGroup[]
  bindings: Map<number, SpecHubBinding>
} {
  const groups: HubGroup[] = []
  const hostToGroup = new Map<string, number>()

  // 1. Discover hub groups from any jumpHost chains (e.g. gpu3_ali|gpu3>...)
  for (const spec of remoteSpecs) {
    const routes = resolveSpecRoutes(spec)
    const jumpHosts = [...new Set(routes.map((r) => r.jumpHost).filter((j): j is string => Boolean(j)))]
    if (jumpHosts.length === 0) continue

    let existingIdx: number | undefined
    for (const jh of jumpHosts) {
      if (hostToGroup.has(jh)) {
        existingIdx = hostToGroup.get(jh)
        break
      }
    }

    const groupIdx = existingIdx ?? groups.length
    if (existingIdx === undefined) {
      groups.push({ candidates: [] })
    }
    const group = groups[groupIdx]
    for (const jh of jumpHosts) {
      if (!group.candidates.includes(jh)) {
        group.candidates.push(jh)
      }
      hostToGroup.set(jh, groupIdx)
    }
  }

  const bindings = new Map<number, SpecHubBinding>()
  if (groups.length === 0) return { groups, bindings }

  // 2. Bind each spec (jump target or direct hub host) to its discovered hub group
  for (let i = 0; i < remoteSpecs.length; i++) {
    const routes = resolveSpecRoutes(remoteSpecs[i])
    const jumpRoutes = routes.filter((r) => Boolean(r.jumpHost))
    if (jumpRoutes.length > 0) {
      const groupIdx = hostToGroup.get(jumpRoutes[0].jumpHost!)
      if (groupIdx !== undefined) {
        const cacheKeys = [...new Set(jumpRoutes.map((r) => r.target))]
        bindings.set(i, { groupIndex: groupIdx, cacheKeys, isDirectHub: false })
      }
      continue
    }

    const directRoutes = routes.filter((r) => !r.jumpHost)
    for (const dr of directRoutes) {
      const groupIdx = hostToGroup.get(dr.target)
      if (groupIdx !== undefined) {
        bindings.set(i, { groupIndex: groupIdx, cacheKeys: ['local'], isDirectHub: true })
        break
      }
    }
  }

  return { groups, bindings }
}

interface HubFetchResult {
  hub: string
  hubNowMs: number
  payload: HubCachePayload
  durationMs: number
}

export async function fetchHubCache(
  candidates: string[],
  sshTimeoutSec: number,
  runner: CommandExecFn,
  now: () => number,
  sshOptions?: SshProbeOptions
): Promise<HubFetchResult | null> {
  const startedAt = now()
  const env = buildExecEnv()
  const effectiveCmDir =
    runner === defaultExecRunner
      ? resolveSshControlMasterDir(sshOptions, true)
      : resolveSshControlMasterDir(sshOptions, false)
  const resolvedSshOpts: SshProbeOptions = {
    controlMasterDir: effectiveCmDir,
    disableControlMaster: !effectiveCmDir
  }

  for (let i = 0; i < candidates.length; i++) {
    const hub = candidates[i]
    if (!isValidSshTarget(hub)) continue
    const isFallbackRoute = i > 0
    const baseTimeoutMs = resolveHubCacheTimeoutMs(effectiveCmDir)
    const execTimeoutMs = isFallbackRoute
      ? Math.min(baseTimeoutMs, (FALLBACK_CONNECT_TIMEOUT_SEC + 1) * 1000)
      : baseTimeoutMs
    try {
      const args = buildSshHubCacheArgs(hub, sshTimeoutSec, {
        ...resolvedSshOpts,
        isFallbackRoute
      })
      const { stdout } = await runner('ssh', args, {
        timeout: execTimeoutMs,
        maxBuffer: DEFAULT_MAX_BUFFER,
        env,
        input: HUB_CACHE_READ_SCRIPT
      })
      const parsed = parseHubCacheOutput(stdout)
      if (!parsed) {
        // Hub answered over SSH but has no valid cache service deployed; fall back directly
        return null
      }
      return {
        hub,
        hubNowMs: parsed.hubNowMs,
        payload: parsed.payload,
        durationMs: Math.max(0, now() - startedAt)
      }
    } catch {
      // SSH failure on primary hub (e.g. gpu3_ali): try next fallback candidate (e.g. gpu3)
    }
  }
  return null
}

function tryBuildHostFromHubCache(
  spec: RemoteHostSpec,
  binding: SpecHubBinding,
  hubResult: HubFetchResult,
  now: () => number
): HostSnapshot | null {
  let freshNegative: { connectedVia: string; error: string } | null = null

  for (const key of binding.cacheKeys) {
    const entry = hubResult.payload.hosts[key]
    if (!entry || !Number.isFinite(entry.collectedAt)) continue

    // Immune to local <-> hub clock skew: both timestamps come from the hub's own clock
    const ageMs = hubResult.hubNowMs - entry.collectedAt
    if (ageMs > HUB_CACHE_MAX_AGE_MS || ageMs < -60_000) continue

    const connectedVia = binding.isDirectHub
      ? `${hubResult.hub} · cache`
      : `${hubResult.hub} → ${stripSshUser(key)} · cache`

    if (entry.ok === false) {
      if (!freshNegative) {
        const cachedError =
          typeof entry.error === 'string' && entry.error.trim()
            ? entry.error.trim()
            : '节点离线（hub cache）'
        freshNegative = { connectedVia, error: cachedError }
      }
      continue
    }

    if (entry.ok !== true) continue
    if (typeof entry.stdout !== 'string' || !entry.stdout.trim()) continue

    const collectedAt = now()
    const sec = splitSections(entry.stdout)
    const detectedOs = (sec.OS || '').trim().toLowerCase()

    if (detectedOs === 'darwin') {
      return parseMacProbeOutput(entry.stdout, {
        id: spec.id,
        labelOverride: spec.label,
        isLocal: false,
        connectedVia,
        attemptedTargets: [connectedVia],
        collectedAt,
        durationMs: hubResult.durationMs
      })
    }

    return parseLinuxProbeOutput(entry.stdout, {
      id: spec.id,
      label: spec.label,
      isLocal: false,
      connectedVia,
      attemptedTargets: [connectedVia],
      collectedAt,
      durationMs: hubResult.durationMs
    })
  }

  if (freshNegative) {
    return makeOfflineHost({
      id: spec.id,
      label: spec.label,
      isLocal: false,
      error: freshNegative.error,
      connectedVia: freshNegative.connectedVia,
      attemptedTargets: [freshNegative.connectedVia],
      collectedAt: now(),
      durationMs: hubResult.durationMs
    })
  }

  return null
}

export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const limit = Math.max(1, Math.min(Math.floor(concurrency), items.length))
  const results = new Array<R>(items.length)
  let nextIdx = 0

  async function runLane(): Promise<void> {
    while (true) {
      const idx = nextIdx++
      if (idx >= items.length) return
      results[idx] = await worker(items[idx], idx)
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runLane()))
  return results
}

export async function collectBoardSnapshot(
  settings: PluginSettings,
  runner: CommandExecFn = defaultExecRunner,
  now: () => number = Date.now,
  platformOverride?: string,
  sshOptions?: SshProbeOptions
): Promise<BoardSnapshot> {
  const remoteSpecs = parseRemoteHostSpecs(settings.remoteHosts)
  const { groups, bindings } = discoverHubBindings(remoteSpecs)

  const [localHost, hubResults] = await Promise.all([
    probeLocalHost(settings, runner, now, platformOverride),
    Promise.all(
      groups.map((g) => fetchHubCache(g.candidates, settings.sshTimeoutSec, runner, now, sshOptions))
    )
  ])

  const remoteHosts = new Array<HostSnapshot>(remoteSpecs.length)
  const fallbackIndices: number[] = []

  for (let i = 0; i < remoteSpecs.length; i++) {
    const binding = bindings.get(i)
    const hubRes = binding ? hubResults[binding.groupIndex] : null
    if (binding && hubRes) {
      const cached = tryBuildHostFromHubCache(remoteSpecs[i], binding, hubRes, now)
      if (cached) {
        remoteHosts[i] = cached
        continue
      }
    }
    fallbackIndices.push(i)
  }

  if (fallbackIndices.length > 0) {
    const fallbackResults = await mapWithConcurrency(
      fallbackIndices,
      MAX_REMOTE_CONCURRENCY,
      (specIdx) =>
        probeRemoteHost(remoteSpecs[specIdx], settings.sshTimeoutSec, runner, now, sshOptions)
    )
    for (let j = 0; j < fallbackIndices.length; j++) {
      remoteHosts[fallbackIndices[j]] = fallbackResults[j]
    }
  }

  const hosts = [localHost, ...remoteHosts]
  const alerts = hosts.flatMap((h) => h.alerts)

  return {
    collectedAt: now(),
    refreshIntervalSec: settings.refreshIntervalSec,
    hosts,
    alerts,
    poolSummary: summarizeGpuPool(hosts)
  }
}
