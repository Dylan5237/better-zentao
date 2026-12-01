import { parseArgs } from "node:util";
import { runConfigEditor } from "../../services/config-ui.ts";
import { runSnapshotSchedulerCli } from "../scheduler/snapshot.ts";
import { runScheduleTaskCommand } from "../scheduler/schedule-task.ts";
import { runDigestCommand } from "../scheduler/digest.ts";
import { renderTeamConfigEditorHtml } from "./render/config-editor-html.ts";
import { runDeleteStory } from "../../services/delete-story.ts";
import { getDoctorStatus } from "../../services/doctor.ts";
import { installAgent } from "../../services/install-agent.ts";
import { runProbeCapture } from "../../services/probe-capture.ts";
import { runProbeWrite } from "../../services/probe-write.ts";
import type { ManualProbeInput } from "../../services/probe-write.ts";
import { startMcpServer } from "../mcp/server.ts";
import { runServeCommand } from "../server/command.ts";
import { runWebCommand } from "../web/command.ts";
import { runTaskEffortCommand } from "./task-effort.ts";

interface CliRuntime {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly clock: () => number;
  readonly nodeVersion: string;
  readonly onShutdown?: (cleanup: () => Promise<void> | void) => void;
  readonly probePrompt?: (question: string) => Promise<string>;
  readonly prompt?: (question: string) => Promise<string>;
}

const help = `用法
  bzt --help
  bzt doctor [--live] [--config 路径] [--product ID]    环境自检
  bzt probe capture [--out 目录] [--config 路径] [--product ID]    只读采集脱敏夹具
  bzt probe write <能力> --product 29 [--config 路径] [--assignee 测试账号] [--visible-tag] [--out 目录]
  bzt probe write --all --product 29 [--config 路径] [--assignee 测试账号] [--visible-tag] [--out 目录]
  bzt probe write --issue-12 --product 29 [--dry-run] [--config 路径] [--task-assignee 任务接收账号 | --assignee 综合测试账号] [--out 目录]
      专项单次台账。用户批准后可加 --requirement 4878；有权人亲自录入时加 --manual-facts
      同时使用 --complete-validation 可按需执行同一需求的实际测试和验收
  bzt probe cleanup --product 29 --story ID [--config 路径]    关闭 #29 测试需求
  bzt task effort [任务编号] [--config 路径]    本人交互登记实际工时（W3；未验证时给出禅道入口）
  bzt delete --story ID [--confirm] [--config 路径]    预览研发需求，添加 --confirm 删除并回读
  bzt install-agent <codex|claude|gemini> [--config 路径] [--project 目录] [--dry-run]
      也接受 --agent <codex|claude|gemini>，--project 仅用于 Claude Code
  bzt config-ui [--config 路径] [--out HTML路径]    生成配置编辑页
  bzt web [--config 团队配置路径] [--port 端口]    启动单人本地门户
  bzt serve --server-config 路径    启动集中部署多用户服务
  bzt snapshot [capture|export|import] [选项]    采集或交换月初快照
  bzt digest [--config 路径] [--force] [--dry-run]    生成每日摘要
  bzt schedule-task <install|status|uninstall> <digest|snapshot> [--config 路径] [--dry-run]
  bzt mcp       启动 stdio 服务
`;

function invalidArgs(runtime: CliRuntime): number {
  runtime.stderr("参数不合法。请运行 bzt --help。\n");
  return 2;
}

function terminalProbeInput(
  ask: NonNullable<CliRuntime["probePrompt"]>,
): ManualProbeInput {
  const number = async (question: string) => {
    const value = (await ask(question)).trim();
    return /^(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(value)
      ? Number(value)
      : Number.NaN;
  };
  return {
    async read(
      action,
      id,
      plannedNewStory,
    ): Promise<Readonly<Record<string, string | number>> | undefined> {
      const target = plannedNewStory ? "拟新建的专用送审草稿" : `#${id}`;
      if (
        (
          await ask(
            `\n#29 ${action} ${target}。本人现场录入请输入“录入”，回车跳过。\n`,
          )
        ).trim() !== "录入"
      )
        return undefined;
      if (action === "story.submitReview")
        return { reviewer: (await ask("请选择该需求原生审核人账号 ")).trim() };
      if (action === "story.review")
        return {
          result: (await ask("首次审核结论（pass/clarify） ")).trim(),
          comment: (await ask("审核意见 ")).trim(),
        };
      if (action === "task.start")
        return {
          realStarted: (await ask("实际开始（YYYY-MM-DD HH:mm:ss） ")).trim(),
          consumed: await number("禅道已记载的累计已耗工时 "),
          left: await number("禅道已记载的剩余工时（须大于零） "),
        };
      if (action === "task.recordEffort")
        return {
          date: (await ask("实际工作日期（YYYY-MM-DD） ")).trim(),
          consumed: await number("实际消耗工时 "),
          left: await number("剩余工时（大于零，为零请使用单独的完成操作） "),
          work: (await ask("实际工作内容 ")).trim(),
        };
      return {
        realStarted: (await ask("实际开始（YYYY-MM-DD HH:mm:ss） ")).trim(),
        finishedDate: (await ask("实际完成（YYYY-MM-DD HH:mm:ss） ")).trim(),
        currentConsumed: await number("本次实际消耗工时 "),
      };
    },
    async confirm({ action, id, route, body }) {
      const phrase = `确认 ${action} #${id}`;
      return (
        (
          await ask(
            `\n专用产品 #29 操作预览\n${route}\n${JSON.stringify(body, null, 2)}\n本人确认请输入“${phrase}”，回车跳过。\n`,
          )
        ).trim() === phrase
      );
    },
    async approveCompletionStage({ phase, storyId, executionId }) {
      const name = phase === "test" ? "测试" : "验收";
      const phrase = `执行${name} #${storyId}`;
      return (
        (
          await ask(
            `\n#29 需求 #${storyId}，执行 #${executionId}。本人具备权限并能在本轮实际完成该阶段时，输入“${phrase}”创建一条${name}任务。回车跳过。\n`,
          )
        ).trim() === phrase
      );
    },
  };
}

export async function runCli(
  args: string[],
  runtime: CliRuntime,
): Promise<number> {
  const [first, ...rest] = args;
  if (!rest.includes("--help") && !rest.includes("-h")) {
    if (first === "web") return runWebCommand(rest, runtime);
    if (first === "serve") return runServeCommand(rest, runtime);
    if (first === "task") return runTaskEffortCommand(rest, runtime);
    if (first === "digest") return runDigestCommand(rest, runtime);
    if (first === "schedule-task") return runScheduleTaskCommand(rest, runtime);
    if (first === "snapshot") {
      const result = await runSnapshotSchedulerCli(rest, runtime);
      if ("output" in result)
        runtime.stdout(JSON.stringify(result.output) + "\n");
      else runtime.stderr(result.message + "\n");
      return result.exitCode;
    }
  } else if (
    ["digest", "schedule-task", "snapshot", "web", "serve", "task"].includes(
      first ?? "",
    )
  ) {
    runtime.stdout(help);
    return 0;
  }
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: {
        help: { type: "boolean", short: "h" },
        config: { type: "string" },
        product: { type: "string" },
        out: { type: "string" },
        live: { type: "boolean" },
        story: { type: "string" },
        confirm: { type: "boolean" },
        assignee: { type: "string" },
        "task-assignee": { type: "string" },
        "visible-tag": { type: "boolean" },
        all: { type: "boolean" },
        "issue-12": { type: "boolean" },
        "manual-facts": { type: "boolean" },
        "complete-validation": { type: "boolean" },
        requirement: { type: "string" },
        agent: { type: "string" },
        project: { type: "string" },
        "dry-run": { type: "boolean" },
      },
      allowPositionals: true,
      strict: true,
      tokens: true,
    });
  } catch {
    return invalidArgs(runtime);
  }

  const { values, positionals, tokens } = parsed;
  const [command, action, capability] = positionals;
  const capture = command === "probe" && action === "capture";
  const write = command === "probe" && action === "write";
  const cleanup = command === "probe" && action === "cleanup";
  const probe = capture || write || cleanup;
  const install = command === "install-agent";
  const remove = command === "delete";
  const configUi = command === "config-ui";
  if (
    positionals.length > (write ? 3 : probe || install ? 2 : 1) ||
    (!probe && command === "probe") ||
    (!capture && !write && !configUi && values.out !== undefined) ||
    (!write &&
      (values.assignee !== undefined ||
        values["task-assignee"] !== undefined ||
        values.all !== undefined ||
        values["visible-tag"] !== undefined ||
        values["issue-12"] !== undefined ||
        values["manual-facts"] !== undefined ||
        values["complete-validation"] !== undefined ||
        values.requirement !== undefined)) ||
    (!cleanup && !remove && values.story !== undefined) ||
    (!remove && values.confirm !== undefined) ||
    ((remove || configUi) && values.product !== undefined) ||
    (command !== "doctor" && values.live !== undefined) ||
    (!install &&
      (values.agent !== undefined || values.project !== undefined)) ||
    (!install &&
      !(write && values["issue-12"]) &&
      values["dry-run"] !== undefined) ||
    (install &&
      (values.product !== undefined ||
        (action !== undefined && values.agent !== undefined)))
  ) {
    return invalidArgs(runtime);
  }
  if (write || cleanup || install || remove || configUi) {
    const names = tokens.flatMap((token) =>
      token.kind === "option" ? [token.name] : [],
    );
    if (names.length !== new Set(names).size) return invalidArgs(runtime);
  }
  if (values.help || args.length === 0) {
    runtime.stdout(help);
    return 0;
  }

  if (configUi) {
    if (values.out?.trim() === "" || values.config?.trim() === "")
      return invalidArgs(runtime);
    try {
      const { completeness, gaps } = await runConfigEditor({
        ...runtime,
        config: values.config,
        out: values.out,
        render: renderTeamConfigEditorHtml,
      });
      runtime.stdout(JSON.stringify({ ok: true, completeness, gaps }) + "\n");
      return 0;
    } catch {
      runtime.stderr("无法生成配置编辑页，请检查配置与输出路径。\n");
      return 1;
    }
  }

  if (remove) {
    const result = await runDeleteStory({
      story: values.story,
      confirm: values.confirm,
      config: values.config,
      env: runtime.env,
      homeDir: runtime.homeDir,
      clock: runtime.clock,
      logSink: runtime.stderr,
    });
    if ("invalidArgs" in result) {
      runtime.stderr(result.message + "\n");
      return 2;
    }
    runtime.stdout(JSON.stringify(result) + "\n");
    return result.status === "confirmed" ? 0 : 1;
  }

  if (install) {
    const result = await installAgent({
      agent: action ?? values.agent,
      config: values.config,
      project: values.project,
      dryRun: values["dry-run"],
      homeDir: runtime.homeDir,
      env: runtime.env,
    });
    if (!result.ok) {
      runtime.stderr(result.message + "\n");
      return result.invalidArgs ? 2 : 1;
    }
    runtime.stdout(JSON.stringify(result) + "\n");
    return 0;
  }
  if (command === "doctor") {
    const status = await getDoctorStatus(runtime.env, runtime.nodeVersion, {
      homeDir: runtime.homeDir,
      clock: runtime.clock,
      live: values.live,
      logSink: runtime.stderr,
      cli: { config: values.config, product: values.product },
    });
    runtime.stdout(
      JSON.stringify({ node: runtime.nodeVersion, ...status }) + "\n",
    );
    return status.ok ? 0 : 1;
  }
  if (capture) {
    const result = await runProbeCapture({
      env: runtime.env,
      homeDir: runtime.homeDir,
      clock: runtime.clock,
      logSink: runtime.stderr,
      cli: { config: values.config, product: values.product, out: values.out },
    });
    if (result.kind !== "captured") {
      runtime.stderr(result.message + "\n");
      return result.kind === "invalid-args" ? 2 : 1;
    }
    runtime.stdout(JSON.stringify(result.summary) + "\n");
    return 0;
  }
  if (write || cleanup) {
    const common = { config: values.config, product: values.product };
    const result = await runProbeWrite({
      env: runtime.env,
      homeDir: runtime.homeDir,
      clock: runtime.clock,
      logSink: runtime.stderr,
      manual:
        write &&
        values["issue-12"] &&
        values["manual-facts"] &&
        runtime.probePrompt
          ? terminalProbeInput(runtime.probePrompt)
          : undefined,
      cli: cleanup
        ? { ...common, action: "cleanup", story: values.story }
        : {
            ...common,
            action: "write",
            capability,
            all: values.all,
            assignee: values.assignee,
            taskAssignee: values["task-assignee"],
            visibleTag: values["visible-tag"],
            out: values.out,
            issue12: values["issue-12"],
            requirement: values.requirement,
            manualFacts: values["manual-facts"],
            completeValidation: values["complete-validation"],
            dryRun: values["dry-run"],
          },
    });
    if (result.invalidArgs) {
      runtime.stderr((result.error ?? "参数不合法。") + "\n");
      return 2;
    }
    runtime.stdout(JSON.stringify(result) + "\n");
    return result.ok ? 0 : 1;
  }
  if (
    command === "mcp" &&
    values.config === undefined &&
    values.product === undefined
  ) {
    await startMcpServer({
      env: runtime.env,
      homeDir: runtime.homeDir,
      clock: runtime.clock,
      logSink: runtime.stderr,
    });
    return 0;
  }
  return invalidArgs(runtime);
}
