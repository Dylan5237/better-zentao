#!/usr/bin/env bash
set -u

APP_ROOT="/opt/better-zentao"
SERVICE_NAME="better-zentao.service"
NGINX_SITE="better-zentao"
BACKEND_PORT="17330"
HTTPS_URL=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-root) APP_ROOT="$2"; shift 2 ;;
    --service) SERVICE_NAME="$2"; shift 2 ;;
    --nginx-site) NGINX_SITE="$2"; shift 2 ;;
    --backend-port) BACKEND_PORT="$2"; shift 2 ;;
    --https-url) HTTPS_URL="$2"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

echo "=== HOST ==="
hostname
uname -srm
grep -E '^(NAME|VERSION)=' /etc/os-release 2>/dev/null || true
free -h | head -n 2
df -h "$APP_ROOT" 2>/dev/null || df -h /

echo "=== RUNTIME ==="
if [[ -x "$APP_ROOT/runtime/node/bin/node" ]]; then
  echo "node_bin=$APP_ROOT/runtime/node/bin/node"
  echo "node_version=$("$APP_ROOT/runtime/node/bin/node" -v 2>&1 || true)"
else
  echo "node_bin=MISSING"
fi

echo "=== RELEASE ==="
if [[ -L "$APP_ROOT/current" ]]; then
  echo "current_target=$(readlink -f "$APP_ROOT/current")"
else
  echo "current_target=NONE"
fi
if [[ -f "$APP_ROOT/deployment.json" ]]; then
  cat "$APP_ROOT/deployment.json"
  echo ""
else
  echo "deployment_json=NONE"
fi
echo "releases_count=$(find "$APP_ROOT/releases" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l)"
echo "backups_count=$(find "$APP_ROOT/backups" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l)"

echo "=== SERVICE ==="
systemctl is-enabled "$SERVICE_NAME" 2>/dev/null || echo "not-enabled"
systemctl is-active "$SERVICE_NAME" 2>/dev/null || echo "inactive"
systemctl show "$SERVICE_NAME" -p MainPID,ActiveState,SubState,WorkingDirectory,ExecMainStartTimestamp 2>/dev/null || true

echo "=== CONFIG (NON-SECRET ALLOWLIST) ==="
if [[ -f "$APP_ROOT/config/server.json" ]]; then
  python3 - "$APP_ROOT/config/server.json" "$SERVICE_NAME" <<'PY'
import json, subprocess, sys

def load_credential_configured(service):
    # Older systemctl versions do not print the structured LoadCredential property.
    bus = ["busctl", "--json=short"]
    manager = "org.freedesktop.systemd1"
    try:
        unit = json.loads(subprocess.check_output(bus + [
            "call", manager, "/org/freedesktop/systemd1", manager + ".Manager",
            "GetUnit", "s", service,
        ], stderr=subprocess.DEVNULL, timeout=5))["data"][0]
        credentials = json.loads(subprocess.check_output(bus + [
            "get-property", manager, unit, manager + ".Service", "LoadCredential",
        ], stderr=subprocess.DEVNULL, timeout=5))["data"]
        return any(name == "collector-auth.json" for name, _ in credentials)
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, IndexError, TypeError):
        return False

p = sys.argv[1]
with open(p, "r", encoding="utf-8") as f:
    d = json.load(f)
notify = d.get("notify") or {}
collector = notify.get("collectorAuth")
bug_mode = (notify.get("bugLifecycleNotify") or {}).get("mode")
summary = {
    "version": d.get("version"),
    "host": d.get("host"),
    "port": d.get("port"),
    "externalOrigin": d.get("externalOrigin"),
    "allowInsecureHttp": d.get("allowInsecureHttp"),
    "trustedProxies": d.get("trustedProxies"),
    "dataDir": d.get("dataDir"),
    "readOnly": d.get("readOnly"),
    "notifyEnabled": notify.get("enabled"),
    "collectorAuthConfigured": isinstance(collector, dict) and collector.get("enabled", True) is True,
    "taskDeadlineAdjustEnabled": (d.get("taskDeadlineAdjust") or {}).get("enabled") is True,
    "bugLifecycleMode": bug_mode if bug_mode in ("dry-run", "send") else "off",
    "loadCredentialConfigured": load_credential_configured(sys.argv[2]),
    "instances": {k: {"enabled": v.get("enabled", True)} for k, v in (d.get("instances") or {}).items()},
}
print(json.dumps(summary, ensure_ascii=False))
PY
else
  echo "server_json=MISSING"
fi

echo "=== DATA ==="
ACTIVE_DATA_DIR="$(python3 - "$APP_ROOT" <<'PY' 2>/dev/null || true
import json, os, sys
from pathlib import Path

app_root = Path(os.path.abspath(sys.argv[1]))
base_data = app_root / "data"
cfg_path = app_root / "config" / "server.json"
has_data_dir = False
raw = None
if cfg_path.is_symlink():
    sys.exit(1)
if cfg_path.is_file():
    try:
        with open(cfg_path, "r", encoding="utf-8") as f:
            cfg = json.load(f)
        if not isinstance(cfg, dict):
            sys.exit(1)
        has_data_dir = "dataDir" in cfg
        raw = cfg.get("dataDir")
    except Exception:
        sys.exit(1)
if not has_data_dir:
    target = base_data
elif not isinstance(raw, str) or not raw.strip():
    sys.exit(1)
else:
    cand = Path(raw.strip())
    if not cand.is_absolute():
        sys.exit(1)
    target = Path(os.path.abspath(str(cand)))
try:
    rel = target.relative_to(base_data)
except ValueError:
    sys.exit(1)
if ".." in rel.parts:
    sys.exit(1)
cursor = base_data
if cursor.is_symlink():
    sys.exit(1)
for part in rel.parts:
    cursor = cursor / part
    if cursor.is_symlink():
        sys.exit(1)
print(str(target))
PY
)"
if [[ -z "$ACTIVE_DATA_DIR" ]]; then
  echo "data_dir_error=OUTSIDE_APP_ROOT_DATA"
  echo "active_data_dir=INVALID"
else
  echo "active_data_dir=$ACTIVE_DATA_DIR"
  if [[ -d "$ACTIVE_DATA_DIR" ]]; then
    du -sh "$ACTIVE_DATA_DIR" 2>/dev/null || true
    for db in state notifications bug-lifecycle; do
      depth=()
      if [[ "$db" != "state" ]]; then depth=(-maxdepth 1); fi
      find "$ACTIVE_DATA_DIR" "${depth[@]}" -type f -name "$db.db" -printf '%s\n' 2>/dev/null \
        | awk -v label="${db//-/_}" '{ bytes += $1 } END { printf "%s_db_count=%d\n%s_db_bytes=%.0f\n", label, NR, label, bytes }'
    done
    echo "lock_present=$([[ -f "$ACTIVE_DATA_DIR/.server.lock" ]] && echo yes || echo no)"
  else
    echo "data_dir=MISSING"
  fi
fi

echo "=== NGINX ==="
systemctl is-active nginx 2>/dev/null || echo "nginx-inactive"
echo "site_enabled=$([[ -L "/etc/nginx/sites-enabled/$NGINX_SITE" ]] && echo yes || echo no)"
nginx -t 2>&1 || true

echo "=== HEALTH ==="
echo -n "loopback_healthz="
curl -sS --max-time 5 "http://127.0.0.1:${BACKEND_PORT}/healthz" 2>&1 || echo "UNREACHABLE"
echo ""
if [[ -n "$HTTPS_URL" ]]; then
  echo -n "https_healthz="
  curl -skS --max-time 5 "${HTTPS_URL}/healthz" 2>&1 || echo "UNREACHABLE"
  echo ""
fi
