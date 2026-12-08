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
  fi

  if [[ -f "$STAGE_DATA/data/notifications.db" ]]; then
    python3 - "$STAGE_DATA/data/notifications.db" "${DATA_DIR}/notifications.db" <<'PY'
from contextlib import closing
import json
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

live_outbox_rows = []
live_change_rows = []
live_scope_rows = []
live_notif_rows = []
live_table_ddl = {}
live_admin_rows = {}
admin_tables = (
    "notification_recipient_grants", "notification_admin_audit",
    "recipient_grant_audits", "notification_baselines",
)
live_index_ddls = {}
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
            live_has_scopes = table_exists(live_db, "task_deadline_change_scopes")
            live_scope_rows = fetch_rows(live_db, "task_deadline_change_scopes")[1] if live_has_scopes else []
            live_has_notifs = table_exists(live_db, "task_deadline_change_notifications")
            live_notif_rows = fetch_rows(live_db, "task_deadline_change_notifications")[1] if live_has_notifs else []
    except sqlite3.Error as exc:
        sys.exit(f"ERROR: failed to inspect live notifications.db before swap ({exc})")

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
        change_alter_ddls = (
            (
                "comment_state",
                "ALTER TABLE task_deadline_changes ADD COLUMN comment_state TEXT NOT NULL DEFAULT 'skipped' "
                "CHECK (comment_state IN ('pending','confirmed','failed','unknown','skipped'))",
            ),
            ("comment_action_id", "ALTER TABLE task_deadline_changes ADD COLUMN comment_action_id INTEGER"),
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
                saved["mapping_status"] == "revoked" or current is None or
                current["mapping_status"] != "approved" or
                saved["wecom_user_id"] != current["wecom_user_id"] or
                saved["principal_type"] != current.get("principal_type", "zentao")
            )
            patch = {flag: int(not revoked and saved[flag] and current.get(flag, 0)) for flag in flags}
            if revoked:
                patch.update(mapping_status="revoked", revoked_at=max(
                    saved.get("revoked_at") or 0, (current or {}).get("revoked_at") or 0,
                ) or now_ms)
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
        insert_compatible(db, grant_table, [row for row in live_grants.values()
                          if row["mapping_status"] == "revoked"], ignore=False)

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
                if state == "sending" or mode != "dry-run":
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

                if ns == "accepted" or lns == "accepted":
                    nns = "accepted"
                elif ns == "unknown" or lns == "unknown":
                    nns = "unknown"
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

            if (nw, ncs, nca, nza, nns, noid, nu) != (w, cs, ca, za, ns, oid, u) or any(c[k] != v for k, v in m1.items()):
                assignments = ["write_state = ?", "notify_state = ?", "updated_at = ?"]
                params = [nw, nns, nu]
                if has_comment_state:
                    assignments.append("comment_state = ?")
                    params.append(ncs)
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
                if r_state == "accepted" or l_state == "accepted":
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
                elif r_state == "pending" and l_state in ("failed", "simulated", "skipped", "unauthorized", "mapping_missing"):
                    new_state = l_state
                    new_reason = l_reason
                elif r_state in ("failed", "unrouted", "unauthorized", "mapping_missing", "skipped") and l_state == "pending":
                    new_state = "unknown"
                    new_reason = l_reason or r_reason or "rollback_pending_review"
                    new_updated = max(new_updated, now_ms)

            dedupe = f"send:deadline-change:{n['request_id']}:{n['task_id']}:{n['recipient_key']}"
            linked_state = (restored_outbox_id_to_state.get(new_oid) if new_oid is not None else None) or restored_outbox_key_to_state.get(dedupe)
            if linked_state == "accepted" and new_state != "remediated":
                new_state = "accepted"
                new_reason = None
            elif linked_state == "unknown" and new_state not in ("accepted", "remediated"):
                new_state = "unknown"
                new_updated = max(new_updated, now_ms)
            elif new_state == "pending" and linked_state in ("cancelled", "failed", "simulated"):
                new_state = "failed" if linked_state == "cancelled" else linked_state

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
            dedupe = f"send:deadline-change:{values['request_id']}:{values['task_id']}:{values['recipient_key']}"
            linked_state = (restored_outbox_id_to_state.get(values["outbox_id"]) if values["outbox_id"] is not None else None) or restored_outbox_key_to_state.get(dedupe)
            if linked_state == "accepted" and values.get("state") != "remediated":
                values["state"] = "accepted"
                values["reason_code"] = None
            elif linked_state == "unknown" and values.get("state") not in ("accepted", "remediated"):
                values["state"] = "unknown"
                values["updated_at"] = max(int(values.get("updated_at") or 0), now_ms)
            elif values.get("state") == "pending":
                values["state"] = "unknown"
                values["updated_at"] = max(int(values.get("updated_at") or 0), now_ms)
            new_live_notifs.append(values)
        insert_compatible(db, "task_deadline_change_notifications", new_live_notifs, ("request_id", "recipient_key", "state"))

    if db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
        raise RuntimeError("restored notifications.db failed validation")
    db.commit()
PY
  fi

  if [[ -f "${DATA_DIR}/bug-lifecycle.db" ]]; then
    python3 - "$STAGE_DATA/data/bug-lifecycle.db" "${DATA_DIR}/bug-lifecycle.db" <<'PY'
from contextlib import closing
from pathlib import Path
import sqlite3
import sys

restored, live = map(Path, sys.argv[1:])
with closing(sqlite3.connect(live.as_uri() + "?mode=ro", uri=True, timeout=10)) as source:
    with closing(sqlite3.connect(restored, timeout=10)) as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").fetchone():
            source.backup(db)
            db.execute("PRAGMA journal_mode = DELETE")
        else:
            db.execute("BEGIN IMMEDIATE")
            boundaries = "bug_launch_boundaries"
            tracks = "bug_lifecycle_tracks"
            baselines = "bug_lifecycle_baselines"
            for table in (boundaries, tracks, baselines):
                ddl = source.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone()
                if ddl is None:
                    continue
                if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone():
                    db.execute(ddl[0])
                saved_cols = {row[1] for row in db.execute(f"PRAGMA table_info({table})")}
                live_cols = [row[1] for row in source.execute(f"PRAGMA table_info({table})")]
                if table == tracks and "pre_launch_excluded" not in saved_cols:
                    db.execute(f"ALTER TABLE {tracks} ADD COLUMN pre_launch_excluded INTEGER NOT NULL DEFAULT 0 CHECK (pre_launch_excluded IN (0,1))")
                    saved_cols.add("pre_launch_excluded")
                columns = [column for column in live_cols if column in saved_cols]
                quoted = ",".join('"' + name.replace('"', '""') + '"' for name in columns)
                order = ",".join("?" for _ in columns)
                if table == boundaries:
                    conflict = (
                        "scope_key) DO UPDATE SET enabled_at=MIN(enabled_at, excluded.enabled_at), "
                        "baseline_completed_at=COALESCE(MIN(baseline_completed_at, excluded.baseline_completed_at), baseline_completed_at, excluded.baseline_completed_at), "
                        "max_historical_bug_id=COALESCE(MAX(max_historical_bug_id, excluded.max_historical_bug_id), max_historical_bug_id, excluded.max_historical_bug_id)"
                    )
                elif table == tracks:
                    monotonic = ["accepted_notified", "released_notified", "updated_at", "pre_launch_excluded"]
                    assignments = [f"{col}=MAX({col}, excluded.{col})" for col in monotonic if col in columns]
                    if "feedback_by" in columns:
                        assignments.append("feedback_by=CASE WHEN MAX(pre_launch_excluded, excluded.pre_launch_excluded)=1 THEN NULL ELSE feedback_by END")
                    conflict = "scope_key,bug_id) DO UPDATE SET " + ",".join(assignments)
                else:
                    conflict = "scope_key) DO UPDATE SET established_at=MIN(established_at, excluded.established_at)"
                db.executemany(f"INSERT INTO {table} ({quoted}) VALUES ({order}) ON CONFLICT({conflict}",
                               source.execute(f"SELECT {quoted} FROM {table}"))
            db.commit()
        if db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
            raise RuntimeError("restored bug-lifecycle.db failed validation")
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
