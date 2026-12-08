from contextlib import closing
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "remote" / "rollback.sh"


class TestRollbackState(unittest.TestCase):
    def run_merge(self, name, restored, live):
        script = SCRIPT.read_text(encoding="utf-8")
        start = script.index("<<'PY'", script.index(name)) + len("<<'PY'")
        source = script[start:script.index("\nPY\n", start)]
        result = subprocess.run(
            [sys.executable, "-", str(restored), str(live)], input=source,
            capture_output=True, encoding="utf-8", check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_merges_deadline_ownership_revoked_grants_and_task_watermarks(self):
        with tempfile.TemporaryDirectory() as root:
            restored, live = (Path(root, name) for name in ("restored", "live"))
            for path in (restored, live):
                with closing(sqlite3.connect(path)) as db, db:
                    db.executescript("""
                    CREATE TABLE task_deadline_changes (
                      id INTEGER PRIMARY KEY, request_id TEXT NOT NULL UNIQUE,
                      instance_id TEXT NOT NULL, task_id INTEGER NOT NULL,
                      zentao_action_id INTEGER, write_state TEXT NOT NULL,
                      notify_state TEXT NOT NULL, updated_at INTEGER NOT NULL
                    );
                    CREATE UNIQUE INDEX deadline_change_zentao_action
                      ON task_deadline_changes(instance_id, zentao_action_id)
                      WHERE zentao_action_id IS NOT NULL;
                    CREATE TABLE notification_baselines (
                      scope_key TEXT PRIMARY KEY, snapshot_json TEXT, updated_at INTEGER
                    );
                    CREATE TABLE notification_recipient_grants (
                      instance_id TEXT, zentao_account TEXT, wecom_user_id TEXT,
                      mapping_status TEXT, task_notify_authorized INTEGER,
                      bug_notify_authorized INTEGER, bug_minimal_disclosure_approved INTEGER,
                      manager_notify_authorized INTEGER, allowed_products_json TEXT,
                      revoked_at INTEGER, updated_at INTEGER,
                      PRIMARY KEY (instance_id, zentao_account)
                    );
                    CREATE TABLE notification_admin_audit (
                      id INTEGER PRIMARY KEY, instance_id TEXT, actor_account TEXT,
                      action TEXT, target_key TEXT, summary TEXT, created_at INTEGER
                    );
                    INSERT INTO notification_recipient_grants VALUES
                      ('one','alice','wx-alice','approved',1,1,1,1,'[29,30]',NULL,1),
                      ('one','removed','wx-removed','approved',1,1,1,1,'[29]',NULL,1);
                    INSERT INTO task_deadline_changes VALUES
                      (1, 'native', 'one', 31, 99, 'confirmed', 'skipped', 10),
                      (2, 'workbench', 'one', 31, NULL, 'confirmed', 'accepted', 10);
                    """)
            with closing(sqlite3.connect(restored)) as db, db:
                db.execute("INSERT INTO notification_baselines VALUES (?, ?, ?)", (
                    "native-deadline-actions:one:send", '{"establishedAt":10,"baselineActionId":50}', 10))
            with closing(sqlite3.connect(live)) as db, db:
                db.executescript("""
                ALTER TABLE task_deadline_changes ADD COLUMN source TEXT DEFAULT 'bzt_workbench';
                ALTER TABLE task_deadline_changes ADD COLUMN action_link_state TEXT DEFAULT 'unlinked';
                ALTER TABLE task_deadline_changes ADD COLUMN previous_max_action_id INTEGER;
                ALTER TABLE notification_recipient_grants ADD COLUMN principal_type TEXT DEFAULT 'zentao';
                ALTER TABLE notification_recipient_grants ADD COLUMN display_name TEXT;
                ALTER TABLE notification_recipient_grants ADD COLUMN feedback_aliases_json TEXT DEFAULT '[]';
                UPDATE task_deadline_changes SET source='zentao_native', zentao_action_id=NULL WHERE request_id='native';
                UPDATE task_deadline_changes SET zentao_action_id=99, action_link_state='linked',
                  previous_max_action_id=90 WHERE request_id='workbench';
                UPDATE notification_recipient_grants SET allowed_products_json='[29]', bug_notify_authorized=0 WHERE zentao_account='alice';
                DELETE FROM notification_recipient_grants WHERE zentao_account='removed';
                INSERT INTO notification_recipient_grants VALUES
                  ('one','wecom:ext','ext','revoked',0,0,0,0,'[29]',20,20,'wecom_only','External','["alias"]');
                INSERT INTO notification_admin_audit VALUES (1, 'one', 'admin', 'revoke', 'wecom:ext', '{}', 20);
                """)
                db.execute("INSERT INTO notification_baselines VALUES (?, ?, ?)", (
                    "native-deadline-actions:one:send", '{"version":2,"establishedAt":12,"taskWatermarks":{"31":99}}', 20))
            self.run_merge('"${DATA_DIR}/notifications.db" <<', restored, live)
            with closing(sqlite3.connect(restored)) as db, db:
                self.assertEqual(db.execute("""
                    SELECT request_id, source, zentao_action_id, action_link_state, previous_max_action_id, delivery_mode
                    FROM task_deadline_changes ORDER BY request_id
                    """).fetchall(), [
                        ("native", "zentao_native", None, "unlinked", None, "send"),
                        ("workbench", "bzt_workbench", 99, "linked", 90, "send"),
                    ])
                self.assertEqual(db.execute("""
                    SELECT zentao_account, principal_type, mapping_status, bug_notify_authorized, allowed_products_json
                    FROM notification_recipient_grants ORDER BY zentao_account
                    """).fetchall(), [
                        ("alice", "zentao", "approved", 0, "[29]"),
                        ("removed", "zentao", "revoked", 0, "[29]"),
                        ("wecom:ext", "wecom_only", "revoked", 0, "[29]"),
                    ])
                self.assertEqual(db.execute("SELECT target_key FROM notification_admin_audit").fetchall(), [("wecom:ext",)])
                self.assertEqual(json.loads(db.execute("SELECT snapshot_json FROM notification_baselines").fetchone()[0]), {
                    "version": 2, "establishedAt": 10, "taskWatermarks": {"31": 99},
                })

    def test_bug_launch_and_exclusion_survive_rollback_even_when_snapshot_lacks_database(self):
        with tempfile.TemporaryDirectory() as root:
            restored, live, missing = (Path(root, name) for name in ("restored", "live", "missing"))
            for path, excluded in ((restored, 0), (live, 1)):
                with closing(sqlite3.connect(path)) as db, db:
                    db.executescript("""
                    CREATE TABLE bug_launch_boundaries (
                      scope_key TEXT PRIMARY KEY, enabled_at INTEGER NOT NULL,
                      baseline_completed_at INTEGER, max_historical_bug_id INTEGER
                    );
                    CREATE TABLE bug_lifecycle_tracks (
                      scope_key TEXT, bug_id INTEGER, accepted_notified INTEGER, released_notified INTEGER,
                      updated_at INTEGER, pre_launch_excluded INTEGER DEFAULT 0, PRIMARY KEY (scope_key, bug_id)
                    );
                    """)
                    db.execute("INSERT INTO bug_launch_boundaries VALUES ('one', 10, ?, ?)",
                               (20 if excluded else None, 31 if excluded else None))
                    db.execute("INSERT INTO bug_lifecycle_tracks VALUES ('one', 31, ?, ?, ?, ?)",
                               (excluded, excluded, 20 if excluded else 10, excluded))
            for target in (restored, missing):
                self.run_merge('"${DATA_DIR}/bug-lifecycle.db" <<', target, live)
                with closing(sqlite3.connect(target)) as db, db:
                    self.assertEqual(db.execute("SELECT * FROM bug_launch_boundaries").fetchone(), ("one", 10, 20, 31))
                    self.assertEqual(db.execute("SELECT * FROM bug_lifecycle_tracks").fetchone(), ("one", 31, 1, 1, 20, 1))
