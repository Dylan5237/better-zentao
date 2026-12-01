"""Exercise the upload protocol with a local shell and simulated SCP."""
import importlib.util
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/bzt_release.py"
SPEC = importlib.util.spec_from_file_location("bzt_release_atomic", SCRIPT)
release = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release)


@unittest.skipUnless(os.name == "posix", "requires local Linux bash")
class AtomicUploadTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        (self.root / "incoming").mkdir()
        self.target = {"appRoot": str(self.root)}
        self.final = self.root / "incoming/release.tar.gz"
        self.source = self.root / "release.tar.gz"
        self.source.write_bytes(b"complete archive")
        self.paths = []
        self.interrupt = False
        self.corrupt = False
        self.lose_ack = False
        self.barrier = None
        commands = mock.patch.object(release, "run_remote_cmd", side_effect=self.shell)
        scp = mock.patch.object(release, "remote", side_effect=self.transfer)
        self.addCleanup(commands.stop)
        self.addCleanup(scp.stop)
        commands.start()
        scp.start()

    def shell(self, target, command, **kwargs):
        proc = subprocess.run(
            ["bash", "-euo", "pipefail", "-c", command], capture_output=True, text=True
        )
        if self.lose_ack and "echo PUBLISHED" in command:
            return 1, "connection interrupted"
        return proc.returncode, proc.stdout + proc.stderr

    def transfer(self, target, action, source, remote_path=None, **kwargs):
        self.assertEqual(action, "upload")
        dest = Path(remote_path or kwargs["remote_dir"])
        self.paths.append(dest)
        self.assertNotEqual(dest, self.final, "SFTP must never write the final destination")
        self.assertEqual(dest.name, "payload")
        self.assertFalse(dest.exists())
        if self.barrier is not None:
            self.barrier.wait(timeout=5)
        if self.interrupt:
            dest.write_bytes(b"partial")
            return 1, ""
        if self.corrupt:
            dest.write_bytes(b"corrupt")
            return 0, ""
        shutil.copyfile(source, dest)
        return 0, ""

    def publish(self, source):
        try:
            return release.upload(self.target, source, str(self.final))
        except SystemExit:
            return "rejected"

    def test_interrupted_upload_keeps_unique_partial_and_can_retry(self):
        self.interrupt = True
        self.assertEqual(self.publish(self.source), "rejected")
        self.assertFalse(self.final.exists())
        self.assertEqual(self.paths[0].read_bytes(), b"partial")
        self.interrupt = False
        self.assertEqual(self.publish(self.source), str(self.final))
        self.assertEqual(self.final.read_bytes(), self.source.read_bytes())
        self.assertNotEqual(self.paths[0], self.paths[1])
        self.assertEqual(self.publish(self.source), str(self.final))
        self.assertEqual(len(self.paths), 2)

    def test_concurrent_same_digest_reuses_atomic_winner(self):
        self.barrier = threading.Barrier(2)
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(self.publish, (self.source, self.source)))
        self.assertEqual(results, [str(self.final), str(self.final)])
        self.assertEqual(len(set(self.paths)), 2)
        self.assertEqual(self.final.read_bytes(), self.source.read_bytes())

    def test_wrong_remote_digest_never_publishes(self):
        self.corrupt = True
        self.assertEqual(self.publish(self.source), "rejected")
        self.assertFalse(self.final.exists())
        self.assertEqual(self.paths[0].read_bytes(), b"corrupt")

    def test_lost_publication_ack_reuses_already_published_digest(self):
        self.lose_ack = True
        self.assertEqual(self.publish(self.source), "rejected")
        self.assertEqual(self.final.read_bytes(), self.source.read_bytes())
        self.lose_ack = False
        self.assertEqual(self.publish(self.source), str(self.final))
        self.assertEqual(len(self.paths), 1)

    def test_concurrent_conflicting_digest_preserves_winner_and_loser(self):
        other = self.root / "other.tar.gz"
        other.write_bytes(b"different archive")
        self.barrier = threading.Barrier(2)
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(self.publish, (self.source, other)))
        self.assertCountEqual(results, [str(self.final), "rejected"])
        self.assertIn(self.final.read_bytes(), (self.source.read_bytes(), other.read_bytes()))
        retained = [p.read_bytes() for p in self.paths if p.exists()]
        self.assertEqual(len(retained), 1)
        self.assertNotEqual(retained[0], self.final.read_bytes())


if __name__ == "__main__":
    unittest.main()
