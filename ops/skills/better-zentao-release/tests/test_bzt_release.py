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

    def run_script(self, script, *args):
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
            capture_output=True, text=True, timeout=20,
        )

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
                INSERT INTO notification_outbox (id, dedupe_key, payload_json, state, reason_code, attempt_count, updated_at, sent_at)
                VALUES
                  (1, 'k-cross-accepted', '{"mode":"send"}', 'pending', NULL, 0, 100, NULL),
                  (2, 'k-still-pending', '{"mode":"send"}', 'pending', NULL, 0, 100, NULL),
                  (3, 'k-dry-run', '{"mode":"dry-run"}', 'pending', NULL, 0, 100, NULL);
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

        # Snapshot taken while #1 was pending; live DB delivers #1 and creates+delivers #4 after backup.
        with sqlite3.connect(notifications) as live_db:
            live_db.execute(
                "UPDATE notification_outbox SET state='accepted', attempt_count=1, sent_at=200, updated_at=200 WHERE dedupe_key='k-cross-accepted'"
            )
            live_db.execute(
                "INSERT INTO notification_outbox (id, dedupe_key, payload_json, state, reason_code, attempt_count, updated_at, sent_at) "
                "VALUES (4, 'k-post-backup-accepted', '{\"mode\":\"send\"}', 'accepted', NULL, 1, 250, 250)"
            )
            live_db.commit()
        live_db.close()

        self.stub("systemctl", "exit 0")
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
        restored_db.close()
        self.assertEqual(rows["k-cross-accepted"], "accepted:")
        self.assertEqual(rows["k-post-backup-accepted"], "accepted:")
        self.assertEqual(rows["k-still-pending"], "unknown:rollback_pending_review")
        self.assertEqual(rows["k-dry-run"], "pending:")

        # Escaping dataDir fails closed during backup/probe/rollback.
        (self.config / "server.json").write_text(json.dumps({"dataDir": str(self.root / "escape")}), encoding="utf-8")
        self.assertNotEqual(self.run_script("backup.sh", "--tag", "bad").returncode, 0)
        self.assertIn("data_dir_error=OUTSIDE_APP_ROOT_DATA", self.run_script("probe.sh").stdout)
        self.assertNotEqual(
            self.run_script("rollback.sh", "--backup-dir", str(self.root / "backups" / "custom"), "--restore-data").returncode,
            0,
        )


class TestNginxTimeouts(unittest.TestCase):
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
