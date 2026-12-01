#!/usr/bin/env python3
"""Exercise the Linux release gate with the actual distribution archive."""
import argparse
import hashlib
import importlib.util
import json
import shutil
import subprocess
import tarfile
import tempfile
from datetime import date
from pathlib import Path, PurePosixPath

SKILL = Path(__file__).resolve().parents[1]
DEPLOY = SKILL / "scripts/remote/deploy.sh"


def run_gate(archive: Path, node: Path, collision: str | None = None) -> subprocess.CompletedProcess:
    with tarfile.open(archive, "r:gz") as package:
        manifest = json.load(package.extractfile("release.json"))
    with tempfile.TemporaryDirectory(prefix="bzt-release-smoke-") as temporary:
        root = Path(temporary)
        runtime = root / "runtime/node/bin"
        runtime.mkdir(parents=True)
        (runtime / "node").symlink_to(node.resolve(strict=True))
        if collision is not None:
            (root / collision.format(release=manifest["release"])).mkdir(parents=True)
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        return subprocess.run(
            [
                "bash", str(DEPLOY), "--app-root", str(root),
                "--archive", str(archive.resolve()), "--sha256", digest,
                "--release", manifest["release"], "--source-sha", manifest["sourceSha"], "--check",
            ],
            capture_output=True, text=True,
        )


def check_archive(archive: Path, node: Path) -> None:
    run = run_gate(archive, node)
    output = run.stdout + run.stderr
    print(output, end="")
    if run.returncode or "PACKAGE_STARTUP_OK" not in output or "CHECK_READY" not in output:
        raise SystemExit("Linux release gate did not establish packaged server startup")


def check_rejections(archive: Path, node: Path, scratch: Path) -> None:
    broken = scratch / "broken.tar.gz"
    with tarfile.open(archive, "r:gz") as good, tarfile.open(broken, "w:gz") as bad:
        for item in good:
            if "zod-to-json-schema" not in PurePosixPath(item.name).parts:
                bad.addfile(item, good.extractfile(item) if item.isfile() else None)
    run = run_gate(broken, node)
    if run.returncode == 0 or "packaged server failed to start" not in run.stderr or "CHECK_READY" in run.stdout:
        raise SystemExit(f"Missing production module was not rejected at startup:\n{run.stdout}{run.stderr}")
    print("PACKAGE_MISSING_DEPENDENCY_REJECTED")
    for collision in ("releases/{release}", "backups/{release}-before"):
        run = run_gate(archive, node, collision)
        if run.returncode == 0 or "release or before-backup already exists" not in run.stderr:
            raise SystemExit(f"Existing release or backup was not protected: {collision}")
    print("PACKAGE_RELEASE_ID_COLLISIONS_REJECTED")


def build_and_check(checkout: Path, node: Path) -> None:
    spec = importlib.util.spec_from_file_location("bzt_release", SKILL / "scripts/bzt_release.py")
    release = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(release)
    sha = subprocess.check_output(["git", "-C", str(checkout), "rev-parse", "HEAD"], text=True).strip()
    release_id = f"{date.today():%Y%m%d}-{sha[:8]}"
    with tempfile.TemporaryDirectory(prefix="bzt-ci-package-") as temporary:
        scratch = Path(temporary)
        first = release.package_checkout(checkout, scratch / "first", release_id, sha)
        second = release.package_checkout(checkout, scratch / "second", release_id, sha)
        if first["sha256"] != second["sha256"]:
            raise SystemExit("Repeated lockfile builds produced different archive bytes")
        print(f"PACKAGE_REPRODUCIBLE sha256={first['sha256']}")
        archive = Path(first["archive"])
        check_archive(archive, node)
        check_rejections(archive, node, scratch)


def main() -> None:
    parser = argparse.ArgumentParser()
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--archive", type=Path)
    source.add_argument("--checkout", type=Path)
    parser.add_argument("--node", type=Path, default=Path(shutil.which("node") or "node"))
    args = parser.parse_args()
    if args.archive:
        check_archive(args.archive, args.node)
    else:
        build_and_check(args.checkout.resolve(), args.node)


if __name__ == "__main__":
    main()
