from contextlib import closing
import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "remote" / "rollback.sh"
BUG_MERGE_MARKER = '"${DATA_DIR}/bug-lifecycle.db" \\'


class TestRollbackState(unittest.TestCase):
    def run_merge(self, name, restored, live, *extra):
        script = SCRIPT.read_text(encoding="utf-8")
        start = script.index("<<'PY'", script.index(name)) + len("<<'PY'")
        source = script[start:script.index("\nPY\n", start)]
        result = subprocess.run(
            [sys.executable, "-", str(restored), str(live), *map(str, extra)], input=source,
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
                  ('one','wecom:ext','ext','revoked',0,0,0,0,'[29]',20,20,'wecom_only','External','["alias"]'),
                  ('two','first','wx-first','approved',1,1,1,1,'[29]',NULL,20,'zentao',NULL,'[]');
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
                        ("first", "zentao", "revoked", 0, "[]"),
                        ("removed", "zentao", "revoked", 0, "[29]"),
                        ("wecom:ext", "wecom_only", "revoked", 0, "[29]"),
                    ])
                self.assertEqual(db.execute("SELECT target_key FROM notification_admin_audit").fetchall(), [("wecom:ext",)])
                self.assertEqual(json.loads(db.execute("SELECT snapshot_json FROM notification_baselines").fetchone()[0]), {
                    "version": 2, "establishedAt": 10, "taskWatermarks": {"31": 99},
                })

    def test_unfinished_deadline_routing_survives_rollback(self):
        with tempfile.TemporaryDirectory() as root:
            restored, live = (Path(root, name) for name in ("restored", "live"))
            for path in (restored, live):
                with closing(sqlite3.connect(path)) as db, db:
                    db.executescript("""
                        CREATE TABLE task_deadline_changes (
                          id INTEGER PRIMARY KEY, request_id TEXT UNIQUE, instance_id TEXT,
                          task_id INTEGER, changed_at INTEGER, write_state TEXT, notify_state TEXT,
                          updated_at INTEGER);
                        INSERT INTO task_deadline_changes VALUES
                          (1, 'unfinished', 'one', 31, 10, 'confirmed', 'pending', 10),
                          (2, 'uncertain', 'one', 32, 10, 'confirmed', 'pending', 10);
                        CREATE TABLE task_deadline_change_notifications (
                          request_id TEXT, recipient_key TEXT, instance_id TEXT, task_id INTEGER,
                          manager_account TEXT, matched_rule_ids_json TEXT, state TEXT, reason_code TEXT,
                          outbox_id INTEGER, created_at INTEGER, updated_at INTEGER,
                          PRIMARY KEY(request_id, recipient_key));
                        INSERT INTO task_deadline_change_notifications VALUES
                          ('unfinished', '__unrouted__', 'one', 31, NULL, '[]',
                           'unrouted', 'routing_unfinished', NULL, 10, 10),
                          ('unfinished', 'manager', 'one', 31, 'manager', '[]',
                           'accepted', NULL, NULL, 10, 10);
                    """)
            self.run_merge('"${DATA_DIR}/notifications.db" <<', restored, live)
            with closing(sqlite3.connect(restored)) as db:
                self.assertEqual(db.execute("SELECT request_id, notify_state FROM task_deadline_changes ORDER BY id").fetchall(),
                                 [("unfinished", "pending"), ("uncertain", "unknown")])
                self.assertEqual(db.execute("SELECT recipient_key, state FROM task_deadline_change_notifications ORDER BY recipient_key").fetchall(),
                                 [("__unrouted__", "unrouted"), ("manager", "accepted")])

    def test_bug_created_time_survives_rollback_and_cancels_only_unsent_receipts(self):
        with tempfile.TemporaryDirectory() as root:
            restored, live, restored_outbox, live_outbox = (
                Path(root, name) for name in ("restored", "live", "reconciled-outbox", "live-outbox"))
            scope = "one:product:42"
            for path in (restored, live):
                with closing(sqlite3.connect(path)) as db, db:
                    db.executescript("""
                        CREATE TABLE bug_launch_boundaries (
                          scope_key TEXT PRIMARY KEY, enabled_at INTEGER, baseline_completed_at INTEGER,
                          max_historical_bug_id INTEGER);
                        CREATE TABLE bug_lifecycle_tracks (
                          scope_key TEXT, bug_id INTEGER, accepted_notified INTEGER, released_notified INTEGER,
                          updated_at INTEGER, pre_launch_excluded INTEGER DEFAULT 0, feedback_by TEXT,
                          PRIMARY KEY(scope_key, bug_id));
                    """)
                    db.execute("INSERT INTO bug_launch_boundaries VALUES (?, 100, 200, 30)", (scope,))
                    db.executemany("INSERT INTO bug_lifecycle_tracks VALUES (?, ?, 0, 0, 10, 0, NULL)",
                                   [(scope, 125), (scope, 126)])
                    if path == live:
                        db.execute("ALTER TABLE bug_lifecycle_tracks ADD COLUMN opened_at INTEGER")
                        db.execute("UPDATE bug_lifecycle_tracks SET opened_at=200 WHERE bug_id=125")
            # This snapshot contains pending rows, distinct from uncertain in-flight sends.
            with closing(sqlite3.connect(restored_outbox)) as db, db:
                db.executescript("""
                    CREATE TABLE notification_outbox (
                       id INTEGER PRIMARY KEY, dedupe_key TEXT UNIQUE, state TEXT, instance_id TEXT,
                       object_type TEXT, object_id INTEGER, reason_code TEXT, updated_at INTEGER);
                    INSERT INTO notification_outbox VALUES
                       (1, 'past', 'pending', 'one', 'bug', 125, 'rollback_bug_pending_check', 10),
                       (2, 'uncertain', 'unknown', 'one', 'bug', 125, NULL, 10),
                       (3, 'different-instance', 'pending', 'two', 'bug', 125, NULL, 10),
                       (4, 'unknown-created', 'pending', 'one', 'bug', 126, 'rollback_bug_pending_check', 10);
                """)
            with closing(sqlite3.connect(restored)) as db, db:
                db.executescript("""
                    CREATE TABLE bug_reporter_notifications (
                       scope_key TEXT, bug_id INTEGER, recipient_account TEXT, event_type TEXT,
                       state TEXT, outbox_id INTEGER, release_id INTEGER, updated_at INTEGER,
                       PRIMARY KEY(scope_key, bug_id, recipient_account, event_type));
                """)
                db.executemany("INSERT INTO bug_reporter_notifications VALUES (?, 125, ?, 'accepted', ?, ?, NULL, 10)",
                               [(scope, "alice", "pending", 1), (scope, "bob", "unknown", 2)])
            self.run_merge(BUG_MERGE_MARKER, restored, live, live_outbox, restored_outbox)
            with closing(sqlite3.connect(restored)) as db:
                self.assertEqual(db.execute("""SELECT bug_id, opened_at, pre_launch_excluded
                    FROM bug_lifecycle_tracks ORDER BY bug_id""").fetchall(),
                    [(125, 200, 1), (126, None, 0)])
                self.assertEqual(db.execute("""SELECT recipient_account, state FROM bug_reporter_notifications
                    ORDER BY recipient_account""").fetchall(), [("alice", "cancelled"), ("bob", "unknown")])
            with closing(sqlite3.connect(restored_outbox)) as db:
                self.assertEqual(db.execute("SELECT id, state, reason_code FROM notification_outbox ORDER BY id").fetchall(),
                    [(1, "cancelled", "bug_pre_launch"), (2, "unknown", None), (3, "pending", None), (4, "unknown", "rollback_pending_review")])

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
                      updated_at INTEGER, pre_launch_excluded INTEGER DEFAULT 0, feedback_by TEXT,
                      PRIMARY KEY (scope_key, bug_id)
                    );
                    """)
                    db.execute("INSERT INTO bug_launch_boundaries VALUES ('one', 10, ?, ?)",
                               (20 if excluded else 15, 140 if excluded else 100))
                    db.execute("INSERT INTO bug_lifecycle_tracks VALUES ('one', 31, ?, ?, ?, ?, NULL)",
                               (excluded, excluded, 20 if excluded else 10, excluded))
                    if not excluded:
                        db.execute("INSERT INTO bug_lifecycle_tracks VALUES ('one', 125, 0, 0, 10, 0, 'alice')")
                        db.execute("INSERT INTO bug_lifecycle_tracks VALUES ('one', 141, 0, 0, 10, 0, NULL)")
            for target in (restored, missing):
                self.run_merge(BUG_MERGE_MARKER, target, live,
                               Path(root, "missing-live-outbox"), Path(root, "missing-restored-outbox"))
                with closing(sqlite3.connect(target)) as db, db:
                    self.assertEqual(db.execute("SELECT * FROM bug_launch_boundaries").fetchone(), ("one", 10, 20, 140))
                    expected = [("one", 31, 1, 1, 20, 1, None)]
                    if target == restored:
                        expected.extend([("one", 125, 1, 1, 10, 1, None), ("one", 141, 0, 0, 10, 0, None)])
                    self.assertEqual(db.execute("SELECT scope_key, bug_id, accepted_notified, released_notified, updated_at, pre_launch_excluded, feedback_by FROM bug_lifecycle_tracks ORDER BY bug_id").fetchall(), expected)

    def test_manager_revocations_and_most_restrictive_pilot_survive_rollback(self):
        with tempfile.TemporaryDirectory() as root:
            restored, live = (Path(root, name) for name in ("restored", "live"))
            for path in (restored, live):
                with closing(sqlite3.connect(path)) as db, db:
                    db.executescript("""
                      CREATE TABLE notification_manager_scopes (
                        instance_id TEXT, rule_id TEXT, payload TEXT, PRIMARY KEY(instance_id, rule_id));
                      CREATE TABLE notification_pilot_scopes (instance_id TEXT PRIMARY KEY, payload TEXT);
                    """)
                    rules = {"changed": (True, "alice" if path == restored else "bob"),
                             "same": (True, "alice"),
                             "disabled": (path == restored, "alice")}
                    rules.update({"deleted": (True, "alice")} if path == restored
                                 else {"new-disabled": (False, "bob"), "new-enabled": (True, "bob")})
                    for key, (enabled, manager) in rules.items():
                        db.execute("INSERT INTO notification_manager_scopes VALUES ('one', ?, ?)", (
                            key, json.dumps({"id": key, "instanceId": "one", "enabled": enabled,
                                             "managerAccount": manager, "scope": {"type": "product", "productId": 29}})))
                    for instance, enabled in {"one": True, "saved": path == restored,
                                              "live": path == live, "disabled": False}.items():
                        db.execute("INSERT INTO notification_pilot_scopes VALUES (?, ?)", (
                            instance, json.dumps({"enabled": enabled,
                                                  "accounts": ["alice", "bob"] if path == restored else ["bob", "other"],
                                                  "products": [29, 30] if path == restored else [29, 31],
                                                  "includeParentTasks": path == restored,
                                                  "maxSendCount": None if path == restored else 2})))
            self.run_merge('"${DATA_DIR}/notifications.db" <<', restored, live)
            with closing(sqlite3.connect(restored)) as db:
                rules = {key: json.loads(value) for key, value in db.execute(
                    "SELECT rule_id, payload FROM notification_manager_scopes")}
                self.assertTrue(rules["same"]["enabled"])
                for key in ("changed", "deleted", "disabled", "new-disabled"):
                    self.assertFalse(rules[key]["enabled"])
                    self.assertTrue(rules[key]["revokedAt"])
                self.assertNotIn("new-enabled", rules)
                pilot = {key: json.loads(value) for key, value in db.execute(
                    "SELECT instance_id, payload FROM notification_pilot_scopes")}
                self.assertEqual(pilot["one"], {"enabled": True, "accounts": ["bob"], "products": [29],
                                               "includeParentTasks": False, "maxSendCount": 2})
                self.assertEqual(pilot["saved"]["accounts"], ["alice", "bob"])
                self.assertEqual(pilot["live"]["accounts"], ["bob", "other"])
                self.assertTrue(pilot["saved"]["enabled"] and pilot["live"]["enabled"])
                self.assertFalse(pilot["disabled"]["enabled"])

    def test_reporter_receipts_remap_outbox_ids_and_preserve_uncertain_sends(self):
        with tempfile.TemporaryDirectory() as root:
            restored, live, restored_outbox, live_outbox = (
                Path(root, name) for name in ("restored", "live", "reconciled-outbox", "live-outbox"))
            for path, rows in (
                (restored_outbox, [(1, "alice-accepted", "accepted"), (2, "unrelated", "accepted"),
                                   (3, "bob-accepted", "unknown"), (4, "new-accepted", "accepted")]),
                (live_outbox, [(1, "alice-accepted", "pending"), (2, "bob-accepted", "pending"),
                               (3, "new-accepted", "accepted")]),
            ):
                with closing(sqlite3.connect(path)) as db, db:
                    db.execute("CREATE TABLE notification_outbox (id INTEGER PRIMARY KEY, dedupe_key TEXT, state TEXT)")
                    db.executemany("INSERT INTO notification_outbox VALUES (?, ?, ?)", rows)
            for path, rows in (
                (restored, [("alice", "accepted", 1), ("bob", "sending", None)]),
                (live, [("alice", "pending", 1), ("bob", "pending", 2), ("carol", "pending", 3)]),
            ):
                with closing(sqlite3.connect(path)) as db, db:
                    db.execute("""CREATE TABLE bug_reporter_notifications (
                      scope_key TEXT, bug_id INTEGER, recipient_account TEXT, event_type TEXT,
                      state TEXT, outbox_id INTEGER, release_id INTEGER, updated_at INTEGER,
                      PRIMARY KEY (scope_key, bug_id, recipient_account, event_type))""")
                    db.executemany("INSERT INTO bug_reporter_notifications VALUES ('one', 31, ?, 'accepted', ?, ?, NULL, 10)", rows)
            self.run_merge(BUG_MERGE_MARKER, restored, live, live_outbox, restored_outbox)
            with closing(sqlite3.connect(restored)) as db:
                self.assertEqual(db.execute("""SELECT recipient_account, state, outbox_id
                    FROM bug_reporter_notifications ORDER BY recipient_account""").fetchall(),
                    [("alice", "accepted", 1), ("bob", "unknown", 3), ("carol", "accepted", 4)])
                self.assertIsNotNone(db.execute("SELECT 1 FROM sqlite_master WHERE name='bug_reporter_outbox'").fetchone())

    def test_legacy_simulations_are_rekeyed_and_unproven_deliveries_require_review(self):
        with tempfile.TemporaryDirectory() as root:
            restored, live = (Path(root, name) for name in ("restored", "live"))
            for path in (restored, live):
                with closing(sqlite3.connect(path)) as db, db:
                    db.executescript("""
                      CREATE TABLE task_deadline_changes (
                        id INTEGER PRIMARY KEY, request_id TEXT UNIQUE, instance_id TEXT,
                        task_id INTEGER, changed_at INTEGER, updated_at INTEGER, source TEXT,
                        zentao_action_id INTEGER, write_state TEXT, notify_state TEXT);
                      CREATE TABLE task_deadline_change_scopes (request_id TEXT PRIMARY KEY, product_id INTEGER);
                      CREATE TABLE notification_outbox (
                        id INTEGER PRIMARY KEY, dedupe_key TEXT UNIQUE, instance_id TEXT, scenario TEXT,
                        event_version TEXT, state TEXT, reason_code TEXT, payload_json TEXT,
                        attempt_count INTEGER, sent_at INTEGER, updated_at INTEGER);
                      CREATE TABLE notification_baselines (
                        scope_key TEXT PRIMARY KEY, snapshot_json TEXT, updated_at INTEGER);
                      INSERT INTO task_deadline_changes VALUES
                        (1, 'zentao-action:one:99', 'one', 31, 10, 10, 'zentao_native', 99, 'confirmed', 'simulated'),
                        (2, 'zentao-action:one:100', 'one', 31, 10, 10, 'zentao_native', 100, 'confirmed', 'unrouted'),
                        (3, 'zentao-action:one:101', 'one', 31, 10, 10, 'zentao_native', 101, 'confirmed', 'skipped');
                      INSERT INTO task_deadline_change_scopes VALUES ('zentao-action:one:99', 29);
                      INSERT INTO notification_outbox VALUES
                        (1, 'dry-run:simulated-99', 'one', 'task_deadline_changed', 'zentao-action:one:99',
                          'simulated', NULL, '{"mode":"dry-run"}', 0, NULL, 10),
                        (2, 'dry-run:simulated-101', 'one', 'task_deadline_changed', 'zentao-action:one:101',
                          'simulated', NULL, '{"mode":"dry-run"}', 0, NULL, 10);
                    """)
            self.run_merge('"${DATA_DIR}/notifications.db" <<', restored, live)
            with closing(sqlite3.connect(restored)) as db:
                self.assertEqual(db.execute("""SELECT request_id, delivery_mode, action_link_state, notify_state
                   FROM task_deadline_changes ORDER BY id""").fetchall(), [
                    ("zentao-action:dry-run:one:99", "dry-run", "unlinked", "simulated"),
                    ("zentao-action:one:100", "send", "needs_review", "skipped"),
                    ("zentao-action:dry-run:one:101", "dry-run", "unlinked", "skipped"),
                ])
                self.assertEqual(db.execute("SELECT request_id FROM task_deadline_change_scopes").fetchone(),
                                 ("zentao-action:dry-run:one:99",))
                self.assertEqual(db.execute("SELECT event_version FROM notification_outbox ORDER BY id").fetchall(),
                                 [("zentao-action:dry-run:one:99",), ("zentao-action:dry-run:one:101",)])
                self.assertEqual(db.execute("SELECT request_id, recipient_key FROM task_deadline_change_notifications").fetchall(),
                                 [("zentao-action:one:100", "__review__")])
