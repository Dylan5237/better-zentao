import { execFile } from "node:child_process";
import { lstat, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { homedir, platform, tmpdir, userInfo } from "node:os";
import {
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
  win32,
} from "node:path";
import { BztError } from "../core/errors.ts";
import { statIfPresent } from "./skill-assets.ts";

function encodePowerShell(script: string): string {
  return Buffer.from(
    "$ErrorActionPreference = 'Stop'\n" + script,
    "utf16le",
  ).toString("base64");
}

const windowsReparsePoint = 15;
const checkReparsePoints = `
$i = 0
foreach ($path in ($env:BZT_CHECKED_PATHS -split '\\n')) {
  if ($path.Length -eq 0) { continue }
  if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) {
    [Console]::Write($i)
    exit ${windowsReparsePoint}
  }
  $i++
}
`;

const windowsPaths = encodePowerShell(checkReparsePoints + "exit 0");
const windowsAcl = encodePowerShell(
  checkReparsePoints +
    `
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User
# Get-Acl loads the Security module and takes seconds per launch; this reads the same descriptor.
$acl = [IO.File]::GetAccessControl($env:BZT_CHECKED_FILE)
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

// Read, write and delete: atomic replacement and cleanup also need DELETE when the parent grants no DELETE_CHILD.
const windowsAclWriteFailed = 14;
const windowsWrite = encodePowerShell(
  checkReparsePoints +
    `
# Apply a protected ACL in the same OS call that creates the file.
$acl = [Security.AccessControl.FileSecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$rights = [Security.AccessControl.FileSystemRights]'Read, Write, Delete'
$type = [Security.AccessControl.AccessControlType]::Allow
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, $rights, $type))
try {
  $stream = [IO.FileStream]::new($env:BZT_PROTECTED_FILE, [IO.FileMode]::CreateNew,
    [Security.AccessControl.FileSystemRights]::Write, [IO.FileShare]::None,
    4096, [IO.FileOptions]::None, $acl)
  try {
    [Console]::OpenStandardInput().CopyTo($stream)
    $stream.Flush($true)
  } finally {
    $stream.Dispose()
  }
} catch {
  exit ${windowsAclWriteFailed}
}
exit 0`,
);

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

export function isCredentialPermissionMismatch(error: unknown) {
  if (!(error instanceof BztError) || error.code !== "PERMISSION_DENIED")
    return false;
  const reason = error.details?.reason;
  return reason === "owner" || reason === "acl" || reason === "permissions";
}

/** The Windows operation finished without a known permission outcome. */
export class SecurityCheckError extends Error {
  readonly code = "SECURITY_CHECK_UNAVAILABLE";
  readonly retryable = true;
  readonly details: Readonly<Record<string, unknown>>;
  constructor(details: Readonly<Record<string, unknown>>) {
    super(
      "无法完成本机文件的安全检查，请重新运行。仍失败时请联系管理员检查 Windows PowerShell。",
    );
    this.details = details;
  }
}

function exitCodeOf(error: unknown) {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "number"
    ? error.code
    : undefined;
}

function reparseIndex(error: unknown) {
  return typeof error === "object" &&
    error !== null &&
    "stdout" in error &&
    typeof error.stdout === "string" &&
    /^\d+$/u.test(error.stdout)
    ? Number(error.stdout)
    : undefined;
}

function timedOut(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "killed" in error &&
    error.killed
  );
}

function unfinishedWindowsCheck(error: unknown) {
  return new SecurityCheckError({
    reason: timedOut(error) ? "timeout" : "unavailable",
    exitCode: exitCodeOf(error),
  });
}

// PowerShell starts slowly when several launch at once, so checks take turns and wait
// generously: a slow start must never become a verdict about the file.
let windowsChecks: Promise<unknown> = Promise.resolve();

async function runWindowsCheck(
  script: string,
  env: NodeJS.ProcessEnv,
  root = "C:\\Windows",
  input?: { content: string; signal?: AbortSignal },
) {
  if (!/^[A-Z]:[/\\]/iu.test(root) || !win32.isAbsolute(root)) throw Error();
  const run = windowsChecks.then(async () => {
    input?.signal?.throwIfAborted();
    // PowerShell creates AppData under the profile it is given; keep that out of the caller's home.
    const profile = await mkdtemp(join(tmpdir(), "bzt-wincheck-"));
    try {
      await new Promise<void>((accept, reject) => {
        let inputError: Error | undefined;
        const child = execFile(
          win32.join(
            root,
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "powershell.exe",
          ),
          ["-NoProfile", "-NonInteractive", "-EncodedCommand", script],
          {
            timeout: 90_000,
            encoding: "utf8",
            windowsHide: true,
            env: {
              SystemRoot: root,
              USERPROFILE: profile,
              APPDATA: profile,
              LOCALAPPDATA: profile,
              ...env,
            },
          },
          (error, stdout) => {
            if (error) reject(Object.assign(error, { stdout }));
            else if (inputError) reject(inputError);
            else accept();
          },
        );
        if (input) {
          child.stdin?.on("error", (error) => {
            inputError = error;
          });
          child.stdin?.end(input.content, "utf8");
        }
      });
    } finally {
      // A scanner may still hold the folder for a moment; an empty leftover in the temp directory is harmless.
      await rm(profile, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  });
  windowsChecks = run.catch(() => undefined);
  return run;
}

async function checkWindows(path: string, paths: string[], root?: string) {
  if (!/^[A-Z]:[/\\]/iu.test(path)) throw denied("not-a-private-file");
  try {
    await runWindowsCheck(
      windowsAcl,
      { BZT_CHECKED_FILE: path, BZT_CHECKED_PATHS: paths.join("\n") },
      root,
    );
  } catch (error) {
    const exit = exitCodeOf(error);
    if (exit === windowsReparsePoint) throw denied("linked-path");
    if (exit === 11) throw denied("owner");
    if (exit === 12 || exit === 13) throw denied("acl");
    // Anything other than the script's own verdicts means it did not finish, for example on a slow machine.
    throw unfinishedWindowsCheck(error);
  }
}

/** Writes through the same handle that created the file with an explicit user-only ACL. */
export async function writePrivateWindowsCredentialFile(
  path: string,
  content: string,
  root?: string,
  signal?: AbortSignal,
) {
  const paths = pathsBelowHome(dirname(path), await homeBoundary());
  try {
    await runWindowsCheck(
      windowsWrite,
      { BZT_PROTECTED_FILE: path, BZT_CHECKED_PATHS: paths.join("\n") },
      root,
      { content, signal },
    );
    return true;
  } catch (error) {
    if (exitCodeOf(error) === windowsReparsePoint) {
      const index = reparseIndex(error);
      if (index !== undefined && paths[index] !== undefined)
        throw new InstallTargetPathError(paths[index]);
    }
    if (exitCodeOf(error) === windowsAclWriteFailed) return false;
    throw unfinishedWindowsCheck(error);
  }
}

// The user's home directory is the trust boundary. A link in it or above it is the machine's own
// configuration (a relocated profile, a redirected temp directory) that another local user cannot plant,
// so only links strictly below it can redirect a write or a read somewhere unexpected.
async function homeBoundary(): Promise<string[]> {
  const home = homedir();
  if (!isAbsolute(home)) return [];
  try {
    return [home, await realpath(home)];
  } catch {
    return [home];
  }
}

function atOrAboveHome(path: string, boundary: string[]) {
  return boundary.some((home) => {
    const below = relative(path, home);
    return (
      !isAbsolute(below) && below !== ".." && !below.startsWith(".." + sep)
    );
  });
}

function pathsBelowHome(path: string, boundary: string[]) {
  const paths: string[] = [];
  for (
    let item = path;
    item !== dirname(item) && !atOrAboveHome(item, boundary);
    item = dirname(item)
  )
    paths.push(item);
  return paths;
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
    for (const item of pathsBelowHome(resolve(path), boundary)) {
      if (checked.has(item)) break;
      checked.add(item);
      const info = await statIfPresent(item, false);
      if (info?.isSymbolicLink()) throw new InstallTargetPathError(item);
      if (info) existing.push(item);
    }
  }
  if (platform() !== "win32" || existing.length === 0) return;
  try {
    await runWindowsCheck(
      windowsPaths,
      { BZT_CHECKED_PATHS: existing.join("\n") },
      windowsRoot,
    );
  } catch (error) {
    if (exitCodeOf(error) === windowsReparsePoint) {
      const index = reparseIndex(error);
      const path = index === undefined ? undefined : existing[index];
      if (path !== undefined) throw new InstallTargetPathError(path);
    }
    throw unfinishedWindowsCheck(error);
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
  const paths = [path];
  for (const dir of pathsBelowHome(parent, await homeBoundary())) {
    const ancestor = await lstat(dir);
    if (!ancestor.isDirectory() || ancestor.isSymbolicLink())
      throw denied("linked-path");
    paths.push(dir);
  }
  if (platform() === "win32") await checkWindows(path, paths, windowsRoot);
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
