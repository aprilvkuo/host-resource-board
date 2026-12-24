#!/usr/bin/env python3
"""Host Resource Board lightweight cluster cache daemon (Plan A2).

Concurrently probes the local hub (gpu3) and intranet SSH targets using a
daemon-private SSH ControlMaster pool, maintains per-host previous /proc/stat
samples in memory to eliminate sleep 0.3, runs nvidia-smi queries in parallel,
and atomically publishes /dev/shm/hrb-cache-<user>/cluster-v1.json.

Zero external dependencies (Python 3 standard library only).
"""

from __future__ import annotations

import argparse
import getpass
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
from typing import Any

DEFAULT_HOSTS = (
    "local,"
    "root@172.27.128.224,"
    "guohongjie@172.28.4.52,"
    "root@172.28.4.16,"
    "guohongjie@172.28.4.81,"
    "guohongjie@172.28.4.11,"
    "guohongjie@172.28.4.70"
)

SAFE_SSH_USER_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
SAFE_SSH_HOST_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9._:-]{0,127}$")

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
                '    echo "===GPU_PROCS==="',
                '    cat "$_td/procs" 2>/dev/null || true',
                '    PIDS=$(awk -F"," \'{gsub(/ /, "", $2); if ($2 ~ /^[0-9]+$/) print $2}\' "$_td/procs" 2>/dev/null | sort -u | paste -sd, -)',
                '    echo "===GPU_PID_INFO==="',
                '    if [ -n "$PIDS" ]; then ps -o pid=,user:32=,args= -p "$PIDS" 2>/dev/null || true; fi',
                "  else",
                '    echo "===GPU==="',
                "    nvidia-smi --query-gpu=index,uuid,name,utilization.gpu,utilization.memory,memory.used,memory.total,temperature.gpu,power.draw,power.limit --format=csv,noheader,nounits 2>/dev/null || true",
                '    echo "===GPU_PROCS==="',
                "    GP=$(nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits 2>/dev/null || true)",
                '    printf "%s\\n" "$GP"',
                '    PIDS=$(printf "%s\\n" "$GP" | awk -F"," \'{gsub(/ /, "", $2); if ($2 ~ /^[0-9]+$/) print $2}\' | sort -u | paste -sd, -)',
                '    echo "===GPU_PID_INFO==="',
                '    if [ -n "$PIDS" ]; then ps -o pid=,user:32=,args= -p "$PIDS" 2>/dev/null || true; fi',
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
            cmd = [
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
                "sh",
                "-s",
            ]
            timeout_sec = max(4.0, self.ssh_timeout_sec)

        ok, stdout_s, error_s = self._run_subprocess(
            cmd, script.encode("utf-8"), timeout_sec
        )
        duration_ms = max(0, int((time.monotonic() - started) * 1000))
        collected_at = int(time.time() * 1000)

        if ok and stdout_s:
            stdout_s, next_prev = synthesize_cpu_stat_section(stdout_s, prev_cpu)
            if next_prev:
                self.prev_cpu_stat[target] = next_prev
        elif not ok and target != "local":
            self._evict_control_master(target)

        return {
            "collectedAt": collected_at,
            "durationMs": duration_ms,
            "ok": bool(ok and stdout_s),
            "error": error_s if not ok else (None if stdout_s else "empty probe output"),
            "stdout": stdout_s if ok else "",
        }

    def write_snapshot(self) -> None:
        with self.state_lock:
            payload = {
                "schemaVersion": 1,
                "generatedAt": int(time.time() * 1000),
                "intervalSec": self.interval_sec,
                "hosts": dict(self.host_entries),
            }

        encoded = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        cache_dir = os.path.dirname(self.cache_path)
        tmp_path = os.path.join(cache_dir, f".cluster-v1.json.{os.getpid()}.tmp")

        with self.write_lock:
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
            # Gentle 150ms stagger avoids simultaneous cold SSH handshakes across 6+ intranet nodes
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
