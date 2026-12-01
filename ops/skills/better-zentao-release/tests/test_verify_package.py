"""Offline tests for archive path, type and manifest validation."""
import importlib.util
import io
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/remote/verify-package.py"
SPEC = importlib.util.spec_from_file_location("verify_package", SCRIPT)
verify_package = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(verify_package)


class VerifyPackageTest(unittest.TestCase):
    def test_startup_without_system_sandbox_access_fails_closed(self):
        with mock.patch.object(verify_package.os, "geteuid", return_value=1000, create=True), mock.patch.object(
            verify_package.subprocess, "run"
        ) as run:
            with self.assertRaisesRegex(ValueError, "requires the system systemd sandbox"):
                verify_package.smoke(Path("fixture"), Path("node"))
        run.assert_not_called()

    def test_rejects_unsafe_paths_and_links(self):
        for name, kind in (
            ("../escape", tarfile.REGTYPE),
            ("dist/../../escape", tarfile.REGTYPE),
            ("dist/./duplicate", tarfile.REGTYPE),
            ("/escape", tarfile.REGTYPE),
            ("dist\\escape", tarfile.REGTYPE),
            ("dist/.env.local", tarfile.REGTYPE),
            ("web/out", tarfile.SYMTYPE),
            ("node_modules/out", tarfile.LNKTYPE),
            ("dist/fifo", tarfile.FIFOTYPE),
            ("config/server.json", tarfile.REGTYPE),
        ):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                archive = root / "test.tar.gz"
                with tarfile.open(archive, "w:gz") as tar:
                    member = tarfile.TarInfo(name)
                    member.type = kind
                    member.linkname = "../escape" if member.islnk() or member.issym() else ""
                    tar.addfile(member)
                with self.assertRaises(ValueError):
                    verify_package.extract_archive(archive, root / "output")
                self.assertFalse((root / "escape").exists())

    def test_rejects_duplicate_members(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            archive = root / "test.tar.gz"
            with tarfile.open(archive, "w:gz") as tar:
                for value in (b"one", b"two"):
                    member = tarfile.TarInfo("dist/file")
                    member.size = len(value)
                    tar.addfile(member, io.BytesIO(value))
            with self.assertRaisesRegex(ValueError, "unsafe archive entry"):
                verify_package.extract_archive(archive, root / "output")


if __name__ == "__main__":
    unittest.main()
