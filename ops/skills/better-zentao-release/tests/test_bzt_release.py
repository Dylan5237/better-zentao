#!/usr/bin/env python3
"""Offline unit tests for ops/skills/better-zentao-release/scripts/bzt_release.py.

Zero network calls, zero remote SSH, zero real intranet topology.
"""
import importlib.util
import io
import json
import os
import subprocess
import sys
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


if __name__ == "__main__":
    unittest.main()
