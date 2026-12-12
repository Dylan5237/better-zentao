import { spawn } from "node:child_process";
import { platform } from "node:os";
import { win32 } from "node:path";

export async function openLocalPage(
  url: string,
  env: Readonly<Record<string, string | undefined>>,
) {
  const system = platform();
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
  if (system === "win32" && !win32.isAbsolute(root)) throw new Error();
  const command =
    system === "win32"
      ? win32.join(root, "System32", "rundll32.exe")
      : system === "darwin"
        ? "/usr/bin/open"
        : "xdg-open";
  const args =
    system === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  const child = spawn(command, args, {
    windowsHide: true,
    detached: true,
    stdio: "ignore",
    env: {
      SystemRoot: root,
      PATH: env.PATH ?? env.Path,
      HOME: env.HOME,
      USERPROFILE: env.USERPROFILE,
      DISPLAY: env.DISPLAY,
      WAYLAND_DISPLAY: env.WAYLAND_DISPLAY,
      XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR,
      DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS,
    },
  });
  await new Promise<void>((accept, reject) => {
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      accept();
    });
  });
}
