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

if [[ -d "$APP_ROOT/data" && ! -L "$APP_ROOT/data" ]]; then
  SNAP_TMP="$(mktemp -d)"
  trap 'rm -rf "$SNAP_TMP"' EXIT
  mkdir -p "$SNAP_TMP/data"
  python3 - "$APP_ROOT/data" "$SNAP_TMP/data" <<'PY'
from contextlib import closing
from pathlib import Path
import sqlite3
import sys

src_root, dst_root = (Path(arg).absolute() for arg in sys.argv[1:])
databases = [src_root / name for name in ("state.db", "notifications.db", "bug-lifecycle.db")]
users = src_root / "users"
if not users.is_symlink():
    databases.extend(users.glob("*/*/state.db"))
for source in databases:
    if not source.is_file() or source.is_symlink():
        continue
    relative = source.relative_to(src_root)
    if any(parent.is_symlink() for parent in source.parents if parent != src_root and src_root in parent.parents):
        continue
    destination = dst_root / relative
    destination.parent.mkdir(parents=True, exist_ok=True)
    # SQLite needs writable WAL/SHM access for recovery when sidecars are absent.
    # Open an existing database without CREATE, and prevent application writes on this connection.
    with closing(sqlite3.connect(source.as_uri() + "?mode=rw", uri=True, timeout=10)) as reader:
        reader.execute("PRAGMA query_only = ON")
        with closing(sqlite3.connect(destination)) as snapshot:
            reader.backup(snapshot)
            snapshot.execute("PRAGMA journal_mode = DELETE")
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
