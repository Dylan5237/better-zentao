#!/usr/bin/env bash
set -euo pipefail
umask 077

APP_ROOT="/opt/better-zentao"
SERVICE_NAME="better-zentao.service"
NGINX_SITE="better-zentao"
TAG=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-root) APP_ROOT="$2"; shift 2 ;;
    --service) SERVICE_NAME="$2"; shift 2 ;;
    --nginx-site) NGINX_SITE="$2"; shift 2 ;;
    --tag) TAG="$2"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

[[ -n "$TAG" ]] || TAG="manual-$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="${APP_ROOT}/backups/${TAG}"
mkdir -p "$APP_ROOT/backups"
mkdir "$BACKUP_DIR"

if [[ -L "$APP_ROOT/current" ]]; then
  readlink -f "$APP_ROOT/current" >"$BACKUP_DIR/current.link"
else
  echo "NONE" >"$BACKUP_DIR/current.link"
fi

copy_regular_file() {
  if [[ -f "$1" && ! -L "$1" ]]; then
    cp -a -- "$1" "$2"
  fi
}
copy_regular_file "$APP_ROOT/deployment.json" "$BACKUP_DIR/deployment.json"
copy_regular_file "/etc/systemd/system/${SERVICE_NAME}" "$BACKUP_DIR/${SERVICE_NAME}"
copy_regular_file "/etc/nginx/sites-available/${NGINX_SITE}" "$BACKUP_DIR/nginx-site.conf"

# Back up only service configuration. Credential files and symlinks stay outside the snapshot.
if [[ -d "$APP_ROOT/config" && ! -L "$APP_ROOT/config" ]]; then
  mkdir "$BACKUP_DIR/config"
  (
    cd "$APP_ROOT/config"
    find . -type f \( -path './server.json' -o -name 'team.*.json' \) -print0 \
      | xargs -0 -r cp --parents -a -t "$BACKUP_DIR/config" --
  )
fi

DATA_INFO="$(python3 - "$APP_ROOT" <<'PY'
import json, os, sys
from pathlib import Path

app_root = Path(os.path.abspath(sys.argv[1]))
base_data = app_root / "data"
cfg_path = app_root / "config" / "server.json"
has_data_dir = False
raw = None
if cfg_path.is_symlink():
    sys.exit(f"ERROR: symlink not allowed at {cfg_path}")
if cfg_path.is_file():
    with open(cfg_path, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    if not isinstance(cfg, dict):
        sys.exit("ERROR: invalid server.json")
    has_data_dir = "dataDir" in cfg
    raw = cfg.get("dataDir")
if not has_data_dir:
    target = base_data
elif not isinstance(raw, str) or not raw.strip():
    sys.exit("ERROR: invalid dataDir in server.json")
else:
    cand = Path(raw.strip())
    if not cand.is_absolute():
        sys.exit(f"ERROR: dataDir must be an absolute path under {base_data}: {raw!r}")
    target = Path(os.path.abspath(str(cand)))
try:
    rel = target.relative_to(base_data)
except ValueError:
    sys.exit(f"ERROR: dataDir must stay under {base_data}: {target}")
if ".." in rel.parts:
    sys.exit(f"ERROR: unsafe dataDir: {target}")
cursor = base_data
if cursor.is_symlink():
    sys.exit(f"ERROR: symlink not allowed at {cursor}")
for part in rel.parts:
    cursor = cursor / part
    if cursor.is_symlink():
        sys.exit(f"ERROR: symlink not allowed at {cursor}")
print(f"{target}\n{rel.as_posix()}")
PY
)"
DATA_DIR="$(printf '%s\n' "$DATA_INFO" | sed -n '1p')"
REL_DATA_DIR="$(printf '%s\n' "$DATA_INFO" | sed -n '2p')"

if [[ -d "$DATA_DIR" && ! -L "$DATA_DIR" ]]; then
  SNAP_TMP="$(mktemp -d)"
  trap 'rm -rf "$SNAP_TMP"' EXIT
  mkdir -p "$SNAP_TMP/data"
  python3 - "$DATA_DIR" "$SNAP_TMP/data" "$REL_DATA_DIR" "$BACKUP_DIR/data.manifest.json" <<'PY'
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import sys

src_root = Path(os.path.abspath(sys.argv[1]))
dst_root = Path(os.path.abspath(sys.argv[2]))
rel_data_dir = sys.argv[3]
manifest_path = Path(sys.argv[4])

databases = []
for dirpath, dirnames, filenames in os.walk(src_root, followlinks=False):
    current = Path(dirpath)
    dirnames[:] = sorted(d for d in dirnames if not (current / d).is_symlink())
    for name in sorted(filenames):
        if not name.endswith(".db"):
            continue
        candidate = current / name
        if candidate.is_symlink() or not candidate.is_file():
            continue
        databases.append(candidate)

backed_up = []
for source in databases:
    relative = source.relative_to(src_root)
    destination = dst_root / relative
    destination.parent.mkdir(parents=True, exist_ok=True)
    # SQLite needs writable WAL/SHM access for recovery when sidecars are absent.
    # Open an existing database without CREATE, and prevent application writes on this connection.
    with closing(sqlite3.connect(source.as_uri() + "?mode=rw", uri=True, timeout=10)) as reader:
        reader.execute("PRAGMA query_only = ON")
        with closing(sqlite3.connect(destination)) as snapshot:
            reader.backup(snapshot)
            snapshot.execute("PRAGMA journal_mode = DELETE")
            ok = snapshot.execute("PRAGMA quick_check").fetchone()
            if not ok or ok[0] != "ok":
                raise RuntimeError(f"backup integrity check failed for {relative.as_posix()}")
    backed_up.append(relative.as_posix())

manifest_path.write_text(
    json.dumps(
        {"relativeDataDir": rel_data_dir, "databases": sorted(backed_up)},
        indent=2,
        ensure_ascii=False,
    )
    + "\n",
    encoding="utf-8",
)
PY
  tar -czf "$BACKUP_DIR/data.tar.gz" -C "$SNAP_TMP" data
fi

(
  cd "$BACKUP_DIR"
  find . -type f ! -path './SHA256SUMS' -print0 | sort -z | xargs -0 sha256sum >SHA256SUMS
  sha256sum -c SHA256SUMS >/dev/null
)
chmod -R go-rwx "$BACKUP_DIR"

echo "BACKUP_OK dir=${BACKUP_DIR}"
