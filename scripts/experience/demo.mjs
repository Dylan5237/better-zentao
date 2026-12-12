import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import { host, origin, ports, isolate } from "./isolate.mjs";
import { dataset, roles } from "./data.mjs";
import { mock } from "./mock.mjs";

let stage = "参数";
try {
  const [project, web, upstream, delay = "5", state] = process.argv.slice(2);
  ports(web, upstream);
  if (process.argv.length > 7 || !/^\d{1,5}$/.test(delay)) throw Error();
  stage = "构建路径或全新状态目录";
  const measure = process.env.BZT_DEMO_TIMING === "1";
  const launched = process.env.BZT_DEMO_LAUNCHER === "1";
  const run = process.env.BZT_DEMO_RUN;
  const { home, load } = await isolate(project, upstream, state);
  stage = "加载候选构建";
  const { loadServerConfig } = await load("services/server-runtime.js");
  const { startServer } = await load("adapters/server/http.js");
  const { serverConfigSchema } = await load("core/server-config.js");
  const centralAgent = !!serverConfigSchema.shape.centralAgent;
  const data = dataset(),
    teamConfigPath = join(home, "team.json"),
    file = join(home, "server.json");
  const dataDir = join(home, "data");
  await mkdir(dataDir);
  const cfg = {
    version: 1,
    host,
    port: +web,
    externalOrigin: origin(web),
    allowInsecureHttp: true,
    dataDir,
    readOnly: false,
    centralAgent: true,
    // 只渲染样例卡片。无企微凭据、无真实通道，回环限制见 isolate.mjs。
    notify: {
      enabled: true,
      taskDeadlineNotify: { mode: "dry-run" },
      identities: roles.map((zentaoAccount) => ({
        instanceId: "demo",
        zentaoAccount,
        wecomUserId: "sample-" + zentaoAccount,
        status: "approved",
      })),
      wecomApp: {
        verifiedWorkbenchUrl: origin(web),
        allowInsecureWorkbenchHttp: true,
      },
    },
    managerScopes: [
      {
        id: "demo-design",
        instanceId: "demo",
        managerAccount: "dm",
        enabled: true,
        scope: { type: "employees", accounts: ["ds"] },
      },
      {
        id: "demo-dev",
        instanceId: "demo",
        managerAccount: "rm",
        enabled: true,
        scope: { type: "employees", accounts: ["rd", "qa"] },
      },
    ],
    taskDeadlineAdjust: {
      enabled: true,
      allowedInstances: ["demo"],
      allowedAccounts: ["ds", "rd", "rm", "dm", "qa"],
    },
    instances: {
      demo: {
        name: "仅限演示 · 设计 ds / 研发主管 rm · 口令 demo123",
        baseUrl: origin(upstream),
        teamConfigPath,
        enabled: true,
      },
    },
  };
  stage = "演示配置";
  for (const [path, value] of [
    [teamConfigPath, data.team],
    [file, cfg],
  ])
    await writeFile(path, JSON.stringify(value), { flag: "wx", mode: 0o600 });
  const env = { BZT_HOME: home },
    config = await loadServerConfig(file, env);
  if (
    config.readOnly ||
    !config.notify.enabled ||
    config.notify.taskDeadlineNotify?.mode !== "dry-run" ||
    config.notify.bugLifecycleNotify.mode !== "off" ||
    config.notify.wecomApp?.corpId ||
    config.notify.wecomApp?.agentId ||
    config.notify.wecomApp?.verifiedWorkbenchUrl !== origin(web) ||
    !config.taskDeadlineAdjust.enabled ||
    config.host !== host ||
    new URL(config.instances.demo.baseUrl).origin !== origin(upstream) ||
    (centralAgent && !config.centralAgent)
  )
    throw Error();
  stage = "模拟端口";
  const api = mock(data, +upstream, +delay, run);
  api.listen(+upstream, host);
  await once(api, "listening");
  stage = "Server 启动";
  const logSink = (line) => {
    if (!measure) return;
    try {
      const { event, tool, durationMs, statusCode } = JSON.parse(line);
      if (["tool_call", "login"].includes(event))
        console.log(JSON.stringify({ event, tool, durationMs, statusCode }));
    } catch {}
  };
  const app = await startServer({ config, env, clock: Date.now, logSink });
  if (launched) {
    console.log("\n  Better ZenTao 1.0  ·  天宫设计组隔离体验\n");
    console.log(
      "  工作台  " +
        origin(web) +
        "/\n  填 ds 体验设计交接，填 rm 拆解研发任务。演示口令 demo123。",
    );
    console.log(
      "  其他体验角色   qa  rd  dm  pm  fb  pj\n  仅限合成数据。重启重置，不要输入真实口令。\n",
    );
    console.log("  保留窗口即可使用。回到此窗口按回车停止。\n");
    process.stdin.once("data", stop);
    process.stdin.resume();
  } else
    console.log(
      JSON.stringify({
        demo: true,
        ready: origin(web),
        stats: origin(upstream) + "/stats",
        month: data.month,
        latencyMs: +delay,
        readOnly: config.readOnly,
        notify: config.notify.taskDeadlineNotify.mode,
        centralAgent,
        notice: "仅使用演示角色和模拟口令，禁止输入真实凭据。",
      }),
    );
  if (!centralAgent) console.error("旧基线只支持 Web，未开放集中 Agent。");
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    process.stdin.pause();
    await app.close();
    api.close();
    api.closeAllConnections();
    if (launched) console.log("  演示已停止。");
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
} catch (error) {
  console.error(
    "离线演示启动失败（" + stage + "）",
    ["EEXIST", "EADDRINUSE", "ENOENT", "ERR_MODULE_NOT_FOUND"].includes(
      error.code,
    )
      ? error.code
      : "",
  );
  process.exit(1);
}
