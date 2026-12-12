import { openLocalPage } from "../src/adapters/web/open-local-page.ts";
import { randomBytes } from "node:crypto";
import { mkdtemp, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createColleagueClient,
  type PortalTarget,
} from "../src/adapters/colleague/client.ts";
import { startColleaguePage } from "../src/adapters/colleague/server.ts";
import { publishPortalLaunch } from "../src/adapters/web/portal-launch.ts";

declare const BZT_PORTAL_TARGET: PortalTarget;
declare const BZT_PAGE_ASSETS: { html: string; style: string; script: string };

const say = (line: string) => process.stdout.write(line + "\n");
async function run() {
  const target = BZT_PORTAL_TARGET;
  if (
    process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0" ||
    process.env.NODE_EXTRA_CA_CERTS ||
    process.env.NODE_OPTIONS ||
    process.env.NODE_TLS_KEYLOG ||
    process.env.SSLKEYLOGFILE
  )
    throw new Error("unsafe environment");
  const client = createColleagueClient(target);
  const scratch = await mkdtemp(join(tmpdir(), "bzt-today-"));
  let ticket = "";
  let cleanup: Promise<void> | undefined;
  function discard() {
    cleanup ??= (async () => {
      if (ticket) {
        await unlink(ticket).catch(() => undefined);
        await rmdir(dirname(ticket)).catch(() => undefined);
        await rmdir(dirname(dirname(ticket))).catch(() => undefined);
      }
      await rmdir(scratch).catch(() => undefined);
    })();
    return cleanup;
  }
  const app = await startColleaguePage({
    assets: BZT_PAGE_ASSETS,
    client,
    // Only measure idle time. The portal supplies the business month and timestamp.
    clock: () => process.uptime() * 1000,
    onClaim: () => {
      void discard();
    },
    onStop: () => {
      void discard();
      process.stdin.pause();
    },
  });
  const stop = () => {
    void app.close();
  };
  try {
    const id = randomBytes(16).toString("hex");
    ticket = join(
      scratch,
      ".better-zentao",
      "portal-launch",
      new URL(app.launchUrl).port + ".html",
    );
    await publishPortalLaunch(scratch, id, app.launchUrl);
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    process.once("SIGHUP", stop);
    if (process.stdin.isTTY) process.stdin.once("data", stop);
    say("更好用的禅道    个人工作页  ·  本人只读\n");
    say("请保留这个窗口。退出时请点页面右上角的「退出」，再关闭页面。");
    say("如果浏览器没有自动打开，请在两分钟内打开下面的本机文件。");
    say(ticket);
    say("\n请勿转发本机文件。按回车可结束本次使用。");
    if (process.argv[2] !== "--manual") {
      // No login data or window key in the Windows process arguments.
      await openLocalPage(pathToFileURL(ticket).href, process.env).catch(() =>
        say("请手动打开上面的本机文件。"),
      );
    }
  } catch {
    await app.close();
    await discard();
    throw new Error();
  }
}
run().catch(() => {
  process.stderr.write(
    "无法打开个人工作页。请完整解压到本机，或使用随附的公司工作台入口。",
  );
  process.exitCode = 1;
});
