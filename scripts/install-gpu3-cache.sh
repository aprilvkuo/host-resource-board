#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="${HOME}/.local/bin"
UNIT_DIR="${HOME}/.config/systemd/user"
SERVICE_NAME="host-resource-board-cache.service"
CACHE_FILE="/dev/shm/hrb-cache-$(id -un)/cluster-v1.json"

mkdir -p "$BIN_DIR" "$UNIT_DIR"

install -m 0755 "$SCRIPT_DIR/hrb-cache-daemon.py" "$BIN_DIR/hrb-cache-daemon.py"
install -m 0644 "$SCRIPT_DIR/$SERVICE_NAME" "$UNIT_DIR/$SERVICE_NAME"

systemctl --user daemon-reload
systemctl --user enable "$SERVICE_NAME"
systemctl --user restart "$SERVICE_NAME"

echo "Waiting for cache snapshot at $CACHE_FILE ..."
for _ in $(seq 1 20); do
  if [ -r "$CACHE_FILE" ]; then
    break
  fi
  sleep 0.5
done

systemctl --user status "$SERVICE_NAME" --no-pager -n 10 || true

if [ -r "$CACHE_FILE" ]; then
  python3 - "$CACHE_FILE" <<'PY'
import json, sys, time
path = sys.argv[1]
with open(path, "r", encoding="utf-8") as f:
    data = json.load(f)
now_ms = int(time.time() * 1000)
print(
    f"Cache OK: schemaVersion={data.get('schemaVersion')}, "
    f"intervalSec={data.get('intervalSec')}, "
    f"ageMs={now_ms - data.get('generatedAt', 0)}"
)
for host, entry in data.get("hosts", {}).items():
    print(
        f"  - {host:26s} ok={entry.get('ok')} "
        f"durationMs={entry.get('durationMs')} "
        f"stdoutBytes={len(entry.get('stdout', ''))} "
        f"err={entry.get('error')}"
    )
PY
else
  echo "ERROR: cache file $CACHE_FILE was not created within 10s" >&2
  exit 1
fi
