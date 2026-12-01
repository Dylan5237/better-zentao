import { execFile } from "node:child_process";
import { lstat, open } from "node:fs/promises";
import { platform, userInfo } from "node:os";
import { dirname, parse, resolve, win32 } from "node:path";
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
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = Get-Acl -LiteralPath $env:BZT_CHECKED_FILE
if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) { exit 1 }
$descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
if ($null -eq $descriptor.DiscretionaryAcl) { exit 1 }
foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
  if ($rule.IdentityReference -ne $sid -and $rule.AccessControlType -eq 'Allow' -and ($rule.FileSystemRights -band (-bnot 0x100000))) { exit 1 }
}
exit 0`,
);
const windowsReparse = encodePowerShell(`
foreach ($path in (ConvertFrom-Json -InputObject $env:BZT_CHECKED_PATHS)) {
  $attributes = [IO.File]::GetAttributes($path)
  if ($attributes -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
}
exit 0`);

function denied() {
  return new BztError(
    "PERMISSION_DENIED",
    "凭据文件必须由当前用户所有、仅本人可访问，且路径不能经过链接。",
  );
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
  if (!/^[A-Z]:[/\\]/iu.test(path)) throw denied();
  try {
    await runWindowsCheck(windowsAcl, { BZT_CHECKED_FILE: path }, root);
  } catch {
    throw denied();
  }
}

export class InstallTargetPathError extends Error {
  readonly code = "TARGET_PATH_LINKED";
  constructor() {
    super(
      "无法确认安装目标路径安全，请移除路径中的符号链接、联接或其他重解析点。",
    );
  }
}

export async function checkInstallTargetPaths(
  paths: string[],
  windowsRoot?: string,
) {
  const checked = new Set<string>();
  const existing: string[] = [];
  for (const path of paths) {
    for (let item = path; !checked.has(item); item = dirname(item)) {
      checked.add(item);
      const info = await statIfPresent(item, false);
      if (info?.isSymbolicLink()) throw new InstallTargetPathError();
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
    } catch {
      throw new InstallTargetPathError();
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
    throw denied();
  const parent = dirname(path);
  const root = parse(path).root;
  for (let dir = parent; dir !== root; dir = dirname(dir)) {
    const ancestor = await lstat(dir);
    if (!ancestor.isDirectory() || ancestor.isSymbolicLink()) throw denied();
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
      throw denied();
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
      throw denied();
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}
