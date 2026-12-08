#!/usr/bin/env python3
"""Offline unit tests for ops/skills/better-zentao-release/scripts/bzt_release.py.

Zero network calls, zero remote SSH, zero real intranet topology.
"""
import hashlib
import importlib.util
import io
import json
import os
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT_PATH = Path(__file__).resolve().parent.parent / "scripts" / "bzt_release.py"
SPEC = importlib.util.spec_from_file_location("bzt_release", SCRIPT_PATH)
bzt_release = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(bzt_release)


class TestBztReleaseOffline(unittest.TestCase):
    def _write_target(self, tmpdir: Path, overrides: dict | None = None) -> Path:
        data = {
            "host": "192.0.2.10",
            "sshUser": "root",
            "hostKeyMd5": "00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00",
            "appRoot": "/opt/better-zentao",
            "serviceName": "better-zentao.service",
            "nginxSiteName": "better-zentao",
            "backendPort": 17330,
            "httpsPort": 17443,
            "httpsUrl": "https://192.0.2.10:17443",
            "wrapperPath": "C:\\example\\invoke-with-local-credentials.ps1",
        }
        if overrides:
            data.update(overrides)
        p = tmpdir / "target.json"
        p.write_text(json.dumps(data), encoding="utf-8")
        return p

    def test_load_target_valid(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._write_target(Path(td))
            cfg = bzt_release.load_target(str(p))
            self.assertEqual(cfg["host"], "192.0.2.10")
            self.assertEqual(cfg["backendPort"], 17330)
            self.assertEqual(cfg["httpsUrl"], "https://192.0.2.10:17443")
            self.assertNotIn("allowPasswordArg", cfg)

    def test_remote_discards_legacy_opt_in_and_audits_to_stderr(self):
        def fake_run(cmd, **kwargs):
            params_path = Path(cmd[cmd.index("-ArgumentList") + 1])
            params = json.loads(params_path.read_text(encoding="utf-8"))
            self.assertNotIn("allowPasswordArg", params)
            self.assertEqual(cmd[cmd.index("-InjectKey") + 1], target["requiredKey"])
            return mock.Mock(returncode=0, stdout="probe output\n", stderr="BZT_REMOTE_AUTH=pwfile\n")

        with tempfile.TemporaryDirectory() as td:
            for overrides in (None, {"allowPasswordArg": True}):
                with self.subTest(overrides=overrides):
                    target = bzt_release.load_target(str(self._write_target(Path(td), overrides)))
                    stderr = io.StringIO()
                    with mock.patch.object(bzt_release.subprocess, "run", side_effect=fake_run), mock.patch.object(sys, "stderr", stderr):
                        result = bzt_release.remote(target, "run", "probe.sh", capture=True)
                    self.assertEqual(result, (0, "probe output\n"))
                    self.assertEqual(stderr.getvalue(), "BZT_REMOTE_AUTH=pwfile\n")

    @unittest.skipUnless(sys.platform == "win32", "requires Windows PowerShell")
    def test_shim_blocks_legacy_putty_and_prefers_pwfile(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            fake_plink = root / "plink.cmd"
            probe_script = root / "probe.sh"
            probe_script.write_text("true\n", encoding="ascii")
            params_path = root / "params.json"
            target = bzt_release.load_target(str(self._write_target(root)))
            env = dict(os.environ, BZT_TEST_PASSWORD="synthetic", TEMP=td, TMP=td)

            for reply, use_key, expected in (
                ('unknown option "-pwfile"', False, "SSH_NO_SAFE_AUTH"),
                ('option "-pwfile" requires an argument', False, "BZT_REMOTE_AUTH=pwfile"),
                ('unknown option "-pwfile"', True, "BZT_REMOTE_AUTH=key"),
            ):
                with self.subTest(expected=expected):
                    fake_plink.write_text(
                        '@echo off\n'
                        'if "%~1"=="-pwfile" (\n'
                        f'  >&2 echo plink: {reply}\n'
                        '  exit /b 1\n'
                        ')\n'
                        'if "%~3"=="-pw" exit /b 3\n'
                        'if "%~3"=="-pwfile" if not exist "%~4" exit /b 2\n'
                        'echo remote-called\n',
                        encoding="ascii",
                    )
                    key = root / "dedicated.ppk"
                    key.write_text("synthetic key", encoding="ascii")
                    params_path.write_text(json.dumps({
                        "action": "run",
                        "file": str(probe_script),
                        "host": target["host"],
                        "hostKeyMd5": target["hostKeyMd5"],
                        "plinkPath": str(fake_plink),
                        "requiredKey": "BZT_TEST_PASSWORD",
                        "sshKeyPath": str(key) if use_key else "",
                        "allowPasswordArg": True,
                    }), encoding="utf-8")
                    result = subprocess.run([
                        bzt_release.POWERSHELL, "-NoProfile", "-ExecutionPolicy", "Bypass",
                        "-File", str(bzt_release.SHIM), str(params_path),
                    ], env=env, capture_output=True, text=True, timeout=15)
                    self.assertIn(expected, result.stderr)
                    if expected != "SSH_NO_SAFE_AUTH":
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertIn("remote-called", result.stdout)
                    else:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertNotIn("remote-called", result.stdout)
                    self.assertEqual(list(root.glob("bzt-pw-*")), [])

    def test_normalize_shell_script_strips_bom_and_converts_line_endings(self):
        with tempfile.TemporaryDirectory() as td:
            source = Path(td) / "original.sh"
            dest = Path(td) / "normalized.sh"
            original = b"\xef\xbb\xbf#!/usr/bin/env bash\r\nprintf 'hello'\r\n# comment\r"
            source.write_bytes(original)
            bzt_release.normalize_shell_script(source, dest)
            self.assertEqual(dest.read_bytes(), b"#!/usr/bin/env bash\nprintf 'hello'\n# comment\n")
            self.assertEqual(source.read_bytes(), original)

    @unittest.skipUnless(sys.platform == "win32", "requires the Windows transport shim")
    def test_transport_accepts_only_an_explicit_sftp_staging_file(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            source = root / "test.tar.gz"
            source.write_bytes(b"synthetic")
            key = root / "test.ppk"
            key.touch()
            pscp = root / "fake-pscp.cmd"
            pscp.write_text("@echo off\necho transport-called %*\n", encoding="ascii")
            params = root / "params.json"
            fields = {
                "action": "upload", "host": "192.0.2.10", "user": "root",
                "hostKeyMd5": "00:00:00:00:00:00:00:00:00:00:00:00:00:00:00:00",
                "sshKeyPath": str(key), "pscpPath": str(pscp), "file": str(source),
            }
            staging = "/opt/bzt/incoming/.bzt-upload.Abc123/payload"
            for path in (staging, "/opt/bzt/incoming/release.tar.gz", "/opt/../bzt/.bzt-upload.Abc123/payload"):
                params.write_text(json.dumps(dict(fields, remotePath=path)), encoding="utf-8")
                result = subprocess.run(
                    ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
                     str(bzt_release.SHIM), str(params)],
                    capture_output=True, text=True, encoding="utf-8", errors="replace",
                )
                if path == staging:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn("-sftp", result.stdout)
                    self.assertIn(f"root@192.0.2.10:{staging}", result.stdout)
                else:
                    self.assertNotEqual(result.returncode, 0)
                    self.assertNotIn("transport-called", result.stdout)

    def test_upload_normalizes_script_with_original_basename_and_preserves_archive(self):
        with tempfile.TemporaryDirectory() as td:
            script = Path(td) / "deploy.sh"
            archive = Path(td) / "release.tar.gz"
            script.write_bytes(b"#!/usr/bin/env bash\r\n")
            archive.write_bytes(b"\x1f\x8b\r\n\x00")
            uploads = []

            def fake_remote(target, action, file_path, remote_path, capture):
                path = Path(file_path)
                uploads.append((path, path.read_bytes(), remote_path))
                self.assertEqual(action, "upload")
                return 0, ""

            target = {"appRoot": "/opt/bzt"}
            first = "/opt/bzt/incoming/.bzt-upload.alpha"
            second = "/opt/bzt/incoming/.bzt-upload.bravo"
            results = [(0, first), (0, "PUBLISHED"), (0, second), (0, "PUBLISHED")]
            with mock.patch.object(bzt_release, "run_remote_cmd", side_effect=results), mock.patch.object(
                bzt_release, "remote", side_effect=fake_remote
            ):
                bzt_release.upload(target, script)
                bzt_release.upload(target, archive)

            uploaded_script, content, remote_path = uploads[0]
            self.assertEqual(uploaded_script.name, script.name)
            self.assertNotEqual(uploaded_script, script)
            self.assertFalse(uploaded_script.exists())
            self.assertEqual((content, remote_path), (b"#!/usr/bin/env bash\n", first + "/payload"))
            self.assertEqual(uploads[1], (archive, b"\x1f\x8b\r\n\x00", second + "/payload"))

    def test_load_target_rejects_shell_metacharacters(self):
        with tempfile.TemporaryDirectory() as td:
            for bad in (
                {"host": "192.0.2.10;id"},
                {"appRoot": "/opt/better-zentao;rm -rf /"},
                {"appRoot": "/opt/../etc"},
                {"serviceName": "bzt.service$(whoami)"},
                {"backendPort": 70000},
                {"httpsUrl": "http://192.0.2.10:17443"},
            ):
                p = self._write_target(Path(td), bad)
                with self.assertRaises(SystemExit):
                    bzt_release.load_target(str(p))

    def test_quote_cmd_escapes_spaces_and_metachars(self):
        quoted = bzt_release._quote_cmd(["bash", "/opt/a b/deploy.sh", "--tag", "v1;id"])
        self.assertIn("'/opt/a b/deploy.sh'", quoted)
        self.assertIn("'v1;id'", quoted)

    def test_bootstrap_rejects_missing_confirm_and_write_mode(self):
        with tempfile.TemporaryDirectory() as td:
            td_p = Path(td)
            t_path = self._write_target(td_p)
            srv = td_p / "server.json"
            team = td_p / "team.json"
            srv.write_text(json.dumps({"readOnly": False, "notify": {"enabled": False}}), encoding="utf-8")
            team.write_text("{}", encoding="utf-8")

            # Missing confirmation token
            args = mock.MagicMock(
                target=str(t_path),
                server_config=str(srv),
                team_config=str(team),
                confirm="",
                allow_write_mode=False,
            )
            with self.assertRaises(SystemExit):
                bzt_release.cmd_bootstrap(args)

            # Valid confirm, but readOnly=false without --allow-write-mode
            args.confirm = "BOOTSTRAP_BZT"
            with self.assertRaises(SystemExit):
                bzt_release.cmd_bootstrap(args)

    def test_rollback_rejects_missing_confirm_and_outside_backup_dir(self):
        with tempfile.TemporaryDirectory() as td:
            t_path = self._write_target(Path(td))
            args = mock.MagicMock(
                target=str(t_path),
                backup_dir="/opt/better-zentao/backups/20261127-abc12345-before",
                restore_data=False,
                allow_write_mode=False,
                confirm="WRONG",
            )
            with self.assertRaises(SystemExit):
                bzt_release.cmd_rollback(args)

            args.confirm = "ROLLBACK_BZT"
            args.backup_dir = "/etc/passwd"
            with self.assertRaises(SystemExit):
                bzt_release.cmd_rollback(args)

    def test_skip_build_requires_origin_main_and_build_receipt(self):
        with tempfile.TemporaryDirectory() as td:
            td_p = Path(td)
            t_path = self._write_target(td_p)
            arch = td_p / "bzt-release-20261127-abcdef12.tar.gz"
            arch.write_bytes(b"dummy-archive-bytes")
            arch_sha = bzt_release.sha256_file(arch)
            src_sha = "a" * 40

            args = mock.MagicMock(
                target=str(t_path),
                repo=str(td_p),
                skip_build=True,
                archive=str(arch),
                release_id="20261127-abcdef12",
                sha256=arch_sha,
                source_sha=src_sha,
                confirm="",
                allow_write_mode=False,
            )
            # Even if origin/main ancestry passes, missing build.json receipt must fail
            with mock.patch.object(bzt_release, "verify_origin_main_ancestor", return_value=src_sha):
                with self.assertRaises(SystemExit):
                    bzt_release.cmd_release(args)


@unittest.skipUnless(sys.platform.startswith("linux"), "requires Linux backup and systemd paths")
class TestRemoteScripts(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.data = self.root / "data"
        self.data.mkdir()
        self.config = self.root / "config"
        self.config.mkdir()
        self.bin = self.root / "bin"
        self.bin.mkdir()

    def stub(self, command, body):
        path = self.bin / command
        path.write_text("#!/bin/sh\n" + body + "\n", encoding="utf-8")
        path.chmod(0o700)

    def run_script(self, script, *args, timeout=30):
        normalized = self.root / script
        bzt_release.normalize_shell_script(SCRIPT_PATH.parent / "remote" / script, normalized)
        fixture = "bzt-test-" + self.root.name
        cmd = ["bash", str(normalized), "--app-root", str(self.root), "--service", fixture + ".service"]
        if script != "rollback.sh":
            cmd.extend(["--nginx-site", fixture])
        cmd.extend(args)
        return subprocess.run(
            cmd,
            env=dict(os.environ, PATH=f"{self.bin}{os.pathsep}{os.environ['PATH']}"),
            capture_output=True, text=True, timeout=timeout,
        )

    def _stub_systemctl(self, stop_exit=0, final_state="inactive"):
        state_file = self.root / "systemctl.state"
        state_file.write_text("active", encoding="utf-8")
        self.stub("systemctl", f"""case "$1" in
  stop)
    echo stop >> "{self.root}/systemctl.log"
    if [ "{stop_exit}" -ne 0 ]; then exit {stop_exit}; fi
    printf '%s' "{final_state}" > "{state_file}"
    exit 0
    ;;
  restart)
    printf '%s' "active" > "{state_file}"
    exit 0
    ;;
  show)
    cat "{state_file}" 2>/dev/null || echo active
    ;;
  is-active)
    [ "$(cat "{state_file}" 2>/dev/null)" = "active" ]
    ;;
  *)
    exit 0
    ;;
esac""")

    def test_backup_preserves_live_uncheckpointed_and_checkpointed_databases(self):
        nested = self.data / "users" / "instance" / "account"
        nested.mkdir(parents=True)
        team = self.config / "nested" / "team.primary.json"
        team.parent.mkdir()
        team.write_text("{}", encoding="utf-8")
        for path in (self.data / ".server.lock", nested / "state.db.operation-lock",
                     self.data / "arbitrarily-named-key", self.config / "collector-auth.json"):
            path.write_text("synthetic secret", encoding="utf-8")
        directory_link = self.data / "external"
        directory_link.symlink_to(self.config, target_is_directory=True)

        active = self.data / "notifications.db"
        missing_shm = self.data / "bug-lifecycle.db"
        checkpointed = nested / "state.db"
        # os._exit leaves committed WAL data without closing the SQLite connection.
        subprocess.run([sys.executable, "-c", """
import os, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
db.executescript('PRAGMA journal_mode=WAL; CREATE TABLE entries(id); INSERT INTO entries VALUES (42);')
os._exit(0)
""", str(missing_shm)], check=True)
        Path(str(missing_shm) + "-shm").unlink()
        if os.geteuid() == 0:
            for path in (missing_shm, Path(str(missing_shm) + "-wal")):
                os.chown(path, 65534, 65534)
        with sqlite3.connect(checkpointed) as closed_state:
            closed_state.executescript("PRAGMA journal_mode=WAL; CREATE TABLE entries(id); INSERT INTO entries VALUES (42);")
            closed_state.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        closed_state.close()

        with sqlite3.connect(active) as writer:
            writer.executescript("PRAGMA journal_mode=WAL; CREATE TABLE entries(id); INSERT INTO entries VALUES (42);")
            self.assertGreater(Path(str(active) + "-wal").stat().st_size, 0)
            result = self.run_script("backup.sh", "--tag", "test")
            self.assertEqual(result.returncode, 0, result.stderr)
            writer.execute("INSERT INTO entries VALUES (43)")
        writer.close()

        backup = self.root / "backups" / "test"
        self.assertFalse((backup / "config" / "collector-auth.json").exists())
        self.assertIn(hashlib.sha256(team.read_bytes()).hexdigest() + "  ./config/nested/team.primary.json",
                      (backup / "SHA256SUMS").read_text(encoding="utf-8"))
        subprocess.run(["sha256sum", "-c", "SHA256SUMS"], cwd=backup, check=True, capture_output=True)
        restore = self.root / "restore"
        restore.mkdir()
        expected = {"data/" + path.relative_to(self.data).as_posix() for path in (active, missing_shm, checkpointed)}
        with tarfile.open(backup / "data.tar.gz") as archive:
            members = {member.name: member for member in archive.getmembers() if not member.isdir()}
            self.assertEqual(set(members), expected)
            for name, member in members.items():
                blob = archive.extractfile(member)
                self.assertIsNotNone(blob)
                path = restore / Path(name).name
                path.write_bytes(blob.read())
                with sqlite3.connect(path) as snapshot:
                    self.assertEqual(snapshot.execute("SELECT id FROM entries").fetchall(), [(42,)])
                    self.assertEqual(snapshot.execute("PRAGMA quick_check").fetchone(), ("ok",))
                snapshot.close()

    def test_probe_reports_allowlisted_config_and_database_metadata(self):
        self.stub("systemctl", "exit 0")
        self.stub("busctl", """case "$2" in
  call) echo '{"type":"o","data":["/org/freedesktop/systemd1/unit/test_2eservice"]}' ;;
  get-property) echo '{"type":"a(ss)","data":[["collector-auth.json","/sensitive/synthetic-path"]]}' ;;
  *) exit 1 ;;
esac""")
        self.stub("nginx", "exit 0")
        self.stub("curl", "printf '{}' ")
        server = self.config / "server.json"
        server.write_text(json.dumps({
            "notify": {"collectorAuth": {"instances": {}}, "bugLifecycleNotify": {"mode": "dry-run"}},
            "taskDeadlineAdjust": {"enabled": True},
            "secret": "synthetic-credential",
        }), encoding="utf-8")
        for name, size in (("users/instance/account/state.db", 11), ("notifications.db", 22), ("bug-lifecycle.db", 33)):
            path = self.data / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"0" * size)
        result = self.run_script("probe.sh")
        self.assertEqual(result.returncode, 0, result.stderr)
        summary = json.loads(next(line for line in result.stdout.splitlines() if line.startswith('{"version"')))
        self.assertIs(summary["collectorAuthConfigured"], True)
        self.assertIs(summary["taskDeadlineAdjustEnabled"], True)
        self.assertEqual(summary["bugLifecycleMode"], "dry-run")
        self.assertIs(summary["loadCredentialConfigured"], True)
        for label, size in (("state", 11), ("notifications", 22), ("bug_lifecycle", 33)):
            self.assertIn(f"{label}_db_count=1", result.stdout)
            self.assertIn(f"{label}_db_bytes={size}", result.stdout)
        self.assertNotIn("synthetic", result.stdout + result.stderr)
        (self.data / "bug-lifecycle.db").unlink()
        server.write_text("{}", encoding="utf-8")
        self.stub("busctl", "exit 1")
        defaults = self.run_script("probe.sh").stdout
        self.assertIn("bug_lifecycle_db_count=0", defaults)
        self.assertIn('"loadCredentialConfigured": false', defaults)
        self.assertIn('"collectorAuthConfigured": false', defaults)
        self.assertIn('"taskDeadlineAdjustEnabled": false', defaults)
        self.assertIn('"bugLifecycleMode": "off"', defaults)

    def test_bootstrap_guards_each_write_switch_before_touching_service(self):
        self.stub("id", "exit 1")
        self.stub("useradd", "exit 77")
        server = self.config / "server.json"
        team = self.config / "team.primary.json"
        team.write_text("{}", encoding="utf-8")
        args = ("--host-ip", "127.0.0.1", "--server-config-src", str(server), "--team-config-src", str(team))
        for overrides, expected in (({"readOnly": False}, "readOnly=true"),
                                    ({"notify": {"enabled": True}}, "notify.enabled=false"),
                                    ({"taskDeadlineAdjust": {"enabled": True}}, "taskDeadlineAdjust.enabled=false")):
            with self.subTest(overrides=overrides):
                server.write_text(json.dumps({"readOnly": True, **overrides}), encoding="utf-8")
                denied = self.run_script("bootstrap.sh", *args)
                self.assertEqual(denied.returncode, 1, denied.stdout + denied.stderr)
                self.assertIn(expected, denied.stderr)
                allowed = self.run_script("bootstrap.sh", *args, "--allow-write-mode")
                self.assertEqual(allowed.returncode, 77)
        server.write_text(json.dumps({"readOnly": True, "dataDir": "/tmp/outside-data"}), encoding="utf-8")
        bad_dir = self.run_script("bootstrap.sh", *args)
        self.assertNotEqual(bad_dir.returncode, 0)
        self.assertIn("dataDir must stay under", bad_dir.stderr)
        server.write_text(json.dumps({"readOnly": True, "dataDir": None}), encoding="utf-8")
        null_dir = self.run_script("bootstrap.sh", *args)
        self.assertNotEqual(null_dir.returncode, 0)
        self.assertIn("invalid dataDir in server.json", null_dir.stderr)
        server.write_text(json.dumps({"readOnly": True, "dataDir": "data/prod-v1"}), encoding="utf-8")
        rel_dir = self.run_script("bootstrap.sh", *args)
        self.assertNotEqual(rel_dir.returncode, 0)
        self.assertIn("absolute path", rel_dir.stderr)

    def test_backup_probe_and_rollback_resolve_custom_datadir_and_reconcile_outbox(self):
        custom_data = self.data / "prod-v1"
        custom_data.mkdir(parents=True)
        (self.config / "server.json").write_text(
            json.dumps({"dataDir": str(custom_data)}), encoding="utf-8"
        )
        notifications = custom_data / "notifications.db"
        with sqlite3.connect(notifications) as db:
            db.executescript(
                """
                CREATE TABLE notification_outbox (
                  id INTEGER PRIMARY KEY,
                  dedupe_key TEXT NOT NULL UNIQUE,
                  payload_json TEXT NOT NULL,
                  state TEXT NOT NULL,
                  reason_code TEXT,
                  attempt_count INTEGER NOT NULL DEFAULT 0,
                  updated_at INTEGER NOT NULL,
                  sent_at INTEGER
                ) STRICT;
                CREATE TABLE task_deadline_changes (
                  id INTEGER PRIMARY KEY,
                  request_id TEXT NOT NULL UNIQUE,
                  instance_id TEXT NOT NULL,
                  task_id INTEGER NOT NULL,
                  operator_account TEXT NOT NULL,
                  manager_account TEXT NOT NULL,
                  old_deadline TEXT NOT NULL,
                  new_deadline TEXT NOT NULL,
                  reason TEXT NOT NULL,
                  changed_at INTEGER NOT NULL,
                  write_state TEXT NOT NULL,
                  comment_state TEXT NOT NULL DEFAULT 'skipped',
                  comment_action_id INTEGER,
                  zentao_action_id INTEGER,
                  notify_state TEXT NOT NULL,
                  outbox_id INTEGER REFERENCES notification_outbox(id),
                  updated_at INTEGER NOT NULL
                ) STRICT;
                CREATE TABLE task_deadline_change_notifications (
                  request_id TEXT NOT NULL REFERENCES task_deadline_changes(request_id),
                  recipient_key TEXT NOT NULL,
                  instance_id TEXT NOT NULL,
                  task_id INTEGER NOT NULL,
                  manager_account TEXT,
                  matched_rule_ids_json TEXT NOT NULL,
                  state TEXT NOT NULL,
                  reason_code TEXT,
                  outbox_id INTEGER UNIQUE REFERENCES notification_outbox(id),
                  created_at INTEGER NOT NULL,
                  updated_at INTEGER NOT NULL,
                  PRIMARY KEY (request_id, recipient_key)
                ) STRICT;
                INSERT INTO notification_outbox (id, dedupe_key, payload_json, state, reason_code, attempt_count, updated_at, sent_at)
                VALUES
                  (1, 'k-cross-accepted', '{"mode":"send"}', 'pending', NULL, 0, 100, NULL),
                  (2, 'k-still-pending', '{"mode":"send"}', 'pending', NULL, 0, 100, NULL),
                  (3, 'k-dry-run', '{"mode":"dry-run"}', 'pending', NULL, 0, 100, NULL),
                  (5, 'k-failed-to-accepted', '{"mode":"send"}', 'failed', 'network_err', 1, 100, NULL),
                  (6, 'k-cancelled-to-accepted', '{"mode":"send"}', 'cancelled', 'revoked', 1, 100, NULL),
                  (7, 'k-failed-to-pending', '{"mode":"send"}', 'failed', 'network_err', 1, 100, NULL);
                INSERT INTO task_deadline_changes (id, request_id, instance_id, task_id, operator_account, manager_account, old_deadline, new_deadline, reason, changed_at, write_state, comment_state, comment_action_id, zentao_action_id, notify_state, outbox_id, updated_at)
                VALUES
                  (1, 'req-comment-race', 'primary', 31, 'alice', 'manager', '2026-12-03', '2026-12-08', '延期说明', 100, 'confirmed', 'skipped', NULL, NULL, 'failed', 5, 100),
                  (2, 'req-comment-inflight', 'primary', 32, 'alice', 'manager', '2026-12-03', '2026-12-08', '并发说明', 100, 'confirmed', 'skipped', NULL, NULL, 'pending', NULL, 100);
                INSERT INTO task_deadline_change_notifications (request_id, recipient_key, instance_id, task_id, manager_account, matched_rule_ids_json, state, reason_code, outbox_id, created_at, updated_at)
                VALUES
                  ('req-comment-race', 'manager', 'primary', 31, 'manager', '[]', 'failed', 'network_err', 5, 100, 100);
                """
            )
        db.close()

        target_release = self.root / "releases" / "v1"
        target_release.mkdir(parents=True)
        (self.root / "current").symlink_to(target_release, target_is_directory=True)

        backup_res = self.run_script("backup.sh", "--tag", "custom")
        self.assertEqual(backup_res.returncode, 0, backup_res.stderr)
        manifest = json.loads((self.root / "backups" / "custom" / "data.manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["relativeDataDir"], "prod-v1")
        self.assertEqual(manifest["databases"], ["notifications.db"])

        # 快照后现场：#1/#5/#6 进入 accepted，#7 重开成 pending，#4 为新出箱；两条改期的备注分别进入 confirmed 与 pending。
        with sqlite3.connect(notifications) as live_db:
            live_db.execute(
                "UPDATE notification_outbox SET state='accepted', reason_code=NULL, attempt_count=1, sent_at=200, updated_at=200 "
                "WHERE dedupe_key IN ('k-cross-accepted','k-failed-to-accepted','k-cancelled-to-accepted')"
            )
            live_db.execute(
                "UPDATE notification_outbox SET state='pending', attempt_count=0, reason_code=NULL, updated_at=200 WHERE dedupe_key='k-failed-to-pending'"
            )
            live_db.execute(
                "INSERT INTO notification_outbox (id, dedupe_key, payload_json, state, reason_code, attempt_count, updated_at, sent_at) "
                "VALUES (4, 'k-post-backup-accepted', '{\"mode\":\"send\"}', 'accepted', NULL, 1, 250, 250)"
            )
            live_db.execute(
                "UPDATE task_deadline_changes SET comment_state='confirmed', comment_action_id=777, notify_state='accepted', updated_at=200 "
                "WHERE request_id='req-comment-race'"
            )
            live_db.execute(
                "UPDATE task_deadline_changes SET comment_state='pending', updated_at=200 WHERE request_id='req-comment-inflight'"
            )
            live_db.execute(
                "UPDATE task_deadline_change_notifications SET state='accepted', reason_code=NULL, updated_at=200 WHERE request_id='req-comment-race'"
            )
            live_db.commit()
        live_db.close()

        self._stub_systemctl(stop_exit=0, final_state="inactive")
        self.stub("chown", "exit 0")
        self.stub("curl", 'printf \'{"ok":true,"mode":"server"}\'')

        rollback_res = self.run_script(
            "rollback.sh", "--backup-dir", str(self.root / "backups" / "custom"), "--restore-data"
        )
        self.assertEqual(rollback_res.returncode, 0, rollback_res.stderr)
        with sqlite3.connect(notifications) as restored_db:
            rows = dict(
                restored_db.execute(
                    "SELECT dedupe_key, state || ':' || COALESCE(reason_code, '') FROM notification_outbox"
                ).fetchall()
            )
            changes = dict(
                restored_db.execute(
                    "SELECT request_id, write_state || ':' || comment_state || ':' || COALESCE(CAST(comment_action_id AS TEXT), '') || ':' || notify_state "
                    "FROM task_deadline_changes"
                ).fetchall()
            )
            notifs = dict(
                restored_db.execute(
                    "SELECT request_id || ':' || recipient_key, state || ':' || COALESCE(reason_code, '') "
                    "FROM task_deadline_change_notifications"
                ).fetchall()
            )
        restored_db.close()
        self.assertEqual(rows["k-cross-accepted"], "accepted:")
        self.assertEqual(rows["k-post-backup-accepted"], "accepted:")
        self.assertEqual(rows["k-failed-to-accepted"], "accepted:")
        self.assertEqual(rows["k-cancelled-to-accepted"], "accepted:")
        self.assertEqual(rows["k-failed-to-pending"], "unknown:rollback_pending_review")
        self.assertEqual(rows["k-still-pending"], "unknown:rollback_pending_review")
        self.assertEqual(rows["k-dry-run"], "pending:")
        self.assertEqual(changes["req-comment-race"], "confirmed:confirmed:777:accepted")
        self.assertEqual(changes["req-comment-inflight"], "confirmed:unknown::unknown")
        self.assertEqual(notifs["req-comment-race:manager"], "accepted:")

        # Escaping, relative, OR explicit null dataDir fails closed during bootstrap/backup/probe/rollback, and probe never falls back to default dataDir.
        for bad_dir in (str(self.root / "escape"), "data/prod-v1", None):
            with self.subTest(bad_dir=bad_dir):
                (self.config / "server.json").write_text(json.dumps({"dataDir": bad_dir}), encoding="utf-8")
                self.assertNotEqual(self.run_script("backup.sh", "--tag", "bad").returncode, 0)
                probe_out = self.run_script("probe.sh").stdout
                self.assertIn("data_dir_error=OUTSIDE_APP_ROOT_DATA", probe_out)
                self.assertIn("active_data_dir=INVALID", probe_out)
                self.assertNotIn("notifications_db_count", probe_out)
                self.assertNotEqual(
                    self.run_script("rollback.sh", "--backup-dir", str(self.root / "backups" / "custom"), "--restore-data").returncode,
                    0,
                )

    def test_rollback_fails_before_stop_or_swap_when_manifest_missing_mismatched_or_stop_fails(self):
        self.stub("chown", "exit 0")
        self.stub("curl", 'printf \'{"ok":true,"mode":"server"}\'')
        (self.config / "server.json").write_text(json.dumps({"dataDir": str(self.data)}), encoding="utf-8")
        target_release = self.root / "releases" / "v1"
        target_release.mkdir(parents=True)
        (self.root / "current").symlink_to(target_release, target_is_directory=True)
        notifications = self.data / "notifications.db"
        with sqlite3.connect(notifications) as db:
            db.executescript(
                "CREATE TABLE notification_outbox (id INTEGER PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, payload_json TEXT NOT NULL, state TEXT NOT NULL, reason_code TEXT, attempt_count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, sent_at INTEGER) STRICT;"
                "INSERT INTO notification_outbox VALUES (1, 'k-stop-guard', '{\"mode\":\"send\"}', 'pending', NULL, 0, 100, NULL);"
            )
        db.close()

        self.assertEqual(self.run_script("backup.sh", "--tag", "guarded").returncode, 0)
        bdir = self.root / "backups" / "guarded"
        self._stub_systemctl(stop_exit=0, final_state="inactive")

        # Missing manifest must fail BEFORE systemctl stop is called.
        manifest_path = bdir / "data.manifest.json"
        saved_manifest = manifest_path.read_text(encoding="utf-8")
        manifest_path.unlink()
        (bdir / "SHA256SUMS").unlink()
        subprocess.run(
            "find . -type f ! -path './SHA256SUMS' -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS",
            shell=True, cwd=bdir, check=True,
        )
        missing_res = self.run_script("rollback.sh", "--backup-dir", str(bdir), "--restore-data")
        self.assertNotEqual(missing_res.returncode, 0)
        self.assertFalse((self.root / "systemctl.log").exists())

        # Mismatched database list in manifest must also fail BEFORE systemctl stop.
        manifest = json.loads(saved_manifest)
        manifest["databases"] = ["notifications.db", "extra.db"]
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        subprocess.run(
            "find . -type f ! -path './SHA256SUMS' -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS",
            shell=True, cwd=bdir, check=True,
        )
        mismatch_res = self.run_script("rollback.sh", "--backup-dir", str(bdir), "--restore-data")
        self.assertNotEqual(mismatch_res.returncode, 0)
        self.assertIn("do not match manifest", mismatch_res.stderr)
        self.assertFalse((self.root / "systemctl.log").exists())

        # Restore valid manifest + checksums, then verify corrupt SQLite fails quick_check BEFORE systemctl stop.
        manifest_path.write_text(saved_manifest, encoding="utf-8")
        saved_tar = (bdir / "data.tar.gz").read_bytes()
        bad_stage = self.root / "bad_stage"
        (bad_stage / "data").mkdir(parents=True)
        (bad_stage / "data" / "notifications.db").write_bytes(b"not-a-valid-sqlite-header")
        with tarfile.open(bdir / "data.tar.gz", "w:gz") as archive:
            archive.add(bad_stage / "data", arcname="data")
        subprocess.run(
            "find . -type f ! -path './SHA256SUMS' -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS",
            shell=True, cwd=bdir, check=True,
        )
        corrupt_res = self.run_script("rollback.sh", "--backup-dir", str(bdir), "--restore-data")
        self.assertNotEqual(corrupt_res.returncode, 0)
        self.assertFalse((self.root / "systemctl.log").exists())

        # Restore valid archive + checksums, then fail systemctl stop -> must not move/replace live notifications.db.
        (bdir / "data.tar.gz").write_bytes(saved_tar)
        subprocess.run(
            "find . -type f ! -path './SHA256SUMS' -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS",
            shell=True, cwd=bdir, check=True,
        )
        self._stub_systemctl(stop_exit=1, final_state="active")
        stop_fail = self.run_script("rollback.sh", "--backup-dir", str(bdir), "--restore-data")
        self.assertNotEqual(stop_fail.returncode, 0)
        self.assertTrue(notifications.exists())
        self.assertEqual(list((self.root / "backups").glob("pre-rollback-data-*")), [])

        # When live notifications.db is missing, rollback must still fail closed pending send outbox rows to unknown.
        notifications.unlink()
        self._stub_systemctl(stop_exit=0, final_state="inactive")
        missing_live_res = self.run_script("rollback.sh", "--backup-dir", str(bdir), "--restore-data")
        self.assertEqual(missing_live_res.returncode, 0, missing_live_res.stderr)
        with sqlite3.connect(notifications) as restored_db:
            state, reason = restored_db.execute(
                "SELECT state, COALESCE(reason_code, '') FROM notification_outbox WHERE dedupe_key='k-stop-guard'"
            ).fetchone()
        restored_db.close()
        self.assertEqual((state, reason), ("unknown", "rollback_pending_review"))

    def test_rollback_rejects_incomplete_sha256sums_and_malicious_tar_before_stop(self):
        import tarfile

        self.stub("chown", "exit 0")
        self.stub("curl", 'printf \'{"ok":true,"mode":"server"}\'')
        (self.config / "server.json").write_text(json.dumps({"dataDir": str(self.data)}), encoding="utf-8")
        target_release = self.root / "releases" / "v1"
        target_release.mkdir(parents=True)
        (self.root / "current").symlink_to(target_release, target_is_directory=True)
        notifications = self.data / "notifications.db"
        with sqlite3.connect(notifications) as db:
            db.executescript(
                "CREATE TABLE notification_outbox (id INTEGER PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, payload_json TEXT NOT NULL, state TEXT NOT NULL, reason_code TEXT, attempt_count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, sent_at INTEGER) STRICT;"
            )
        db.close()

        self.assertEqual(self.run_script("backup.sh", "--tag", "integrity").returncode, 0)
        bdir = self.root / "backups" / "integrity"
        self._stub_systemctl(stop_exit=0, final_state="inactive")

        # Removing data.tar.gz from SHA256SUMS must fail BEFORE systemctl stop is called.
        sums_path = bdir / "SHA256SUMS"
        saved_sums = sums_path.read_text(encoding="utf-8")
        sums_path.write_text(
            "\n".join(line for line in saved_sums.splitlines() if "data.tar.gz" not in line) + "\n",
            encoding="utf-8",
        )
        missing_sum = self.run_script("rollback.sh", "--backup-dir", str(bdir), "--restore-data")
        self.assertNotEqual(missing_sum.returncode, 0)
        self.assertIn("missing required entries", missing_sum.stderr)
        self.assertFalse((self.root / "systemctl.log").exists())

        # Adding a symlink outside data/ into data.tar.gz (with valid SHA256SUMS) must fail BEFORE tar extract & stop.
        extract_dir = self.root / "tar-inspect"
        extract_dir.mkdir()
        with tarfile.open(bdir / "data.tar.gz", "r:gz") as orig:
            orig.extractall(extract_dir)
        tar_path = bdir / "data.tar.gz"
        with tarfile.open(tar_path, "w:gz") as bad_tar:
            bad_tar.add(extract_dir / "data", arcname="data")
            sym = tarfile.TarInfo("outside-link")
            sym.type = tarfile.SYMTYPE
            sym.linkname = "/etc/passwd"
            bad_tar.addfile(sym)
        subprocess.run(
            "find . -type f ! -path './SHA256SUMS' -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS",
            shell=True, cwd=bdir, check=True,
        )
        sym_res = self.run_script("rollback.sh", "--backup-dir", str(bdir), "--restore-data")
        self.assertNotEqual(sym_res.returncode, 0)
        self.assertIn("disallowed tar member type", sym_res.stderr)
        self.assertFalse((self.root / "systemctl.log").exists())
        self.assertFalse((self.root / "outside-link").exists())

    def test_rollback_fails_when_systemctl_stop_state_is_unverifiable(self):
        self.stub("chown", "exit 0")
        self.stub("curl", 'printf \'{"ok":true,"mode":"server"}\'')
        (self.config / "server.json").write_text(json.dumps({"dataDir": str(self.data)}), encoding="utf-8")
        target_release = self.root / "releases" / "v1"
        target_release.mkdir(parents=True)
        (self.root / "current").symlink_to(target_release, target_is_directory=True)
        notifications = self.data / "notifications.db"
        with sqlite3.connect(notifications) as db:
            db.executescript(
                "CREATE TABLE notification_outbox (id INTEGER PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, payload_json TEXT NOT NULL, state TEXT NOT NULL, reason_code TEXT, attempt_count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, sent_at INTEGER) STRICT;"
            )
        db.close()

        self.assertEqual(self.run_script("backup.sh", "--tag", "unverifiable-stop").returncode, 0)
        bdir = self.root / "backups" / "unverifiable-stop"
        self.stub("systemctl", """case "$1" in
  stop) exit 0 ;;
  show) exit 1 ;;
  is-active) exit 4 ;;
  *) exit 0 ;;
esac""")
        res = self.run_script("rollback.sh", "--backup-dir", str(bdir), "--restore-data", timeout=40)
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("state=unverifiable", res.stderr)
        self.assertTrue(notifications.exists())
        self.assertEqual(list((self.root / "backups").glob("pre-rollback-data-*")), [])

    def test_rollback_upgrades_pre_m0_legacy_snapshot_schema_before_reconciling(self):
        self.stub("chown", "exit 0")
        self.stub("curl", 'printf \'{"ok":true,"mode":"server"}\'')
        (self.config / "server.json").write_text(json.dumps({"dataDir": str(self.data)}), encoding="utf-8")
        target_release = self.root / "releases" / "v1"
        target_release.mkdir(parents=True)
        (self.root / "current").symlink_to(target_release, target_is_directory=True)
        notifications = self.data / "notifications.db"
        with sqlite3.connect(notifications) as db:
            db.executescript(
                """
                CREATE TABLE notification_outbox (
                  id INTEGER PRIMARY KEY,
                  dedupe_key TEXT NOT NULL UNIQUE,
                  payload_json TEXT NOT NULL,
                  state TEXT NOT NULL,
                  reason_code TEXT,
                  attempt_count INTEGER NOT NULL DEFAULT 0,
                  updated_at INTEGER NOT NULL,
                  sent_at INTEGER
                ) STRICT;
                CREATE TABLE task_deadline_changes (
                  id INTEGER PRIMARY KEY,
                  request_id TEXT NOT NULL UNIQUE,
                  instance_id TEXT NOT NULL,
                  task_id INTEGER NOT NULL,
                  operator_account TEXT NOT NULL,
                  manager_account TEXT NOT NULL,
                  old_deadline TEXT NOT NULL,
                  new_deadline TEXT NOT NULL,
                  reason TEXT NOT NULL,
                  changed_at INTEGER NOT NULL,
                  write_state TEXT NOT NULL,
                  notify_state TEXT NOT NULL,
                  updated_at INTEGER NOT NULL
                ) STRICT;
                INSERT INTO task_deadline_changes
                VALUES (1, 'req-pre-m0', 'primary', 31, 'alice', 'manager', '2026-12-03', '2026-12-08', 'pre-m0原因', 100, 'confirmed', 'pending', 100);
                """
            )
        db.close()

        self.assertEqual(self.run_script("backup.sh", "--tag", "pre-m0").returncode, 0)
        with sqlite3.connect(notifications) as live_db:
            live_db.executescript(
                """
                ALTER TABLE task_deadline_changes ADD COLUMN comment_state TEXT NOT NULL DEFAULT 'skipped' CHECK (comment_state IN ('pending','confirmed','failed','unknown','skipped'));
                ALTER TABLE task_deadline_changes ADD COLUMN comment_action_id INTEGER;
                ALTER TABLE task_deadline_changes ADD COLUMN zentao_action_id INTEGER;
                ALTER TABLE task_deadline_changes ADD COLUMN outbox_id INTEGER REFERENCES notification_outbox(id);
                CREATE TABLE task_deadline_change_scopes (
                  request_id TEXT PRIMARY KEY REFERENCES task_deadline_changes(request_id),
                  product_id INTEGER,
                  module_id INTEGER,
                  project_id INTEGER,
                  execution_id INTEGER
                ) STRICT;
                CREATE TABLE task_deadline_change_notifications (
                  request_id TEXT NOT NULL REFERENCES task_deadline_changes(request_id),
                  recipient_key TEXT NOT NULL,
                  instance_id TEXT NOT NULL,
                  task_id INTEGER NOT NULL,
                  manager_account TEXT,
                  matched_rule_ids_json TEXT NOT NULL,
                  state TEXT NOT NULL,
                  reason_code TEXT,
                  outbox_id INTEGER UNIQUE REFERENCES notification_outbox(id),
                  created_at INTEGER NOT NULL,
                  updated_at INTEGER NOT NULL,
                  PRIMARY KEY (request_id, recipient_key)
                ) STRICT;
                INSERT INTO notification_outbox
                VALUES (10, 'send:deadline-change:req-pre-m0:31:manager', '{"mode":"send"}', 'accepted', NULL, 1, 200, 200);
                UPDATE task_deadline_changes
                  SET comment_state='confirmed', comment_action_id=888, zentao_action_id=999, notify_state='accepted', outbox_id=10, updated_at=200
                  WHERE request_id='req-pre-m0';
                INSERT INTO task_deadline_change_scopes VALUES ('req-pre-m0', 29, 4, 1, 7);
                INSERT INTO task_deadline_change_notifications
                VALUES ('req-pre-m0', 'manager', 'primary', 31, 'manager', '["route"]', 'accepted', NULL, 10, 200, 200);
                """
            )
        live_db.close()

        self._stub_systemctl(stop_exit=0, final_state="inactive")
        res = self.run_script("rollback.sh", "--backup-dir", str(self.root / "backups" / "pre-m0"), "--restore-data")
        self.assertEqual(res.returncode, 0, res.stderr)

        with sqlite3.connect(notifications) as restored_db:
            cols = {row[1] for row in restored_db.execute("PRAGMA table_info(task_deadline_changes)")}
            self.assertTrue({"comment_state", "comment_action_id", "zentao_action_id", "outbox_id"}.issubset(cols))
            change_row = restored_db.execute(
                "SELECT write_state, comment_state, comment_action_id, zentao_action_id, notify_state "
                "FROM task_deadline_changes WHERE request_id='req-pre-m0'"
            ).fetchone()
            scope_row = restored_db.execute(
                "SELECT product_id, module_id FROM task_deadline_change_scopes WHERE request_id='req-pre-m0'"
            ).fetchone()
            notif_row = restored_db.execute(
                "SELECT state, reason_code FROM task_deadline_change_notifications WHERE request_id='req-pre-m0' AND recipient_key='manager'"
            ).fetchone()
        restored_db.close()
        self.assertEqual(change_row, ("confirmed", "confirmed", 888, 999, "accepted"))
        self.assertEqual(scope_row, (29, 4))
        self.assertEqual(notif_row, ("accepted", None))

    def test_rollback_preserves_full_live_notifications_db_when_snapshot_predates_it(self):
        self.stub("chown", "exit 0")
        self.stub("curl", 'printf \'{"ok":true,"mode":"server"}\'')
        (self.config / "server.json").write_text(json.dumps({"dataDir": str(self.data)}), encoding="utf-8")
        target_release = self.root / "releases" / "v1"
        target_release.mkdir(parents=True)
        (self.root / "current").symlink_to(target_release, target_is_directory=True)
        state_db = self.data / "users" / "primary" / "alice" / "state.db"
        state_db.parent.mkdir(parents=True, exist_ok=True)
        with sqlite3.connect(state_db) as sdb:
            sdb.execute("CREATE TABLE entries (id INTEGER PRIMARY KEY);")
            sdb.execute("INSERT INTO entries VALUES (1);")
        sdb.close()

        self.assertEqual(self.run_script("backup.sh", "--tag", "predates-notif").returncode, 0)
        manifest = json.loads((self.root / "backups" / "predates-notif" / "data.manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["databases"], ["users/primary/alice/state.db"])

        notifications = self.data / "notifications.db"
        with sqlite3.connect(notifications) as live_db:
            live_db.executescript(
                """
                CREATE TABLE notification_outbox (
                  id INTEGER PRIMARY KEY,
                  dedupe_key TEXT NOT NULL UNIQUE,
                  payload_json TEXT NOT NULL,
                  state TEXT NOT NULL,
                  reason_code TEXT,
                  attempt_count INTEGER NOT NULL DEFAULT 0,
                  updated_at INTEGER NOT NULL,
                  sent_at INTEGER
                ) STRICT;
                CREATE TABLE notification_receipt_confirmations (
                  outbox_id INTEGER PRIMARY KEY REFERENCES notification_outbox(id),
                  confirmed_by TEXT NOT NULL,
                  confirmed_at INTEGER NOT NULL,
                  note TEXT NOT NULL
                ) STRICT;
                CREATE TABLE notification_baselines (
                  scope_key TEXT PRIMARY KEY,
                  snapshot_json TEXT NOT NULL,
                  updated_at INTEGER NOT NULL
                ) STRICT;
                INSERT INTO notification_outbox
                VALUES (1, 'k-predates', '{"mode":"send"}', 'accepted', NULL, 1, 200, 200);
                INSERT INTO notification_receipt_confirmations
                VALUES (1, 'admin', 200, '已确认收悉');
                INSERT INTO notification_baselines
                VALUES ('task:primary', '{"tasks":[1]}', 200);
                """
            )
        live_db.close()

        self._stub_systemctl(stop_exit=0, final_state="inactive")
        res = self.run_script("rollback.sh", "--backup-dir", str(self.root / "backups" / "predates-notif"), "--restore-data")
        self.assertEqual(res.returncode, 0, res.stderr)
        with sqlite3.connect(notifications) as restored_db:
            conf = restored_db.execute("SELECT confirmed_by, note FROM notification_receipt_confirmations WHERE outbox_id=1").fetchone()
            base = restored_db.execute("SELECT scope_key, snapshot_json FROM notification_baselines").fetchone()
        restored_db.close()
        self.assertEqual(conf, ("admin", "已确认收悉"))
        self.assertEqual(base, ("task:primary", '{"tasks":[1]}'))

    def test_deploy_creates_pre_switch_backup_without_mkdir_collision(self):
        self.stub("chown", "exit 0")
        self.stub("curl", 'printf \'{"ok":true,"mode":"server"}\'')
        self._stub_systemctl(stop_exit=0, final_state="active")
        (self.config / "server.json").write_text(json.dumps({"dataDir": str(self.data)}), encoding="utf-8")
        (self.root / "runtime" / "node" / "bin").mkdir(parents=True)
        node_stub = self.root / "runtime" / "node" / "bin" / "node"
        node_stub.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        node_stub.chmod(0o700)
        (self.root / "releases").mkdir(exist_ok=True)
        prev_release = self.root / "releases" / "20261203-0000000"
        prev_release.mkdir()
        (self.root / "current").symlink_to(prev_release, target_is_directory=True)

        source_sha = "a" * 40
        release_id = "20261208-aaaaaaa"
        archive_path = self.root / "incoming.tar.gz"
        archive_path.write_bytes(b"synthetic archive")
        archive_sha = bzt_release.sha256_file(archive_path)

        verifier = self.root / "verify-package.py"
        verifier.write_text(
            f"""import hashlib, json, os, sys
tree, release, sha = sys.argv[2], sys.argv[3], sys.argv[4]
os.makedirs(tree, exist_ok=True)
payload = os.path.join(tree, "app.txt")
open(payload, "wb").write(b"ok")
manifest = {{
    "release": release,
    "sourceSha": sha,
    "files": {{"app.txt": hashlib.sha256(b"ok").hexdigest()}},
}}
open(os.path.join(tree, "release.json"), "w", encoding="utf-8").write(json.dumps(manifest))
print("PACKAGE_STARTUP_OK")
""",
            encoding="utf-8",
        )
        backup_copy = self.root / "backup.sh"
        bzt_release.normalize_shell_script(SCRIPT_PATH.parent / "remote" / "backup.sh", backup_copy)
        backup_copy.chmod(0o700)

        res = self.run_script(
            "deploy.sh",
            "--verify-package", str(verifier),
            "--backup-script", str(backup_copy),
            "--archive", str(archive_path),
            "--sha256", archive_sha,
            "--release", release_id,
            "--source-sha", source_sha,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("BACKUP_OK", res.stdout)
        self.assertIn("DEPLOY_OK", res.stdout)
        backup_dir = self.root / "backups" / f"{release_id}-before"
        self.assertTrue((backup_dir / "SHA256SUMS").is_file())
        self.assertEqual((backup_dir / "current.link").read_text(encoding="utf-8").strip(), str(prev_release.resolve()))


class TestNginxTimeouts(unittest.TestCase):
    def test_deploy_delegates_backup_dir_creation_to_backup_script(self):
        deploy_text = (SCRIPT_PATH.parent / "remote" / "deploy.sh").read_text(encoding="utf-8")
        backup_text = (SCRIPT_PATH.parent / "remote" / "backup.sh").read_text(encoding="utf-8")
        self.assertIn('mkdir "$BACKUP_DIR"', backup_text)
        self.assertNotIn('mkdir -m 0700 "$BACKUP_DIR"', deploy_text)

    def test_long_scan_locations_keep_tls_and_forwarded_headers(self):
        root = SCRIPT_PATH.parents[4]
        for path in (SCRIPT_PATH.parent / "remote" / "bootstrap.sh", root / "docker" / "nginx.example.conf"):
            with self.subTest(path=path.name):
                content = path.read_text(encoding="utf-8")
                self.assertIn("ssl_protocols       TLSv1.2 TLSv1.3;", content)
                for header in ("Host", "X-Forwarded-Proto", "X-Forwarded-For"):
                    self.assertIn(f"proxy_set_header {header} ", content)
                self.assertRegex(
                    content,
                    r"location ~ \^/api/[^\n]*admin/notifications/[^\n]*tasks/deadline-candidates\\?\$[^\n]*\{\s*proxy_pass [^\n]+\n\s*proxy_read_timeout 310s;",
                )
                self.assertIn("proxy_read_timeout 35s;", content)


if __name__ == "__main__":
    unittest.main()
