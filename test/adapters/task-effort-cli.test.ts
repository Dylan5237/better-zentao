import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as capabilities from "../../src/api/capabilities.ts";
import { runCli } from "../../src/adapters/cli/run-cli.ts";
import type { GetTeamWorkOutput } from "../../src/contracts/tools/get_team_work.ts";
import { BztError } from "../../src/core/errors.ts";
import { buildStoryHtmlSpec } from "../../src/domain/story-html-spec.ts";
import { TrackingService } from "../../src/services/tracking.ts";
import { assertNoSensitiveData } from "../helpers/assert-no-sensitive-data.ts";

const account = "dev";
const password = "synthetic-effort-secret";
const work = "synthetic-private-work-marker";
const phrase = "确认登记工时 #11";
const clock = () => Date.UTC(2026, 10, 24, 4);
const spec = buildStoryHtmlSpec(
  { background: ["背景"], scope: ["范围"], source: ["来源"] },
  { maintainer: "design", receiver: "lead" },
  "visible",
);
const execution = {
  id: 7,
  project: 8,
  name: "【研发】2026年11月迭代",
  begin: "2026-11-01",
  end: "2026-11-30",
  status: "doing",
  type: "sprint",
  teamMembers: ["lead", "dev", "other"],
};
const story = {
  id: 31,
  product: 42,
  module: 2,
  title: "查询",
  pri: 3,
  version: 1,
  status: "active",
  category: "feature",
  openedBy: "feedback",
  assignedTo: "design",
  spec,
  verify: "检查",
  keywords: "客服,版本:V1.0.0",
  executions: [execution],
};
const storyRow = {
  ...story,
  type: "story",
  reviewer: [],
  plan: "",
  deleted: false,
};

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "bzt-task-effort-"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

function enableEffortCapability() {
  const original = capabilities.assertCapabilityExecutable;
  vi.spyOn(capabilities, "assertCapabilityExecutable").mockImplementation(
    (id, options) => {
      const capability = capabilities.getCapability(id);
      return id === "task.recordEffort" && capability
        ? { ...capability, state: "verified" as const }
        : original(id, options);
    },
  );
}

async function teamConfig(roles: Record<string, string[]>, lead = "lead") {
  const path = join(root, "team.json");
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      products: {
        42: { name: "示例", state: "design", projects: [8] },
      },
      roles,
      modules: {
        "42:2": {
          name: "查询",
          designLead: "manager",
          devLead: "lead",
          team: "dev",
        },
      },
      teams: {
        dev: { name: "研发", lead, members: ["dev", "other"] },
      },
    }),
    "utf8",
  );
  return path;
}

function prompted(answers: string[]) {
  const questions: string[] = [];
  const prompt = vi.fn(async (question: string) => {
    questions.push(question);
    const next = answers.shift();
    if (next === undefined) throw new Error("缺少交互回答。");
    return next;
  });
  return { prompt, questions };
}

function runtime(
  config: string,
  prompt?: (question: string) => Promise<string>,
) {
  return {
    stdout: vi.fn<(text: string) => void>(),
    stderr: vi.fn<(text: string) => void>(),
    nodeVersion: "24.11.0",
    clock,
    env: {
      ZENTAO_BASE_URL: "https://fixture.test/",
      ZENTAO_ACCOUNT: account,
      ZENTAO_PASSWORD: password,
      BZT_CONFIG: config,
      BZT_LOG_LEVEL: "debug",
    },
    homeDir: root,
    ...(prompt && { prompt }),
  };
}

function fixture(
  options: {
    assignedTo?: string;
    status?: string;
    type?: string;
    hideEffortAfterPost?: boolean;
  } = {},
) {
  const task = {
    id: 11,
    execution: 7,
    product: 42,
    module: 2,
    story: 31,
    parent: null,
    isParent: false,
    name: "【研发】查询",
    status: options.status ?? "doing",
    assignedTo: options.assignedTo ?? account,
    openedBy: "lead",
    type: options.type ?? "devel",
    mode: "single",
    pri: 3,
    estimate: 3,
    consumed: 1.25,
    left: 2,
    estStarted: "2026-11-24",
    deadline: "2026-11-28",
    desc: "<p>[bzt:stage=dev]</p>",
    realStarted: "2026-11-24 10:12:30",
    deleted: false,
    team: [],
    children: [],
    actions: [],
  };
  const efforts: Record<string, unknown>[] = [
    {
      id: 88,
      objectID: 11,
      objectType: "task",
      account,
      date: "2026-11-23",
      consumed: 1.25,
      left: 2,
      work: "既有联调",
    },
  ];
  let posted = 0;
  let hide = false;
  let lastPost: Record<string, unknown> | undefined;
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname;
    const method = init?.method ?? "GET";
    if (method === "POST" && path === "/api.php/v1/tokens")
      return Response.json({ token: "synthetic-token" }, { status: 201 });
    if (method === "GET" && path === "/index.php")
      return Response.json({ version: "22.6", URAndSR: true });
    if (method === "GET" && path === "/api.php/v1/user")
      return Response.json({
        profile: { id: 1, account, realname: "研发", dept: 0, role: "dev" },
      });
    if (method === "GET" && path === "/api.php/v2/users")
      return Response.json({
        users: [
          {
            id: 1,
            account,
            realname: "研发",
            dept: 0,
            role: "dev",
            pinyin: "",
            deleted: false,
          },
          {
            id: 2,
            account: "other",
            realname: "其他成员",
            dept: 0,
            role: "dev",
            pinyin: "",
            deleted: false,
          },
        ],
        total: 2,
      });
    if (method === "GET" && path === "/api.php/v1/executions")
      return Response.json({ executions: [execution], total: 1 });
    if (method === "GET" && path === "/api.php/v1/executions/7/tasks")
      return Response.json({
        tasks: [
          task,
          { ...task, id: 12, assignedTo: "other", name: "他人负责的任务" },
        ],
        total: 2,
      });
    if (method === "GET" && path === "/api.php/v1/tasks/11")
      return Response.json(task);
    if (method === "GET" && path === "/api.php/v1/stories/31")
      return Response.json(storyRow);
    if (method === "GET" && path === "/api.php/v1/executions/7")
      return Response.json(execution);
    if (method === "GET" && path === "/api.php/v2/project/view")
      return Response.json({
        project: {
          id: 8,
          parent: null,
          status: "doing",
          multiple: true,
          products: [42],
        },
      });
    if (path === "/api.php/v1/tasks/11/estimate") {
      if (method === "POST") {
        posted += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          date?: string[];
          consumed?: number[];
          left?: number[];
          work?: string[];
        };
        const [date] = body.date ?? [];
        const [consumed] = body.consumed ?? [];
        const [left] = body.left ?? [];
        const [content] = body.work ?? [];
        lastPost = {
          date: body.date,
          consumed: body.consumed,
          left: body.left,
          work: body.work,
        };
        if (
          date === undefined ||
          consumed === undefined ||
          left === undefined ||
          content === undefined
        )
          return Response.json({}, { status: 400 });
        efforts.push({
          id: 89,
          objectID: 11,
          objectType: "task",
          account,
          date,
          consumed,
          left,
          work: content,
        });
        task.consumed = Number((task.consumed + consumed).toFixed(2));
        task.left = left;
        if (options.hideEffortAfterPost) hide = true;
        return Response.json({ id: 11 });
      }
      if (hide) return Response.json({}, { status: 503 });
      return Response.json({
        effort: Object.fromEntries(efforts.map((row) => [row.id, row])),
      });
    }
    return Response.json({}, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, posted: () => posted, postBody: () => lastPost };
}

function blockedFetch() {
  const fetchMock = vi.fn<typeof fetch>(async () => {
    throw new Error("本用例不应发送网络请求。");
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

type TeamTask = GetTeamWorkOutput["data"]["groups"][number]["items"][number];
const teamTask: TeamTask = {
  id: 11,
  name: "【研发】查询",
  url: "https://fixture.test/task-view-11.html",
  untrusted: true,
  status: "doing",
  assignedTo: { account, realname: "研发", untrusted: true },
  execution: {
    id: 7,
    name: execution.name,
    untrusted: true,
  },
  isParent: false,
  timeState: "on_track",
};

function teamWork(
  completeness: "complete" | "partial" = "complete",
  items: TeamTask[] = [teamTask],
): GetTeamWorkOutput {
  return {
    ok: true,
    data: {
      groups: [
        {
          key: account,
          label: "研发",
          untrusted: true,
          count: items.length,
          items,
        },
      ],
      totals: { overdue: 0, dueSoon: 0, open: items.length },
      parentRisks: [],
    },
    scope: { asOf: "2026-11-24T04:00:00Z", filters: {} },
    completeness,
    gaps:
      completeness === "partial"
        ? [{ source: "tasks", reason: "任务列表读取不完整" }]
        : [],
    inferences: [],
  };
}

function stderrText(output: ReturnType<typeof runtime>) {
  return output.stderr.mock.calls.flat().join("");
}

function stdoutText(output: ReturnType<typeof runtime>) {
  return output.stdout.mock.calls.flat().join("");
}

function receipt(output: ReturnType<typeof runtime>) {
  const lines = stdoutText(output).trimEnd().split("\n");
  return JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
}

describe("日常人工工时 CLI", () => {
  it("未验证能力在索取事实前拒绝，并给出具体原因与禅道原生入口", async () => {
    const config = await teamConfig({ RD: [account] });
    const fetchMock = blockedFetch();
    const interaction = prompted([]);
    const output = runtime(config, interaction.prompt);

    await expect(runCli(["task", "effort", "11"], output)).resolves.toBe(1);
    expect(interaction.questions).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(output.stdout).not.toHaveBeenCalled();
    const message = stderrText(output);
    expect(message).toContain("CAPABILITY_UNVERIFIED");
    expect(message).toContain("v1/tasks/{id}/estimate");
    expect(message).toContain("task-view-11.html");
    expect(message).toContain("交互终端");
  });

  it("已验证能力但非交互终端也拒绝，脚本不能代为确认", async () => {
    enableEffortCapability();
    const config = await teamConfig({ RD: [account] });
    const fetchMock = blockedFetch();
    const output = runtime(config);

    await expect(runCli(["task", "effort", "11"], output)).resolves.toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(output.stdout).not.toHaveBeenCalled();
    expect(stderrText(output)).toContain("交互终端");
  });

  it("读取对象详情与原工时后，经明确短语走 W3 确认并打回执，日志不含事实", async () => {
    enableEffortCapability();
    const config = await teamConfig({ RD: [account] });
    const fixtureData = fixture();
    const directory = vi.spyOn(TrackingService.prototype, "getTeamWork");
    const interaction = prompted(["2026-11-24", "0.75", "1.25", work, phrase]);
    const output = runtime(config, interaction.prompt);

    await expect(runCli(["task", "effort", "11"], output)).resolves.toBe(0);
    expect(directory).not.toHaveBeenCalled();
    expect(interaction.questions).toHaveLength(5);
    expect(fixtureData.posted()).toBe(1);
    expect(fixtureData.postBody()).toEqual({
      date: ["2026-11-24"],
      consumed: [0.75],
      left: [1.25],
      work: [work],
    });
    expect(stdoutText(output)).toContain("任务 #11 【研发】查询");
    expect(stdoutText(output)).toContain("既有联调");
    expect(stdoutText(output)).toContain(work);
    expect(stdoutText(output)).toContain('"expectedConsumed": 2');
    expect(receipt(output)).toMatchObject({ status: "confirmed" });
    assertNoSensitiveData(output.stderr.mock.calls, [password, work]);
  });

  it("短语不符不写入", async () => {
    enableEffortCapability();
    const config = await teamConfig({ RD: [account] });
    const fixtureData = fixture();
    const interaction = prompted(["2026-11-24", "0.75", "1.25", work, ""]);
    const output = runtime(config, interaction.prompt);

    await expect(runCli(["task", "effort", "11"], output)).resolves.toBe(1);
    expect(fixtureData.posted()).toBe(0);
    expect(stderrText(output)).toContain("已取消");
  });

  it("他人任务在阅读详情后被拒绝，不索取事实也不写入", async () => {
    enableEffortCapability();
    const config = await teamConfig({ RD: [account] });
    const fixtureData = fixture({ assignedTo: "other" });
    const interaction = prompted([]);
    const output = runtime(config, interaction.prompt);

    await expect(runCli(["task", "effort", "11"], output)).resolves.toBe(1);
    expect(interaction.questions).toEqual([]);
    expect(fixtureData.posted()).toBe(0);
    expect(stderrText(output)).toContain("PERMISSION_DENIED");
    expect(stdoutText(output)).toBe("");
  });

  it("未开始或非叶子任务在阅读详情后被拒绝，不索取事实", async () => {
    enableEffortCapability();
    const config = await teamConfig({ RD: [account] });
    const fixtureData = fixture({ status: "wait" });
    const interaction = prompted([]);
    const output = runtime(config, interaction.prompt);

    await expect(runCli(["task", "effort", "11"], output)).resolves.toBe(1);
    expect(interaction.questions).toEqual([]);
    expect(fixtureData.posted()).toBe(0);
    expect(stderrText(output)).toContain("RULE_VIOLATION");
    expect(stderrText(output)).toContain("实际开始");
  });

  it("unknown 回执保留且只发送一次，提示到禅道核对不重跑", async () => {
    enableEffortCapability();
    const config = await teamConfig({ RD: [account] });
    const fixtureData = fixture({ hideEffortAfterPost: true });
    const interaction = prompted(["2026-11-24", "0.75", "1.25", work, phrase]);
    const output = runtime(config, interaction.prompt);

    await expect(runCli(["task", "effort", "11"], output)).resolves.toBe(1);
    expect(fixtureData.posted()).toBe(1);
    expect(receipt(output)).toMatchObject({
      status: "unknown",
      opId: expect.any(String),
    });
    expect(stderrText(output)).toContain("不要重跑");
  });

  it("多职责由本人在终端明选，不接受命令行传入职责", async () => {
    enableEffortCapability();
    const config = await teamConfig({
      RD: [account],
      RM: [account],
    });
    fixture();
    const interaction = prompted([
      "RD",
      "2026-11-24",
      "0.75",
      "1.25",
      work,
      phrase,
    ]);
    const output = runtime(config, interaction.prompt);

    await expect(runCli(["task", "effort", "11"], output)).resolves.toBe(0);
    expect(interaction.questions[0]).toContain("RD");
    expect(interaction.questions[0]).toContain("RM");
    expect(receipt(output)).toMatchObject({ status: "confirmed" });

    const blocked = blockedFetch();
    const injected = runtime(config, prompted([]).prompt);
    await expect(
      runCli(["task", "effort", "11", "--role", "RM"], injected),
    ).resolves.toBe(2);
    expect(injected.stderr).toHaveBeenCalledWith("参数不合法。\n");
    expect(blocked).not.toHaveBeenCalled();
  });

  it("RM 职责按本人和所属执行团队资格登记", async () => {
    enableEffortCapability();
    const config = await teamConfig({ RM: [account] }, account);
    fixture();
    const interaction = prompted(["2026-11-24", "0.75", "1.25", work, phrase]);
    const output = runtime(config, interaction.prompt);

    await expect(runCli(["task", "effort", "11"], output)).resolves.toBe(0);
    expect(receipt(output)).toMatchObject({ status: "confirmed" });
  });

  it("QA_LEAD 按既有职责映射选择 QA，不因前端枚举遗漏", async () => {
    enableEffortCapability();
    const config = await teamConfig({ QA_LEAD: [account] });
    fixture({ type: "test" });
    const interaction = prompted(["2026-11-24", "0.75", "1.25", work, phrase]);
    const output = runtime(config, interaction.prompt);

    await expect(runCli(["task", "effort", "11"], output)).resolves.toBe(0);
    expect(receipt(output)).toMatchObject({ status: "confirmed" });
  });

  it("未验证能力在没有任务编号时也不读工作目录，直接退回原生入口", async () => {
    const config = await teamConfig({ RD: [account] });
    const fetchMock = blockedFetch();
    const directory = vi.spyOn(TrackingService.prototype, "getTeamWork");
    const interaction = prompted([]);
    const output = runtime(config, interaction.prompt);

    await expect(runCli(["task", "effort"], output)).resolves.toBe(1);
    expect(directory).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(interaction.questions).toEqual([]);
    expect(stderrText(output)).toContain("CAPABILITY_UNVERIFIED");
    expect(stderrText(output)).toContain("交互终端");
  });

  it("无编号时列出本人工作目录候选并按序号选择", async () => {
    enableEffortCapability();
    const config = await teamConfig({ RD: [account] });
    const { fetchMock } = fixture();
    const interaction = prompted([
      "1",
      "2026-11-24",
      "0.75",
      "1.25",
      work,
      phrase,
    ]);
    const output = runtime(config, interaction.prompt);

    const code = await runCli(["task", "effort"], output);
    expect(code, stderrText(output)).toBe(0);
    const paths = fetchMock.mock.calls.map(
      ([url]) => new URL(String(url)).pathname,
    );
    expect(paths).toContain("/api.php/v1/executions/7/tasks");
    expect(stdoutText(output)).not.toContain("他人负责的任务");
    expect(interaction.questions[0]).toContain("候选序号");
    expect(stdoutText(output)).toContain("#11");
    expect(receipt(output)).toMatchObject({ status: "confirmed" });
  });

  it("候选不完整时只允许重试或退出，重读成功后重新选择", async () => {
    enableEffortCapability();
    const config = await teamConfig({ RD: [account] });
    fixture();
    const directory = vi
      .spyOn(TrackingService.prototype, "getTeamWork")
      .mockResolvedValueOnce(teamWork("partial"))
      .mockResolvedValue(teamWork());
    const interaction = prompted([
      "R",
      "1",
      "2026-11-24",
      "0.75",
      "1.25",
      work,
      phrase,
    ]);
    const output = runtime(config, interaction.prompt);

    await expect(runCli(["task", "effort"], output)).resolves.toBe(0);
    expect(directory).toHaveBeenCalledTimes(2);
    expect(stderrText(output)).toContain("候选读取不完整");
    expect(interaction.questions[0]).toContain("R 重试读取");
    expect(receipt(output)).toMatchObject({ status: "confirmed" });
  });

  it("候选读取失败时不接受目录外编号，只允许重试或退出", async () => {
    enableEffortCapability();
    const config = await teamConfig({ RD: [account] });
    const fixtureData = fixture();
    vi.spyOn(TrackingService.prototype, "getTeamWork").mockRejectedValue(
      new BztError("ZENTAO_UNAVAILABLE", "工作目录读取失败"),
    );
    const interaction = prompted(["11", ""]);
    const output = runtime(config, interaction.prompt);

    await expect(runCli(["task", "effort"], output)).resolves.toBe(1);
    expect(fixtureData.posted()).toBe(0);
    expect(
      interaction.questions.every((q) => !q.includes("实际工作日期")),
    ).toBe(true);
    const paths = fixtureData.fetchMock.mock.calls.map(
      ([input]) => new URL(String(input)).pathname,
    );
    expect(paths).not.toContain("/api.php/v1/tasks/11");
    expect(stderrText(output)).toContain("无法读取本人工作目录");
    expect(stderrText(output)).toContain("请输入 R 重试读取");
  });

  it("完整候选外的编号不被接受，不读取详情也不写入", async () => {
    enableEffortCapability();
    const config = await teamConfig({ RD: [account] });
    const fixtureData = fixture();
    vi.spyOn(TrackingService.prototype, "getTeamWork").mockResolvedValue(
      teamWork(),
    );
    const interaction = prompted(["#99", ""]);
    const output = runtime(config, interaction.prompt);

    await expect(runCli(["task", "effort"], output)).resolves.toBe(1);
    expect(fixtureData.posted()).toBe(0);
    expect(
      interaction.questions.every((q) => !q.includes("实际工作日期")),
    ).toBe(true);
    const paths = fixtureData.fetchMock.mock.calls.map(
      ([input]) => new URL(String(input)).pathname,
    );
    expect(paths).not.toContain("/api.php/v1/tasks/11");
    expect(stderrText(output)).toContain("未选择完整候选列表");
  });

  it("完整空目录只允许重读或退出，不索取事实", async () => {
    enableEffortCapability();
    const config = await teamConfig({ RD: [account] });
    const fixtureData = fixture();
    vi.spyOn(TrackingService.prototype, "getTeamWork").mockResolvedValue(
      teamWork("complete", []),
    );
    const interaction = prompted([""]);
    const output = runtime(config, interaction.prompt);

    await expect(runCli(["task", "effort"], output)).resolves.toBe(1);
    expect(stdoutText(output)).toContain("没有处于进行中");
    expect(stderrText(output)).toContain("R 当场重试读取");
    expect(fixtureData.posted()).toBe(0);
    const paths = fixtureData.fetchMock.mock.calls.map(
      ([input]) => new URL(String(input)).pathname,
    );
    expect(paths).not.toContain("/api.php/v1/tasks/11");
  });

  it("缺少任务编号时按 #稳定编号选择，帮助经 argv 可用", async () => {
    enableEffortCapability();
    const config = await teamConfig({ RD: [account] });
    fixture();
    vi.spyOn(TrackingService.prototype, "getTeamWork").mockResolvedValue(
      teamWork(),
    );
    const interaction = prompted([
      "#11",
      "2026-11-24",
      "0.75",
      "1.25",
      work,
      phrase,
    ]);
    const output = runtime(config, interaction.prompt);

    await expect(runCli(["task", "effort"], output)).resolves.toBe(0);
    expect(interaction.questions[0]).toContain("#任务编号");
    expect(receipt(output)).toMatchObject({ status: "confirmed" });

    const help = runtime(config);
    await expect(runCli(["task", "effort", "--help"], help)).resolves.toBe(0);
    expect(help.stdout).toHaveBeenCalledWith(
      expect.stringContaining("bzt task effort"),
    );
  });
});
