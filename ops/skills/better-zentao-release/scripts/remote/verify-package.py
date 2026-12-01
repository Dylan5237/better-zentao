#!/usr/bin/env python3
"""Validate the exact transport archive and boot its packaged server on Linux."""
import argparse
import hashlib
import json
import os
import re
import shutil
import socket
import stat
import subprocess
import sys
import tarfile
from pathlib import Path, PurePosixPath

ROOT_FILES = {"release.json", "package.json"}
ROOT_DIRS = {"dist", "web", "skills", "templates", "node_modules"}


def extract_archive(archive: Path, tree: Path, expected_digest: str | None = None) -> set[str]:
    seen = set()
    files = set()
    tree.mkdir()
    # The published root is traversable by the service account, independent of the verifier's umask.
    tree.chmod(0o755)
    with archive.open("rb") as stream:
        if expected_digest is not None and digest_stream(stream) != expected_digest:
            raise ValueError("archive sha256 mismatch")
        stream.seek(0)
        with tarfile.open(fileobj=stream, mode="r:gz") as package:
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


SMOKE_PROGRAM = r"""
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

function reachesHost(port) {
  return new Promise((resolve) => {
    const client = net.connect(port, '127.0.0.1');
    const finish = (reached) => { client.destroy(); resolve(reached); };
    client.once('connect', () => finish(true));
    client.once('error', (error) => finish(error.code !== 'ECONNREFUSED'));
    client.setTimeout(1500, () => finish(true));
  });
}

function request(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({
      hostname: '127.0.0.1', port, path: pathname, headers: { Host: '127.0.0.1' },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve([res.statusCode, body]));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(2000, () => req.destroy(new Error('health probe timed out')));
  });
}

if (process.getuid() === 0 || await reachesHost(Number(process.argv[2]))) {
  throw new Error('release sandbox did not isolate identity and host network');
}
fs.mkdirSync('/state/data');
fs.writeFileSync('/state/team.json', '{"version":1}');
fs.writeFileSync('/state/server.json', JSON.stringify({
  host: '127.0.0.1', port: 0, externalOrigin: 'http://127.0.0.1',
  allowInsecureHttp: true, dataDir: '/state/data', readOnly: true, notify: { enabled: false },
  instances: { fixture: { name: 'fixture', baseUrl: 'http://127.0.0.1:1', teamConfigPath: '/state/team.json' } },
}));
const child = spawn('/bin/node', ['/app/dist/adapters/cli/bzt.js', 'serve', '--server-config', '/state/server.json'], {
  cwd: '/app', env: { HOME: '/state', PATH: '/bin', NODE_ENV: 'production' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
let spawnError;
child.on('error', (error) => { spawnError = error; });
for (const stream of [child.stdout, child.stderr]) {
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => { output = (output + chunk).slice(-4096); });
}
try {
  let port;
  const deadline = Date.now() + 15000;
  while (!spawnError && child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
    const match = output.match(/http:\/\/127\.0\.0\.1:(\d+)/);
    if (match) { port = Number(match[1]); break; }
    await sleep(100);
  }
  if (!port) throw new Error('packaged server failed to start: ' + (spawnError ?? output.slice(-600)));
  const [healthStatus, healthText] = await request(port, '/healthz');
  const [indexStatus, index] = await request(port, '/');
  const [startupStatus, startupText] = await request(port, '/api/startup');
  const [sessionStatus] = await request(port, '/api/session');
  const health = JSON.parse(healthText);
  const startup = JSON.parse(startupText);
  if (healthStatus !== 200 || health.ok !== true || health.mode !== 'server' ||
      indexStatus !== 200 || !index.toLowerCase().includes('<html') ||
      startupStatus !== 200 || startup.mode !== 'server' || startup.readOnly !== true ||
      sessionStatus !== 401 || child.exitCode !== null) {
    throw new Error('packaged server did not pass isolated HTTP checks');
  }
  console.log('PACKAGE_STARTUP_OK healthz=200 index=200 startup=200 readOnly=true session=401');
} finally {
  child.kill('SIGTERM');
}
"""


def digest_stream(stream) -> str:
    digest = hashlib.sha256()
    for block in iter(lambda: stream.read(65536), b""):
        digest.update(block)
    return digest.hexdigest()


def sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return digest_stream(stream)


def inventory(root: Path) -> dict[str, tuple[int, str | None]]:
    if root.is_symlink() or not root.is_dir():
        raise ValueError("installed release root is not a regular directory")
    entries = {".": (stat.S_IMODE(root.lstat().st_mode), None)}
    pending = [root]
    while pending:
        for entry in pending.pop().iterdir():
            relative = entry.relative_to(root).as_posix()
            metadata = entry.lstat()
            mode = stat.S_IMODE(metadata.st_mode)
            if stat.S_ISDIR(metadata.st_mode):
                entries[relative] = (mode, None)
                pending.append(entry)
            elif stat.S_ISREG(metadata.st_mode) and metadata.st_nlink == 1:
                entries[relative] = (mode, sha256(entry))
            else:
                raise ValueError(f"unsupported installed entry: {relative}")
    return entries


def verify_installed(tree: Path, installed: Path, record: Path, release: str, source: str, digest: str) -> None:
    if record.is_symlink() or not record.is_file():
        raise ValueError("current release lacks a regular deployment record")
    deployment = json.loads(record.read_text(encoding="utf-8"))
    expected = {
        "release": release,
        "sourceSha": source,
        "archiveSha256": digest,
        "status": "active",
        "backupDir": str(record.parent / "backups" / f"{release}-before"),
    }
    if not isinstance(deployment, dict) or any(deployment.get(key) != value for key, value in expected.items()):
        raise ValueError("current deployment record differs from the verified archive")
    archive_entries = inventory(tree)
    installed_entries = inventory(installed)
    if installed_entries != archive_entries:
        for name in sorted(archive_entries.keys() | installed_entries.keys()):
            if name not in archive_entries or name not in installed_entries or archive_entries[name] != installed_entries[name]:
                raise ValueError(f"installed release differs from the verified archive: {name}")
    print(f"INSTALLED_ARCHIVE_OK release={release} archiveSha256={digest}", flush=True)


def smoke(tree: Path, node: Path) -> None:
    if os.geteuid() != 0:
        raise ValueError("package startup requires the system systemd sandbox")
    root = tree.parent / "sandbox"
    for directory in ("app", "bin", "state"):
        (root / directory).mkdir(parents=True)
    shutil.copy2(node, root / "bin/node")
    # Discover only the shared objects of the trusted, installed Node binary.
    system_env = {"PATH": os.defpath, "LC_ALL": "C.UTF-8"}
    listing = subprocess.check_output(["ldd", str(node)], text=True, env=system_env)
    if "not found" in listing:
        raise ValueError("isolated Node runtime has missing shared libraries")
    for library in re.findall(r"(/[^\s]+)\s+\(", listing):
        destination = root / library.lstrip("/")
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(library, destination)
    (root / "probe.mjs").write_text(SMOKE_PROGRAM, encoding="utf-8")
    settings = (
        f"RootDirectory={root}",
        f"BindReadOnlyPaths={tree}:/app",
        "ProtectSystem=strict",
        "TemporaryFileSystem=/state:rw,size=64M,mode=1777,nosuid,nodev,noexec",
        "ReadWritePaths=/state",
        "MountAPIVFS=no",
        "InaccessiblePaths=-/proc -/sys -/run",
        "PrivateNetwork=yes",
        "PrivateDevices=yes",
        "DynamicUser=yes",
        "NoNewPrivileges=yes",
        "CapabilityBoundingSet=",
        "RestrictNamespaces=yes",
        "RestrictAddressFamilies=AF_INET AF_INET6",
        "UnsetEnvironment=NODE_OPTIONS NODE_PATH LD_PRELOAD LD_LIBRARY_PATH",
        "RuntimeMaxSec=30",
        "TimeoutStopSec=5",
    )
    # The private namespace must also fail to reach a real host-loopback listener.
    with socket.socket() as sentinel:
        sentinel.bind(("127.0.0.1", 0))
        sentinel.listen()
        command = ["systemd-run", "--quiet", "--wait", "--pipe", "--collect"]
        command.extend(f"--property={setting}" for setting in settings)
        command.extend(("/bin/node", "/probe.mjs", str(sentinel.getsockname()[1])))
        process = subprocess.run(command, capture_output=True, text=True, timeout=45, env=system_env)
    output = process.stdout + process.stderr
    if process.returncode or "PACKAGE_STARTUP_OK" not in process.stdout:
        raise ValueError(f"isolated package startup failed ({process.returncode}): {output.strip()[-1600:]}")
    print(process.stdout.strip(), flush=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("archive", type=Path)
    parser.add_argument("tree", type=Path)
    parser.add_argument("release")
    parser.add_argument("source_sha")
    parser.add_argument("node", type=Path)
    parser.add_argument("archive_sha256")
    parser.add_argument("--installed", type=Path)
    parser.add_argument("--deployment", type=Path)
    args = parser.parse_args()
    if (args.installed is None) != (args.deployment is None):
        parser.error("--installed and --deployment must be provided together")
    os.umask(0o022)
    try:
        files = extract_archive(args.archive, args.tree, args.archive_sha256)
        verify_manifest(args.tree, files, args.release, args.source_sha)
        if args.installed is not None:
            verify_installed(args.tree, args.installed, args.deployment, args.release, args.source_sha, args.archive_sha256)
        smoke(args.tree, args.node)
    except (OSError, ValueError, KeyError, tarfile.TarError, subprocess.SubprocessError) as error:
        sys.exit(f"ERROR: {error}")


if __name__ == "__main__":
    main()
