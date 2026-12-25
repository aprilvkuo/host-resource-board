#!/usr/bin/env python3
"""Host Resource Board lightweight cluster cache daemon (Plan A2).

Concurrently probes the local hub (gpu3) and intranet SSH targets using a
daemon-private SSH ControlMaster pool, maintains per-host previous /proc/stat
samples in memory to eliminate sleep 0.3, runs nvidia-smi queries in parallel,
resolves real GPU launcher users across Docker containers with a TTL=45s
(host, containerId, startedAt) docker inspect cache, and atomically publishes
/dev/shm/hrb-cache-<user>/cluster-v1.json.

Zero external dependencies (Python 3 standard library only).
"""

from __future__ import annotations

import argparse
import datetime
import getpass
import glob
import json
import os
import pwd
import re
import signal
import sqlite3
import subprocess
import sys
import threading
import time
from typing import Any, Callable

DEFAULT_HOSTS = (
    "local,"
    "root@172.27.128.224,"
    "guohongjie@172.28.4.52,"
    "root@172.28.4.16,"
    "guohongjie@172.28.4.81,"
    "guohongjie@172.28.4.11,"
    "guohongjie@172.28.4.70,"
    "guohongjie@172.28.4.33"
)

DEFAULT_GPU_POOL_DB_PATH = "/mnt/disk2/guohongjie_home/Projects/system_dashboard/backend/adcc-public.sqlite3"
DEFAULT_GPU_GATE_LOCK_DIR = "/run/gpu-gate"
DOCKER_INSPECT_CACHE_TTL_SEC = 45.0
DOCKER_INSPECT_NEG_TTL_SEC = 15.0
DOCKER_INSPECT_PRUNE_AGE_SEC = 300.0
DOCKER_INSPECT_SUBPROCESS_TIMEOUT_SEC = 3.5

SAFE_SSH_USER_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
SAFE_SSH_HOST_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9._:-]{0,127}$")
VALID_USERNAME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9._-]{0,31}$")
CONTAINER_ID_RE = re.compile(
    r"(?:docker|cri-containerd|containerd|libpod)[-/]([0-9a-f]{12,64})(?:\.scope)?(?:/|$|\s|\|)",
    re.IGNORECASE,
)

IGNORED_OS_USERS = {
    "root", "nobody", "nogroup", "nfsnobody", "daemon", "bin", "sys", "sync",
    "games", "man", "lp", "mail", "news", "uucp", "proxy", "www-data",
    "backup", "list", "irc", "gnats", "systemd-network", "systemd-resolve",
    "systemd-timesync", "messagebus", "syslog", "_apt", "tss", "uuidd",
    "tcpdump", "sshd", "polkitd", "chrony", "dbus", "avahi", "colord",
    "gdm", "lightdm", "docker", "containerd", "unknown",
}

IGNORED_LABEL_ENV_USERS = IGNORED_OS_USERS | {
    "ubuntu", "admin", "user", "default", "sandbox", "app", "runner", "worker",
}

IGNORED_PATH_DIRS = IGNORED_LABEL_ENV_USERS | {
    "shared", "models", "model", "datasets", "dataset", "data", "cache",
    "tmp", "temp", "work", "workspace", "public", "common", "weights",
    "weight", "hf_cache", "huggingface", "checkpoints", "checkpoint", "ckpt",
    "logs", "log", "output", "outputs", "out", "projects", "project", "local",
    "home", "mnt", "opt", "var", "etc", "usr", "lib", "lib64", "dev", "proc",
    "sys", "run", "srv", "boot", "media", "lost+found", "ceph", "ceph_data",
    "contest_ceph", "nfs", "nas", "storage", "store", "pool", "scratch",
    "eval", "runs", "images", "assets", "resources", "tools", "scripts",
    "code", "src", "apps", "test", "tests", "archive", "archives", "staging",
    "dist", "build", "venv", "conda", "miniconda3", "anaconda3", "cuda",
    "nvidia", "vllm", "sglang", "triton", "flashinfer", "torch", "pip", "uv",
    "huggingface_cache", "hub", "common-user", "users", "system", "service",
    "services",
}

SYSTEM_MOUNT_PREFIXES = (
    "/tmp", "/var", "/etc", "/dev", "/proc", "/sys", "/run", "/usr",
    "/lib", "/lib64", "/opt", "/bin", "/sbin", "/boot", "/root",
)

OWNER_LABEL_KEYS = {
    "owner", "user", "username",
    "launched_by", "launched-by",
    "created_by", "created-by",
    "started_by", "started-by",
    "com.orca.owner", "orca.owner",
    "app.owner", "job.owner", "run.owner", "task.owner",
}

DIRECT_ENV_USER_KEYS = {
    "OWNER", "USER", "LOGNAME", "SUDO_USER",
    "LAUNCHED_BY", "CREATED_BY", "USERNAME",
}

DOCKER_GLOBAL_VALUE_FLAGS = {
    "-H", "--host", "-c", "--context", "--config", "-l", "--log-level",
    "--tlscacert", "--tlscert", "--tlskey",
}

DOCKER_EXEC_VALUE_FLAGS = {
    "-e", "--env", "--env-file", "-u", "--user", "-w", "--workdir", "--detach-keys",
}

DOCKER_START_VALUE_FLAGS = {
    "--detach-keys", "--checkpoint", "--checkpoint-dir",
}

HOST_PATH_USER_PATTERNS = (
    re.compile(r"^/home/([^/]+)(?:/|$)"),
    re.compile(r"^/mnt/disk[^/]*/home/([^/]+)(?:/|$)"),
    re.compile(r"^/mnt/disk[^/]*/([^/]+)(?:/|$)"),
    re.compile(r"^/mnt/(?:data|ceph_data|contest_ceph|nfs|nas|storage|ssd|nvme[^/]*)/([^/]+)(?:/|$)"),
    re.compile(r"^/data/([^/]+)(?:/|$)"),
    re.compile(r"^/workspace/([^/]+)(?:/|$)"),
)

DOCKER_INSPECT_HELPER_PY = """import json, os, subprocess, sys

cids = [c for c in sys.argv[1:] if c]
if not cids:
    print("[]")
    sys.exit(0)

env_k = {"OWNER", "USER", "LOGNAME", "SUDO_USER", "LAUNCHED_BY", "CREATED_BY", "USERNAME", "HOME"}
lbl_k = {
    "owner", "user", "username",
    "launched_by", "launched-by",
    "created_by", "created-by",
    "started_by", "started-by",
    "com.orca.owner", "orca.owner",
    "app.owner", "job.owner", "run.owner", "task.owner",
}
sys_p = ("/tmp", "/var", "/etc", "/dev", "/proc", "/sys", "/run", "/usr", "/lib", "/lib64", "/opt", "/bin", "/sbin", "/boot", "/root")

def is_sys(p):
    norm = (p or "").strip().rstrip("/") or "/"
    if norm == "/" or norm == "/var/run/docker.sock":
        return True
    return any(norm == x or norm.startswith(x + "/") for x in sys_p)

raw = None
for cmd in (["docker", "inspect", "--"] + cids, ["sudo", "-n", "docker", "inspect", "--"] + cids):
    try:
        r = subprocess.run(cmd, capture_output=True, timeout=2.5)
        if r.returncode == 0 and r.stdout.strip():
            raw = r.stdout
            break
    except Exception:
        pass

if not raw:
    print("[]")
    sys.exit(0)

out = []
try:
    for c in json.loads(raw.decode("utf-8", "replace")):
        cfg = c.get("Config") or {}
        st = c.get("State") or {}
        lbls = {}
        for k, v in (cfg.get("Labels") or {}).items():
            if isinstance(v, str) and k.strip().lower() in lbl_k:
                lbls[k] = v
        envs = [
            e for e in (cfg.get("Env") or [])
            if isinstance(e, str) and "=" in e and e.split("=", 1)[0].strip() in env_k
        ]
        mnts = []
        for m in (c.get("Mounts") or []):
            src = m.get("Source") or ""
            rw = bool(m.get("RW") is True)
            item = {"source": src, "destination": m.get("Destination") or "", "rw": rw}
            if rw and src and not is_sys(src):
                try:
                    item["ownerUid"] = os.stat(src).st_uid
                except Exception:
                    pass
            mnts.append(item)
        out.append({
            "id": (c.get("Id") or "").lower(),
            "name": (c.get("Name") or "").lstrip("/"),
            "startedAt": st.get("StartedAt") or "",
            "user": cfg.get("User") or "",
            "labels": lbls,
            "env": envs,
            "mounts": mnts,
        })
except Exception:
    out = []

print(json.dumps(out, ensure_ascii=False, separators=(",", ":")))
"""

LINUX_LOCAL_MOUNTS_AWK = """NF >= 3 {
  dev = $1; mp = $2; fs = $3
  if (fs ~ /^(fuse(\\..*)?|fusectl|nfs4?|cifs|smb3?|autofs|tmpfs|devtmpfs|squashfs|overlay|sshfs|glusterfs|ceph|lustre|9p|rpc_pipefs|nsfs|proc|sysfs|cgroup2?|debugfs|tracefs|ramfs)$/) next
  if (fs !~ /^(ext[234]|xfs|btrfs|zfs|f2fs|vfat|jfs|reiserfs|bcachefs|ntfs3|exfat)$/) next
  if (!((dev ~ /^\\/dev\\// && dev !~ /^\\/dev\\/loop/) || (fs == "zfs" && dev !~ /:/))) next
  if (mp ~ /\\\\01[12]/) next
  gsub(/\\\\040/, " ", mp)
  depth = (mp == "/") ? 0 : split(mp, _p, "/")
  if (!(dev in best) || depth < best_d[dev] || (depth == best_d[dev] && length(mp) < length(best[dev]))) {
    if (!(dev in best)) order[++n] = dev
    best[dev] = mp
    best_d[dev] = depth
  }
}
END {
  for (i = 1; i <= n; i++) {
    m = best[order[i]]
    if (!seen_mp[m]++) print m
  }
}"""

LINUX_DF_FALLBACK_EXCLUDE_ARGS = (
    "-x fuse -x fuse.ceph-fuse -x fuse.juicefs -x fuse.sshfs -x fuse.s3fs "
    "-x fuse.ossfs -x fusectl -x nfs -x nfs4 -x cifs -x smb3 -x autofs "
    "-x tmpfs -x devtmpfs -x squashfs -x overlay"
)

LINUX_DISK_PROBE_SCRIPT = f"""awk '{LINUX_LOCAL_MOUNTS_AWK}' /proc/mounts 2>/dev/null | (
  set --
  while IFS= read -r _m; do
    [ -n "$_m" ] && set -- "$@" "$_m"
  done
  if [ "$#" -gt 0 ]; then
    if command -v timeout >/dev/null 2>&1; then
      timeout 3 df -kP -- "$@" 2>/dev/null || true
    else
      df -kP -- "$@" 2>/dev/null || true
    fi
  else
    if command -v timeout >/dev/null 2>&1; then
      timeout 3 df -kP {LINUX_DF_FALLBACK_EXCLUDE_ARGS} -- / 2>/dev/null || true
    else
      df -kP {LINUX_DF_FALLBACK_EXCLUDE_ARGS} -- / 2>/dev/null || true
    fi
  fi
)"""

GPU_PID_META_COLLECT_LINES = [
    '    echo "===HOST_USERS==="',
    r"""    awk -F: '($3 >= 1000 && $3 < 65534) || ($3 >= 500 && $3 < 1000 && $7 !~ /(nologin|false|sync)$/) {print $3 ":" $1}' /etc/passwd 2>/dev/null || true""",
    '    echo "===GPU_PID_META==="',
    '    _cids=""',
    r"""    for _p in $(printf "%s" "$PIDS" | tr ',' ' '); do""",
    '      [ -n "$_p" ] || continue',
    r"""      _st=$(awk '/^PPid:/{pp=$2} /^Uid:/{u=$2} END{printf "%s %s", pp, u}' "/proc/$_p/status" 2>/dev/null || echo "")""",
    '      _ppid=${_st%% *}',
    '      _puid=${_st#* }',
    '      _luid=$(cat "/proc/$_p/loginuid" 2>/dev/null || echo "")',
    r"""      _cid=$(awk 'match($0, /(docker|cri-containerd|containerd|libpod)[-\/][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]+/) {s=substr($0, RSTART, RLENGTH); sub(/^(docker|cri-containerd|containerd|libpod)[-\/]/, "", s); print tolower(substr(s, 1, 64)); exit}' "/proc/$_p/cgroup" 2>/dev/null || echo "")""",
    '      _su=""',
    '      if [ -z "$_cid" ] && [ "$_puid" = "0" ]; then',
    '          if [ -r "/proc/$_p/environ" ]; then',
    r"""            _su=$(tr '\0' '\n' < "/proc/$_p/environ" 2>/dev/null | awk -F= '$1=="SUDO_USER"{print $2; exit}' || echo "")""",
    '          fi',
    '          if [ -z "$_su" ] && [ -n "$_ppid" ] && [ -r "/proc/$_ppid/environ" ]; then',
    r"""            _su=$(tr '\0' '\n' < "/proc/$_ppid/environ" 2>/dev/null | awk -F= '$1=="SUDO_USER"{print $2; exit}' || echo "")""",
    '          fi',
    '      elif [ -n "$_cid" ]; then',
    '        case " $_cids " in *" $_cid "*) ;; *) _cids="$_cids $_cid" ;; esac',
    '      fi',
    '      _cepoch=""',
    '      if [ -n "$_cid" ]; then',
    r"""        _cgrel=$(awk -F: '$1=="0"{print $3; exit} $3 ~ /(docker|containerd)/{print $3; exit}' "/proc/$_p/cgroup" 2>/dev/null || echo "")""",
    '        if [ -n "$_cgrel" ]; then',
    '          if [ -d "/sys/fs/cgroup$_cgrel" ]; then _cepoch=$(stat -c %Z "/sys/fs/cgroup$_cgrel" 2>/dev/null || echo "");',
    '          elif [ -d "/sys/fs/cgroup/devices$_cgrel" ]; then _cepoch=$(stat -c %Z "/sys/fs/cgroup/devices$_cgrel" 2>/dev/null || echo ""); fi',
    '        fi',
    '      fi',
    r"""      printf "%s\t%s\t%s\t%s\t%s\t%s\n" "$_p" "$_ppid" "$_luid" "$_su" "$_cid" "$_cepoch" """,
    '    done',
    '    if [ -n "$_cids" ]; then',
    '      echo "===DOCKER_CLIENTS==="',
    r"""      ps -eo user:32=,args= 2>/dev/null | grep -E '(^|[[:space:]/])docker[[:space:]]+(run|start|exec)\b' | grep -v grep | head -n 60 | cut -c1-1000 || true""",
    '    fi',
]


def build_linux_probe_script(cold_start: bool) -> str:
    cpu_stat_block = (
        "head -n 1 /proc/stat 2>/dev/null\nsleep 0.15\nhead -n 1 /proc/stat 2>/dev/null"
        if cold_start
        else "head -n 1 /proc/stat 2>/dev/null"
    )
    return (
        "\n".join(
            [
                "export LC_ALL=C LANG=C",
                '_td=""',
                "_has_nv=0",
                "if command -v nvidia-smi >/dev/null 2>&1; then",
                "  _has_nv=1",
                '  _td=$(mktemp -d 2>/dev/null || echo "")',
                '  if [ -n "$_td" ]; then',
                "    trap 'rm -rf \"$_td\"' EXIT",
                '    nvidia-smi --query-gpu=index,uuid,name,utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu,power.draw,power.limit --format=csv,noheader,nounits >"$_td/gpu" 2>/dev/null &',
                "    _p1=$!",
                '    nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits >"$_td/procs" 2>/dev/null &',
                "    _p2=$!",
                "  fi",
                "fi",
                'echo "===OS==="',
                'echo "Linux"',
                'echo "===HOST==="',
                "hostname",
                'echo "===CPU_INFO==="',
                "nproc 2>/dev/null || grep -c ^processor /proc/cpuinfo 2>/dev/null || echo 1",
                '(lscpu 2>/dev/null | grep -i "Model name:" | head -n 1) || (grep -m1 "model name" /proc/cpuinfo 2>/dev/null | sed "s/.*: *//") || echo ""',
                'echo "===CPU_STAT==="',
                cpu_stat_block,
                'echo "===LOAD==="',
                'cat /proc/loadavg 2>/dev/null || echo ""',
                'echo "===UPTIME==="',
                'cat /proc/uptime 2>/dev/null || echo ""',
                'echo "===MEM==="',
                "free -b 2>/dev/null || true",
                'echo "===DISK==="',
                LINUX_DISK_PROBE_SCRIPT,
                'if [ "$_has_nv" = "1" ]; then',
                '  if [ -n "$_td" ]; then',
                '    wait "$_p1" 2>/dev/null || true',
                '    wait "$_p2" 2>/dev/null || true',
                '    echo "===GPU==="',
                '    cat "$_td/gpu" 2>/dev/null || true',
                '    printf "\n"',
                '    echo "===GPU_PROCS==="',
                '    cat "$_td/procs" 2>/dev/null || true',
                '    printf "\n"',
                '    PIDS=$(awk -F"," \'{gsub(/^[ \t]+|[ \t]+$/, "", $1); gsub(/^[ \t]+|[ \t]+$/, "", $2); if (NF >= 4 && $1 != "" && index($1, "[") == 0 && $1 !~ /[ \t:]/ && $2 ~ /^[1-9][0-9]*$/) print $2}\' "$_td/procs" 2>/dev/null | sort -u | paste -sd, - || true)',
                '    echo "===GPU_PID_INFO==="',
                '    if [ -n "$PIDS" ]; then',
                '      ps -o pid=,user:32=,args= -p "$PIDS" 2>/dev/null || true',
                *GPU_PID_META_COLLECT_LINES,
                '    fi',
                "  else",
                '    echo "===GPU==="',
                "    nvidia-smi --query-gpu=index,uuid,name,utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu,power.draw,power.limit --format=csv,noheader,nounits 2>/dev/null || true",
                '    printf "\n"',
                '    echo "===GPU_PROCS==="',
                "    GP=$(nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits 2>/dev/null || true)",
                '    printf "%s\\n" "$GP"',
                '    PIDS=$(printf "%s\\n" "$GP" | awk -F"," \'{gsub(/^[ \t]+|[ \t]+$/, "", $1); gsub(/^[ \t]+|[ \t]+$/, "", $2); if (NF >= 4 && $1 != "" && index($1, "[") == 0 && $1 !~ /[ \t:]/ && $2 ~ /^[1-9][0-9]*$/) print $2}\' | sort -u | paste -sd, - || true)',
                '    echo "===GPU_PID_INFO==="',
                '    if [ -n "$PIDS" ]; then',
                '      ps -o pid=,user:32=,args= -p "$PIDS" 2>/dev/null || true',
                *GPU_PID_META_COLLECT_LINES,
                '    fi',
                "  fi",
                "fi",
                'echo "===PS_CPU==="',
                "ps -eo pid=,user:20=,pcpu=,pmem=,rss=,comm= --sort=-pcpu 2>/dev/null | head -n 8 || true",
                'echo "===PS_MEM==="',
                "ps -eo pid=,user:20=,pcpu=,pmem=,rss=,comm= --sort=-rss 2>/dev/null | head -n 8 || true",
            ]
        )
        + "\n"
    )


PROBE_SCRIPT_COLD = build_linux_probe_script(cold_start=True)
PROBE_SCRIPT_WARM = build_linux_probe_script(cold_start=False)


def is_valid_ssh_target(token: str) -> bool:
    if not token or len(token) > 160 or token.startswith("-"):
        return False
    parts = token.split("@")
    if len(parts) > 2:
        return False
    if len(parts) == 2:
        user, host = parts
        if not user or not host or user.startswith("-"):
            return False
        return bool(SAFE_SSH_USER_RE.match(user) and SAFE_SSH_HOST_RE.match(host))
    return bool(SAFE_SSH_HOST_RE.match(token))


NVIDIA_SMI_ERROR_LINE_RE = re.compile(
    r"^(?:unable to determine|failed to|nvidia-smi\b|error\b|warning\b)",
    re.IGNORECASE,
)


def _is_nvidia_smi_noise_line(line: str) -> bool:
    if not line:
        return True
    lower = line.lower()
    if "no running" in lower or "unable to determine the device handle" in lower:
        return True
    return bool(NVIDIA_SMI_ERROR_LINE_RE.match(line))


def _is_valid_nvidia_uuid(raw: str) -> bool:
    if not raw or raw.startswith("["):
        return False
    return not bool(re.search(r"[\s:]", raw))


NVIDIA_SMI_PLACEHOLDER_RE = re.compile(
    r"^\[(?:n/a|not supported|unknown error|error|insufficient permissions)\]$",
    re.IGNORECASE,
)
NVIDIA_SMI_FATAL_CELL_RE = re.compile(
    r"(?:\[unknown error\]|\[error\]|unknown error|\berr!\b|unable to determine)",
    re.IGNORECASE,
)


def _is_valid_nvidia_text_field(raw: str) -> bool:
    trimmed = (raw or "").strip()
    if not trimmed:
        return False
    if NVIDIA_SMI_PLACEHOLDER_RE.match(trimmed):
        return False
    lower = trimmed.lower()
    if lower in ("n/a", "none", "unknown error") or "unable to determine" in lower:
        return False
    return True


def _parse_required_non_neg_float(raw: str) -> float | None:
    trimmed = (raw or "").strip()
    if not trimmed or NVIDIA_SMI_PLACEHOLDER_RE.match(trimmed):
        return None
    try:
        val = float(trimmed)
    except ValueError:
        return None
    if val < 0 or val != val or val == float("inf"):
        return None
    return val


def is_valid_nvidia_gpu_csv_line(raw_line: str) -> tuple[bool, int | None]:
    line = (raw_line or "").strip()
    if _is_nvidia_smi_noise_line(line):
        return False, None
    cols = [c.strip() for c in line.split(",")]
    if len(cols) < 10:
        return False, None
    if any(NVIDIA_SMI_FATAL_CELL_RE.search(c) for c in cols):
        return False, None
    if not re.match(r"^\d+$", cols[0]):
        return False, None
    idx = int(cols[0])
    if not _is_valid_nvidia_uuid(cols[1]) or not _is_valid_nvidia_text_field(cols[2]):
        return False, None
    util_pct = _parse_required_non_neg_float(cols[3])
    used_mib = _parse_required_non_neg_float(cols[5])
    total_mib = _parse_required_non_neg_float(cols[6])
    if util_pct is None or used_mib is None or total_mib is None or total_mib <= 0:
        return False, None
    return True, idx


def parse_valid_nvidia_proc_key(raw_line: str) -> tuple[str, str] | None:
    line = (raw_line or "").strip()
    if _is_nvidia_smi_noise_line(line):
        return None
    cols = [c.strip() for c in line.split(",")]
    if len(cols) < 4:
        return None
    if not _is_valid_nvidia_uuid(cols[0]):
        return None
    if not re.match(r"^[1-9]\d*$", cols[1]):
        return None
    proc_name = ", ".join(cols[2:-1]).strip()
    if not _is_valid_nvidia_text_field(proc_name):
        return None
    return (cols[0], cols[1])


def is_valid_nvidia_proc_csv_line(raw_line: str) -> bool:
    return parse_valid_nvidia_proc_key(raw_line) is not None


def sanitize_gpu_probe_sections(stdout: str) -> str:
    """Drop partial-GPU-failure noise and malformed CSV rows from ===GPU=== and ===GPU_PROCS===/===GPU_APPS===
    while strictly preserving non-contiguous physical GPU indices (e.g. 0,1,2,3,4,6,7)."""
    if not stdout:
        return stdout
    has_trailing_nl = stdout.endswith("\n")
    out_lines: list[str] = []
    current_sec = ""
    seen_gpu_indices: set[int] = set()
    seen_proc_keys: set[tuple[str, str]] = set()

    for line in stdout.replace("\r\n", "\n").split("\n"):
        if line.startswith("===") and line.endswith("===") and len(line) > 6:
            key = line[3:-3]
            if re.match(r"^[A-Z0-9_]+$", key):
                current_sec = key
                out_lines.append(line)
                continue

        if current_sec == "GPU":
            ok_gpu, idx = is_valid_nvidia_gpu_csv_line(line)
            if ok_gpu and idx is not None and idx not in seen_gpu_indices:
                seen_gpu_indices.add(idx)
                out_lines.append(line.strip())
            continue

        if current_sec in ("GPU_PROCS", "GPU_APPS"):
            proc_key = parse_valid_nvidia_proc_key(line)
            if proc_key is not None and proc_key not in seen_proc_keys:
                seen_proc_keys.add(proc_key)
                out_lines.append(line.strip())
            continue

        out_lines.append(line)

    result = "\n".join(out_lines)
    if has_trailing_nl and not result.endswith("\n"):
        result += "\n"
    return result


def split_sections(raw: str) -> dict[str, str]:
    sections: dict[str, str] = {}
    current_key = ""
    for line in raw.replace("\r\n", "\n").split("\n"):
        if line.startswith("===") and line.endswith("===") and len(line) > 6:
            key = line[3:-3]
            if re.match(r"^[A-Z0-9_]+$", key):
                current_key = key
                sections.setdefault(current_key, "")
                continue
        if current_key:
            sections[current_key] += ("\n" if sections[current_key] else "") + line
    return sections


def is_valid_non_root_os_user(candidate: str | None) -> bool:
    if not candidate:
        return False
    trimmed = candidate.strip()
    if not VALID_USERNAME_RE.match(trimmed):
        return False
    return trimmed.lower() not in IGNORED_OS_USERS


def is_valid_label_env_user(candidate: str | None) -> bool:
    if not candidate:
        return False
    trimmed = candidate.strip()
    if not VALID_USERNAME_RE.match(trimmed):
        return False
    return trimmed.lower() not in IGNORED_LABEL_ENV_USERS


def extract_container_id_from_cgroup(cgroup_text: str | None) -> str | None:
    if not cgroup_text:
        return None
    m = CONTAINER_ID_RE.search(cgroup_text)
    return m.group(1).lower() if m else None


def is_system_mount_path(raw_path: str | None) -> bool:
    if not raw_path:
        return True
    normalized = re.sub(r"/+", "/", raw_path.strip()).rstrip("/") or "/"
    if normalized == "/" or normalized == "/var/run/docker.sock":
        return True
    for prefix in SYSTEM_MOUNT_PREFIXES:
        if normalized == prefix or normalized.startswith(prefix + "/"):
            return True
    return False


def extract_user_from_host_path(raw_path: str | None) -> str | None:
    if not raw_path:
        return None
    normalized = re.sub(r"/+", "/", raw_path.strip())
    if not normalized.startswith("/"):
        return None
    for pattern in HOST_PATH_USER_PATTERNS:
        m = pattern.match(normalized)
        if not m:
            continue
        seg = m.group(1).strip()
        if not seg:
            continue
        if seg.endswith("_home") and len(seg) > 5:
            seg = seg[:-5]
        if not VALID_USERNAME_RE.match(seg):
            continue
        if seg.lower() in IGNORED_PATH_DIRS:
            continue
        return seg
    return None


def parse_host_users_section(text: str) -> tuple[dict[int, str], set[str]]:
    by_uid: dict[int, str] = {}
    known_names: set[str] = set()
    for raw_line in (text or "").splitlines():
        line = raw_line.strip()
        if not line or ":" not in line:
            continue
        uid_s, name = line.split(":", 1)
        uid_s = uid_s.strip()
        name = name.strip()
        if not uid_s.isdigit():
            continue
        uid = int(uid_s)
        if uid <= 0 or uid >= 65534:
            continue
        if not VALID_USERNAME_RE.match(name) or name.lower() in IGNORED_OS_USERS:
            continue
        by_uid[uid] = name
        known_names.add(name)
    return by_uid, known_names


def parse_gpu_pid_info_users(text: str) -> dict[int, str]:
    users: dict[int, str] = {}
    for raw_line in (text or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        m = re.match(r"^(\d+)\s+(\S+)\s+(.+)$", line)
        if m:
            users[int(m.group(1))] = m.group(2).strip()
    return users


def parse_gpu_pid_meta_section(text: str) -> dict[int, dict[str, Any]]:
    result: dict[int, dict[str, Any]] = {}
    for raw_line in (text or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        cols = line.split("\t")
        if not cols[0].isdigit():
            continue
        pid = int(cols[0])
        if pid <= 0:
            continue
        meta: dict[str, Any] = {"pid": pid}
        if len(cols) > 1 and cols[1].isdigit() and int(cols[1]) > 0:
            meta["ppid"] = int(cols[1])
        if len(cols) > 2 and cols[2].isdigit():
            meta["loginuid"] = int(cols[2])
        if len(cols) > 3 and cols[3].strip():
            su = cols[3].strip()
            if is_valid_non_root_os_user(su):
                meta["sudoUser"] = su
        if len(cols) > 4 and cols[4].strip():
            cid_raw = cols[4].strip().lower()
            if re.match(r"^[0-9a-f]{12,64}$", cid_raw):
                meta["containerId"] = cid_raw
            else:
                extracted = extract_container_id_from_cgroup(cid_raw)
                if extracted:
                    meta["containerId"] = extracted
        if len(cols) > 5 and cols[5].strip():
            meta["containerEpoch"] = cols[5].strip()
        result[pid] = meta
    return result


def parse_docker_clients_section(text: str) -> list[dict[str, str]]:
    out: list[dict[str, str]] = []
    for raw_line in (text or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        m = re.match(r"^(\S+)\s+(.+)$", line)
        if m:
            out.append({"user": m.group(1).strip(), "args": m.group(2).strip()})
    return out


def _strip_outer_quotes(token: str) -> str:
    if len(token) >= 2 and (
        (token[0] == '"' and token[-1] == '"') or (token[0] == "'" and token[-1] == "'")
    ):
        return token[1:-1]
    return token


def _tokenize_args_simple(args: str) -> list[str]:
    tokens: list[str] = []
    cur: list[str] = []
    quote: str | None = None
    for ch in args:
        if quote:
            if ch == quote:
                quote = None
            else:
                cur.append(ch)
            continue
        if ch in ('"', "'"):
            quote = ch
            continue
        if ch.isspace():
            if cur:
                tokens.append("".join(cur))
                cur = []
            continue
        cur.append(ch)
    if cur:
        tokens.append("".join(cur))
    return tokens


def _is_container_token_match(token: str, container_name: str, container_id: str) -> bool:
    clean = _strip_outer_quotes(token).strip()
    if not clean:
        return False
    if container_name and clean == container_name:
        return True
    cid_lower = container_id.lower()
    tok_lower = clean.lower()
    if len(cid_lower) >= 12 and re.match(r"^[0-9a-f]{12,64}$", tok_lower):
        short_cid = cid_lower[:12]
        return cid_lower.startswith(tok_lower) or tok_lower.startswith(short_cid)
    return False


def _parse_docker_client_invocation(args: str) -> tuple[str, list[str]] | None:
    tokens = _tokenize_args_simple(args)
    if len(tokens) < 3:
        return None
    docker_idx = -1
    for i, tok in enumerate(tokens):
        base = tok.rsplit("/", 1)[-1]
        if base == "docker":
            if i >= 2 and tokens[i - 1] in ("-c", "-lc"):
                return None
            docker_idx = i
            break
    if docker_idx < 0:
        return None

    idx = docker_idx + 1
    while idx < len(tokens) and tokens[idx].startswith("-"):
        tok = tokens[idx]
        if "=" in tok:
            idx += 1
            continue
        if tok in DOCKER_GLOBAL_VALUE_FLAGS:
            idx += 2
            continue
        idx += 1

    if idx >= len(tokens):
        return None
    sub = tokens[idx]
    if sub not in ("run", "start", "exec"):
        return None
    rest = tokens[idx + 1 :]

    if sub == "run":
        targets: list[str] = []
        for i, tok in enumerate(rest):
            if tok == "--":
                break
            if tok == "--name" and i + 1 < len(rest):
                targets.append(_strip_outer_quotes(rest[i + 1]))
                break
            if tok.startswith("--name="):
                targets.append(_strip_outer_quotes(tok[7:]))
                break
        return ("run", targets) if targets else None

    if sub == "start":
        targets = []
        i = 0
        while i < len(rest):
            tok = rest[i]
            if tok == "--":
                targets.extend(_strip_outer_quotes(t) for t in rest[i + 1 :])
                break
            if tok.startswith("-"):
                if "=" not in tok and tok in DOCKER_START_VALUE_FLAGS:
                    i += 2
                else:
                    i += 1
                continue
            targets.append(_strip_outer_quotes(tok))
            i += 1
        return ("start", targets) if targets else None

    # sub == "exec"
    i = 0
    while i < len(rest):
        tok = rest[i]
        if tok == "--":
            if i + 1 < len(rest):
                return ("exec", [_strip_outer_quotes(rest[i + 1])])
            return None
        if tok.startswith("-"):
            if "=" not in tok and tok in DOCKER_EXEC_VALUE_FLAGS:
                i += 2
            else:
                i += 1
            continue
        return ("exec", [_strip_outer_quotes(tok)])
    return None


def resolve_docker_client_user(
    clients: list[dict[str, str]], container_name: str, container_id: str
) -> str | None:
    exec_match_user: str | None = None
    for client in clients:
        user = client.get("user", "")
        if not is_valid_non_root_os_user(user):
            continue
        parsed = _parse_docker_client_invocation(client.get("args", ""))
        if not parsed:
            continue
        sub, targets = parsed
        if not any(_is_container_token_match(t, container_name, container_id) for t in targets):
            continue
        if sub in ("run", "start"):
            return user
        if exec_match_user is None:
            exec_match_user = user
    return exec_match_user


def resolve_docker_rw_mount_user(
    mounts: list[dict[str, Any]] | None,
    host_users_by_uid: dict[int, str],
    known_user_names: set[str],
) -> str | None:
    if not mounts:
        return None
    # Strictly only RW === True mounts; NEVER inspect :ro (rw === False) mounts!
    rw_mounts = [
        m for m in mounts
        if m.get("rw") is True and not is_system_mount_path(m.get("source"))
    ]
    if not rw_mounts:
        return None

    first_path_user: str | None = None
    for m in rw_mounts:
        extracted = extract_user_from_host_path(m.get("source"))
        if not extracted:
            continue
        if known_user_names and extracted in known_user_names:
            return extracted
        if first_path_user is None:
            first_path_user = extracted
    if first_path_user:
        return first_path_user

    for m in rw_mounts:
        owner_uid = m.get("ownerUid")
        if isinstance(owner_uid, int) and 0 < owner_uid < 65534:
            mapped = host_users_by_uid.get(owner_uid)
            if mapped and is_valid_non_root_os_user(mapped):
                return mapped
    return None


def resolve_docker_env_label_user(
    rec: dict[str, Any] | None, host_users_by_uid: dict[int, str]
) -> str | None:
    if not rec:
        return None
    labels = rec.get("labels") or {}
    if isinstance(labels, dict):
        for k, v in labels.items():
            if not isinstance(k, str) or not isinstance(v, str):
                continue
            if k.strip().lower() not in OWNER_LABEL_KEYS:
                continue
            if is_valid_label_env_user(v):
                return v.strip()

    envs = rec.get("env") or []
    if isinstance(envs, list):
        home_user: str | None = None
        for item in envs:
            if not isinstance(item, str) or "=" not in item:
                continue
            k, v = item.split("=", 1)
            k = k.strip()
            v = v.strip()
            if not v:
                continue
            if k in DIRECT_ENV_USER_KEYS:
                if is_valid_label_env_user(v):
                    return v
            elif k == "HOME" and home_user is None:
                home_user = extract_user_from_host_path(v)
        if home_user:
            return home_user

    user_cfg = rec.get("user")
    if isinstance(user_cfg, str) and user_cfg.strip():
        user_part = user_cfg.split(":", 1)[0].strip()
        if user_part:
            if user_part.isdigit():
                uid = int(user_part)
                if 0 < uid < 65534:
                    mapped = host_users_by_uid.get(uid)
                    if mapped and is_valid_non_root_os_user(mapped):
                        return mapped
            elif is_valid_label_env_user(user_part):
                return user_part

    return None


def resolve_docker_name_user(
    container_name: str | None, known_user_names: set[str]
) -> str | None:
    if not container_name or not known_user_names:
        return None
    candidates = sorted(
        (
            u for u in known_user_names
            if len(u) >= 3
            and u.lower() not in IGNORED_PATH_DIRS
            and u.lower() not in IGNORED_LABEL_ENV_USERS
        ),
        key=len,
        reverse=True,
    )
    for user in candidates:
        if re.search(rf"(?:^|[-_./:]){re.escape(user)}(?:$|[-_./:])", container_name, re.IGNORECASE):
            return user
    return None


def resolve_gpu_pid_launcher(
    os_user: str,
    meta: dict[str, Any] | None,
    clients: list[dict[str, str]],
    inspect_by_id: dict[str, dict[str, Any]],
    host_users_by_uid: dict[int, str],
    known_user_names: set[str],
) -> dict[str, str] | None:
    cid = meta.get("containerId") if meta else None
    if cid:
        cid_l = str(cid).lower()
        rec = inspect_by_id.get(cid_l) or inspect_by_id.get(cid_l[:12])
        container_name = (rec.get("name") or "").lstrip("/") if rec else ""
        base: dict[str, str] = {"containerName": container_name} if container_name else {}

        client_user = resolve_docker_client_user(clients, container_name, cid_l)
        if client_user:
            return {"launcherUser": client_user, "launcherSource": "docker_client", **base}

        rw_user = resolve_docker_rw_mount_user(
            rec.get("mounts") if rec else None, host_users_by_uid, known_user_names
        )
        if rw_user:
            return {"launcherUser": rw_user, "launcherSource": "docker_rw_mount", **base}

        env_label_user = resolve_docker_env_label_user(rec, host_users_by_uid)
        if env_label_user:
            return {"launcherUser": env_label_user, "launcherSource": "docker_env_label", **base}

        name_user = resolve_docker_name_user(container_name, known_user_names)
        if name_user:
            return {"launcherUser": name_user, "launcherSource": "docker_name", **base}

        if os_user and os_user not in ("root", "unknown") and is_valid_non_root_os_user(os_user):
            return {"launcherUser": os_user, "launcherSource": "host_proc", **base}

        return {"launcherUser": "root", "launcherSource": "container_root", **base}

    if os_user and os_user not in ("root", "unknown"):
        return {"launcherUser": os_user, "launcherSource": "host_proc"}

    if os_user == "root":
        loginuid = meta.get("loginuid") if meta else None
        if isinstance(loginuid, int) and 0 < loginuid < 4294967295:
            mapped = host_users_by_uid.get(loginuid)
            if mapped and is_valid_non_root_os_user(mapped):
                return {"launcherUser": mapped, "launcherSource": "loginuid"}
        sudo_user = meta.get("sudoUser") if meta else None
        if isinstance(sudo_user, str) and is_valid_non_root_os_user(sudo_user):
            return {"launcherUser": sudo_user, "launcherSource": "sudo_user"}
        return {"launcherUser": "root", "launcherSource": "host_proc"}

    return None


def resolve_gpu_process_launchers(
    pid_users: dict[int, str],
    pid_meta: dict[int, dict[str, Any]],
    clients: list[dict[str, str]],
    inspect_by_id: dict[str, dict[str, Any]],
    host_users_by_uid: dict[int, str],
    known_user_names: set[str],
) -> dict[str, dict[str, str]]:
    out: dict[str, dict[str, str]] = {}
    all_pids = sorted(set(pid_users.keys()) | set(pid_meta.keys()))
    for pid in all_pids:
        os_user = pid_users.get(pid, "unknown")
        resolved = resolve_gpu_pid_launcher(
            os_user=os_user,
            meta=pid_meta.get(pid),
            clients=clients,
            inspect_by_id=inspect_by_id,
            host_users_by_uid=host_users_by_uid,
            known_user_names=known_user_names,
        )
        if resolved:
            out[str(pid)] = resolved
    return out




def normalize_pool_server_name(raw: str | None) -> str:
    s = (raw or "").strip().lower()
    if not s:
        return ""
    if s.startswith("remote:"):
        s = s[7:].strip()
    if "@" in s:
        s = s.rsplit("@", 1)[1].strip()
    mapping = {
        "local": "gpu3",
        "gpu3": "gpu3",
        "gpu3_ali": "gpu3",
        "ucloud-wlcb-gpu-003": "gpu3",
        "gpu224": "gpu224",
        "172.27.128.224": "gpu224",
        "m7-model-gpu16": "gpu224",
        "gpu52": "gpu52",
        "172.28.4.52": "gpu52",
        "ucloud-wlcb-gpu-052": "gpu52",
        "gpu16": "gpu16",
        "172.28.4.16": "gpu16",
        "ucloud-wlcb-gpu-016": "gpu16",
        "gpu81": "gpu81",
        "172.28.4.81": "gpu81",
        "ucloud-wlcb-gpu-081": "gpu81",
        "gpu11": "gpu11",
        "172.28.4.11": "gpu11",
        "ucloud-wlcb-gpu-011": "gpu11",
        "gpu70": "gpu70",
        "172.28.4.70": "gpu70",
        "ucloud-wlcb-gpu-070": "gpu70",
        "gpu33": "gpu33",
        "172.28.4.33": "gpu33",
        "ucloud-wlcb-gpu-033": "gpu33",
    }
    return mapping.get(s, s)


def parse_utc_datetime(raw: str | None) -> datetime.datetime | None:
    if not raw or not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s:
        return None
    iso = s if "T" in s else s.replace(" ", "T")
    if iso.endswith("Z") or iso.endswith("z"):
        iso = iso[:-1] + "+00:00"
    try:
        dt = datetime.datetime.fromisoformat(iso)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=datetime.timezone.utc)
    return dt.astimezone(datetime.timezone.utc)


def _read_gpu_pool_leases_raw(
    db_path: str = DEFAULT_GPU_POOL_DB_PATH,
    now_utc: datetime.datetime | None = None,
) -> dict[str, list[dict[str, Any]]] | None:
    """Returns grouped leases, {} if DB does not exist, or None on transient SQLite read error."""
    if not db_path or not os.path.exists(db_path):
        return {}
    if not os.path.isfile(db_path) or not os.access(db_path, os.R_OK):
        return None
    now = now_utc or datetime.datetime.now(datetime.timezone.utc)
    grouped: dict[str, list[dict[str, Any]]] = {}
    conn: sqlite3.Connection | None = None
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=0.5)
        conn.execute("PRAGMA query_only = ON")
        rows = conn.execute(
            "SELECT l.lease_id, s.name AS server_name, l.gpu_indices, l.owner, l.task_name, "
            "l.exclusive, l.vram_profile, l.reserved_vram_mb, l.heartbeat_at, l.expires_at "
            "FROM gpu_leases l JOIN servers s ON l.server_id = s.id WHERE l.status = 'active'"
        ).fetchall()
        for r in rows:
            exp_raw = (r[9] or "").strip() if isinstance(r[9], str) else ""
            exp_dt = parse_utc_datetime(exp_raw)
            if exp_dt is None or exp_dt <= now:
                continue
            try:
                raw_idxs = json.loads(r[2]) if isinstance(r[2], str) else list(r[2] or [])
                gpu_indices = [int(x) for x in raw_idxs if isinstance(x, int) and x >= 0]
            except Exception:
                gpu_indices = []
            if not gpu_indices:
                continue
            srv = normalize_pool_server_name(str(r[1] or ""))
            if not srv:
                continue
            lease = {
                "leaseId": str(r[0] or "").strip(),
                "serverName": srv,
                "gpuIndices": gpu_indices,
                "owner": str(r[3] or "").strip(),
                "taskName": str(r[4] or "").strip(),
                "exclusive": bool(r[5]),
                "vramProfile": str(r[6] or "").strip(),
                "reservedVramMiB": int(r[7]) if r[7] is not None else 0,
                "expiresAt": exp_raw,
            }
            if lease["leaseId"] and lease["owner"]:
                grouped.setdefault(srv, []).append(lease)
    except Exception:
        return None
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
    return grouped




def read_gpu_pool_leases(
    db_path: str = DEFAULT_GPU_POOL_DB_PATH,
    now_utc: datetime.datetime | None = None,
) -> dict[str, list[dict[str, Any]]]:
    """Read-only SQLite query for active unexpired gpu-pool leases (safe {} fallback)."""
    res = _read_gpu_pool_leases_raw(db_path, now_utc)
    return {} if res is None else res


class SharedLeaseSnapshotCache:
    """Shares one SQLite read across all host workers (2s TTL) and preserves
    last-known-good unexpired leases on transient SQLite lock/read errors."""

    def __init__(self, db_path: str, ttl_sec: float = 2.0) -> None:
        self.db_path = db_path
        self.ttl_sec = ttl_sec
        self._lock = threading.Lock()
        self._last_mono: float = 0.0
        self._last_good: dict[str, list[dict[str, Any]]] = {}

    def get_by_server(
        self,
        now_mono: float | None = None,
        now_utc: datetime.datetime | None = None,
    ) -> dict[str, list[dict[str, Any]]]:
        now_m = time.monotonic() if now_mono is None else now_mono
        now_u = now_utc or datetime.datetime.now(datetime.timezone.utc)
        with self._lock:
            if self._last_mono > 0.0 and (now_m - self._last_mono) < self.ttl_sec:
                return self._filter_unexpired(self._last_good, now_u)
            fresh = _read_gpu_pool_leases_raw(self.db_path, now_u)
            if fresh is not None:
                self._last_good = fresh
                self._last_mono = now_m
                return fresh
            return self._filter_unexpired(self._last_good, now_u)

    @staticmethod
    def _filter_unexpired(
        grouped: dict[str, list[dict[str, Any]]], now_utc: datetime.datetime
    ) -> dict[str, list[dict[str, Any]]]:
        out: dict[str, list[dict[str, Any]]] = {}
        for srv, leases in grouped.items():
            alive = []
            for l in leases:
                exp_dt = parse_utc_datetime(l.get("expiresAt"))
                if exp_dt is not None and exp_dt > now_utc:
                    alive.append(l)
            if alive:
                out[srv] = alive
        return out


def read_nvidia_minor_to_uuid(proc_gpu_glob: str = "/proc/driver/nvidia/gpus/*/information") -> dict[int, str]:
    """Read-only map of NVIDIA device minor -> GPU UUID from /proc/driver/nvidia/gpus/*/information."""
    mapping: dict[int, str] = {}
    for fp in sorted(glob.glob(proc_gpu_glob)):
        try:
            g_uuid = ""
            g_minor: int | None = None
            with open(fp, "r", encoding="utf-8", errors="replace") as f:
                for ln in f:
                    if ln.startswith("GPU UUID:"):
                        g_uuid = ln.split(":", 1)[1].strip()
                    elif ln.startswith("Device Minor:"):
                        raw_m = ln.split(":", 1)[1].strip()
                        if raw_m.isdigit():
                            g_minor = int(raw_m)
            if g_minor is not None and g_uuid:
                mapping[g_minor] = g_uuid
        except Exception:
            continue
    return mapping


def read_gpu_gate_locks(
    lock_dir: str = DEFAULT_GPU_GATE_LOCK_DIR,
    minor_to_uuid: dict[int, str] | None = None,
) -> list[dict[str, Any]]:
    """Read-only scan of /run/gpu-gate/lock-<minor>.json hardware gate locks."""
    if not lock_dir or not os.path.isdir(lock_dir):
        return []
    uuid_map = read_nvidia_minor_to_uuid() if minor_to_uuid is None else minor_to_uuid
    locks: list[dict[str, Any]] = []
    for fp in sorted(glob.glob(os.path.join(lock_dir, "lock-*.json"))):
        try:
            with open(fp, "r", encoding="utf-8") as f:
                obj = json.load(f)
            if not isinstance(obj, dict):
                continue
            minor = obj.get("minor")
            allow_uid = obj.get("allow_uid")
            if not isinstance(minor, int) or minor < 0:
                continue
            if not isinstance(allow_uid, int) or allow_uid < 0:
                continue
            allow_user = ""
            try:
                allow_user = pwd.getpwuid(allow_uid).pw_name
            except Exception:
                pass
            item: dict[str, Any] = {
                "minor": minor,
                "allowUid": allow_uid,
            }
            if minor in uuid_map:
                item["gpuUuid"] = uuid_map[minor]
            if allow_user:
                item["allowUser"] = allow_user
            auth_slice = str(obj.get("auth_slice") or "").strip()
            if auth_slice:
                item["authSlice"] = auth_slice
            locks.append(item)
        except Exception:
            continue
    return locks


class DockerInspectCache:
    """Thread-safe TTL=45s cache keyed by (host, containerId, startedAt)."""

    def __init__(
        self,
        ttl_sec: float = DOCKER_INSPECT_CACHE_TTL_SEC,
        neg_ttl_sec: float = DOCKER_INSPECT_NEG_TTL_SEC,
        prune_age_sec: float = DOCKER_INSPECT_PRUNE_AGE_SEC,
    ) -> None:
        self.ttl_sec = ttl_sec
        self.neg_ttl_sec = neg_ttl_sec
        self.prune_age_sec = prune_age_sec
        self._lock = threading.Lock()
        # (host, cid, startedAt) -> (record, last_access_mono)
        self._records: dict[tuple[str, str, str], tuple[dict[str, Any], float]] = {}
        # (host, cid) -> (startedAt, observed_epoch, expires_at_mono)
        self._index: dict[tuple[str, str], tuple[str, str, float]] = {}
        # (host, cid) -> retry_after_mono
        self._neg_until: dict[tuple[str, str], float] = {}

    def get_records(
        self,
        host: str,
        cids: list[str],
        fetcher: Callable[[list[str]], list[dict[str, Any]]],
        now_mono: float | None = None,
        observed_epochs: dict[str, str] | None = None,
    ) -> dict[str, dict[str, Any]]:
        if not cids:
            return {}
        now = time.monotonic() if now_mono is None else now_mono
        epochs = observed_epochs or {}
        unique_cids = sorted({c.strip().lower() for c in cids if c and c.strip()})
        resolved: dict[str, dict[str, Any]] = {}
        missing: list[str] = []

        with self._lock:
            for cid in unique_cids:
                obs_epoch = str(epochs.get(cid) or "")
                idx_entry = self._index.get((host, cid))
                if idx_entry is not None:
                    started_at, cached_epoch, expires_at = idx_entry
                    epoch_changed = bool(obs_epoch and cached_epoch and obs_epoch != cached_epoch)
                    rec_entry = self._records.get((host, cid, started_at))
                    if not epoch_changed and rec_entry is not None and now < expires_at:
                        rec, _ = rec_entry
                        self._records[(host, cid, started_at)] = (rec, now)
                        resolved[cid] = rec
                        if len(cid) >= 12:
                            resolved[cid[:12]] = rec
                        continue
                neg_exp = self._neg_until.get((host, cid), 0.0)
                if now < neg_exp:
                    continue
                missing.append(cid)

        if missing:
            fetched_records: list[dict[str, Any]] = []
            try:
                fetched_records = fetcher(missing) or []
            except Exception:
                fetched_records = []

            fetched_map: dict[str, dict[str, Any]] = {}
            for rec in fetched_records:
                if not isinstance(rec, dict):
                    continue
                rid = str(rec.get("id") or "").strip().lower()
                if not rid:
                    continue
                fetched_map[rid] = rec
                if len(rid) >= 12:
                    fetched_map[rid[:12]] = rec

            now_after = time.monotonic() if now_mono is None else now_mono
            with self._lock:
                for cid in missing:
                    rec = fetched_map.get(cid) or fetched_map.get(cid[:12])
                    if rec is not None:
                        started_at = str(rec.get("startedAt") or "")
                        obs_epoch = str(epochs.get(cid) or "")
                        full_id = str(rec.get("id") or cid).strip().lower()
                        self._records[(host, cid, started_at)] = (rec, now_after)
                        self._index[(host, cid)] = (started_at, obs_epoch, now_after + self.ttl_sec)
                        if full_id and full_id != cid:
                            self._records[(host, full_id, started_at)] = (rec, now_after)
                            self._index[(host, full_id)] = (started_at, obs_epoch, now_after + self.ttl_sec)
                        self._neg_until.pop((host, cid), None)
                        resolved[cid] = rec
                        if len(cid) >= 12:
                            resolved[cid[:12]] = rec
                    else:
                        self._neg_until[(host, cid)] = now_after + self.neg_ttl_sec

                self._prune_locked(now_after)

        return resolved

    def _prune_locked(self, now: float) -> None:
        cutoff = now - self.prune_age_sec
        stale_records = [k for k, (_, ts) in self._records.items() if ts < cutoff]
        for k in stale_records:
            self._records.pop(k, None)
        stale_idx = [k for k, (_, _, exp) in self._index.items() if exp < cutoff]
        for k in stale_idx:
            self._index.pop(k, None)
        stale_neg = [k for k, exp in self._neg_until.items() if exp < now]
        for k in stale_neg:
            self._neg_until.pop(k, None)


def parse_cpu_stat_total(line: str) -> int | None:
    stripped = line.strip()
    if not stripped.startswith("cpu "):
        return None
    parts = stripped.split()[1:]
    if len(parts) < 4:
        return None
    try:
        return sum(int(p) for p in parts)
    except ValueError:
        return None


def synthesize_cpu_stat_section(
    stdout: str, prev_line: str | None
) -> tuple[str, str | None]:
    """Ensure ===CPU_STAT=== has two /proc/stat lines (prev + curr) and return latest line."""
    lines = stdout.splitlines()
    start_idx: int | None = None
    end_idx = len(lines)
    for idx, line in enumerate(lines):
        if line == "===CPU_STAT===":
            start_idx = idx + 1
            continue
        if start_idx is not None and line.startswith("===") and line.endswith("==="):
            end_idx = idx
            break

    if start_idx is None:
        return stdout, prev_line

    cpu_lines = [l.strip() for l in lines[start_idx:end_idx] if l.strip().startswith("cpu ")]
    if not cpu_lines:
        return stdout, prev_line

    latest_line = cpu_lines[-1]
    if len(cpu_lines) >= 2:
        return stdout, latest_line

    if prev_line:
        prev_total = parse_cpu_stat_total(prev_line)
        curr_total = parse_cpu_stat_total(latest_line)
        if prev_total is not None and curr_total is not None and curr_total > prev_total:
            new_lines = lines[:start_idx] + [prev_line, latest_line] + lines[end_idx:]
            suffix = "\n" if stdout.endswith("\n") else ""
            return "\n".join(new_lines) + suffix, latest_line

    return stdout, latest_line


def ensure_private_dir(path: str) -> None:
    os.makedirs(path, mode=0o700, exist_ok=True)
    try:
        os.chmod(path, 0o700)
    except OSError:
        pass


def kill_process_group(proc: subprocess.Popen[bytes]) -> None:
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    except OSError:
        try:
            proc.kill()
        except OSError:
            pass


def summarize_stderr(stderr_text: str, returncode: int) -> str:
    for raw in stderr_text.splitlines():
        line = raw.strip()
        if line and not line.startswith("Warning: Permanently added"):
            return line[:160]
    return f"Command exited with code {returncode}"


class ClusterCacheDaemon:
    def __init__(
        self,
        hosts: list[str],
        interval_sec: float,
        ssh_timeout_sec: float,
        connect_timeout_sec: int,
        cache_path: str,
        cm_dir: str,
    ) -> None:
        self.hosts = hosts
        self.interval_sec = interval_sec
        self.ssh_timeout_sec = ssh_timeout_sec
        self.connect_timeout_sec = connect_timeout_sec
        self.cache_path = cache_path
        self.cm_dir = cm_dir

        self.stop_event = threading.Event()
        self.state_lock = threading.Lock()
        self.write_lock = threading.Lock()
        self.active_procs_lock = threading.Lock()
        self.active_procs: set[subprocess.Popen[bytes]] = set()
        self.host_entries: dict[str, dict[str, Any]] = {}
        self.prev_cpu_stat: dict[str, str] = {}
        self.docker_cache = DockerInspectCache()
        self.gpu_pool_db_path = os.environ.get("HRB_GPU_POOL_DB_PATH", DEFAULT_GPU_POOL_DB_PATH)
        self.gpu_gate_lock_dir = os.environ.get("HRB_GPU_GATE_LOCK_DIR", DEFAULT_GPU_GATE_LOCK_DIR)
        self.lease_cache = SharedLeaseSnapshotCache(self.gpu_pool_db_path, ttl_sec=2.0)

        ensure_private_dir(os.path.dirname(self.cache_path))
        ensure_private_dir(self.cm_dir)

    def _run_subprocess(
        self, cmd: list[str], stdin_data: bytes, timeout_sec: float
    ) -> tuple[bool, str, str | None]:
        env = os.environ.copy()
        env["LC_ALL"] = "C"
        env["LANG"] = "C"
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            start_new_session=True,
        )
        with self.active_procs_lock:
            self.active_procs.add(proc)
        try:
            stdout_b, stderr_b = proc.communicate(input=stdin_data, timeout=timeout_sec)
            stdout_s = stdout_b.decode("utf-8", errors="replace")
            stderr_s = stderr_b.decode("utf-8", errors="replace")
            if proc.returncode == 0:
                return True, stdout_s, None
            return False, stdout_s, summarize_stderr(stderr_s, proc.returncode)
        except subprocess.TimeoutExpired:
            kill_process_group(proc)
            try:
                proc.communicate(timeout=2)
            except Exception:
                pass
            return False, "", f"timeout after {timeout_sec:.1f}s"
        except Exception as exc:
            kill_process_group(proc)
            return False, "", str(exc)[:160]
        finally:
            with self.active_procs_lock:
                self.active_procs.discard(proc)

    def _build_ssh_cmd(self, target: str, remote_args: list[str]) -> list[str]:
        return [
            "ssh",
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            f"ConnectTimeout={self.connect_timeout_sec}",
            "-o",
            "StrictHostKeyChecking=accept-new",
            "-o",
            "ServerAliveInterval=5",
            "-o",
            "ServerAliveCountMax=2",
            "-o",
            "ControlMaster=auto",
            "-o",
            "ControlPersist=600",
            "-o",
            f"ControlPath={self.cm_dir}/%C",
            "--",
            target,
            *remote_args,
        ]

    def _fetch_docker_inspect(
        self, target: str, cids: list[str], budget_sec: float | None = None
    ) -> list[dict[str, Any]]:
        safe_cids = [c for c in cids if re.match(r"^[0-9a-f]{12,64}$", c)]
        if not safe_cids:
            return []
        if budget_sec is not None and budget_sec < 0.8:
            return []
        if target == "local":
            cmd = ["python3", "-", *safe_cids]
        else:
            cmd = self._build_ssh_cmd(target, ["python3", "-", *safe_cids])

        timeout_cap = min(DOCKER_INSPECT_SUBPROCESS_TIMEOUT_SEC, max(2.5, self.ssh_timeout_sec))
        if budget_sec is not None:
            timeout_cap = max(0.8, min(timeout_cap, budget_sec))
        ok, stdout_s, _ = self._run_subprocess(
            cmd,
            DOCKER_INSPECT_HELPER_PY.encode("utf-8"),
            timeout_cap,
        )
        if not ok or not stdout_s.strip():
            return []
        try:
            parsed = json.loads(stdout_s.strip())
            return parsed if isinstance(parsed, list) else []
        except Exception:
            return []

    def _enrich_stdout_with_launchers(
        self, target: str, stdout_s: str, remaining_budget_sec: float | None = None
    ) -> str:
        sections = split_sections(stdout_s)
        extra_sections: list[str] = []

        pid_users = parse_gpu_pid_info_users(sections.get("GPU_PID_INFO", ""))
        pid_meta = parse_gpu_pid_meta_section(sections.get("GPU_PID_META", ""))
        if pid_users or pid_meta:
            host_users_by_uid, known_user_names = parse_host_users_section(
                sections.get("HOST_USERS", "")
            )
            docker_clients = parse_docker_clients_section(sections.get("DOCKER_CLIENTS", ""))
            active_cids = sorted(
                {
                    str(m["containerId"])
                    for m in pid_meta.values()
                    if m.get("containerId")
                }
            )
            inspect_by_id: dict[str, dict[str, Any]] = {}
            if active_cids:
                observed_epochs = {
                    str(m["containerId"]): str(m["containerEpoch"])
                    for m in pid_meta.values()
                    if m.get("containerId") and m.get("containerEpoch")
                }
                inspect_by_id = self.docker_cache.get_records(
                    target,
                    active_cids,
                    lambda missing: self._fetch_docker_inspect(
                        target, missing, budget_sec=remaining_budget_sec
                    ),
                    observed_epochs=observed_epochs,
                )

            launchers = resolve_gpu_process_launchers(
                pid_users=pid_users,
                pid_meta=pid_meta,
                clients=docker_clients,
                inspect_by_id=inspect_by_id,
                host_users_by_uid=host_users_by_uid,
                known_user_names=known_user_names,
            )
            if launchers:
                encoded = json.dumps(launchers, ensure_ascii=False, separators=(",", ":"))
                extra_sections.append(f"===GPU_PID_LAUNCHERS===\n{encoded}")

        # Attach active gpu-pool leases (even when 0 GPU compute processes are running!)
        canonical_srv = normalize_pool_server_name(target)
        if canonical_srv:
            leases_by_srv = self.lease_cache.get_by_server()
            host_leases = leases_by_srv.get(canonical_srv) or []
            if host_leases:
                encoded_leases = json.dumps(host_leases, ensure_ascii=False, separators=(",", ":"))
                extra_sections.append(f"===GPU_POOL_LEASES===\n{encoded_leases}")

        # Attach local gpu-gate hardware locks on gpu3
        if target == "local":
            gate_locks = read_gpu_gate_locks(self.gpu_gate_lock_dir)
            if gate_locks:
                encoded_locks = json.dumps(gate_locks, ensure_ascii=False, separators=(",", ":"))
                extra_sections.append(f"===GPU_GATE_LOCKS===\n{encoded_locks}")

        if not extra_sections:
            return stdout_s

        sep = "" if stdout_s.endswith("\n") else "\n"
        return f"{stdout_s}{sep}" + "\n".join(extra_sections) + "\n"

    def _evict_control_master(self, target: str) -> None:
        if target == "local":
            return
        cmd = [
            "ssh",
            "-O",
            "exit",
            "-o",
            f"ControlPath={self.cm_dir}/%C",
            "--",
            target,
        ]
        try:
            subprocess.run(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=2,
                check=False,
            )
        except Exception:
            pass

    def probe_host(self, target: str) -> dict[str, Any]:
        started = time.monotonic()
        prev_cpu = self.prev_cpu_stat.get(target)
        script = PROBE_SCRIPT_WARM if prev_cpu else PROBE_SCRIPT_COLD

        if target == "local":
            cmd = ["/bin/sh", "-s"]
            timeout_sec = max(4.0, self.ssh_timeout_sec)
        else:
            cmd = self._build_ssh_cmd(target, ["sh", "-s"])
            timeout_sec = max(4.0, self.ssh_timeout_sec)

        ok, stdout_s, error_s = self._run_subprocess(
            cmd, script.encode("utf-8"), timeout_sec
        )

        if ok and stdout_s:
            stdout_s = sanitize_gpu_probe_sections(stdout_s)
            stdout_s, next_prev = synthesize_cpu_stat_section(stdout_s, prev_cpu)
            if next_prev:
                self.prev_cpu_stat[target] = next_prev
            try:
                rem_budget = max(0.0, timeout_sec - (time.monotonic() - started))
                stdout_s = self._enrich_stdout_with_launchers(
                    target, stdout_s, remaining_budget_sec=rem_budget
                )
            except Exception:
                # Never allow launcher enrichment errors to fail host metrics collection
                pass
        elif not ok and target != "local":
            self._evict_control_master(target)

        duration_ms = max(0, int((time.monotonic() - started) * 1000))
        collected_at = int(time.time() * 1000)

        return {
            "collectedAt": collected_at,
            "durationMs": duration_ms,
            "ok": bool(ok and stdout_s),
            "error": error_s if not ok else (None if stdout_s else "empty probe output"),
            "stdout": stdout_s if ok else "",
        }

    def write_snapshot(self) -> None:
        cache_dir = os.path.dirname(self.cache_path)
        tmp_path = os.path.join(cache_dir, f".cluster-v1.json.{os.getpid()}.tmp")

        # Hold write_lock while capturing state_lock snapshot so concurrent host workers
        # can never overwrite a newer cluster-v1.json with an older in-flight snapshot.
        with self.write_lock:
            with self.state_lock:
                payload = {
                    "schemaVersion": 1,
                    "generatedAt": int(time.time() * 1000),
                    "intervalSec": self.interval_sec,
                    "hosts": dict(self.host_entries),
                }

            encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            ensure_private_dir(cache_dir)
            fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                with os.fdopen(fd, "wb") as fp:
                    fp.write(encoded)
                    fp.flush()
            except Exception:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
                raise
            os.replace(tmp_path, self.cache_path)

    def _host_loop(self, target: str, start_delay_sec: float = 0.0) -> None:
        if start_delay_sec > 0 and self.stop_event.wait(start_delay_sec):
            return
        while not self.stop_event.is_set():
            tick_start = time.monotonic()
            try:
                entry = self.probe_host(target)
                if self.stop_event.is_set():
                    break
                with self.state_lock:
                    self.host_entries[target] = entry
                self.write_snapshot()
            except Exception as exc:
                if self.stop_event.is_set():
                    break
                sys.stderr.write(f"[hrb-cache-daemon] worker {target} error: {exc}\n")
                sys.stderr.flush()

            elapsed = time.monotonic() - tick_start
            wait_sec = max(0.2, self.interval_sec - elapsed)
            self.stop_event.wait(wait_sec)

    def run_once(self) -> None:
        threads: list[threading.Thread] = []

        def run_target(target: str) -> None:
            entry = self.probe_host(target)
            with self.state_lock:
                self.host_entries[target] = entry

        for target in self.hosts:
            t = threading.Thread(target=run_target, args=(target,), daemon=True)
            t.start()
            threads.append(t)

        for t in threads:
            t.join()

        self.write_snapshot()

    def run_forever(self) -> None:
        threads: list[threading.Thread] = []
        for idx, target in enumerate(self.hosts):
            delay_sec = 0.0 if target == "local" else min(1.5, idx * 0.15)
            t = threading.Thread(
                target=self._host_loop,
                args=(target, delay_sec),
                name=f"probe-{target}",
                daemon=True,
            )
            t.start()
            threads.append(t)

        sys.stdout.write(
            f"[hrb-cache-daemon] started hosts={self.hosts} interval={self.interval_sec}s cache={self.cache_path}\n"
        )
        sys.stdout.flush()

        try:
            while not self.stop_event.is_set():
                self.stop_event.wait(1.0)
        finally:
            self.shutdown()
            for t in threads:
                t.join(timeout=3.0)

    def shutdown(self) -> None:
        self.stop_event.set()
        with self.active_procs_lock:
            procs = list(self.active_procs)
        for proc in procs:
            kill_process_group(proc)


def parse_hosts_env(raw: str) -> list[str]:
    hosts: list[str] = []
    seen: set[str] = set()
    for item in re.split(r"[,;\s]+", raw.strip()):
        tok = item.strip()
        if not tok or tok in seen:
            continue
        if tok == "local" or is_valid_ssh_target(tok):
            seen.add(tok)
            hosts.append(tok)
        else:
            sys.stderr.write(f"[hrb-cache-daemon] skipping unsafe host token: {tok}\n")
    return hosts or ["local"]


def main() -> int:
    parser = argparse.ArgumentParser(description="Host Resource Board cluster cache daemon")
    parser.add_argument("--once", action="store_true", help="Run one collection cycle and exit")
    args = parser.parse_args()

    user = getpass.getuser()
    uid = os.getuid()

    interval_sec = max(1.5, float(os.environ.get("HRB_INTERVAL_SEC", "4")))
    ssh_timeout_sec = max(3.0, float(os.environ.get("HRB_SSH_TIMEOUT_SEC", "8")))
    connect_timeout_sec = max(2, int(os.environ.get("HRB_CONNECT_TIMEOUT_SEC", "4")))
    hosts = parse_hosts_env(os.environ.get("HRB_HOSTS", DEFAULT_HOSTS))
    cache_path = os.environ.get(
        "HRB_CACHE_PATH", f"/dev/shm/hrb-cache-{user}/cluster-v1.json"
    )
    cm_dir = os.environ.get("HRB_CM_DIR", f"/tmp/hrb-cm-daemon-{uid}")

    daemon = ClusterCacheDaemon(
        hosts=hosts,
        interval_sec=interval_sec,
        ssh_timeout_sec=ssh_timeout_sec,
        connect_timeout_sec=connect_timeout_sec,
        cache_path=cache_path,
        cm_dir=cm_dir,
    )

    def handle_signal(signum: int, _frame: Any) -> None:
        sys.stdout.write(f"[hrb-cache-daemon] received signal {signum}, shutting down...\n")
        sys.stdout.flush()
        daemon.shutdown()

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    if args.once:
        daemon.run_once()
        return 0

    daemon.run_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
