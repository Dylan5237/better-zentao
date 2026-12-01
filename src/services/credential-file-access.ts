import { execFile } from "node:child_process";
import { lstat, open } from "node:fs/promises";
import { platform, userInfo } from "node:os";
import { dirname, parse, resolve, win32 } from "node:path";
import { promisify } from "node:util";
import { BztError } from "../core/errors.ts";

const exec = promisify(execFile);
const windowsAcl = Buffer.from(
  `$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = Get-Acl -LiteralPath $env:BZT_CHECKED_FILE
if ($acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid) { exit 1 }
foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
  if ($rule.IdentityReference -ne $sid -and $rule.AccessControlType -eq 'Allow' -and ($rule.FileSystemRights -band 1)) { exit 1 }
}
exit 0`,
  "utf16le",
).toString("base64");

function denied() {
  return new BztError(
    "PERMISSION_DENIED",
    "凭据文件必须由当前用户所有、仅本人可读，且路径不能经过链接。",
  );
}

async function checkWindows(path: string, root = "C:\\Windows") {
  if (!/^[A-Z]:[/\\]/iu.test(path) || !win32.isAbsolute(root)) throw denied();
  try {
    await exec(
      win32.join(
        root,
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", windowsAcl],
      {
        timeout: 10_000,
        windowsHide: true,
        env: { SystemRoot: root, BZT_CHECKED_FILE: path },
      },
    );
  } catch {
    throw denied();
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
