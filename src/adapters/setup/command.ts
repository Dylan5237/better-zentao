import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { platform, tmpdir } from "node:os";
import { join, resolve, win32 } from "node:path";
import { parseArgs, promisify } from "node:util";
import { createCentralAgentClient } from "../mcp/central-client.ts";
import {
  centralEnvironment,
  type CentralDestination,
} from "../../services/setup-registration.ts";
import { getDoctorStatus } from "../../services/doctor.ts";
import {
  setupAgent,
  type SetupOptions,
  type SetupPlan,
} from "../../services/setup.ts";
import { runSetupCredentialInit } from "./credential-init.ts";
import { setupFailureHelp } from "./node-version.ts";

const exec = promisify(execFile);
type ConfigEnv = SetupOptions["env"];
const statusLabel = {
  installed: "已安装",
  upgraded: "已升级",
  unchanged: "无变化",
  planned: "计划中",
};

interface SetupRuntime {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly env: ConfigEnv;
  readonly homeDir?: string;
  readonly clock: () => number;
  readonly nodeVersion: string;
  readonly nodePath?: string;
  readonly entryPath?: string;
  readonly cwd?: string;
  readonly ownerProcess?: SetupOptions["ownerProcess"];
}

function describe(plan: SetupPlan) {
  const action = { installed: "安装", upgraded: "升级", unchanged: "已一致" };
  const credentials = {
    "ambient-env": "复用当前环境",
    "mcp-env-file": "复用宿主引用的文件",
    "credentials-file": "复用本机文件",
    explicit: "复用指定文件",
    initialize: "打开本机初始化页面",
    skipped: "跳过凭据初始化",
  };
  return (
    (plan.central
      ? "集中服务 " +
        plan.central.origin +
        "（实例 " +
        plan.central.instance +
        "）。"
      : "") +
    plan.agent +
    " 接入计划｜" +
    action[plan.installStatus] +
    "｜" +
    credentials[plan.credentialSource] +
    "。\n"
  );
}

async function openCredentialPage(url: string, env: ConfigEnv) {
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

async function verifyRenderer(node: string, renderer: string) {
  const home = await mkdtemp(join(tmpdir(), "bzt-renderer-"));
  try {
    const { stdout } = await exec(node, [renderer, "--version", "--no-open"], {
      windowsHide: true,
      timeout: 10_000,
      env: { AM_HOME: home, AM_NO_UPDATE_CHECK: "1", AM_NO_OPEN: "1" },
    });
    if (stdout.trim() !== "0.6.3") throw new Error();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

export async function runSetupCommand(
  args: string[],
  runtime: SetupRuntime,
  central?: CentralDestination,
): Promise<number> {
  let values;
  try {
    const parsed = parseArgs({
      args,
      options: {
        agent: { type: "string" },
        config: { type: "string" },
        project: { type: "string" },
        entry: { type: "string" },
        "skill-dir": { type: "string" },
        home: { type: "string" },
        credentials: { type: "string" },
        "skip-credentials": { type: "boolean" },
        relogin: { type: "boolean" },
        "dry-run": { type: "boolean" },
        json: { type: "boolean" },
      },
      tokens: true,
    });
    const flags = parsed.tokens.flatMap((token) =>
      token.kind === "option" ? [token.name] : [],
    );
    if (
      (central &&
        flags.some((flag) =>
          ["entry", "config", "skill-dir"].includes(flag),
        )) ||
      flags.length !== new Set(flags).size ||
      parsed.values.home?.trim() === ""
    )
      throw new Error();
    values = parsed.values;
  } catch {
    const message = "setup 参数不合法。请运行 bzt setup --help。";
    if (args.includes("--json"))
      runtime.stdout(
        JSON.stringify({ ok: false, code: "INVALID_INPUT", message }) + "\n",
      );
    else runtime.stderr(message + "\n" + setupFailureHelp + "\n");
    return 2;
  }
  const env =
    values.home === undefined
      ? runtime.env
      : { ...runtime.env, BZT_HOME: undefined };
  async function verifyCentral(credentials: ConfigEnv) {
    const client = createCentralAgentClient({
      ...credentials,
      ...centralEnvironment(central),
    });
    if (!client.ok) return false;
    try {
      return await client.verify();
    } finally {
      await client.close();
    }
  }
  const result = await setupAgent(
    {
      central,
      agent: values.agent,
      config: values.config,
      project: values.project,
      entry: values.entry ?? runtime.entryPath,
      skillDir: values["skill-dir"],
      homeDir:
        values.home === undefined ? runtime.homeDir : resolve(values.home),
      credentials: values.credentials,
      skipCredentials: values["skip-credentials"],
      relogin: values.relogin,
      dryRun: values["dry-run"],
      node: runtime.nodePath,
      nodeVersion: runtime.nodeVersion,
      cwd: runtime.cwd,
      ownerProcess: runtime.ownerProcess,
      clock: runtime.clock,
      env,
      onPlan: values.json
        ? undefined
        : (plan) => runtime.stdout(describe(plan)),
    },
    {
      initialize: async (baseUrl, credentialRuntime) => {
        const initialized = await runSetupCredentialInit(
          credentialRuntime,
          {
            baseUrl,
            central,
            open: (url) => openCredentialPage(url, runtime.env),
          },
          central
            ? async (input, signal) => {
                signal.throwIfAborted();
                if (
                  !(await verifyCentral({
                    ZENTAO_BASE_URL: input.baseUrl,
                    ZENTAO_ACCOUNT: input.account,
                    ZENTAO_PASSWORD: input.password,
                  }))
                )
                  throw new Error();
              }
            : undefined,
        );
        if (initialized.status !== "saved") throw new Error();
        return initialized.path;
      },
      verifyRenderer,
      doctor: async (checkEnv, homeDir, live) => {
        if (central && live) return verifyCentral(checkEnv);
        const status = await getDoctorStatus(checkEnv, runtime.nodeVersion, {
          homeDir,
          clock: runtime.clock,
          live,
          logSink: () => {},
        });
        return (
          Boolean(status.sqlite) &&
          !("configError" in status) &&
          (!live || status.ok)
        );
      },
    },
  );
  if (values.json) {
    runtime.stdout(JSON.stringify(result) + "\n");
    return result.ok ? 0 : result.exitCode;
  }
  for (const { code, message, path } of result.warnings ?? [])
    runtime.stderr(
      "警告 " + code + (path ? " " + path : "") + "\n" + message + "\n",
    );
  if (!result.ok) {
    if (result.status)
      runtime.stderr("本机安装状态 " + statusLabel[result.status] + "。\n");
    runtime.stderr(
      result.code + " " + result.message + "\n" + setupFailureHelp + "\n",
    );
    return result.exitCode;
  }
  if (result.dryRun) {
    runtime.stdout(
      "本机安装状态 " +
        statusLabel[result.status] +
        "。\n" +
        describe(result.plan),
    );
    return 0;
  }
  runtime.stdout(
    "本机安装状态 " +
      statusLabel[result.status] +
      "。资源与离线自检通过。" +
      (central ? "集中登录检查" : "禅道只读检查") +
      (result.verification.live === "passed" ? "通过" : "已跳过") +
      "。\n" +
      result.next +
      "\n",
  );
  return 0;
}
