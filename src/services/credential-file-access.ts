import { execFile } from "node:child_process";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir, platform, userInfo } from "node:os";
import { dirname, parse, resolve, sep, win32 } from "node:path";
import { promisify } from "node:util";
import { BztError } from "../core/errors.ts";
import { statIfPresent } from "./skill-assets.ts";

const exec = promisify(execFile);
function encodePowerShell(script: string): string {
  return Buffer.from(
    "$ErrorActionPreference = 'Stop'\n" + script,
    "utf16le",
  ).toString("base64");
}

const windowsAcl = encodePowerShell(
  `
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User
$acl = Get-Acl -LiteralPath $env:BZT_CHECKED_FILE
$owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])
$administrators = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
# A process running elevated owns the files it creates as the Administrators group; that is still this user.
$elevated = @($identity.Groups | Where-Object { $_ -eq $administrators }).Count -gt 0
if ($owner -ne $sid -and ($owner -ne $administrators -or -not $elevated)) { exit 11 }
$descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
if ($null -eq $descriptor.DiscretionaryAcl) { exit 12 }
foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
  if ($rule.IdentityReference -ne $sid -and $rule.AccessControlType -eq 'Allow' -and ($rule.FileSystemRights -band (-bnot 0x100000))) { exit 13 }
}
exit 0`,
);
const windowsReparse = encodePowerShell(`
[Console]::OutputEncoding = [Text.Encoding]::UTF8
foreach ($path in (ConvertFrom-Json -InputObject $env:BZT_CHECKED_PATHS)) {
  $attributes = [IO.File]::GetAttributes($path)
  if ($attributes -band [IO.FileAttributes]::ReparsePoint) { [Console]::Out.WriteLine($path); exit 1 }
}
exit 0`);

type DenialReason =
  | "owner"
  | "acl"
  | "linked-path"
  | "not-a-private-file"
  | "changed-while-reading"
  | "permissions";

// `reason` names the failed check so a report can say what to fix; it never carries file content.
function denied(reason: DenialReason) {
  return new BztError(
    "PERMISSION_DENIED",
    "凭据文件必须由当前用户所有、仅本人可访问，且路径不能经过链接。",
    { reason },
  );
}

function exitCodeOf(error: unknown) {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "number"
    ? error.code
    : undefined;
}

function outputPathOf(error: unknown) {
  const output =
    typeof error === "object" && error !== null && "stdout" in error
      ? error.stdout
      : undefined;
  return typeof output === "string" ? output.trim() : "";
}

async function runWindowsCheck(
  script: string,
  env: NodeJS.ProcessEnv,
  root = "C:\\Windows",
) {
  if (!/^[A-Z]:[/\\]/iu.test(root) || !win32.isAbsolute(root)) throw Error();
  await exec(
    win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", script],
    {
      timeout: 10_000,
      windowsHide: true,
      // PowerShell otherwise creates AppData under the caller's profile at startup.
      env: {
        SystemRoot: root,
        USERPROFILE: "NUL",
        APPDATA: "NUL",
        LOCALAPPDATA: "NUL",
        ...env,
      },
    },
  );
}

async function checkWindows(path: string, root?: string) {
  if (!/^[A-Z]:[/\\]/iu.test(path)) throw denied("permissions");
  try {
    await runWindowsCheck(windowsAcl, { BZT_CHECKED_FILE: path }, root);
  } catch (error) {
    throw denied(exitCodeOf(error) === 11 ? "owner" : "acl");
  }
}

// The user's home directory is the trust boundary. A link in it or above it is the machine's own
// configuration (a relocated profile, a redirected temp directory) that another local user cannot plant,
// so only links strictly below it can redirect a write or a read somewhere unexpected.
async function homeBoundary(): Promise<string | undefined> {
  try {
    return await realpath(homedir());
  } catch {
    return undefined;
  }
}

async function atOrAboveHome(path: string, boundary?: string) {
  if (!boundary) return false;
  try {
    const real = await realpath(path);
    return real === boundary || boundary.startsWith(real + sep);
  } catch {
    return false;
  }
}

export class InstallTargetPathError extends Error {
  readonly code = "TARGET_PATH_LINKED";
  readonly path: string;
  constructor(path: string) {
    super(
      `无法确认安装目标路径安全：${path} 是符号链接、联接或其他重解析点，请改用普通目录。`,
    );
    this.path = path;
  }
}

export async function checkInstallTargetPaths(
  paths: string[],
  windowsRoot?: string,
) {
  const checked = new Set<string>();
  const existing: string[] = [];
  const boundary = await homeBoundary();
  for (const path of paths) {
    for (let item = path; !checked.has(item); item = dirname(item)) {
      checked.add(item);
      if (await atOrAboveHome(item, boundary)) break;
      const info = await statIfPresent(item, false);
      if (info?.isSymbolicLink()) throw new InstallTargetPathError(item);
      if (info) existing.push(item);
    }
  }
  if (platform() === "win32" && existing.length) {
    try {
      await runWindowsCheck(
        windowsReparse,
        { BZT_CHECKED_PATHS: JSON.stringify(existing) },
        windowsRoot,
      );
    } catch (error) {
      throw new InstallTargetPathError(
        outputPathOf(error) || existing.join("、"),
      );
    }
  }
}

export async function readPrivateCredentialFile(
  input: string,
  windowsRoot?: string,
): Promise<string> {
  const path = resolve(input);
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024)
    throw denied("not-a-private-file");
  const parent = dirname(path);
  const root = parse(path).root;
  const boundary = await homeBoundary();
  for (let dir = parent; dir !== root; dir = dirname(dir)) {
    if (await atOrAboveHome(dir, boundary)) break;
    const ancestor = await lstat(dir);
    if (!ancestor.isDirectory() || ancestor.isSymbolicLink())
      throw denied("linked-path");
  }
  if (platform() === "win32") await checkWindows(path, windowsRoot);
  else {
    const dir = await lstat(parent);
    const { uid } = userInfo();
    if (
      info.uid !== uid ||
      (info.mode & 0o777) !== 0o600 ||
      dir.uid !== uid ||
      (dir.mode & 0o777) !== 0o700
    )
      throw denied("permissions");
  }
  const handle = await open(path, "r");
  try {
    const actual = await handle.stat();
    if (
      actual.dev !== info.dev ||
      actual.ino !== info.ino ||
      actual.size !== info.size ||
      actual.mode !== info.mode ||
      !actual.isFile()
    )
      throw denied("changed-while-reading");
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}
