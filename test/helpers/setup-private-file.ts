import { execFileSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { dirname, join } from "node:path";

export function protectFixture(path: string): void {
  if (process.platform !== "win32") {
    chmodSync(dirname(path), 0o700);
    chmodSync(path, 0o600);
    return;
  }
  const system32 = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const output = execFileSync(
    join(system32, "whoami.exe"),
    ["/user", "/fo", "csv", "/nh"],
    { encoding: "utf8", timeout: 40_000, windowsHide: true },
  );
  const sid = /,"(S-1-(?:\d+-)*\d+)"\s*$/u.exec(output)?.[1];
  if (!sid) throw new Error("No SID for test fixture");
  // Some profile trees copy SYSTEM and Administrators onto new files as explicit grants.
  execFileSync(
    join(system32, "icacls.exe"),
    [
      path,
      "/inheritance:r",
      "/remove:g",
      "*S-1-5-18",
      "*S-1-5-32-544",
      "/grant:r",
      "*" + sid + ":(R,W,DE)",
    ],
    { timeout: 40_000, windowsHide: true },
  );
}
