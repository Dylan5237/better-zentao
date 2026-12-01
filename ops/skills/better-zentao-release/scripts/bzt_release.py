#!/usr/bin/env python3
"""better-zentao Server 1.0 release orchestrator.

All orchestration logic lives in Python; remote operations go through
linux-server-ops's invoke-with-local-credentials.ps1 + Invoke-BztRemote.ps1.
Real target host, hostKeyMd5, and paths are loaded from local target.json
outside the Git repository.

Subcommands:
  probe       read-only inspection of host, service, nginx, config, and health
  verify      read-only external HTTPS health, startup, and auth-guard verification
  logs        read-only systemd journal and nginx error log diagnostics
  build       build + package an immutable archive from a merged origin/main commit
  bootstrap   first-time host setup (user, dirs, Node 24, TLS, systemd, nginx, configs)
  backup      standalone backup of data (SQLite-consistent), config, and active release
  release     build/upload/check (stops at READY); with --confirm DEPLOY_BZT, switch + readback
  rollback    restore a previous release from a backup directory (requires --confirm ROLLBACK_BZT)
"""
import argparse
import datetime
import gzip
import hashlib
import json
import os
import re
import shlex
import shutil
import ssl
import stat
import subprocess
import sys
import tarfile
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

SKILL_ROOT = Path(__file__).resolve().parent.parent
SHIM = SKILL_ROOT / "scripts" / "Invoke-BztRemote.ps1"
REMOTE = SKILL_ROOT / "scripts" / "remote"
POWERSHELL = "powershell"
DEFAULT_TARGET_FILE = Path.home() / ".config" / "better-zentao-release" / "target.json"

RELEASE_RE = re.compile(r"^[0-9]{8}-[a-f0-9]{7,40}$")
SHA40_RE = re.compile(r"^[a-f0-9]{40}$")
SHA256_RE = re.compile(r"^[a-f0-9]{64}$")
TAG_RE = re.compile(r"^[A-Za-z0-9._-]{1,80}$")
SAFE_POSIX_PATH_RE = re.compile(r"^/[A-Za-z0-9._/-]+$")
SAFE_UNIT_RE = re.compile(r"^[A-Za-z0-9._@-]{1,128}$")
SAFE_HOST_RE = re.compile(r"^[A-Za-z0-9.-]{1,253}$")


def die(msg: str) -> None:
    print(f"ERROR: {msg}", file=sys.stderr)
    sys.exit(1)


def _validate_posix_path(value: str, name: str) -> str:
    if not SAFE_POSIX_PATH_RE.match(value) or ".." in value.split("/"):
        die(f"invalid {name}: {value}")
    return value.rstrip("/") or "/"


def _validate_port(value, name: str) -> int:
    try:
        port = int(value)
    except (TypeError, ValueError):
        die(f"invalid {name}: {value}")
    if port < 1 or port > 65535:
        die(f"port out of range for {name}: {port}")
    return port


def load_target(target_path: str | None) -> dict:
    p = Path(target_path or os.environ.get("BZT_RELEASE_TARGET") or DEFAULT_TARGET_FILE)
    if not p.is_file():
        die(f"target config not found: {p} (copy config/target.example.json there first)")
    data = json.loads(p.read_text(encoding="utf-8"))
    for k in ("host", "hostKeyMd5", "httpsUrl", "wrapperPath"):
        if not data.get(k):
            die(f"target config missing required key: {k}")
    if not SAFE_HOST_RE.match(str(data["host"])):
        die(f"invalid target host: {data['host']}")
    data["sshUser"] = str(data.get("sshUser") or "root")
    if not SAFE_UNIT_RE.match(data["sshUser"]):
        die(f"invalid sshUser: {data['sshUser']}")
    data["appRoot"] = _validate_posix_path(str(data.get("appRoot") or "/opt/better-zentao"), "appRoot")
    data["serviceName"] = str(data.get("serviceName") or "better-zentao.service")
    if not SAFE_UNIT_RE.match(data["serviceName"]):
        die(f"invalid serviceName: {data['serviceName']}")
    data["nginxSiteName"] = str(data.get("nginxSiteName") or "better-zentao")
    if not SAFE_UNIT_RE.match(data["nginxSiteName"]):
        die(f"invalid nginxSiteName: {data['nginxSiteName']}")
    data["backendPort"] = _validate_port(data.get("backendPort", 17330), "backendPort")
    data["httpsPort"] = _validate_port(data.get("httpsPort", 17443), "httpsPort")
    data.setdefault("allowedKeys", "FUXI_SSH_PASSWORD,FUXI_USERNAME,FUXI_PASSWORD")
    data.setdefault("requiredKey", "FUXI_SSH_PASSWORD")
    data.setdefault("plinkPath", r"C:\Program Files (x86)\PuTTY\plink.exe")
    data.setdefault("pscpPath", r"C:\Program Files (x86)\PuTTY\pscp.exe")
    data.setdefault("sshKeyPath", "")
    data["httpsUrl"] = str(data["httpsUrl"]).rstrip("/")
    if not data["httpsUrl"].startswith("https://"):
        die(f"httpsUrl must start with https://: {data['httpsUrl']}")
    return data


def _runner(command: str) -> str:
    fd, path = tempfile.mkstemp(suffix=".sh", prefix="bzt-runner-")
    with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
        f.write("#!/usr/bin/env bash\nset -euo pipefail\n" + command + "\n")
    return path


def _quote_cmd(parts: list[str]) -> str:
    return " ".join(shlex.quote(str(x)) for x in parts)


def remote(target: dict, action: str, file_path: str | Path, remote_path: str | None = None, capture: bool = False):
    params = {
        "action": action,
        "host": target["host"],
        "user": target["sshUser"],
        "hostKeyMd5": target["hostKeyMd5"],
        "plinkPath": target["plinkPath"],
        "pscpPath": target["pscpPath"],
        "sshKeyPath": target.get("sshKeyPath", ""),
        "requiredKey": target["requiredKey"],
        "file": str(file_path),
        "remotePath": remote_path,
    }
    fd, pj = tempfile.mkstemp(suffix=".json", prefix="bzt-params-")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(params, f)
    cmd = [
        POWERSHELL, "-NoProfile", "-ExecutionPolicy", "Bypass",
        "-File", str(target["wrapperPath"]),
        "-ScriptPath", str(SHIM),
        "-ArgumentList", pj,
        "-AllowedKey", target["allowedKeys"],
        "-InjectKey", target["requiredKey"],
        "-RequiredKey", target["requiredKey"],
    ]
    try:
        if capture:
            r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
            output = [r.stdout]
            for line in r.stderr.splitlines(keepends=True):
                if line.rstrip("\r\n") in ("BZT_REMOTE_AUTH=key", "BZT_REMOTE_AUTH=pwfile"):
                    sys.stderr.write(line)
                else:
                    output.append(line)
            return r.returncode, "".join(output)
        r = subprocess.run(cmd)
        return r.returncode, ""
    finally:
        if os.path.exists(pj):
            os.unlink(pj)


def normalize_shell_script(source: Path, destination: Path) -> None:
    destination.write_text(source.read_text(encoding="utf-8-sig"), encoding="utf-8", newline="\n")


def upload(
    target: dict, local_path: str | Path, remote_path: str | None = None, *, expected_sha256: str | None = None,
) -> str:
    source = Path(local_path)
    with tempfile.TemporaryDirectory(prefix="bzt-upload-") as tmp:
        if source.suffix.lower() == ".sh":
            normalized = Path(tmp) / source.name
            normalize_shell_script(source, normalized)
            source = normalized
        digest = sha256_file(source)
        if expected_sha256 is not None and digest != expected_sha256:
            die("upload source no longer matches the trusted archive sha256")
        incoming = target["appRoot"] + "/incoming"
        label = re.sub(r"[^A-Za-z0-9._-]", "_", source.name)
        final = _validate_posix_path(remote_path or f"{incoming}/{digest}-{label}", "upload path")
        if final.rsplit("/", 1)[0] != incoming:
            die("upload path must be a direct child of incoming")

        variables = "\n".join((f"final={shlex.quote(final)}", f"digest={digest}"))
        match = r"""
same_digest() {
  [[ -f "$1" && ! -L "$1" ]] &&
    [[ "$(sha256sum -- "$1")" == "$digest  $1" ]]
}
"""
        incoming_path = shlex.quote(incoming)
        prepare = f"""
{variables}
{match}
[[ -d {incoming_path} && ! -L {incoming_path} ]]
if [[ -e "$final" || -L "$final" ]]; then
  if same_digest "$final"; then echo REUSED; else echo CONFLICT; exit 1; fi
else
  mktemp -d -- {incoming_path}/.bzt-upload.XXXXXXXX
fi
"""
        rc, response = run_remote_cmd(target, prepare, capture=True)
        staging = response.strip()
        if rc == 0 and staging == "REUSED":
            return final
        pattern = re.escape(incoming) + r"/\.bzt-upload\.[A-Za-z0-9]+"
        if rc or not re.fullmatch(pattern, staging):
            die(f"could not reserve upload staging for {final}: {staging}")

        partial = staging + "/payload"
        rc, _ = remote(target, "upload", source, remote_path=partial, capture=True)
        if rc:
            die(f"upload interrupted; staging retained: {staging}")
        publish = f"""
{variables}
{match}
staging={shlex.quote(staging)}
partial="$staging/payload"
if ! same_digest "$partial"; then echo BAD_SHA256; exit 1; fi
chmod 0400 -- "$partial"
# A hard link publishes the fully verified inode atomically, without replacement.
if ln -T -- "$partial" "$final" 2>/dev/null; then
  echo PUBLISHED
elif same_digest "$final"; then
  echo REUSED
else
  echo CONFLICT
  exit 1
fi
rm -- "$partial"
rmdir -- "$staging"
"""
        rc, response = run_remote_cmd(target, publish, capture=True)
        if rc or response.strip() not in {"PUBLISHED", "REUSED"}:
            die(f"upload publication unconfirmed; inspect {final} and {staging}: {response.strip()}")
        return final


def run_remote_cmd(target: dict, command: str, capture: bool = False):
    runner = _runner(command)
    try:
        return remote(target, "run", runner, capture=capture)
    finally:
        if os.path.exists(runner):
            os.unlink(runner)


def git(repo: Path, *args: str):
    r = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, encoding="utf-8", errors="replace")
    return r.returncode, r.stdout.strip(), r.stderr.strip()


def verify_origin_main_ancestor(repo: Path, commit_ref: str) -> str:
    rc, _, err = git(repo, "fetch", "-q", "origin")
    if rc != 0:
        die(f"git fetch failed: {err}")
    rc, sha, _ = git(repo, "rev-parse", f"{commit_ref}^{{commit}}")
    if rc != 0 or not SHA40_RE.match(sha):
        die(f"cannot resolve commit: {commit_ref}")
    rc, _, _ = git(repo, "merge-base", "--is-ancestor", sha, "origin/main")
    if rc != 0:
        die(f"commit is not merged into origin/main: {sha}")
    return sha


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def is_link(path: Path) -> bool:
    metadata = path.lstat()
    return stat.S_ISLNK(metadata.st_mode) or bool(
        getattr(metadata, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
    )


def pnpm(worktree: Path, *args: str) -> None:
    launcher = "corepack.cmd" if os.name == "nt" else "corepack"
    command = [launcher, "pnpm", *args]
    if subprocess.run(command, cwd=worktree).returncode != 0:
        die(f"corepack pnpm {' '.join(args)} failed")


def collect_members(path: Path, name: str, entries: dict[str, Path]) -> None:
    if path.name in {".bin", ".pnpm", ".modules.yaml", ".pnpm-workspace-state-v1.json"}:
        return
    if path.name in {".git", ".env"} or path.name.startswith(".env.") or "\\" in name:
        die(f"forbidden entry in release: {name}")
    if is_link(path) or not (path.is_file() or path.is_dir()):
        die(f"unsupported entry in release: {name}")
    if path.is_file() and path.suffix.lower() == ".node":
        die(f"unexpected native binary in release: {name}")
    entries[name] = path
    if path.is_dir():
        for child in sorted(path.iterdir()):
            collect_members(child, f"{name}/{child.name}", entries)


def write_archive(archive_path: Path, entries: dict[str, Path], timestamp: int) -> None:
    def normalize(member: tarfile.TarInfo) -> tarfile.TarInfo:
        member.uid = member.gid = 0
        member.uname = member.gname = ""
        member.mtime = timestamp
        member.mode = 0o755 if member.isdir() else 0o644
        return member

    # An existing artifact is immutable, including a prior failed candidate.
    stream = archive_path.open("xb")
    try:
        with stream, gzip.GzipFile(fileobj=stream, filename="", mode="wb", mtime=0) as compressed:
            with tarfile.open(fileobj=compressed, mode="w", dereference=True) as archive:
                for name, path in entries.items():
                    archive.add(path, arcname=name, recursive=False, filter=normalize)
    except BaseException:
        archive_path.unlink(missing_ok=True)
        raise


def package_checkout(worktree: Path, out_dir: Path, release_id: str, sha: str) -> dict:
    """Build one immutable archive. Production callers must verify origin/main first."""
    if not RELEASE_RE.fullmatch(release_id) or not SHA40_RE.fullmatch(sha):
        die("invalid package identity")
    archive_path = out_dir / f"bzt-release-{release_id}.tar.gz"
    if archive_path.exists():
        die(f"release archive already exists: {archive_path}")
    rc, commit_time, _ = git(worktree, "show", "-s", "--format=%ct", sha)
    if rc != 0 or not commit_time.isdecimal():
        die("could not resolve source commit timestamp")
    timestamp = int(commit_time)
    dependencies = worktree / "node_modules"
    if dependencies.exists() and is_link(dependencies):
        die("release worktree must have its own dependencies")
    pnpm(worktree, "install", "--frozen-lockfile")
    pnpm(worktree, "run", "build")

    with tempfile.TemporaryDirectory(prefix="bzt-prod-") as temporary:
        staging = Path(temporary)
        for filename in ("package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"):
            shutil.copyfile(worktree / filename, staging / filename)
        # Hoisted node_modules is a portable physical tree. Dereferencing pnpm's
        # default layout instead would move a module away from its dependencies.
        pnpm(staging, "install", "--prod", "--frozen-lockfile", "--ignore-scripts", "--config.node-linker=hoisted")
        entries: dict[str, Path] = {}
        for name in ("package.json", "dist", "web", "skills", "templates"):
            src = worktree / name
            if src.exists():
                collect_members(src, name, entries)
        collect_members(staging / "node_modules", "node_modules", entries)
        files = {
            name: sha256_file(path)
            for name, path in entries.items()
            if not name.startswith("node_modules/") and path.is_file()
        }
        node_ver = subprocess.check_output(["node", "--version"], text=True).strip()
        manifest = {
            "release": release_id,
            "sourceSha": sha,
            "sourceCommittedAt": datetime.datetime.fromtimestamp(timestamp, datetime.timezone.utc).isoformat(),
            "buildNodeVersion": node_ver,
            "files": files,
        }
        manifest_path = staging / "release.json"
        manifest_path.write_bytes((json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
        entries["release.json"] = manifest_path
        out_dir.mkdir(parents=True, exist_ok=True)
        write_archive(archive_path, entries, timestamp)
    return {
        "release": release_id,
        "sourceSha": sha,
        "archive": str(archive_path.resolve()),
        "sha256": sha256_file(archive_path),
        "manifestFileCount": len(files),
        "worktree": str(worktree.resolve()),
    }


def build_release(repo: Path, commit: str, date_str: str) -> dict:
    sha = verify_origin_main_ancestor(repo, commit)
    sha8 = sha[:8]
    release_id = f"{date_str}-{sha8}"
    worktree = repo / ".worktrees" / f"bzt-release-{sha8}"
    if worktree.exists():
        rc, head, _ = git(worktree, "rev-parse", "HEAD")
        if rc != 0 or head != sha:
            die(f"worktree sha mismatch: {worktree} at {head}, expected {sha}")
        rc, status, _ = git(worktree, "status", "--porcelain")
        if rc != 0 or status:
            die(f"worktree dirty: {worktree}")
    else:
        rc, _, err = git(repo, "worktree", "add", "--detach", str(worktree), sha)
        if rc != 0:
            die(f"git worktree add failed: {err}")

    out_dir = repo / "artifacts" / "bzt-release" / release_id
    receipt = out_dir / "build.json"
    if receipt.exists():
        die(f"release build receipt already exists: {receipt}")
    print(f"[build] compiling {release_id} in {worktree} ...", flush=True)
    result = package_checkout(worktree, out_dir, release_id, sha)
    result["sourceOnMain"] = True
    result["builtAt"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    with receipt.open("x", encoding="utf-8") as stream:
        stream.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    return result


def https_readback(target: dict, require_read_only: bool = True) -> dict:
    ctx = ssl._create_unverified_context()
    base = target["httpsUrl"]

    def fetch(path: str):
        req = urllib.request.Request(f"{base}{path}")
        try:
            with urllib.request.urlopen(req, timeout=15, context=ctx) as resp:
                return resp.status, resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode("utf-8", errors="replace")

    st_h, body_h = fetch("/healthz")
    if st_h != 200 or '"ok":true' not in body_h or '"mode":"server"' not in body_h:
        die(f"HTTPS /healthz failed: status={st_h} body={body_h[:200]}")

    st_idx, body_idx = fetch("/")
    if st_idx != 200 or "<html" not in body_idx.lower():
        die(f"HTTPS / failed: status={st_idx}")

    st_start, body_start = fetch("/api/startup")
    if st_start != 200:
        die(f"HTTPS /api/startup failed: status={st_start} body={body_start[:200]}")
    startup_data = json.loads(body_start)
    if startup_data.get("mode") != "server":
        die(f"HTTPS /api/startup unexpected mode: {startup_data.get('mode')}")
    if require_read_only and startup_data.get("readOnly") is not True:
        die(f"HTTPS /api/startup expected readOnly=true, got {startup_data.get('readOnly')} (pass --allow-write-mode if intentional)")

    st_sess, _ = fetch("/api/session")
    if st_sess != 401:
        die(f"HTTPS /api/session unauthenticated expected 401, got {st_sess}")

    return {
        "healthzStatus": st_h,
        "healthzBody": json.loads(body_h),
        "indexStatus": st_idx,
        "indexBytes": len(body_idx),
        "startupStatus": st_start,
        "startupMode": startup_data.get("mode"),
        "startupReadOnly": startup_data.get("readOnly"),
        "startupInstances": [i.get("id") for i in (startup_data.get("instances") or []) if isinstance(i, dict)],
        "unauthSessionStatus": st_sess,
    }


def cmd_probe(args):
    target = load_target(args.target)
    probe_text = (REMOTE / "probe.sh").read_text(encoding="utf-8").replace("\r\n", "\n")
    set_args = _quote_cmd([
        "set", "--",
        "--app-root", target["appRoot"],
        "--service", target["serviceName"],
        "--nginx-site", target["nginxSiteName"],
        "--backend-port", str(target["backendPort"]),
        "--https-url", target["httpsUrl"],
    ])
    rc, out = run_remote_cmd(target, set_args + "\n" + probe_text, capture=True)
    print(out)
    sys.exit(rc)


def cmd_verify(args):
    target = load_target(args.target)
    readback = https_readback(target, require_read_only=not args.allow_write_mode)
    print(json.dumps(readback, ensure_ascii=False, indent=2))


def cmd_logs(args):
    target = load_target(args.target)
    lines = max(1, min(int(args.lines), 2000))
    logs_text = (REMOTE / "logs.sh").read_text(encoding="utf-8").replace("\r\n", "\n")
    set_args = _quote_cmd([
        "set", "--",
        "--service", target["serviceName"],
        "--nginx-site", target["nginxSiteName"],
        "--lines", str(lines),
    ])
    rc, out = run_remote_cmd(target, set_args + "\n" + logs_text, capture=True)
    print(out)
    sys.exit(rc)


def cmd_build(args):
    result = build_release(Path(args.repo), args.commit, args.date)
    print(json.dumps(result, ensure_ascii=False, indent=2))


def cmd_bootstrap(args):
    if args.confirm != "BOOTSTRAP_BZT":
        die("confirmation required: --confirm BOOTSTRAP_BZT")
    target = load_target(args.target)
    srv_cfg = Path(args.server_config)
    team_cfg = Path(args.team_config)
    if not srv_cfg.is_file():
        die(f"server config not found: {srv_cfg}")
    if not team_cfg.is_file():
        die(f"team config not found: {team_cfg}")

    srv_data = json.loads(srv_cfg.read_text(encoding="utf-8"))
    if not args.allow_write_mode:
        if srv_data.get("readOnly") is not True:
            die("bootstrap requires readOnly=true in server.json by default (pass --allow-write-mode if explicitly authorized)")
        if (srv_data.get("notify") or {}).get("enabled") is True:
            die("bootstrap requires notify.enabled=false in server.json by default (pass --allow-write-mode if explicitly authorized)")

    incoming = f"{target['appRoot']}/incoming/"
    rc, out = run_remote_cmd(target, f"mkdir -p {shlex.quote(incoming)} && chmod 0700 {shlex.quote(incoming)}", capture=True)
    if rc != 0:
        die(f"failed to create incoming dir: {out}")

    bootstrap = upload(target, REMOTE / "bootstrap.sh")
    server_config = upload(target, srv_cfg)
    team_config = upload(target, team_cfg)

    cmd_parts = [
        "bash", bootstrap,
        "--app-root", target["appRoot"],
        "--service", target["serviceName"],
        "--nginx-site", target["nginxSiteName"],
        "--host-ip", target["host"],
        "--backend-port", str(target["backendPort"]),
        "--https-port", str(target["httpsPort"]),
        "--server-config-src", server_config,
        "--team-config-src", team_config,
    ]
    if args.allow_write_mode:
        cmd_parts.append("--allow-write-mode")
    rc, out = run_remote_cmd(target, _quote_cmd(cmd_parts), capture=True)
    print(out)
    if rc != 0 or "BOOTSTRAP_OK" not in out:
        die("bootstrap failed")


def cmd_backup(args):
    target = load_target(args.target)
    tag = args.tag or f"manual-{datetime.datetime.now().strftime('%Y%m%d-%H%M%S')}"
    if not TAG_RE.match(tag):
        die(f"invalid backup tag: {tag}")
    backup = upload(target, REMOTE / "backup.sh")
    cmd_parts = [
        "bash", backup,
        "--app-root", target["appRoot"],
        "--service", target["serviceName"],
        "--nginx-site", target["nginxSiteName"],
        "--tag", tag,
    ]
    rc, out = run_remote_cmd(target, _quote_cmd(cmd_parts), capture=True)
    print(out)
    if rc != 0 or "BACKUP_OK" not in out:
        die("backup failed")


def cmd_release(args):
    target = load_target(args.target)
    repo = Path(args.repo)
    if args.skip_build:
        for name in ("archive", "release_id", "sha256", "source_sha"):
            if not getattr(args, name):
                die(f"--skip-build requires --{name.replace('_', '-')}")
        if not RELEASE_RE.match(args.release_id):
            die(f"invalid release id: {args.release_id}")
        if not SHA40_RE.match(args.source_sha.lower()):
            die(f"invalid source sha: {args.source_sha}")
        if not SHA256_RE.match(args.sha256.lower()):
            die(f"invalid archive sha256: {args.sha256}")
        # Verify sourceSha is genuinely merged into origin/main
        verified_sha = verify_origin_main_ancestor(repo, args.source_sha.lower())
        archive_p = Path(args.archive).resolve()
        if not archive_p.is_file():
            die(f"archive not found: {archive_p}")
        actual = sha256_file(archive_p)
        if actual != args.sha256.lower():
            die("archive sha256 mismatch")
        # Require a matching local build receipt produced by build_release()
        receipt_p = repo / "artifacts" / "bzt-release" / args.release_id / "build.json"
        if not receipt_p.is_file():
            die(f"missing trusted build receipt: {receipt_p} (run build first)")
        receipt = json.loads(receipt_p.read_text(encoding="utf-8"))
        if (
            receipt.get("release") != args.release_id
            or receipt.get("sourceSha") != verified_sha
            or receipt.get("sha256") != actual
            or receipt.get("sourceOnMain") is not True
            or Path(receipt.get("archive", "")).resolve() != archive_p
        ):
            die(f"build receipt mismatch in {receipt_p}; refuse to deploy unverified archive")
        b = {
            "archive": str(archive_p),
            "release": args.release_id,
            "sha256": actual,
            "sourceSha": verified_sha,
        }
    else:
        b = build_release(repo, args.commit, args.date)

    release_id = b["release"]
    if not RELEASE_RE.match(release_id):
        die(f"invalid release id: {release_id}")

    incoming = f"{target['appRoot']}/incoming/"
    remote_archive = upload(
        target, b["archive"], incoming + f"bzt-release-{release_id}.tar.gz", expected_sha256=b["sha256"],
    )
    verifier = upload(target, REMOTE / "verify-package.py")
    deploy = upload(target, REMOTE / "deploy.sh")
    backup = upload(target, REMOTE / "backup.sh")

    base_deploy_args = [
        "bash", deploy,
        "--verify-package", verifier,
        "--backup-script", backup,
        "--app-root", target["appRoot"],
        "--service", target["serviceName"],
        "--nginx-site", target["nginxSiteName"],
        "--backend-port", str(target["backendPort"]),
        "--archive", remote_archive,
        "--sha256", b["sha256"],
        "--release", release_id,
        "--source-sha", b["sourceSha"],
    ]
    rc, out = run_remote_cmd(target, _quote_cmd(base_deploy_args + ["--check"]), capture=True)
    print(out)
    if rc == 0 and "INSTALLED_ARCHIVE_OK" in out and "CHECK_ALREADY_DEPLOYED" in out:
        print(f"ALREADY_DEPLOYED: {release_id} is current; nothing to do.")
        return
    if rc != 0 or "CHECK_READY" not in out or "PACKAGE_STARTUP_OK" not in out:
        die("remote check failed")

    if args.confirm != "DEPLOY_BZT":
        print(f"\nREADY: {release_id} passed all remote integrity checks. Service NOT switched.")
        print(
            f'To switch: python ops/skills/better-zentao-release/scripts/bzt_release.py release '
            f'--confirm DEPLOY_BZT --skip-build --archive "{b["archive"]}" '
            f'--release-id {release_id} --sha256 {b["sha256"]} --source-sha {b["sourceSha"]}'
        )
        return

    rc, out = run_remote_cmd(target, _quote_cmd(base_deploy_args), capture=True)
    print(out)
    if rc != 0 or "DEPLOY_OK" not in out:
        die("remote switch failed (auto-rollback attempted; run probe to confirm state)")

    readback = https_readback(target, require_read_only=not args.allow_write_mode)
    evidence_dir = repo / "artifacts" / "bzt-release" / release_id
    evidence_dir.mkdir(parents=True, exist_ok=True)
    record = {
        "status": "DEPLOYED_AND_VERIFIED",
        "release": release_id,
        "sourceSha": b["sourceSha"],
        "archiveSha256": b["sha256"],
        "httpsReadback": readback,
        "backupDir": f"{target['appRoot']}/backups/{release_id}-before",
        "deployedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    }
    (evidence_dir / "deploy.json").write_text(json.dumps(record, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"\nRELEASE_VERIFIED: {release_id} — loopback & HTTPS healthz OK.")
    print(f"Evidence: {evidence_dir / 'deploy.json'}")


def cmd_rollback(args):
    if args.confirm != "ROLLBACK_BZT":
        die("confirmation required: --confirm ROLLBACK_BZT")
    target = load_target(args.target)
    backup_dir = _validate_posix_path(args.backup_dir, "backup-dir")
    prefix = f"{target['appRoot']}/backups/"
    if not backup_dir.startswith(prefix):
        die(f"--backup-dir must start with {prefix}")
    rollback = upload(target, REMOTE / "rollback.sh")
    cmd_parts = [
        "bash", rollback,
        "--app-root", target["appRoot"],
        "--service", target["serviceName"],
        "--backend-port", str(target["backendPort"]),
        "--backup-dir", backup_dir,
    ]
    if args.restore_data:
        cmd_parts.append("--restore-data")
    rc, out = run_remote_cmd(target, _quote_cmd(cmd_parts), capture=True)
    print(out)
    if rc != 0 or "ROLLBACK_OK" not in out:
        die("rollback failed")
    readback = https_readback(target, require_read_only=not args.allow_write_mode)
    print(f"ROLLBACK_VERIFIED: HTTPS healthz OK ({readback['healthzBody']})")


def main():
    p = argparse.ArgumentParser(description="better-zentao Server 1.0 release orchestrator")
    p.add_argument("--target", default=None, help="Path to local target.json (default: ~/.config/better-zentao-release/target.json)")
    sub = p.add_subparsers(dest="cmd", required=True)

    sp = sub.add_parser("probe", help="read-only host/service/nginx/health inspection")
    sp.set_defaults(func=cmd_probe)

    sp = sub.add_parser("verify", help="read-only external HTTPS health/startup/auth-guard check")
    sp.add_argument("--allow-write-mode", action="store_true", help="Do not fail if server reports readOnly=false")
    sp.set_defaults(func=cmd_verify)

    sp = sub.add_parser("logs", help="read-only systemd journal & nginx error log diagnostics")
    sp.add_argument("--lines", type=int, default=100)
    sp.set_defaults(func=cmd_logs)

    sp = sub.add_parser("build", help="build + package a merged origin/main commit")
    sp.add_argument("--repo", default=str(Path.cwd()))
    sp.add_argument("--commit", default="origin/main")
    sp.add_argument("--date", default=datetime.date.today().strftime("%Y%m%d"))
    sp.set_defaults(func=cmd_build)

    sp = sub.add_parser("bootstrap", help="first-time host initialization (requires --confirm BOOTSTRAP_BZT)")
    sp.add_argument("--server-config", required=True)
    sp.add_argument("--team-config", required=True)
    sp.add_argument("--allow-write-mode", action="store_true", help="Explicitly permit readOnly=false or notify.enabled=true")
    sp.add_argument("--confirm", default="")
    sp.set_defaults(func=cmd_bootstrap)

    sp = sub.add_parser("backup", help="standalone SQLite-consistent backup of data, config, and active release")
    sp.add_argument("--tag", default="")
    sp.set_defaults(func=cmd_backup)

    sp = sub.add_parser("release", help="prepare (READY) or, with --confirm DEPLOY_BZT, switch + verify")
    sp.add_argument("--repo", default=str(Path.cwd()))
    sp.add_argument("--commit", default="origin/main")
    sp.add_argument("--date", default=datetime.date.today().strftime("%Y%m%d"))
    sp.add_argument("--confirm", default="")
    sp.add_argument("--skip-build", action="store_true")
    sp.add_argument("--archive")
    sp.add_argument("--release-id")
    sp.add_argument("--sha256")
    sp.add_argument("--source-sha")
    sp.add_argument("--allow-write-mode", action="store_true", help="Do not fail verify if server reports readOnly=false")
    sp.set_defaults(func=cmd_release)

    sp = sub.add_parser("rollback", help="restore a previous release from backup (requires --confirm ROLLBACK_BZT)")
    sp.add_argument("--backup-dir", required=True)
    sp.add_argument("--restore-data", action="store_true")
    sp.add_argument("--allow-write-mode", action="store_true", help="Do not fail verify if server reports readOnly=false")
    sp.add_argument("--confirm", default="")
    sp.set_defaults(func=cmd_rollback)

    args = p.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
