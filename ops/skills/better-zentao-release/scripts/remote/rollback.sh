#!/usr/bin/env bash
set -euo pipefail

APP_ROOT="/opt/better-zentao"
SERVICE_NAME="better-zentao.service"
BACKEND_PORT="17330"
BACKUP_DIR=""
RESTORE_DATA="0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-root) APP_ROOT="$2"; shift 2 ;;
    --service) SERVICE_NAME="$2"; shift 2 ;;
    --backend-port) BACKEND_PORT="$2"; shift 2 ;;
    --backup-dir) BACKUP_DIR="$2"; shift 2 ;;
    --restore-data) RESTORE_DATA="1"; shift ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
done

[[ -d "$BACKUP_DIR" && -f "$BACKUP_DIR/current.link" && -f "$BACKUP_DIR/SHA256SUMS" ]] || {
  echo "ERROR: invalid backup dir (missing current.link or SHA256SUMS): $BACKUP_DIR" >&2
  exit 2
}

echo "[rollback] verifying backup SHA256SUMS..."
(cd "$BACKUP_DIR" && sha256sum -c SHA256SUMS >/dev/null)

PREV_TARGET="$(cat "$BACKUP_DIR/current.link")"
if [[ "$PREV_TARGET" == "NONE" || ! -d "$PREV_TARGET" ]]; then
  echo "ERROR: backup has no valid previous release target: $PREV_TARGET" >&2
  exit 1
fi

if [[ "$RESTORE_DATA" == "1" ]]; then
  [[ -f "$BACKUP_DIR/data.tar.gz" ]] || { echo "ERROR: data.tar.gz missing in $BACKUP_DIR" >&2; exit 2; }
  DATA_INFO="$(python3 - "$APP_ROOT" "$BACKUP_DIR/data.manifest.json" <<'PY'
import json, os, sys
from pathlib import Path

app_root = Path(os.path.abspath(sys.argv[1]))
base_data = app_root / "data"
cfg_path = app_root / "config" / "server.json"
raw = None
if cfg_path.is_file() and not cfg_path.is_symlink():
    raw = json.load(open(cfg_path, "r", encoding="utf-8")).get("dataDir")
if raw is None:
    target = base_data
elif not isinstance(raw, str) or not raw.strip():
    sys.exit("ERROR: invalid dataDir in server.json")
else:
    cand = Path(raw.strip())
    if not cand.is_absolute():
        cand = app_root / cand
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

manifest_path = Path(sys.argv[2])
if manifest_path.is_file():
    manifest = json.load(open(manifest_path, "r", encoding="utf-8"))
    if manifest.get("relativeDataDir") != rel.as_posix():
        sys.exit(
            f"ERROR: backup dataDir mismatch (backup={manifest.get('relativeDataDir')}, active={rel.as_posix()})"
        )
print(str(target))
PY
)"
  STAGE_DATA="${APP_ROOT}/.data-restore-$$"
  trap 'rm -rf "$STAGE_DATA"' EXIT
  mkdir -p "$STAGE_DATA"
  echo "[rollback] extracting data.tar.gz into staging dir first..."
  tar -xzf "$BACKUP_DIR/data.tar.gz" -C "$STAGE_DATA"
  [[ -d "$STAGE_DATA/data" ]] || { echo "ERROR: data.tar.gz does not contain data/ directory" >&2; exit 1; }

  echo "[rollback] stopping service before reconciling and swapping data..."
  systemctl stop "$SERVICE_NAME" || true
  SAFETY_DIR="${APP_ROOT}/backups/pre-rollback-data-$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$SAFETY_DIR"
  if [[ -d "$DATA_INFO" ]]; then
    mv "$DATA_INFO" "${SAFETY_DIR}/data"
  fi
  if [[ -f "$STAGE_DATA/data/notifications.db" ]]; then
    python3 - "$STAGE_DATA/data/notifications.db" "${SAFETY_DIR}/data/notifications.db" <<'PY'
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys
import time

restored_path = Path(sys.argv[1])
pre_path = Path(sys.argv[2])
settled_states = ("accepted", "cancelled", "failed", "unknown", "simulated")
settled_by_key = {}
pre_col_names = []
pre_rows = []

if pre_path.is_file() and not pre_path.is_symlink():
    try:
        with closing(sqlite3.connect(pre_path.as_uri() + "?mode=rw", uri=True, timeout=10)) as pre_db:
            pre_db.execute("PRAGMA query_only = ON")
            has_table = pre_db.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='notification_outbox'"
            ).fetchone()
            if has_table:
                pre_col_names = [
                    col[1]
                    for col in pre_db.execute("PRAGMA table_info(notification_outbox)")
                ]
                for row in pre_db.execute("SELECT * FROM notification_outbox"):
                    record = dict(zip(pre_col_names, row))
                    pre_rows.append(record)
                    if record.get("state") in settled_states:
                        settled_by_key[record["dedupe_key"]] = (
                            record.get("state"),
                            record.get("reason_code"),
                            record.get("attempt_count"),
                            record.get("sent_at"),
                            record.get("updated_at"),
                        )
    except sqlite3.Error as exc:
        print(f"[rollback] warning: pre-rollback notifications.db unreadable ({exc}); failing closed to unknown", file=sys.stderr)

now_ms = int(time.time() * 1000)
with closing(sqlite3.connect(restored_path, timeout=10)) as db:
    has_table = db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='notification_outbox'"
    ).fetchone()
    if has_table:
        rows = db.execute(
            "SELECT id, dedupe_key, state, reason_code, attempt_count, sent_at, updated_at, payload_json "
            "FROM notification_outbox WHERE state IN ('pending','sending')"
        ).fetchall()
        for row_id, dedupe_key, state, reason_code, attempt_count, sent_at, updated_at, payload_json in rows:
            if dedupe_key in settled_by_key:
                new_state, new_reason, new_attempts, new_sent_at, new_updated_at = settled_by_key[dedupe_key]
                if new_state not in settled_states:
                    continue
                db.execute(
                    "UPDATE notification_outbox SET state = ?, reason_code = ?, "
                    "attempt_count = MAX(attempt_count, ?), "
                    "sent_at = COALESCE(?, sent_at), updated_at = MAX(updated_at, ?) WHERE id = ?",
                    (new_state, new_reason, new_attempts, new_sent_at, new_updated_at, row_id),
                )
            else:
                mode = None
                try:
                    mode = json.loads(payload_json).get("mode")
                except Exception:
                    mode = None
                if state == "sending" or mode != "dry-run":
                    db.execute(
                        "UPDATE notification_outbox SET state = 'unknown', "
                        "reason_code = COALESCE(reason_code, 'rollback_pending_review'), "
                        "updated_at = MAX(updated_at, ?) WHERE id = ?",
                        (now_ms, row_id),
                    )
        restored_cols = db.execute("PRAGMA table_info(notification_outbox)").fetchall()
        restored_names = [col[1] for col in restored_cols if col[1] != "id"]
        pre_name_set = {name for name in pre_col_names if name != "id"}
        required_restored = {
            col[1]
            for col in restored_cols
            if col[3] == 1 and col[4] is None and col[1] != "id"
        }
        shared_cols = [name for name in restored_names if name in pre_name_set]
        if (
            pre_rows
            and required_restored.issubset(pre_name_set)
            and "dedupe_key" in shared_cols
            and "state" in shared_cols
        ):
            existing_keys = {
                row[0]
                for row in db.execute("SELECT dedupe_key FROM notification_outbox")
            }
            quoted_cols = ", ".join(
                '"' + name.replace('"', '""') + '"' for name in shared_cols
            )
            placeholders = ", ".join("?" for _ in shared_cols)
            insert_sql = (
                f"INSERT OR IGNORE INTO notification_outbox ({quoted_cols}) "
                f"VALUES ({placeholders})"
            )
            for record in pre_rows:
                dedupe_key = record.get("dedupe_key")
                if dedupe_key in existing_keys:
                    continue
                values = dict(record)
                state = values.get("state")
                if state not in settled_states:
                    mode = None
                    try:
                        mode = json.loads(values.get("payload_json") or "{}").get("mode")
                    except Exception:
                        mode = None
                    if state == "sending" or mode != "dry-run":
                        values["state"] = "unknown"
                        if not values.get("reason_code"):
                            values["reason_code"] = "rollback_pending_review"
                        if "updated_at" in shared_cols:
                            values["updated_at"] = max(
                                int(values.get("updated_at") or 0), now_ms
                            )
                db.execute(insert_sql, [values.get(name) for name in shared_cols])
        db.commit()
PY
  fi
  chown -R better-zentao:better-zentao "$STAGE_DATA/data"
  chmod 0700 "$STAGE_DATA/data"
  mkdir -p "$(dirname "$DATA_INFO")"
  mv "$STAGE_DATA/data" "$DATA_INFO"
  echo "[rollback] data restored atomically (previous data preserved at ${SAFETY_DIR}/data)"
fi

ln -sfn "$PREV_TARGET" "$APP_ROOT/current"
if [[ -f "$BACKUP_DIR/deployment.json" ]]; then
  cp -a "$BACKUP_DIR/deployment.json" "$APP_ROOT/deployment.json"
fi

systemctl restart "$SERVICE_NAME"

HEALTH_OK="0"
for _ in $(seq 1 30); do
  BODY="$(curl -sS --max-time 2 "http://127.0.0.1:${BACKEND_PORT}/healthz" 2>/dev/null || true)"
  if [[ "$BODY" == *'"ok":true'* && "$BODY" == *'"mode":"server"'* ]]; then
    HEALTH_OK="1"
    break
  fi
  sleep 0.5
done

if [[ "$HEALTH_OK" != "1" ]]; then
  echo "ERROR: loopback healthz failed after rollback" >&2
  journalctl -u "$SERVICE_NAME" -n 30 --no-pager >&2 || true
  exit 1
fi

echo "ROLLBACK_OK target=${PREV_TARGET}"
