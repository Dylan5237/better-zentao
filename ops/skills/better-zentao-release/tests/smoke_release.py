#!/usr/bin/env python3
"""Exercise the Linux release gate with the actual distribution archive."""
import argparse
import hashlib
import importlib.util
import io
import json
import os
import shutil
import socket
import subprocess
import tarfile
import tempfile
from datetime import date
from pathlib import Path, PurePosixPath

SKILL = Path(__file__).resolve().parents[1]
DEPLOY = SKILL / "scripts/remote/deploy.sh"


def run_gate(archive: Path, node: Path, collision: str | None = None, installed: str | None = None) -> subprocess.CompletedProcess:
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
        if installed is not None:
            tree = root / "releases" / manifest["release"]
            tree.mkdir(parents=True)
            subprocess.run(["tar", "-xzf", str(archive.resolve()), "-C", str(tree)], check=True)
            (root / "current").symlink_to(tree, target_is_directory=True)
            if installed != "missing-record":
                (root / "deployment.json").write_text(json.dumps({
                    "release": manifest["release"], "sourceSha": manifest["sourceSha"],
                    "archiveSha256": "0" * 64 if installed == "wrong-digest" else digest,
                    "status": "active", "backupDir": str(root / "backups" / (manifest["release"] + "-before")),
                }))
            dependency = tree / "node_modules/zod-to-json-schema/package.json"
            if installed in {"missing-runtime", "linked-runtime"}:
                dependency.unlink()
                if installed == "linked-runtime":
                    dependency.symlink_to(tree / "package.json")
            elif installed == "changed-runtime":
                dependency.write_text("{}")
            elif installed == "extra-runtime":
                (tree / "node_modules/extra.js").write_text("unexpected")
            elif installed == "permissions":
                dependency.chmod(0o600)
            elif installed == "root-permissions":
                tree.chmod(0o700)
        privilege = [] if os.geteuid() == 0 else ["sudo", "-n", "--"]
        return subprocess.run(
            [
                *privilege, "bash", str(DEPLOY), "--app-root", str(root),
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



def check_existing(archive: Path, node: Path) -> None:
    valid = run_gate(archive, node, installed="valid")
    if valid.returncode or "CHECK_ALREADY_DEPLOYED" not in valid.stdout:
        raise SystemExit(f"Valid installed archive rejected:\n{valid.stdout}{valid.stderr}")
    for drift in ("missing-record", "wrong-digest", "missing-runtime", "changed-runtime", "extra-runtime", "linked-runtime", "permissions", "root-permissions"):
        run = run_gate(archive, node, installed=drift)
        if not run.returncode or "CHECK_ALREADY_DEPLOYED" in run.stdout or "CHECK_READY" in run.stdout:
            raise SystemExit(f"Installed release drift accepted: {drift}\n{run.stdout}{run.stderr}")
    print("PACKAGE_CURRENT_RECORD_AND_ALL_RUNTIME_BYTES_VERIFIED")


def check_isolation(archive: Path, node: Path, scratch: Path) -> None:
    target = scratch / "isolation.tar.gz"
    with tempfile.TemporaryDirectory(prefix="bzt-host-canary-", dir="/tmp") as temporary:
        host_fixture = Path(temporary)
        host_fixture.chmod(0o755)
        mock_config = host_fixture / "formal-config.json"
        mock_data = host_fixture / "formal-data.db"
        mock_config.write_text("synthetic")
        mock_data.write_text("untouched")
        mock_config.chmod(0o644)
        mock_data.chmod(0o666)
        entry = "dist/adapters/cli/bzt.js"
        with socket.socket() as host, tarfile.open(archive, "r:gz") as source:
            host.bind(("127.0.0.1", 0))
            host.listen()
            canary = """
    const fs = await import('node:fs');
    const net = await import('node:net');
    let read = false, write = false, changedPackage = false;
    try { fs.readFileSync(%s); read = true; } catch {}
    try { fs.writeFileSync(%s, 'changed'); write = true; } catch {}
    try { fs.writeFileSync(new URL('../../../package.json', import.meta.url), 'changed'); changedPackage = true; } catch {}
    const reached = await new Promise((resolve) => {
      const client = net.connect(%d, '127.0.0.1');
      const done = (open) => { client.destroy(); resolve(open); };
      client.once('connect', () => done(true));
      client.once('error', () => done(false));
      client.setTimeout(1000, () => done(false));
    });
    if (read || write || changedPackage || reached || process.getuid() === 0)
      throw new Error('synthetic host resources accessible');
    """ % (json.dumps(str(mock_config)), json.dumps(str(mock_data)), host.getsockname()[1])
            initial = source.extractfile(entry).read().decode()
            first, rest = initial.split("\n", 1)
            changed = (first + "\n" + canary + rest).encode()
            manifest = json.load(source.extractfile("release.json"))
            manifest["files"][entry] = hashlib.sha256(changed).hexdigest()
            manifest_data = json.dumps(manifest).encode()
            with tarfile.open(target, "w:gz") as edited:
                for item in source.getmembers():
                    if item.name in {"release.json", entry}:
                        data = changed if item.name == entry else manifest_data
                        item.size = len(data)
                        edited.addfile(item, io.BytesIO(data))
                    else:
                        edited.addfile(item, source.extractfile(item) if item.isfile() else None)
            check_archive(target, node)
        if mock_data.read_text() != "untouched":
            raise SystemExit("Sandbox wrote synthetic host data")
        print("PACKAGE_OS_SANDBOX_DENIED_HOST_READ_WRITE_AND_LOOPBACK")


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
        check_existing(archive, node)
        check_isolation(archive, node, scratch)


def main() -> None:
    parser = argparse.ArgumentParser()
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--archive", type=Path)
    source.add_argument("--checkout", type=Path)
    parser.add_argument("--regression", choices=("installed", "isolation"))
    parser.add_argument("--node", type=Path, default=Path(shutil.which("node") or "node"))
    args = parser.parse_args()
    if args.archive and args.regression == "installed":
        check_existing(args.archive, args.node)
    elif args.archive and args.regression == "isolation":
        with tempfile.TemporaryDirectory(prefix="bzt-isolation-case-") as temporary:
            check_isolation(args.archive, args.node, Path(temporary))
    elif args.archive:
        check_archive(args.archive, args.node)
    else:
        build_and_check(args.checkout.resolve(), args.node)


if __name__ == "__main__":
    main()
