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

[[ -d "$BACKUP_DIR" && -f "$BACKUP_DIR/current.link" && ! -L "$BACKUP_DIR/current.link" && -f "$BACKUP_DIR/SHA256SUMS" && ! -L "$BACKUP_DIR/SHA256SUMS" ]] || {
  echo "ERROR: invalid backup dir (missing current.link or SHA256SUMS): $BACKUP_DIR" >&2
  exit 2
}

echo "[rollback] verifying backup SHA256SUMS..."
python3 - "$BACKUP_DIR/SHA256SUMS" "$RESTORE_DATA" <<'PY'
from pathlib import Path, PurePosixPath
import re
import sys

sums_path = Path(sys.argv[1])
restore_data = sys.argv[2] == "1"
required = {"current.link"}
deploy_meta = sums_path.parent / "deployment.json"
if deploy_meta.is_symlink():
    sys.exit(f"ERROR: symlink not allowed at {deploy_meta}")
if deploy_meta.exists():
    required.add("deployment.json")
if restore_data:
    required.update({"data.tar.gz", "data.manifest.json"})

seen = set()
for lineno, raw_line in enumerate(sums_path.read_text(encoding="utf-8").splitlines(), start=1):
    line = raw_line.rstrip("\r")
    if not line.strip():
        continue
    m = re.match(r'^([0-9a-fA-F]{64})\s+[*]?([^\s*].*)$', line)
    if not m:
        sys.exit(f"ERROR: invalid SHA256SUMS line {lineno}")
    name = m.group(2)
    if name.startswith("./"):
        name = name[2:]
    p = PurePosixPath(name)
    if not name or name.startswith("/") or "\\" in name or ".." in p.parts:
        sys.exit(f"ERROR: unsafe path in SHA256SUMS line {lineno}: {m.group(2)!r}")
    norm = p.as_posix()
    if norm in seen:
        sys.exit(f"ERROR: duplicate SHA256SUMS entry: {norm}")
    seen.add(norm)

missing = sorted(required - seen)
if missing:
    sys.exit(f"ERROR: SHA256SUMS missing required entries: {missing}")
PY
(cd "$BACKUP_DIR" && sha256sum -c SHA256SUMS >/dev/null)

PREV_TARGET="$(cat "$BACKUP_DIR/current.link")"
if [[ "$PREV_TARGET" == "NONE" || ! -d "$PREV_TARGET" ]]; then
  echo "ERROR: backup has no valid previous release target: $PREV_TARGET" >&2
  exit 1
fi

if [[ "$RESTORE_DATA" == "1" ]]; then
  [[ -f "$BACKUP_DIR/data.tar.gz" && ! -L "$BACKUP_DIR/data.tar.gz" ]] || {
    echo "ERROR: data.tar.gz missing or symlink in $BACKUP_DIR" >&2
    exit 2
  }
  [[ -f "$BACKUP_DIR/data.manifest.json" && ! -L "$BACKUP_DIR/data.manifest.json" ]] || {
    echo "ERROR: data.manifest.json missing or symlink in $BACKUP_DIR" >&2
    exit 2
  }
  DATA_INFO="$(python3 - "$APP_ROOT" "$BACKUP_DIR/data.manifest.json" <<'PY'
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

manifest = json.load(open(sys.argv[2], "r", encoding="utf-8"))
if not isinstance(manifest, dict):
    sys.exit("ERROR: invalid data.manifest.json")
if manifest.get("relativeDataDir") != rel.as_posix():
    sys.exit(
        f"ERROR: backup dataDir mismatch (backup={manifest.get('relativeDataDir')}, active={rel.as_posix()})"
    )
print(f"{target}\n{rel.as_posix()}")
PY
)"
  DATA_DIR="$(printf '%s\n' "$DATA_INFO" | sed -n '1p')"
  REL_DATA_DIR="$(printf '%s\n' "$DATA_INFO" | sed -n '2p')"
  if [[ -L "$DATA_DIR" ]]; then
    echo "ERROR: active dataDir cannot be a symlink: $DATA_DIR" >&2
    exit 1
  fi
  if [[ -L "${DATA_DIR}/notifications.db" ]]; then
    echo "ERROR: active notifications.db cannot be a symlink: ${DATA_DIR}/notifications.db" >&2
    exit 1
  fi
  if [[ -L "${DATA_DIR}/bug-lifecycle.db" ]]; then
    echo "ERROR: active bug-lifecycle.db cannot be a symlink" >&2
    exit 1
  fi

  STAGE_DATA="${APP_ROOT}/.data-restore-$$"
  trap 'rm -rf "$STAGE_DATA"' EXIT
  mkdir -p "$STAGE_DATA"
  echo "[rollback] inspecting and extracting data.tar.gz against data.manifest.json before stopping service..."
  python3 - "$BACKUP_DIR/data.tar.gz" "$BACKUP_DIR/data.manifest.json" "$REL_DATA_DIR" <<'PY'
import json
from pathlib import PurePosixPath
import sys
import tarfile

tar_path = sys.argv[1]
manifest = json.load(open(sys.argv[2], "r", encoding="utf-8"))
rel_data_dir = sys.argv[3]

if manifest.get("relativeDataDir") != rel_data_dir:
    sys.exit(f"ERROR: manifest relativeDataDir mismatch: {manifest.get('relativeDataDir')} != {rel_data_dir}")

raw_dbs = manifest.get("databases")
if not isinstance(raw_dbs, list):
    sys.exit("ERROR: data.manifest.json missing databases list")
expected_dbs = []
for entry in raw_dbs:
    if not isinstance(entry, str) or not entry or entry.startswith("/"):
        sys.exit(f"ERROR: invalid database entry in manifest: {entry!r}")
    p = PurePosixPath(entry)
    if ".." in p.parts or p.as_posix() != entry or not entry.endswith(".db"):
        sys.exit(f"ERROR: unsafe database path in manifest: {entry!r}")
    expected_dbs.append(entry)
if len(expected_dbs) != len(set(expected_dbs)):
    sys.exit("ERROR: duplicate database entries in data.manifest.json")

seen_members = set()
tar_dbs = []
try:
    with tarfile.open(tar_path, "r:gz") as tf:
        for member in tf.getmembers():
            raw_name = member.name
            if "\x00" in raw_name or "\\" in raw_name or raw_name.startswith("/"):
                sys.exit(f"ERROR: unsafe tar member path: {raw_name!r}")
            if member.issym() or member.islnk() or not (member.isreg() or member.isdir()):
                sys.exit(f"ERROR: disallowed tar member type ({member.type!r}): {raw_name!r}")
            cleaned = raw_name.rstrip("/")
            if cleaned.startswith("./"):
                cleaned = cleaned[2:]
            if cleaned in ("", "."):
                if not member.isdir():
                    sys.exit(f"ERROR: disallowed non-directory root tar member: {raw_name!r}")
                continue
            p = PurePosixPath(cleaned)
            if ".." in p.parts:
                sys.exit(f"ERROR: path traversal in tar archive: {raw_name!r}")
            norm = p.as_posix()
            if norm in seen_members:
                sys.exit(f"ERROR: duplicate tar member path: {norm!r}")
            seen_members.add(norm)
            if p.parts[0] != "data":
                sys.exit(f"ERROR: tar member outside data/ prefix: {raw_name!r}")
            if len(p.parts) > 1 and member.isreg() and p.name.endswith(".db"):
                tar_dbs.append(PurePosixPath(*p.parts[1:]).as_posix())
except tarfile.TarError as exc:
    sys.exit(f"ERROR: invalid data.tar.gz archive ({exc})")

if "data" not in seen_members and not any(m.startswith("data/") for m in seen_members):
    sys.exit("ERROR: data.tar.gz missing data/ directory")
if sorted(tar_dbs) != sorted(expected_dbs):
    sys.exit(f"ERROR: archive databases {sorted(tar_dbs)} do not match manifest {sorted(expected_dbs)}")
PY

  tar --no-same-owner --no-same-permissions -xzf "$BACKUP_DIR/data.tar.gz" -C "$STAGE_DATA"
  [[ -d "$STAGE_DATA/data" && ! -L "$STAGE_DATA/data" ]] || {
    echo "ERROR: data.tar.gz does not contain valid data/ directory" >&2
    exit 1
  }

  python3 - "$STAGE_DATA/data" "$BACKUP_DIR/data.manifest.json" "$REL_DATA_DIR" <<'PY'
from contextlib import closing
import json
import os
from pathlib import Path, PurePosixPath
import sqlite3
import sys

stage_root = Path(os.path.abspath(sys.argv[1]))
manifest = json.load(open(sys.argv[2], "r", encoding="utf-8"))
rel_data_dir = sys.argv[3]

if manifest.get("relativeDataDir") != rel_data_dir:
    sys.exit(f"ERROR: manifest relativeDataDir mismatch: {manifest.get('relativeDataDir')} != {rel_data_dir}")

raw_dbs = manifest.get("databases")
if not isinstance(raw_dbs, list):
    sys.exit("ERROR: data.manifest.json missing databases list")
expected_dbs = []
for entry in raw_dbs:
    if not isinstance(entry, str) or not entry or entry.startswith("/"):
        sys.exit(f"ERROR: invalid database entry in manifest: {entry!r}")
    p = PurePosixPath(entry)
    if ".." in p.parts or p.as_posix() != entry or not entry.endswith(".db"):
        sys.exit(f"ERROR: unsafe database path in manifest: {entry!r}")
    expected_dbs.append(entry)
if len(expected_dbs) != len(set(expected_dbs)):
    sys.exit("ERROR: duplicate database entries in data.manifest.json")

found_dbs = []
for dirpath, dirnames, filenames in os.walk(stage_root, followlinks=False):
    current = Path(dirpath)
    for d in dirnames:
        if (current / d).is_symlink():
            sys.exit(f"ERROR: symlink directory not allowed in restored backup: {current / d}")
    for f in filenames:
        candidate = current / f
        if candidate.is_symlink():
            sys.exit(f"ERROR: symlink file not allowed in restored backup: {candidate}")
        if f.endswith(".db"):
            found_dbs.append(candidate.relative_to(stage_root).as_posix())

if sorted(found_dbs) != sorted(expected_dbs):
    sys.exit(f"ERROR: restored databases {sorted(found_dbs)} do not match manifest {sorted(expected_dbs)}")

for rel_db in sorted(found_dbs):
    with closing(sqlite3.connect(stage_root / rel_db, timeout=10)) as db:
        ok = db.execute("PRAGMA quick_check").fetchone()
        if not ok or ok[0] != "ok":
            sys.exit(f"ERROR: SQLite quick_check failed for {rel_db}: {ok}")
PY

  echo "[rollback] stopping service before reconciling and swapping data..."
  if ! systemctl stop "$SERVICE_NAME"; then
    echo "ERROR: systemctl stop $SERVICE_NAME failed" >&2
    exit 1
  fi
  STOPPED="0"
  ACTIVE_STATE=""
  for _ in $(seq 1 30); do
    SHOW_RC=0
    SHOW_OUT="$(systemctl show "$SERVICE_NAME" -p ActiveState --value 2>/dev/null)" || SHOW_RC=$?
    SHOW_OUT="${SHOW_OUT%%$'\n'*}"
    SHOW_OUT="${SHOW_OUT%$'\r'}"
    if [[ "$SHOW_RC" -eq 0 && -n "$SHOW_OUT" ]]; then
      ACTIVE_STATE="$SHOW_OUT"
      if [[ "$ACTIVE_STATE" == "inactive" || "$ACTIVE_STATE" == "failed" ]]; then
        STOPPED="1"
        break
      fi
    else
      IS_ACTIVE_RC=0
      IS_ACTIVE_OUT="$(systemctl is-active "$SERVICE_NAME" 2>/dev/null)" || IS_ACTIVE_RC=$?
      IS_ACTIVE_OUT="${IS_ACTIVE_OUT%%$'\n'*}"
      IS_ACTIVE_OUT="${IS_ACTIVE_OUT%$'\r'}"
      if [[ -n "$IS_ACTIVE_OUT" ]]; then
        ACTIVE_STATE="$IS_ACTIVE_OUT"
      else
        ACTIVE_STATE="unverifiable"
      fi
      if [[ "$IS_ACTIVE_RC" -eq 3 && ( "$IS_ACTIVE_OUT" == "inactive" || "$IS_ACTIVE_OUT" == "failed" ) ]]; then
        STOPPED="1"
        break
      fi
    fi
    sleep 0.5
  done
  if [[ "$STOPPED" != "1" ]]; then
    echo "ERROR: service $SERVICE_NAME failed to stop cleanly (state=${ACTIVE_STATE:-unverifiable})" >&2
    exit 1
  fi

  NOTIFICATIONS_COPIED=0
  if [[ -f "${DATA_DIR}/notifications.db" && ! -f "$STAGE_DATA/data/notifications.db" ]]; then
    python3 - "${DATA_DIR}/notifications.db" "$STAGE_DATA/data/notifications.db" <<'PY'
from contextlib import closing
from pathlib import Path
import sqlite3
import sys

with closing(sqlite3.connect(Path(sys.argv[1]).as_uri() + "?mode=rw", uri=True, timeout=10)) as src:
    src.execute("PRAGMA query_only = ON")
    with closing(sqlite3.connect(sys.argv[2])) as dst:
        src.backup(dst)
        dst.execute("PRAGMA journal_mode = DELETE")
PY
    NOTIFICATIONS_COPIED=1
  fi

  if [[ -f "$STAGE_DATA/data/notifications.db" ]]; then
    BZT_ROLLBACK_NOTIFICATIONS_COPIED="$NOTIFICATIONS_COPIED" \
      python3 - "$STAGE_DATA/data/notifications.db" "${DATA_DIR}/notifications.db" <<'PY'
from contextlib import closing
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time

restored_path = Path(sys.argv[1])
live_path = Path(sys.argv[2])
settled_outbox_states = ("accepted", "cancelled", "failed", "unknown", "simulated")
settled_notif_states = ("accepted", "remediated", "unknown", "cancelled", "failed", "simulated", "skipped", "unauthorized", "mapping_missing")
now_ms = int(time.time() * 1000)
notifications_copied = os.environ.get("BZT_ROLLBACK_NOTIFICATIONS_COPIED") == "1"
merge_bug_boundary = live_path.with_name("bug-lifecycle.db").is_file()

def table_exists(conn, name):
    return bool(conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone())

def cols_info(conn, name):
    return conn.execute(f'PRAGMA table_info("{name}")').fetchall()

def fetch_rows(conn, name):
    cols = [c[1] for c in cols_info(conn, name)]
    rows = [dict(zip(cols, row)) for row in conn.execute(f'SELECT * FROM "{name}"').fetchall()]
    return cols, rows

def parse_mode(payload_json):
    try:
        return json.loads(payload_json or "{}").get("mode")
    except Exception:
        return None

def insert_compatible(dst, table, rows, required_check_extra=(), *, ignore=True):
    if not rows:
        return
    dst_info = cols_info(dst, table)
    dst_names = [c[1] for c in dst_info if c[1] != "id"]
    required_dst = {c[1] for c in dst_info if c[3] == 1 and c[4] is None and c[1] != "id"}
    src_set = set(rows[0].keys())
    if not required_dst.issubset(src_set):
        raise RuntimeError(f"incompatible live {table} schema: missing {sorted(required_dst - src_set)}")
    for req in required_check_extra:
        if req not in src_set or req not in dst_names:
            raise RuntimeError(f"missing required column {req} in {table}")
    shared = [name for name in dst_names if name in src_set]
    quoted = ", ".join('"' + name.replace('"', '""') + '"' for name in shared)
    placeholders = ", ".join("?" for _ in shared)
    conflict = " OR IGNORE" if ignore else ""
    sql = f'INSERT{conflict} INTO "{table}" ({quoted}) VALUES ({placeholders})'
    for record in rows:
        dst.execute(sql, [record.get(name) for name in shared])

def legacy_delivery_patches(changes, notices, outbox, baselines, had_mode):
    """Keep the classification in sync with migrateLegacyNativeDelivery."""
    baseline_keys = {row["scope_key"] for row in baselines}
    requests = {row["request_id"] for row in changes}
    dry_actions = {(row["instance_id"], row.get("zentao_action_id")) for row in changes
                   if row.get("delivery_mode") == "dry-run"}
    states = {}
    for row in notices:
        states.setdefault(row["request_id"], set()).add(row["state"])
    modes = {}
    for row in outbox:
        if row.get("scenario") == "task_deadline_changed":
            key = (row["instance_id"], row.get("event_version"))
            modes.setdefault(key, set()).add(row["dedupe_key"].partition(":")[0])
    settled_states = {"accepted", "failed", "unknown", "cancelled", "remediated"}
    for row in changes:
        if row.get("source") != "zentao_native" or row.get("delivery_mode", "send") != "send":
            continue
        rid, instance, action_id = row["request_id"], row["instance_id"], row.get("zentao_action_id")
        scoped_modes = modes.get((instance, rid), set())
        scoped_states = states.get(rid, set())
        if (row["notify_state"] == "simulated" or "simulated" in scoped_states or
                ("dry-run" in scoped_modes and "send" not in scoped_modes)):
            dry_id = f"zentao-action:dry-run:{instance}:{action_id}" if action_id is not None else rid
            duplicate = (dry_id != rid and dry_id in requests) or (action_id is not None and (instance, action_id) in dry_actions)
            new_id = rid if rid.startswith("zentao-action:dry-run:") else (
                f"{dry_id}:legacy:{rid}" if duplicate else dry_id)
            patch = {"delivery_mode": "dry-run", "request_id": new_id}
            if duplicate:
                patch.update(zentao_action_id=None, action_link_state="unlinked")
            elif action_id is not None:
                dry_actions.add((instance, action_id))
            yield row, patch, None
        elif (
            (not had_mode or f"native-deadline-actions:{instance}:dry-run" in baseline_keys)
            and row["notify_state"] in ("unrouted", "skipped", "pending")
            and not scoped_modes.intersection({"send", "dry-run"})
            and not scoped_states.intersection(settled_states)
            and "changed_at" in row
        ):
            yield row, {"action_link_state": "needs_review", "notify_state": "skipped", "updated_at": now_ms}, {
                "request_id": rid, "recipient_key": "__review__", "instance_id": instance,
                "task_id": row["task_id"], "manager_account": None, "matched_rule_ids_json": "[]",
                "state": "unrouted", "reason_code": "legacy_delivery_mode_unverified", "outbox_id": None,
                "created_at": row["changed_at"], "updated_at": now_ms,
            }

def migrate_live_delivery(changes, scopes, notices, outbox, baselines, had_mode):
    renamed = {}
    reviews = {}
    for row, patch, review in legacy_delivery_patches(changes, notices, outbox, baselines, had_mode):
        rid = row["request_id"]
        row.update(patch)
        if row["request_id"] != rid:
            renamed[rid] = row["request_id"]
        if review:
            reviews[rid] = review
    for row in scopes + notices:
        row["request_id"] = renamed.get(row["request_id"], row["request_id"])
    for row in outbox:
        if row.get("scenario") == "task_deadline_changed" and row.get("event_version") in renamed:
            row["event_version"] = renamed[row["event_version"]]
    old_review_ids = {row["request_id"] for row in notices if row["recipient_key"] == "__review__"}
    notices[:] = [row for row in notices
                  if row["recipient_key"] != "__unrouted__" or row["request_id"] not in reviews]
    notices.extend(review for rid, review in reviews.items() if rid not in old_review_ids)

def create_deadline_notices(db):
    db.execute("""CREATE TABLE IF NOT EXISTS task_deadline_change_notifications (
      request_id TEXT NOT NULL REFERENCES task_deadline_changes(request_id),
      recipient_key TEXT NOT NULL, instance_id TEXT NOT NULL, task_id INTEGER NOT NULL,
      manager_account TEXT, matched_rule_ids_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('unrouted','mapping_missing','unauthorized','pending',
        'accepted','failed','unknown','simulated','skipped','remediated','cancelled')),
      reason_code TEXT, outbox_id INTEGER UNIQUE REFERENCES notification_outbox(id),
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (request_id, recipient_key)
    ) STRICT""")
    db.execute("CREATE INDEX IF NOT EXISTS deadline_notification_instance "
               "ON task_deadline_change_notifications(instance_id, updated_at DESC)")

live_outbox_rows = []
live_change_rows = []
live_scope_rows = []
live_notif_rows = []
live_table_ddl = {}
live_admin_rows = {}
admin_tables = (
    "notification_recipient_grants", "notification_admin_audit",
    "recipient_grant_audits", "notification_baselines",
    "notification_manager_scopes", "notification_pilot_scopes",
)
live_index_ddls = {}
live_had_delivery_mode = False
live_delivery_migrated = False
if live_path.is_symlink():
    sys.exit(f"ERROR: symlink not allowed at {live_path}")
if live_path.is_file():
    try:
        with closing(sqlite3.connect(live_path.as_uri() + "?mode=rw", uri=True, timeout=10)) as live_db:
            live_db.execute("PRAGMA query_only = ON")
            for tbl in (
                "notification_outbox",
                "task_deadline_changes",
                "task_deadline_change_scopes",
                "task_deadline_change_notifications",
                *admin_tables,
            ):
                ddl_row = live_db.execute(
                    "SELECT sql FROM sqlite_master WHERE type='table' AND name=?",
                    (tbl,),
                ).fetchone()
                if ddl_row and isinstance(ddl_row[0], str):
                    live_table_ddl[tbl] = ddl_row[0]
                idx_rows = live_db.execute(
                    "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL",
                    (tbl,),
                ).fetchall()
                live_index_ddls[tbl] = [r[0] for r in idx_rows if r and isinstance(r[0], str)]
            live_admin_rows = {table: fetch_rows(live_db, table)[1] for table in admin_tables if table in live_table_ddl}
            live_has_outbox = table_exists(live_db, "notification_outbox")
            live_outbox_rows = fetch_rows(live_db, "notification_outbox")[1] if live_has_outbox else []
            live_has_changes = table_exists(live_db, "task_deadline_changes")
            live_change_rows = fetch_rows(live_db, "task_deadline_changes")[1] if live_has_changes else []
            live_had_delivery_mode = any(c[1] == "delivery_mode" for c in cols_info(live_db, "task_deadline_changes"))
            live_delivery_migrated = live_db.execute("PRAGMA user_version").fetchone()[0] >= 1
            live_has_scopes = table_exists(live_db, "task_deadline_change_scopes")
            live_scope_rows = fetch_rows(live_db, "task_deadline_change_scopes")[1] if live_has_scopes else []
            live_has_notifs = table_exists(live_db, "task_deadline_change_notifications")
            live_notif_rows = fetch_rows(live_db, "task_deadline_change_notifications")[1] if live_has_notifs else []
    except sqlite3.Error as exc:
        sys.exit(f"ERROR: failed to inspect live notifications.db before swap ({exc})")

if not live_delivery_migrated:
    migrate_live_delivery(live_change_rows, live_scope_rows, live_notif_rows, live_outbox_rows,
                          live_admin_rows.get("notification_baselines", []), live_had_delivery_mode)
live_outbox_by_key = {r["dedupe_key"]: r for r in live_outbox_rows}
live_outbox_id_to_key = {r["id"]: r["dedupe_key"] for r in live_outbox_rows}
live_changes_by_id = {r["request_id"]: r for r in live_change_rows}
live_notifs_by_key = {(r["request_id"], r["recipient_key"]): r for r in live_notif_rows}

with closing(sqlite3.connect(restored_path, timeout=10)) as db:
    db.execute("BEGIN IMMEDIATE")

    for tbl in (
        "notification_outbox",
        "task_deadline_changes",
        "task_deadline_change_scopes",
        "task_deadline_change_notifications",
        *admin_tables,
    ):
        if not table_exists(db, tbl) and tbl in live_table_ddl:
            ddl = live_table_ddl[tbl].strip()
            if not re.match(
                r'^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`\[]?'
                + re.escape(tbl)
                + r'["`\]]?\s*\(',
                ddl,
                re.IGNORECASE,
            ):
                raise RuntimeError(f"invalid live table DDL for {tbl}")
            db.execute(ddl)
            for idx_sql in live_index_ddls.get(tbl, []):
                cleaned_idx = idx_sql.strip()
                if tbl == "task_deadline_changes" and "deadline_change_zentao_action" in cleaned_idx:
                    continue
                if not re.match(r'^CREATE\s+(?:UNIQUE\s+)?INDEX\s+', cleaned_idx, re.IGNORECASE):
                    raise RuntimeError(f"invalid live index DDL for {tbl}")
                cleaned_idx = re.sub(
                    r'^CREATE\s+(UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS\b)',
                    lambda m: f"CREATE {m.group(1) or ''}INDEX IF NOT EXISTS ",
                    cleaned_idx,
                    count=1,
                    flags=re.IGNORECASE,
                )
                db.execute(cleaned_idx)

    if table_exists(db, "task_deadline_changes"):
        existing_change_cols = {c[1] for c in cols_info(db, "task_deadline_changes")}
        had_delivery_mode = "delivery_mode" in existing_change_cols
        change_alter_ddls = (
            (
                "comment_state",
                "ALTER TABLE task_deadline_changes ADD COLUMN comment_state TEXT NOT NULL DEFAULT 'skipped' "
                "CHECK (comment_state IN ('pending','confirmed','failed','unknown','skipped'))",
            ),
            ("comment_action_id", "ALTER TABLE task_deadline_changes ADD COLUMN comment_action_id INTEGER"),
            ("comment_reason_code", "ALTER TABLE task_deadline_changes ADD COLUMN comment_reason_code TEXT"),
            ("zentao_action_id", "ALTER TABLE task_deadline_changes ADD COLUMN zentao_action_id INTEGER"),
            ("outbox_id", "ALTER TABLE task_deadline_changes ADD COLUMN outbox_id INTEGER REFERENCES notification_outbox(id)"),
            ("source", "ALTER TABLE task_deadline_changes ADD COLUMN source TEXT NOT NULL DEFAULT 'bzt_workbench' CHECK (source IN ('bzt_workbench','zentao_native'))"),
            ("action_link_state", "ALTER TABLE task_deadline_changes ADD COLUMN action_link_state TEXT NOT NULL DEFAULT 'unlinked' CHECK (action_link_state IN ('linked','unlinked','needs_review'))"),
            ("previous_max_action_id", "ALTER TABLE task_deadline_changes ADD COLUMN previous_max_action_id INTEGER"),
            ("delivery_mode", "ALTER TABLE task_deadline_changes ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'send' CHECK (delivery_mode IN ('send','dry-run'))"),

        )
        for col_name, alter_sql in change_alter_ddls:
            if col_name not in existing_change_cols:
                db.execute(alter_sql)

        db.execute("DROP INDEX IF EXISTS deadline_change_zentao_action")
        db.execute("CREATE UNIQUE INDEX deadline_change_zentao_action "
                   "ON task_deadline_changes(instance_id, delivery_mode, zentao_action_id) "
                   "WHERE zentao_action_id IS NOT NULL")
        notices_table = "task_deadline_change_notifications"
        if live_notif_rows and not table_exists(db, notices_table):
            create_deadline_notices(db)
        if table_exists(db, notices_table):
            saved_ddl = db.execute("SELECT sql FROM sqlite_master WHERE name=?", (notices_table,)).fetchone()[0]
            current_ddl = live_table_ddl.get(notices_table, "")
            if "'cancelled'" not in saved_ddl and "'cancelled'" in current_ddl:
                db.execute(f"ALTER TABLE {notices_table} RENAME TO old_deadline_notifications")
                db.execute("DROP INDEX IF EXISTS deadline_notification_instance")
                create_deadline_notices(db)
                insert_compatible(db, notices_table, fetch_rows(db, "old_deadline_notifications")[1], ignore=False)
                db.execute("DROP TABLE old_deadline_notifications")
        if db.execute("PRAGMA user_version").fetchone()[0] < 1:
            saved_rows = lambda table: fetch_rows(db, table)[1] if table_exists(db, table) else []
            for row, patch, review in legacy_delivery_patches(
                saved_rows("task_deadline_changes"), saved_rows(notices_table),
                saved_rows("notification_outbox"), saved_rows("notification_baselines"), had_delivery_mode,
            ):
                rid = row["request_id"]
                db.execute("UPDATE task_deadline_changes SET " + ", ".join(f"{field}=?" for field in patch)
                           + " WHERE request_id=?", (*patch.values(), rid))
                next_id = patch.get("request_id", rid)
                if next_id != rid:
                    for table in ("task_deadline_change_scopes", notices_table):
                        if table_exists(db, table):
                            db.execute(f"UPDATE {table} SET request_id=? WHERE request_id=?", (next_id, rid))
                    if table_exists(db, "notification_outbox"):
                        db.execute("UPDATE notification_outbox SET event_version=? WHERE scenario='task_deadline_changed' "
                                   "AND instance_id=? AND event_version=?", (next_id, row["instance_id"], rid))
                if review:
                    create_deadline_notices(db)
                    db.execute(f"DELETE FROM {notices_table} WHERE request_id=? AND recipient_key='__unrouted__'", (rid,))
                    insert_compatible(db, notices_table, [review])
            db.execute("PRAGMA user_version = 1")
        # Release old owners before attaching actions to their current owners.
        live_owners = {
            (row["instance_id"], row.get("delivery_mode", "send"), row["zentao_action_id"]): row["request_id"]
            for row in live_change_rows if row.get("zentao_action_id") is not None
        }
        for row in fetch_rows(db, "task_deadline_changes")[1]:
            rid = row["request_id"]
            current = live_changes_by_id.get(rid)
            saved_key = (row["instance_id"], row["delivery_mode"], row["zentao_action_id"])
            if row["zentao_action_id"] is not None and (
                live_owners.get(saved_key, rid) != rid or
                (current is not None and "action_link_state" in current and
                 saved_key[1:] != (current.get("delivery_mode", "send"), current.get("zentao_action_id")))
            ):
                db.execute("UPDATE task_deadline_changes SET zentao_action_id=NULL, action_link_state='unlinked' "
                           "WHERE request_id=?", (rid,))

    grant_table = "notification_recipient_grants"
    if table_exists(db, grant_table):
        grant_columns = {row[1] for row in cols_info(db, grant_table)}
        for name, definition in (
            ("task_deadline_adjust_authorized", "INTEGER NOT NULL DEFAULT 0 CHECK (task_deadline_adjust_authorized IN (0,1))"),
            ("principal_type", "TEXT NOT NULL DEFAULT 'zentao' CHECK (principal_type IN ('zentao','wecom_only'))"),
            ("display_name", "TEXT"),
            ("feedback_aliases_json", "TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(feedback_aliases_json) AND json_type(feedback_aliases_json) = 'array')"),
        ):
            if name not in grant_columns:
                db.execute(f"ALTER TABLE {grant_table} ADD COLUMN {name} {definition}")
        flags = ("task_notify_authorized", "bug_notify_authorized", "bug_minimal_disclosure_approved",
                 "manager_notify_authorized", "task_deadline_adjust_authorized")
        key = lambda row: (row["instance_id"], row["zentao_account"])
        live_grants = {key(row): row for row in live_admin_rows.get(grant_table, [])}
        for saved in fetch_rows(db, grant_table)[1]:
            current = live_grants.pop(key(saved), None)
            if not live_path.is_file():
                continue
            revoked = (
                notifications_copied or saved["mapping_status"] == "revoked" or current is None or
                current["mapping_status"] != "approved" or
                saved["wecom_user_id"] != current["wecom_user_id"] or
                saved["principal_type"] != current.get("principal_type", "zentao")
            )
            patch = {flag: int(not revoked and saved[flag] and current.get(flag, 0)) for flag in flags}
            if revoked:
                patch.update(mapping_status="revoked", revoked_at=max(
                    saved.get("revoked_at") or 0, (current or {}).get("revoked_at") or 0,
                ) or now_ms)
                if notifications_copied and saved["mapping_status"] != "revoked":
                    patch.update(allowed_products_json="[]", feedback_aliases_json="[]")
            else:
                saved_products = json.loads(saved["allowed_products_json"])
                active_products = json.loads(current["allowed_products_json"])
                products = active_products if saved_products == "*" else saved_products
                if saved_products != "*" and active_products != "*":
                    products = sorted(set(saved_products) & set(active_products))
                active_aliases = set(json.loads(current.get("feedback_aliases_json", "[]")))
                aliases = [value for value in json.loads(saved["feedback_aliases_json"]) if value in active_aliases]
                patch.update(allowed_products_json=json.dumps(products, separators=(",", ":")),
                             feedback_aliases_json=json.dumps(aliases, separators=(",", ":")))
                if saved["display_name"] != current.get("display_name"):
                    # The old display name is itself an exact-match authorization.
                    patch.update(mapping_status="revoked", revoked_at=now_ms, **dict.fromkeys(flags, 0))
            patch["updated_at"] = max(saved["updated_at"], (current or {}).get("updated_at", 0),
                                      patch.get("revoked_at", 0))
            db.execute(f"UPDATE {grant_table} SET " + ", ".join(f"{name}=?" for name in patch)
                       + " WHERE instance_id=? AND zentao_account=?", (*patch.values(), *key(saved)))
        for row in live_grants.values():
            if row["mapping_status"] != "revoked":
                row.update(mapping_status="revoked", revoked_at=now_ms, updated_at=max(row["updated_at"], now_ms),
                           allowed_products_json="[]", feedback_aliases_json="[]", **dict.fromkeys(flags, 0))
        insert_compatible(db, grant_table, list(live_grants.values()), ignore=False)

    manager_table = "notification_manager_scopes"
    if table_exists(db, manager_table) and live_path.is_file():
        revoked_at = str(now_ms)
        live_rules = {(row["instance_id"], row["rule_id"]): row
                      for row in live_admin_rows.get(manager_table, [])}
        for saved in fetch_rows(db, manager_table)[1]:
            key = (saved["instance_id"], saved["rule_id"])
            rule = json.loads(saved["payload"])
            current = json.loads(live_rules.pop(key, {}).get("payload", "{}"))
            if (not current.get("enabled") or current.get("revokedAt") or
                    any(rule[field] != current[field] for field in ("managerAccount", "scope"))):
                rule.update(enabled=False, revokedAt=rule.get("revokedAt") or current.get("revokedAt") or revoked_at)
                db.execute(f"UPDATE {manager_table} SET payload=? WHERE instance_id=? AND rule_id=?",
                           (json.dumps(rule), *key))
        for row in live_rules.values():
            rule = json.loads(row["payload"])
            if not rule["enabled"] or rule.get("revokedAt"):
                rule.update(enabled=False, revokedAt=rule.get("revokedAt") or revoked_at)
                insert_compatible(db, manager_table, [dict(row, payload=json.dumps(rule))], ignore=False)

    pilot_table = "notification_pilot_scopes"
    if table_exists(db, pilot_table):
        saved_pilots = {row["instance_id"]: json.loads(row["payload"])
                        for row in fetch_rows(db, pilot_table)[1]}
        for row in live_admin_rows.get(pilot_table, []):
            instance = row["instance_id"]
            current = json.loads(row["payload"])
            saved = saved_pilots.get(instance)
            merged = current
            if saved and saved["enabled"]:
                merged = saved
                if current["enabled"]:
                    merged = {
                        "enabled": True,
                        "accounts": sorted(set(saved["accounts"]) & set(current["accounts"])),
                        "products": sorted(set(saved["products"]) & set(current["products"])),
                        "includeParentTasks": saved["includeParentTasks"] and current["includeParentTasks"],
                    }
                    quotas = [value for value in (saved.get("maxSendCount"), current.get("maxSendCount"))
                              if value is not None]
                    if quotas:
                        merged["maxSendCount"] = min(quotas)
            db.execute(f"INSERT INTO {pilot_table} (instance_id, payload) VALUES (?, ?) "
                       "ON CONFLICT(instance_id) DO UPDATE SET payload=excluded.payload",
                       (instance, json.dumps(merged)))

    for table in ("notification_admin_audit", "recipient_grant_audits"):
        if not table_exists(db, table) or not live_admin_rows.get(table):
            continue
        # Audit IDs can overlap across restored snapshots. Compare the complete event.
        _, saved_audits = fetch_rows(db, table)
        columns = [column[1] for column in cols_info(db, table) if column[1] != "id"]
        saved_keys = {tuple(row.get(column) for column in columns) for row in saved_audits}
        additions = [row for row in live_admin_rows[table] if
                     tuple(row.get(column) for column in columns) not in saved_keys]
        if additions and table == "notification_admin_audit" and "deadline_review_resolve" in {
            row.get("action") for row in additions
        }:
            ddl = db.execute("SELECT sql FROM sqlite_master WHERE name=?", (table,)).fetchone()[0]
            if "CHECK" in ddl and "'deadline_review_resolve'" not in ddl:
                # Reuse the newer audit constraints so the review decision fits the restored schema.
                db.execute("ALTER TABLE notification_admin_audit RENAME TO restored_audit")
                db.execute(live_table_ddl[table])
                insert_compatible(db, table, saved_audits, ignore=False)
                db.execute("DROP TABLE restored_audit")
        insert_compatible(db, table, additions, ignore=False)

    def merge_native_baseline(saved, current):
        def decode(row):
            if row.get("version") == 2:
                return row["taskWatermarks"], row.get("legacyFloorActionId"), True
            return {}, row["baselineActionId"], False
        old_tasks, old_floor, old_v2 = decode(saved)
        new_tasks, new_floor, new_v2 = decode(current)
        established = min(saved["establishedAt"], current["establishedAt"])
        if not old_v2 and not new_v2:
            return {"establishedAt": established, "baselineActionId": max(old_floor, new_floor)}
        tasks = dict(old_tasks)
        for task, watermark in new_tasks.items():
            tasks[task] = max(tasks.get(task, 0), watermark)
        merged = {"version": 2, "establishedAt": established, "taskWatermarks": tasks}
        completed = (old_v2 and old_floor is None) or (new_v2 and new_floor is None)
        if not completed:
            merged["legacyFloorActionId"] = max(value for value in (old_floor, new_floor) if value is not None)
        return merged

    if table_exists(db, "notification_baselines"):
        table = "notification_baselines"
        saved_baselines = {row["scope_key"]: row for row in fetch_rows(db, table)[1]}
        for current in live_admin_rows.get(table, []):
            key = current["scope_key"]
            saved = saved_baselines.get(key)
            if saved is None:
                insert_compatible(db, table, [current], ignore=False)
                continue
            payload = current["snapshot_json"] if current["updated_at"] >= saved["updated_at"] else saved["snapshot_json"]
            if key.startswith("native-deadline-actions:"):
                payload = json.dumps(merge_native_baseline(json.loads(saved["snapshot_json"]),
                                                           json.loads(current["snapshot_json"])), separators=(",", ":"))
            db.execute("UPDATE notification_baselines SET snapshot_json=?, updated_at=? WHERE scope_key=?",
                       (payload, max(saved["updated_at"], current["updated_at"]), key))

    # 1. Reconcile notification_outbox across ALL states (prevent reopening failed/cancelled -> accepted/pending)
    if table_exists(db, "notification_outbox"):
        _, restored_outbox = fetch_rows(db, "notification_outbox")
        existing_outbox_keys = set()
        for r in restored_outbox:
            key = r["dedupe_key"]
            existing_outbox_keys.add(key)
            r_state = r["state"]
            r_reason = r.get("reason_code")
            r_attempts = int(r.get("attempt_count") or 0)
            r_sent = r.get("sent_at")
            r_updated = int(r.get("updated_at") or 0)
            mode = parse_mode(r.get("payload_json"))
            live = live_outbox_by_key.get(key)

            new_state = r_state
            new_reason = r_reason
            new_attempts = r_attempts
            new_sent = r_sent
            new_updated = r_updated

            if live is not None:
                l_state = live["state"]
                l_reason = live.get("reason_code")
                l_attempts = int(live.get("attempt_count") or 0)
                l_sent = live.get("sent_at")
                l_updated = int(live.get("updated_at") or 0)
                l_mode = parse_mode(live.get("payload_json"))
                effective_mode = mode if mode is not None else l_mode
                new_attempts = max(r_attempts, l_attempts)
                new_updated = max(r_updated, l_updated)

                if r_state == "accepted" or l_state == "accepted":
                    new_state = "accepted"
                    new_reason = l_reason if l_state == "accepted" else r_reason
                    new_sent = l_sent if (l_state == "accepted" and l_sent is not None) else (r_sent if r_sent is not None else l_sent)
                elif r_state == "unknown" or l_state == "unknown":
                    new_state = "unknown"
                    new_reason = (l_reason if l_state == "unknown" else r_reason) or l_reason or r_reason or "rollback_pending_review"
                    new_sent = r_sent if r_sent is not None else l_sent
                elif r_state in ("pending", "sending") and l_state in ("cancelled", "failed", "simulated"):
                    new_state = l_state
                    new_reason = l_reason
                    new_sent = l_sent if l_sent is not None else r_sent
                elif r_state in ("failed", "cancelled") and l_state in ("pending", "sending"):
                    if l_state == "sending" or effective_mode != "dry-run":
                        new_state = "unknown"
                        new_reason = l_reason or "rollback_pending_review"
                        new_updated = max(new_updated, now_ms)
                elif (merge_bug_boundary and r.get("object_type") == "bug"
                      and r_state == l_state == "pending" and effective_mode != "dry-run"):
                    # Preserve proof of a queued Bug until the next, still staged, boundary merge.
                    new_reason = "rollback_bug_pending_check"
                elif r_state in ("pending", "sending") and (r_state == "sending" or l_state == "sending" or effective_mode != "dry-run"):
                    new_state = "unknown"
                    new_reason = l_reason or r_reason or "rollback_pending_review"
                    new_updated = max(new_updated, now_ms)
            else:
                if r_state in ("pending", "sending") and (r_state == "sending" or mode != "dry-run"):
                    new_state = "unknown"
                    new_reason = r_reason or "rollback_pending_review"
                    new_updated = max(r_updated, now_ms)

            if (new_state, new_reason, new_attempts, new_sent, new_updated) != (r_state, r_reason, r_attempts, r_sent, r_updated):
                db.execute(
                    "UPDATE notification_outbox SET state = ?, reason_code = ?, attempt_count = ?, sent_at = ?, updated_at = ? WHERE id = ?",
                    (new_state, new_reason, new_attempts, new_sent, new_updated, r["id"]),
                )

        new_live_outbox = []
        for record in live_outbox_rows:
            if record["dedupe_key"] in existing_outbox_keys:
                continue
            values = dict(record)
            state = values.get("state")
            if state not in settled_outbox_states:
                mode = parse_mode(values.get("payload_json"))
                if (merge_bug_boundary and values.get("object_type") == "bug"
                        and state == "pending" and mode != "dry-run"):
                    values["reason_code"] = "rollback_bug_pending_check"
                elif state == "sending" or mode != "dry-run":
                    values["state"] = "unknown"
                    if not values.get("reason_code"):
                        values["reason_code"] = "rollback_pending_review"
                    values["updated_at"] = max(int(values.get("updated_at") or 0), now_ms)
            new_live_outbox.append(values)
        insert_compatible(db, "notification_outbox", new_live_outbox, ("dedupe_key", "state"))

        restored_outbox_key_to_id = {}
        restored_outbox_key_to_state = {}
        restored_outbox_id_to_state = {}
        for oid, okey, ostate in db.execute("SELECT id, dedupe_key, state FROM notification_outbox"):
            restored_outbox_key_to_id[okey] = oid
            restored_outbox_key_to_state[okey] = ostate
            restored_outbox_id_to_state[oid] = ostate
    else:
        restored_outbox_key_to_id = {}
        restored_outbox_key_to_state = {}
        restored_outbox_id_to_state = {}

    def remap_outbox_id(live_oid):
        if live_oid is None:
            return None
        key = live_outbox_id_to_key.get(live_oid)
        return restored_outbox_key_to_id.get(key) if key is not None else None

    # 2. Reconcile task_deadline_changes (preserve write_state, comment_state anti-replay, notify_state)
    if table_exists(db, "task_deadline_changes"):
        restored_change_cols, restored_changes = fetch_rows(db, "task_deadline_changes")
        restored_change_col_set = set(restored_change_cols)
        has_comment_state = "comment_state" in restored_change_col_set
        has_comment_action = "comment_action_id" in restored_change_col_set
        has_zentao_action = "zentao_action_id" in restored_change_col_set
        has_outbox_id = "outbox_id" in restored_change_col_set
        restored_change_ids = set()
        for c in restored_changes:
            rid = c["request_id"]
            restored_change_ids.add(rid)
            live = live_changes_by_id.get(rid)
            w, cs, ca, za, ns, oid, u = (
                c["write_state"],
                c.get("comment_state", "skipped"),
                c.get("comment_action_id"),
                c.get("zentao_action_id"),
                c["notify_state"],
                c.get("outbox_id"),
                int(c.get("updated_at") or 0),
            )
            nw, ncs, nca, nza, nns, noid, nu = w, cs, ca, za, ns, oid, u
            comment_reason = c.get("comment_reason_code")
            m1 = {name: c[name] for name in ("source", "action_link_state", "previous_max_action_id", "delivery_mode")}
            if live is not None:
                lw = live["write_state"]
                lcs = live.get("comment_state", "skipped")
                lca = live.get("comment_action_id")
                lza = live.get("zentao_action_id")
                lns = live["notify_state"]
                m1.update({name: live[name] for name in m1 if name in live})
                if "action_link_state" in live:
                    nza = lza
                nu = max(u, int(live.get("updated_at") or 0))
                if w == "confirmed" or lw == "confirmed":
                    nw = "confirmed"
                    if "action_link_state" not in live:
                        nza = lza if (lw == "confirmed" and lza is not None) else (za if za is not None else lza)
                elif w in ("pending", "unknown") or lw in ("pending", "unknown"):
                    nw = "unknown"
                    nu = max(nu, now_ms)

                if cs == "confirmed" or lcs == "confirmed":
                    ncs = "confirmed"
                    nca = lca if (lcs == "confirmed" and lca is not None) else (ca if ca is not None else lca)
                elif cs in ("unknown", "pending") or lcs in ("unknown", "pending"):
                    ncs = "unknown"
                    nca = ca if ca is not None else lca
                    nu = max(nu, now_ms)
                elif cs == "skipped" and lcs == "failed":
                    ncs = "failed"
                if ncs == "failed" and lcs == "failed":
                    comment_reason = live.get("comment_reason_code") or comment_reason

                if ns == "accepted" or lns == "accepted":
                    nns = "accepted"
                elif ns == "unknown" or lns == "unknown":
                    nns = "unknown"
                elif ns == "cancelled" or lns == "cancelled":
                    nns = "cancelled"
                elif ns == "pending" and lns in ("failed", "cancelled", "simulated", "skipped"):
                    nns = lns
                elif ns == "pending" or (ns in ("failed", "cancelled", "skipped") and lns == "pending"):
                    nns = "unknown"
                    nu = max(nu, now_ms)

                if noid is None:
                    noid = remap_outbox_id(live.get("outbox_id"))
            else:
                if w == "pending":
                    nw = "unknown"
                    nu = max(nu, now_ms)
                if cs == "pending":
                    ncs = "unknown"
                    nu = max(nu, now_ms)
                linked_o_state = restored_outbox_id_to_state.get(noid) if noid is not None else None
                if nns == "pending" and linked_o_state in ("accepted", "unknown", "cancelled", "failed", "simulated"):
                    nns = linked_o_state
                    nu = max(nu, now_ms)

            if ncs != "failed":
                comment_reason = None
            if ((nw, ncs, nca, nza, nns, noid, nu, comment_reason)
                    != (w, cs, ca, za, ns, oid, u, c.get("comment_reason_code"))
                    or any(c[k] != v for k, v in m1.items())):
                assignments = ["write_state = ?", "notify_state = ?", "updated_at = ?"]
                params = [nw, nns, nu]
                if has_comment_state:
                    assignments.extend(("comment_state = ?", "comment_reason_code = ?"))
                    params.extend((ncs, comment_reason))
                if has_comment_action:
                    assignments.append("comment_action_id = ?")
                    params.append(nca)
                if has_zentao_action:
                    assignments.append("zentao_action_id = ?")
                    params.append(nza)
                if has_outbox_id:
                    assignments.append("outbox_id = ?")
                    params.append(noid)
                assignments.extend(f"{name} = ?" for name in m1)
                params.extend(m1.values())
                params.append(rid)
                db.execute(
                    f"UPDATE task_deadline_changes SET {', '.join(assignments)} WHERE request_id = ?",
                    params,
                )

        new_live_changes = []
        for record in live_change_rows:
            rid = record["request_id"]
            if rid in restored_change_ids:
                continue
            restored_change_ids.add(rid)
            values = dict(record)
            if values.get("write_state") == "pending":
                values["write_state"] = "unknown"
                values["updated_at"] = max(int(values.get("updated_at") or 0), now_ms)
            if values.get("comment_state") == "pending":
                values["comment_state"] = "unknown"
                values["updated_at"] = max(int(values.get("updated_at") or 0), now_ms)
            if values.get("notify_state") == "pending":
                values["notify_state"] = "unknown"
                values["updated_at"] = max(int(values.get("updated_at") or 0), now_ms)
            values["outbox_id"] = remap_outbox_id(values.get("outbox_id"))
            new_live_changes.append(values)
        insert_compatible(db, "task_deadline_changes", new_live_changes, ("request_id", "write_state", "notify_state"), ignore=False)

        if "reason" in restored_change_col_set:
            private_reason = "详情请在禅道查看"
            fixed_reasons = ("未填写（禅道原生修改）", private_reason)
            unsafe_reason = "source='zentao_native' AND reason NOT IN (?, ?)"
            outbox_columns = {column[1] for column in cols_info(db, "notification_outbox")}
            if {"scenario", "instance_id", "event_version", "payload_json"} <= outbox_columns:
                db.execute(
                    "UPDATE notification_outbox AS o SET payload_json=json_set(payload_json, '$.message.content', ?) "
                    "WHERE scenario='task_deadline_changed' AND EXISTS ("
                    "SELECT 1 FROM task_deadline_changes c WHERE c.instance_id=o.instance_id "
                    f"AND c.request_id=o.event_version AND {unsafe_reason})",
                    (private_reason, *fixed_reasons),
                )
            db.execute(f"UPDATE task_deadline_changes SET reason=? WHERE {unsafe_reason}",
                       (private_reason, *fixed_reasons))

        if table_exists(db, "task_deadline_change_scopes") and live_scope_rows:
            existing_scopes = {row[0] for row in db.execute("SELECT request_id FROM task_deadline_change_scopes")}
            new_scopes = [dict(r) for r in live_scope_rows if r["request_id"] in restored_change_ids and r["request_id"] not in existing_scopes]
            insert_compatible(db, "task_deadline_change_scopes", new_scopes, ("request_id",))
    else:
        restored_change_ids = set()

    # 3. Reconcile task_deadline_change_notifications against live rows and reconciled outbox
    if table_exists(db, "task_deadline_change_notifications"):
        _, restored_notifs = fetch_rows(db, "task_deadline_change_notifications")
        used_notif_outbox_ids = {n["outbox_id"] for n in restored_notifs if n.get("outbox_id") is not None}
        existing_notif_keys = set()
        modes_by_request = dict(db.execute("SELECT request_id, delivery_mode FROM task_deadline_changes"))
        terminal_notices = ("accepted", "remediated", "unknown", "simulated")
        for n in restored_notifs:
            key = (n["request_id"], n["recipient_key"])
            existing_notif_keys.add(key)
            r_state = n["state"]
            r_reason = n.get("reason_code")
            r_oid = n.get("outbox_id")
            r_rules = n.get("matched_rule_ids_json")
            r_updated = int(n.get("updated_at") or 0)
            live = live_notifs_by_key.get(key)

            new_state, new_reason, new_oid, new_rules, new_updated = r_state, r_reason, r_oid, r_rules, r_updated
            if live is not None:
                l_state = live["state"]
                l_reason = live.get("reason_code")
                new_updated = max(r_updated, int(live.get("updated_at") or 0))
                if new_oid is None:
                    cand_oid = remap_outbox_id(live.get("outbox_id"))
                    if cand_oid is not None and cand_oid not in used_notif_outbox_ids:
                        new_oid = cand_oid
                        used_notif_outbox_ids.add(cand_oid)
                if key[1] == "__unrouted__" and "routing_unfinished" in (r_reason, l_reason):
                    new_state, new_reason = "unrouted", "routing_unfinished"
                elif r_state == "accepted" or l_state == "accepted":
                    new_state = "accepted"
                    new_reason = None
                    new_rules = live["matched_rule_ids_json"] if l_state == "accepted" else r_rules
                elif r_state == "remediated" or l_state == "remediated":
                    new_state = "remediated"
                    new_reason = None
                    new_rules = live["matched_rule_ids_json"] if l_state == "remediated" else r_rules
                elif r_state == "unknown" or l_state == "unknown":
                    new_state = "unknown"
                    new_reason = l_reason if l_state == "unknown" else r_reason
                elif r_state == "simulated" or l_state == "simulated":
                    new_state = "simulated"
                    new_reason = l_reason if l_state == "simulated" else r_reason
                elif r_state == "cancelled" or l_state == "cancelled":
                    new_state = "cancelled"
                    new_reason = l_reason if l_state == "cancelled" else r_reason
                elif r_state == "pending" and l_state in ("failed", "simulated", "skipped", "unauthorized", "mapping_missing"):
                    new_state = l_state
                    new_reason = l_reason
                elif r_state in ("failed", "unrouted", "unauthorized", "mapping_missing", "skipped") and l_state == "pending":
                    new_state = "unknown"
                    new_reason = l_reason or r_reason or "rollback_pending_review"
                    new_updated = max(new_updated, now_ms)

            mode = modes_by_request[n["request_id"]]
            dedupe = f"{mode}:deadline-change:{n['request_id']}:{n['task_id']}:{n['recipient_key']}"
            linked_state = (restored_outbox_id_to_state.get(new_oid) if new_oid is not None else None) or restored_outbox_key_to_state.get(dedupe)
            if new_state not in terminal_notices and linked_state in terminal_notices:
                new_state = linked_state
                new_reason = None if linked_state == "accepted" else new_reason
                new_updated = max(new_updated, now_ms)
            elif new_state == "pending" and linked_state in ("cancelled", "failed"):
                new_state = "failed"

            if (new_state, new_reason, new_oid, new_rules, new_updated) != (r_state, r_reason, r_oid, r_rules, r_updated):
                db.execute(
                    "UPDATE task_deadline_change_notifications SET state = ?, reason_code = ?, outbox_id = ?, "
                    "matched_rule_ids_json = ?, updated_at = ? WHERE request_id = ? AND recipient_key = ?",
                    (new_state, new_reason, new_oid, new_rules, new_updated, n["request_id"], n["recipient_key"]),
                )

        new_live_notifs = []
        for record in live_notif_rows:
            key = (record["request_id"], record["recipient_key"])
            if key in existing_notif_keys or record["request_id"] not in restored_change_ids:
                continue
            values = dict(record)
            cand_oid = remap_outbox_id(values.get("outbox_id"))
            if cand_oid is not None and cand_oid not in used_notif_outbox_ids:
                values["outbox_id"] = cand_oid
                used_notif_outbox_ids.add(cand_oid)
            else:
                values["outbox_id"] = None
            mode = modes_by_request[values["request_id"]]
            dedupe = f"{mode}:deadline-change:{values['request_id']}:{values['task_id']}:{values['recipient_key']}"
            linked_state = (restored_outbox_id_to_state.get(values["outbox_id"]) if values["outbox_id"] is not None else None) or restored_outbox_key_to_state.get(dedupe)
            if values.get("state") not in terminal_notices and linked_state in terminal_notices:
                values["state"] = linked_state
                if linked_state == "accepted":
                    values["reason_code"] = None
                values["updated_at"] = max(int(values.get("updated_at") or 0), now_ms)
            elif values.get("state") == "pending":
                values["state"] = "unknown"
                values["updated_at"] = max(int(values.get("updated_at") or 0), now_ms)
            new_live_notifs.append(values)
        insert_compatible(db, "task_deadline_change_notifications", new_live_notifs, ("request_id", "recipient_key", "state"))
        if table_exists(db, "task_deadline_changes"):
            db.execute("""UPDATE task_deadline_changes AS c
                SET notify_state='pending', updated_at=MAX(updated_at, ?)
                WHERE c.source='bzt_workbench' AND c.write_state='confirmed' AND c.notify_state<>'pending'
                  AND EXISTS (SELECT 1 FROM task_deadline_change_notifications AS n
                    WHERE n.request_id=c.request_id AND n.recipient_key='__unrouted__'
                      AND n.reason_code='routing_unfinished')""", (now_ms,))

    if db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
        raise RuntimeError("restored notifications.db failed validation")
    db.commit()
PY
  fi

  if [[ -f "${DATA_DIR}/bug-lifecycle.db" ]]; then
    python3 - "$STAGE_DATA/data/bug-lifecycle.db" "${DATA_DIR}/bug-lifecycle.db" \
      "${DATA_DIR}/notifications.db" "$STAGE_DATA/data/notifications.db" <<'PY'
from contextlib import closing
from pathlib import Path
import sqlite3
import sys
import time

restored, live, live_notifications, reconciled_notifications = map(Path, sys.argv[1:])

def exists(conn, table):
    return conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone() is not None

def read_outbox(path):
    if not path.is_file():
        return []
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=10)) as conn:
        return conn.execute("SELECT id, dedupe_key, state FROM notification_outbox").fetchall() if exists(conn, "notification_outbox") else []

live_keys = {row_id: key for row_id, key, _ in read_outbox(live_notifications)}
reconciled_rows = read_outbox(reconciled_notifications)
reconciled_ids = {key: row_id for row_id, key, _ in reconciled_rows}
reconciled_states = {row_id: state for row_id, _, state in reconciled_rows}

def merge_reporters(db, source, copied):
    table = "bug_reporter_notifications"
    db.execute(f"""CREATE TABLE IF NOT EXISTS {table} (
      scope_key TEXT NOT NULL,
      bug_id INTEGER NOT NULL CHECK (bug_id > 0),
      recipient_account TEXT NOT NULL,
      event_type TEXT NOT NULL CHECK (event_type IN ('accepted','released')),
      state TEXT NOT NULL CHECK (state IN ('pending','sending','accepted','failed','unknown','cancelled','simulated')),
      outbox_id INTEGER,
      release_id INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (scope_key, bug_id, recipient_account, event_type)
    ) STRICT""")
    db.execute(f"CREATE INDEX IF NOT EXISTS bug_reporter_outbox ON {table}(outbox_id) WHERE outbox_id IS NOT NULL")
    columns = "scope_key, bug_id, recipient_account, event_type, state, outbox_id, release_id, updated_at"
    ranks = {"pending": 0, "failed": 1, "cancelled": 1, "simulated": 1, "unknown": 2, "accepted": 3}
    receipts = {}
    sources = [(source, True)]
    if not copied:
        sources.insert(0, (db, False))
    for conn, from_live in sources:
        if not exists(conn, table):
            continue
        for *key, state, outbox_id, release_id, updated_at in conn.execute(f"SELECT {columns} FROM {table}"):
            key = tuple(key)
            if from_live:
                outbox_id = reconciled_ids.get(live_keys.get(outbox_id))
            if outbox_id not in reconciled_states:
                outbox_id = None
            outbox_state = reconciled_states.get(outbox_id, "pending")
            state = "unknown" if state == "sending" else state
            outbox_state = "unknown" if outbox_state == "sending" else outbox_state
            if ranks[outbox_state] >= ranks[state]:
                state = outbox_state
            current = receipts.get(key)
            if current:
                prev_state, prev_outbox, prev_release, prev_updated = current
                if ranks[prev_state] > ranks[state]:
                    state, release_id = prev_state, prev_release
                # Preserve the strongest outbox receipt, with the saved ID as a stable tie breaker.
                prior_outbox_state = reconciled_states.get(prev_outbox, "pending")
                prior_outbox_state = "unknown" if prior_outbox_state == "sending" else prior_outbox_state
                if prev_outbox is not None and (outbox_id is None or ranks[prior_outbox_state] >= ranks[outbox_state]):
                    outbox_id = prev_outbox
                    release_id = prev_release if prev_release is not None else release_id
                updated_at = max(updated_at, prev_updated)
            receipts[key] = (state, outbox_id, release_id, updated_at)
    db.executemany(f"""INSERT INTO {table} ({columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope_key, bug_id, recipient_account, event_type) DO UPDATE SET
          state=excluded.state, outbox_id=excluded.outbox_id, release_id=excluded.release_id,
          updated_at=excluded.updated_at""", [(*key, *value) for key, value in receipts.items()])

with closing(sqlite3.connect(live.as_uri() + "?mode=ro", uri=True, timeout=10)) as source:
    with closing(sqlite3.connect(restored, timeout=10)) as db:
        copied = not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").fetchone()
        if copied:
            source.backup(db)
            db.execute("PRAGMA journal_mode = DELETE")
        if reconciled_notifications.is_file():
            db.execute("ATTACH DATABASE ? AS notifications", (str(reconciled_notifications),))
        db.execute("BEGIN IMMEDIATE")
        boundaries = "bug_launch_boundaries"
        tracks = "bug_lifecycle_tracks"
        baselines = "bug_lifecycle_baselines"

        def ensure_track_columns():
            columns = {row[1] for row in db.execute("PRAGMA table_info(bug_lifecycle_tracks)")}
            if columns and "pre_launch_excluded" not in columns:
                db.execute("ALTER TABLE bug_lifecycle_tracks ADD COLUMN pre_launch_excluded "
                           "INTEGER NOT NULL DEFAULT 0 CHECK (pre_launch_excluded IN (0,1))")
            if columns and "opened_at" not in columns:
                db.execute("ALTER TABLE bug_lifecycle_tracks ADD COLUMN opened_at INTEGER")

        ensure_track_columns()
        if not copied:
            for table in (boundaries, tracks, baselines):
                ddl = source.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone()
                if ddl is None:
                    continue
                if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone():
                    db.execute(ddl[0])
                    if table == tracks:
                        ensure_track_columns()
                saved_cols = {row[1] for row in db.execute(f"PRAGMA table_info({table})")}
                live_cols = [row[1] for row in source.execute(f"PRAGMA table_info({table})")]
                columns = [column for column in live_cols if column in saved_cols]
                quoted = ",".join('"' + name.replace('"', '""') + '"' for name in columns)
                order = ",".join("?" for _ in columns)
                if table == boundaries:
                    conflict = (
                        "scope_key) DO UPDATE SET enabled_at=MIN(enabled_at, excluded.enabled_at), "
                        "baseline_completed_at=COALESCE(MAX(baseline_completed_at, excluded.baseline_completed_at), baseline_completed_at, excluded.baseline_completed_at), "
                        "max_historical_bug_id=COALESCE(MAX(max_historical_bug_id, excluded.max_historical_bug_id), max_historical_bug_id, excluded.max_historical_bug_id)"
                    )
                elif table == tracks:
                    monotonic = ["accepted_notified", "released_notified", "updated_at", "pre_launch_excluded"]
                    assignments = [f"{col}=MAX({col}, excluded.{col})" for col in monotonic if col in columns]
                    if "opened_at" in columns:
                        assignments.append("opened_at=COALESCE(excluded.opened_at, opened_at)")
                    if "feedback_by" in columns:
                        assignments.append("feedback_by=CASE WHEN MAX(pre_launch_excluded, excluded.pre_launch_excluded)=1 THEN NULL ELSE feedback_by END")
                    conflict = "scope_key,bug_id) DO UPDATE SET " + ",".join(assignments)
                else:
                    conflict = "scope_key) DO UPDATE SET established_at=MIN(established_at, excluded.established_at)"
                db.executemany(f"INSERT INTO {table} ({quoted}) VALUES ({order}) ON CONFLICT({conflict}",
                               source.execute(f"SELECT {quoted} FROM {table}"))
        if exists(db, boundaries) and exists(db, tracks):
            db.execute("""UPDATE bug_lifecycle_tracks AS t
                SET pre_launch_excluded=1, accepted_notified=1, released_notified=1, feedback_by=NULL
                WHERE EXISTS (SELECT 1 FROM bug_launch_boundaries AS b
                    WHERE b.scope_key=t.scope_key AND b.max_historical_bug_id IS NOT NULL
                      AND (t.bug_id <= b.max_historical_bug_id OR
                        (t.opened_at IS NOT NULL AND t.opened_at <= b.baseline_completed_at)))""")
        now_ms = int(time.time() * 1000)
        outbox_cols = ({row[1] for row in db.execute("PRAGMA notifications.table_info(notification_outbox)")}
                       if reconciled_notifications.is_file() else set())
        if {"state", "instance_id", "object_type", "object_id", "reason_code", "updated_at"} <= outbox_cols:
            if exists(db, tracks):
                db.execute("""UPDATE notifications.notification_outbox AS o
                    SET state='cancelled', reason_code='bug_pre_launch', updated_at=MAX(updated_at, ?)
                    WHERE o.state='pending' AND o.object_type='bug' AND EXISTS (
                        SELECT 1 FROM bug_lifecycle_tracks AS t
                        WHERE t.bug_id=o.object_id AND t.pre_launch_excluded=1
                          AND substr(t.scope_key, 1, instr(t.scope_key, ':product:') - 1)=o.instance_id)""",
                    (now_ms,))
            # Preserve the normal rollback review boundary for every other queued send.
            db.execute("""UPDATE notifications.notification_outbox
                SET state='unknown', reason_code='rollback_pending_review', updated_at=MAX(updated_at, ?)
                WHERE state='pending' AND object_type='bug' AND reason_code='rollback_bug_pending_check'""",
                (now_ms,))
            reconciled_states.update(db.execute("SELECT id, state FROM notifications.notification_outbox"))
        merge_reporters(db, source, copied)
        if exists(db, tracks):
            db.execute("""UPDATE bug_reporter_notifications AS r
                SET state='cancelled', updated_at=MAX(updated_at, ?)
                WHERE r.state IN ('pending', 'sending') AND EXISTS (
                    SELECT 1 FROM bug_lifecycle_tracks AS t
                    WHERE t.scope_key=r.scope_key AND t.bug_id=r.bug_id AND t.pre_launch_excluded=1)""",
                (now_ms,))
        if db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
            raise RuntimeError("restored bug-lifecycle.db failed validation")
        db.commit()
PY
  fi

  SAFETY_DIR="${APP_ROOT}/backups/pre-rollback-data-$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$SAFETY_DIR"
  chown -R better-zentao:better-zentao "$STAGE_DATA/data"
  chmod 0700 "$STAGE_DATA/data"
  mkdir -p "$(dirname "$DATA_DIR")"
  if [[ -d "$DATA_DIR" ]]; then
    mv "$DATA_DIR" "${SAFETY_DIR}/data"
  fi
  if ! mv "$STAGE_DATA/data" "$DATA_DIR"; then
    if [[ -d "${SAFETY_DIR}/data" ]]; then
      mv "${SAFETY_DIR}/data" "$DATA_DIR"
    fi
    exit 1
  fi
  echo "[rollback] data restored atomically (previous data preserved at ${SAFETY_DIR}/data)"
fi

ln -sfn "$PREV_TARGET" "$APP_ROOT/current"
if [[ -f "$BACKUP_DIR/deployment.json" && ! -L "$BACKUP_DIR/deployment.json" ]]; then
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
