"""从干净的提交复建 Windows 回环体验包及独立的 Server 候选。无部署、上传或生产配置。"""
from pathlib import Path
import argparse
import hashlib
import json
import os
import re
import runpy
import shutil
import subprocess
import tempfile
import time
import zipfile


REPO = Path(__file__).resolve().parents[2]
NODE = "24.11.0"


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def git(*args):
    return subprocess.check_output(["git", *args], cwd=REPO, text=True).strip()


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")


def server(src, work, kit, sha, stamp, release):
    # 和正式包使用相同的物理依赖布局与归档函数。没有 release.json，不能用于生产发布。
    deps = work / "deps"
    deps.mkdir()
    for name in ("package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"):
        shutil.copyfile(src / name, deps / name)
    release["pnpm"](deps, "install", "--prod", "--frozen-lockfile", "--ignore-scripts",
                    "--config.node-linker=hoisted")
    entries = {}
    for name in ("package.json", "dist", "web", "skills", "templates"):
        release["collect_members"](src / name, name, entries)
    release["collect_members"](deps / "node_modules", "node_modules", entries)
    entries.pop("node_modules/.package-map.json", None)
    if any(p.name.lower() in {".npmrc", "server.json", "team.json", "target.json", "credentials.env"}
           or p.suffix in {".db", ".sqlite", ".pem", ".key"} for p in entries.values()):
        raise SystemExit("候选包含禁止随包分发的文件。")
    manifest = work / "candidate.json"
    write_json(manifest, dict(sourceSha=sha, production=False, sql=False, node=NODE,
                              lockSha256=digest(src / "pnpm-lock.yaml")))
    entries["candidate.json"] = manifest
    release["write_archive"](kit / "server.tar.gz", dict(sorted(entries.items())), stamp)


def runtime(kit):
    exe = Path(shutil.which("node.exe")).resolve(strict=True)
    version = subprocess.check_output([exe, "-p", "process.versions.node+'-'+process.arch"], text=True)
    if version.strip() != NODE + "-x64":
        raise SystemExit("请在 Windows 上使用 Node.js 24.11.0 x64 复建。")
    check = "$s=Get-AuthenticodeSignature -LiteralPath (Get-Command node.exe).Source; " \
            "if($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch 'OpenJS Foundation'){exit 1}"
    subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", check], check=True)
    node = kit / "node"
    node.mkdir()
    for file in (exe, exe.parent / "LICENSE"):
        shutil.copyfile(file, node / file.name)
    return node / "node.exe"


def launcher(path, action):
    lines = ["@echo off", "setlocal EnableExtensions DisableDelayedExpansion",
             "chcp 65001 >nul", "title Better ZenTao 1.0", 'set "PATH=%SystemRoot%\\System32;%SystemRoot%"']
    for name in ("NODE_OPTIONS", "NODE_PATH", "NODE_USE_ENV_PROXY", "NODE_EXTRA_CA_CERTS", "NODE_DEBUG",
                 "NODE_DEBUG_NATIVE", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_COMPILE_CACHE", "NODE_TLS_KEYLOG",
                 "SSLKEYLOGFILE", "NODE_REDIRECT_WARNINGS", "NODE_V8_COVERAGE"):
        lines.append(f'set "{name}="')
    lines += [r'"%~dp0node\node.exe" --disable-warning=ExperimentalWarning "%~dp0experience\start.mjs"' + action,
              "if errorlevel 1 (pause & exit /b 1)", "exit /b 0"]
    path.write_bytes(("\r\n".join(lines) + "\r\n").encode("ascii"))


def assemble(out, version):
    if os.name != "nt" or not re.fullmatch(r"\d+\.\d+\.\d+-rc\.\d+", version):
        raise SystemExit("只支持 Windows 隔离候选，版本格式示例 1.0.4-rc.4。")
    if git("status", "--porcelain") or REPO in out.parents or str(out).startswith("\\\\"):
        raise SystemExit("请在干净的仓库运行，并使用仓库外的本机新目录。")
    sha = git("rev-parse", "HEAD")
    stamp = int(git("show", "-s", "--format=%ct", sha))
    kit = out / "experience-kit"
    out.mkdir()
    kit.mkdir()
    exe = runtime(kit)
    with tempfile.TemporaryDirectory(prefix="bzt-kit-") as folder:
        work = Path(folder)
        src = work / "source"
        source = work / "tracked.zip"
        git("archive", "--format=zip", "--output", str(source), sha, "--",
            "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json", "tsconfig.build.json",
            "src", "scripts", "templates", "web", "skills", "ops/skills/better-zentao-release/scripts/bzt_release.py",
            "docs/tiangong-quickstart.md")
        with zipfile.ZipFile(source) as archive:
            archive.extractall(src)
        release = runpy.run_path(str(src / "ops/skills/better-zentao-release/scripts/bzt_release.py"))
        release["pnpm"](src, "install", "--frozen-lockfile")
        release["pnpm"](src, "run", "build")
        server(src, work, kit, sha, stamp, release)
        data = "import {dataset,designAgentTeam} from './scripts/experience/data.mjs';" \
               "process.stdout.write(JSON.stringify(designAgentTeam(dataset())))"
        team = work / "sample-team.json"
        team.write_bytes(subprocess.check_output([exe, "--input-type=module", "-e", data], cwd=src))
        subprocess.run([exe, "scripts/build-agent-bundle.ts", "--version", version, "--source-sha", sha,
                        "--out", kit / "agent", "--team-config", team,
                        "--instance-url", "http://127.0.0.1:18482/"], cwd=src, check=True)
        experience = kit / "experience"
        experience.mkdir()
        for file in ["start", "demo", "data", "mock", "writes", "isolate"]:
            shutil.copyfile(src / f"scripts/experience/{file}.mjs", experience / f"{file}.mjs")
        guide = (src / "docs/tiangong-quickstart.md").read_text(encoding="utf-8")
        (kit / "先读我.txt").write_bytes(guide.encode("utf-8-sig"))
    launcher(kit / "打开隔离体验.cmd", "")
    launcher(kit / "停止隔离体验.cmd", " --stop")
    files = {p.relative_to(kit).as_posix(): digest(p) for p in sorted(kit.rglob("*")) if p.is_file()}
    write_json(kit / "integrity.json", dict(version=version, sourceSha=sha, node=NODE, files=files))
    subprocess.run([exe, kit / "experience/start.mjs", "--verify"], check=True)
    package = out / f"better-zentao-{version}-isolated-x64.zip"
    with zipfile.ZipFile(package, "x") as archive:
        for name in sorted([*files, "integrity.json"]):
            info = zipfile.ZipInfo(name, time.gmtime(stamp)[:6])
            archive.writestr(info, (kit / name).read_bytes(), compress_type=zipfile.ZIP_DEFLATED)
    hashes = [f"{digest(package)}  {package.name}", f"{files['server.tar.gz']}  experience-kit/server.tar.gz"]
    (out / "SHA256SUMS.txt").write_bytes(("\n".join(hashes) + "\n").encode("ascii"))
    print(sha, *hashes, sep="\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--version", required=True)
    args = parser.parse_args()
    assemble(args.out.resolve(), args.version)
