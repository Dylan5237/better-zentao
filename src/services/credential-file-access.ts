import { execFile } from "node:child_process";
import { lstat, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { homedir, platform, tmpdir, userInfo } from "node:os";
import { dirname, join, parse, resolve, sep, win32 } from "node:path";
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
const windowsRestrict = encodePowerShell(
  `
# Start from an empty list. Removing inheritance alone keeps the explicit grants that some profile trees put on new files.
$acl = [Security.AccessControl.FileSecurity]::new()
$acl.SetAccessRuleProtection($true, $false)
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$rights = [Security.AccessControl.FileSystemRights]'Read, Write, Delete'
$type = [Security.AccessControl.AccessControlType]::Allow
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, $rights, $type))
[IO.File]::SetAccessControl($env:BZT_PROTECTED_FILE, $acl)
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

/** The Windows check never reached a verdict, so the file is neither cleared nor rejected. */
export class SecurityCheckError extends Error {
  readonly code = "SECURITY_CHECK_UNAVAILABLE";
  readonly retryable = true;
  readonly details: Readonly<Record<string, unknown>>;
  constructor(details: Readonly<Record<string, unknown>>) {
    super(
      "无法完成本机凭据的安全检查，请重新运行；仍失败时请联系管理员检查 Windows PowerShell。",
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

function stderrOf(error: unknown) {
  return typeof error === "object" &&
    error !== null &&
    "stderr" in error &&
    typeof error.stderr === "string"
    ? error.stderr.trim().slice(0, 200)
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

// PowerShell starts slowly when several launch at once, so checks take turns and wait
// generously: a slow start must never become a verdict about the file.
let windowsChecks: Promise<unknown> = Promise.resolve();

async function runWindowsCheck(
  script: string,
  env: NodeJS.ProcessEnv,
  root = "C:\\Windows",
) {
  if (!/^[A-Z]:[/\\]/iu.test(root) || !win32.isAbsolute(root)) throw Error();
  const run = windowsChecks.then(async () => {
    // PowerShell creates AppData under the profile it is given; keep that out of the caller's home.
    const profile = await mkdtemp(join(tmpdir(), "bzt-wincheck-"));
    try {
      await exec(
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
      );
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

async function checkWindows(path: string, root?: string) {
  if (!/^[A-Z]:[/\\]/iu.test(path)) throw denied("permissions");
  try {
    await runWindowsCheck(windowsAcl, { BZT_CHECKED_FILE: path }, root);
  } catch (error) {
    const exit = exitCodeOf(error);
    if (exit === 11) throw denied("owner");
    if (exit === 12 || exit === 13) throw denied("acl");
    // Anything other than the script's own verdicts means it did not finish, for example on a slow machine.
    const stderr = stderrOf(error);
    throw new SecurityCheckError({
      reason: timedOut(error) ? "timeout" : "unavailable",
      exitCode: exit,
      ...(stderr && { stderr }),
    });
  }
}

/** Leaves the file with a single entry that grants the current user read, write and delete. */
export async function restrictWindowsAcl(path: string, root = "C:\\Windows") {
  try {
    await runWindowsCheck(windowsRestrict, { BZT_PROTECTED_FILE: path }, root);
    return true;
  } catch {
    return false;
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

export async function checkInstallTargetPaths(paths: string[]) {
  const checked = new Set<string>();
  const boundary = await homeBoundary();
  for (const path of paths) {
    for (let item = path; !checked.has(item); item = dirname(item)) {
      checked.add(item);
      if (await atOrAboveHome(item, boundary)) break;
      // On Windows lstat reports every reparse point, not only symbolic links and junctions.
      if ((await statIfPresent(item, false))?.isSymbolicLink())
        throw new InstallTargetPathError(item);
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
