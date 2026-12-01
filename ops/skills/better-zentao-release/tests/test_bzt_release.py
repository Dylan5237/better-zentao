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
            self.assertIs(cfg["allowPasswordArg"], False)

    def test_load_target_requires_explicit_boolean_password_arg_opt_in(self):
        with tempfile.TemporaryDirectory() as td:
            p = self._write_target(Path(td), {"allowPasswordArg": True})
            self.assertIs(bzt_release.load_target(str(p))["allowPasswordArg"], True)

            for value in ("true", 1, None):
                with self.subTest(value=value):
                    p = self._write_target(Path(td), {"allowPasswordArg": value})
                    with self.assertRaises(SystemExit):
                        bzt_release.load_target(str(p))

    def test_remote_passes_auth_opt_in_only_when_enabled_and_audits_to_stderr(self):
        def fake_run(cmd, **kwargs):
            params_path = Path(cmd[cmd.index("-ArgumentList") + 1])
            params = json.loads(params_path.read_text(encoding="utf-8"))
            self.assertIs(params.get("allowPasswordArg", False), expected)
            self.assertEqual(cmd[cmd.index("-InjectKey") + 1], target["requiredKey"])
            return mock.Mock(returncode=0, stdout="probe output\n", stderr="BZT_REMOTE_AUTH=pwfile\n")

        with tempfile.TemporaryDirectory() as td:
            for overrides in (None, {"allowPasswordArg": True}):
                with self.subTest(overrides=overrides):
                    target = bzt_release.load_target(str(self._write_target(Path(td), overrides)))
                    expected = overrides is not None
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

            for reply, opt_in, expected in (
                ('unknown option "-pwfile"', False, "SSH_NO_SAFE_AUTH"),
                ('unknown option "-pwfile"', True, "BZT_REMOTE_AUTH=pw-arg"),
                ('option "-pwfile" requires an argument', True, "BZT_REMOTE_AUTH=pwfile"),
            ):
                with self.subTest(expected=expected):
                    fake_plink.write_text(
                        '@echo off\n'
                        'if "%~1"=="-pwfile" (\n'
                        f'  >&2 echo plink: {reply}\n'
                        '  exit /b 1\n'
                        ')\n'
                        'if "%~3"=="-pwfile" if not exist "%~4" exit /b 2\n'
                        'echo remote-called\n',
                        encoding="ascii",
                    )
                    params_path.write_text(json.dumps({
                        "action": "run",
                        "file": str(probe_script),
                        "host": target["host"],
                        "hostKeyMd5": target["hostKeyMd5"],
                        "plinkPath": str(fake_plink),
                        "requiredKey": "BZT_TEST_PASSWORD",
                        "allowPasswordArg": opt_in,
                    }), encoding="utf-8")
                    result = subprocess.run([
                        bzt_release.POWERSHELL, "-NoProfile", "-ExecutionPolicy", "Bypass",
                        "-File", str(bzt_release.SHIM), str(params_path),
                    ], env=env, capture_output=True, text=True, timeout=15)
                    self.assertIn(expected, result.stderr)
                    if opt_in:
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

    def test_upload_normalizes_script_with_original_basename_and_preserves_archive(self):
        with tempfile.TemporaryDirectory() as td:
            script = Path(td) / "deploy.sh"
            archive = Path(td) / "release.tar.gz"
            script.write_bytes(b"#!/usr/bin/env bash\r\n")
            archive.write_bytes(b"\x1f\x8b\r\n\x00")
            uploads = []

            def fake_remote(target, action, file_path, remote_dir, capture):
                path = Path(file_path)
                uploads.append((path, path.read_bytes(), remote_dir))
                self.assertEqual(action, "upload")
                return 0, ""

            with mock.patch.object(bzt_release, "remote", side_effect=fake_remote):
                bzt_release.upload({}, script, "/incoming/")
                bzt_release.upload({}, archive, "/incoming/")

            uploaded_script, content, remote_dir = uploads[0]
            self.assertEqual(uploaded_script.name, script.name)
            self.assertNotEqual(uploaded_script, script)
            self.assertFalse(uploaded_script.exists())
            self.assertEqual((content, remote_dir), (b"#!/usr/bin/env bash\n", "/incoming/"))
            self.assertEqual(uploads[1], (archive, b"\x1f\x8b\r\n\x00", "/incoming/"))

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
