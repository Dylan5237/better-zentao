#!/usr/bin/env python3
"""Validate the exact transport archive and boot its packaged server on Linux."""
import hashlib
import http.client
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from pathlib import Path, PurePosixPath

ROOT_FILES = {"release.json", "package.json"}
ROOT_DIRS = {"dist", "web", "skills", "templates", "node_modules"}


def extract_archive(archive: Path, tree: Path) -> set[str]:
    seen = set()
    files = set()
    tree.mkdir()
    with tarfile.open(archive, "r:gz") as package:
        for entry in package:
            name = entry.name
            path = PurePosixPath(name)
            if (
                not path.parts
                or path.is_absolute()
                or path.as_posix() != name
                or "\\" in name
                or any(c in name for c in "\r\n\t")
                or any(p in {"..", ".git", ".env"} or p.startswith(".env.") for p in path.parts)
                or entry.type not in {tarfile.DIRTYPE, tarfile.REGTYPE, tarfile.AREGTYPE}
                or entry.sparse is not None
                or name in seen
            ):
                raise ValueError(f"unsafe archive entry: {name!r}")
            root = path.parts[0]
            if not (root in ROOT_DIRS or root in ROOT_FILES and len(path.parts) == 1 and entry.isreg()):
                raise ValueError(f"unexpected archive path: {name!r}")
            if (len(path.parts) == 1 and root in ROOT_DIRS and not entry.isdir()) or path.suffix.lower() == ".node":
                raise ValueError(f"unsupported archive path: {name!r}")
            seen.add(name)
            destination = tree.joinpath(*path.parts)
            if entry.isdir():
                destination.mkdir(parents=True, exist_ok=True)
            else:
                destination.parent.mkdir(parents=True, exist_ok=True)
                with package.extractfile(entry) as source, destination.open("xb") as output:
                    shutil.copyfileobj(source, output)
                files.add(name)
    return files


def verify_manifest(tree: Path, files: set[str], release: str, source_sha: str) -> None:
    manifest = json.loads((tree / "release.json").read_text(encoding="utf-8"))
    if manifest.get("release") != release or manifest.get("sourceSha") != source_sha:
        raise ValueError("manifest release or source mismatch")
    expected = {name for name in files - {"release.json"} if not name.startswith("node_modules/")}
    hashes = manifest.get("files")
    required = {"package.json", "dist/adapters/cli/bzt.js", "web/index.html"}
    if not isinstance(hashes, dict) or hashes.keys() != expected or not required.issubset(expected):
        raise ValueError("manifest file inventory mismatch")
    for name, expected_hash in hashes.items():
        actual = hashlib.sha256((tree / name).read_bytes()).hexdigest()
        if actual != expected_hash:
            raise ValueError(f"manifest hash mismatch: {name}")
    print(f"MANIFEST_OK files={len(hashes)} release={release} sourceSha={source_sha}", flush=True)


def request(port: int, path: str) -> tuple[int, bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        conn.request("GET", path, headers={"Host": "127.0.0.1"})
        response = conn.getresponse()
        return response.status, response.read()
    finally:
        conn.close()


def smoke(tree: Path, node: Path) -> None:
    with tempfile.TemporaryDirectory(prefix="smoke-", dir=tree.parent) as temporary:
        home = Path(temporary)
        data = home / "data"
        data.mkdir()
        team = home / "team.json"
        team.write_text('{"version":1}\n', encoding="utf-8")
        server = home / "server.json"
        server.write_text(json.dumps({
            "host": "127.0.0.1", "port": 0, "externalOrigin": "http://127.0.0.1",
            "allowInsecureHttp": True, "dataDir": str(data), "readOnly": True, "notify": {"enabled": False},
            "instances": {"fixture": {"name": "fixture", "baseUrl": "http://127.0.0.1:1", "teamConfigPath": str(team)}},
        }), encoding="utf-8")
        identity = {}
        if os.geteuid() == 0:
            import pwd

            account = pwd.getpwnam("better-zentao")
            os.chown(tree.parent, 0, account.pw_gid)
            tree.parent.chmod(0o750)
            for path in (home, data):
                os.chown(path, account.pw_uid, account.pw_gid)
            identity = {"user": account.pw_uid, "group": account.pw_gid, "extra_groups": []}
        log = home / "server.log"
        with log.open("wb") as output, subprocess.Popen(
            [str(node), str(tree / "dist/adapters/cli/bzt.js"), "serve", "--server-config", str(server)],
            cwd=tree, env={"PATH": os.defpath, "HOME": str(home), "NODE_ENV": "production"},
            stdout=output, stderr=subprocess.STDOUT, **identity,
        ) as process:
            try:
                deadline = time.monotonic() + 15
                port = None
                while time.monotonic() < deadline:
                    text = log.read_text(encoding="utf-8", errors="replace")
                    match = re.search(r"http://127\.0\.0\.1:(\d+)", text)
                    if match is not None:
                        port = int(match[1])
                        break
                    if process.poll() is not None:
                        break
                    time.sleep(0.1)
                if port is None:
                    raise ValueError(f"packaged server failed to start: {log.read_text(encoding='utf-8', errors='replace').strip()[-600:]}")
                health_status, health = request(port, "/healthz")
                index_status, index = request(port, "/")
                startup_status, startup = request(port, "/api/startup")
                session_status, _ = request(port, "/api/session")
                startup = json.loads(startup)
                if not (
                    health_status == index_status == startup_status == 200
                    and json.loads(health) == {"ok": True, "mode": "server"}
                    and b"<html" in index.lower()
                    and startup.get("mode") == "server" and startup.get("readOnly") is True
                    and session_status == 401 and process.poll() is None
                ):
                    raise ValueError("packaged server did not pass isolated HTTP checks")
            finally:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait()
        print("PACKAGE_STARTUP_OK healthz=200 index=200 startup=200 readOnly=true session=401", flush=True)


def main() -> None:
    archive, tree, release, source_sha, node = sys.argv[1:]
    tree = Path(tree)
    os.umask(0o022)
    try:
        files = extract_archive(Path(archive), tree)
        verify_manifest(tree, files, release, source_sha)
        smoke(tree, Path(node))
    except (OSError, ValueError, KeyError, tarfile.TarError) as error:
        sys.exit(f"ERROR: {error}")


if __name__ == "__main__":
    main()
