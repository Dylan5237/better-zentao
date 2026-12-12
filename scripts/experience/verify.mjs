// 仅启动本进程独占的回环演示端口。验证过程中不使用真实账号、个人目录或企微。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { origin, ports } from "./isolate.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { dataset, designAgentTeam } from "./data.mjs";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const kit = process.argv[2] === "--kit" ? resolve(process.argv[3]) : undefined;
const [web = "18591", up = "18592"] = kit
  ? ["18481", "18482"]
  : process.argv.slice(2);
ports(web, up);
const directory = fileURLToPath(new URL(".", import.meta.url));
const root = await mkdtemp(join(tmpdir(), "bzt-verify-"));
const base = origin(web);
const node = kit ? join(kit, "node", "node.exe") : process.execPath;
const starter = kit && join(kit, "experience", "start.mjs");
const app = spawn(
  node,
  kit
    ? [starter, "--serve"]
    : [
        join(directory, "demo.mjs"),
        resolve(directory, "../.."),
        web,
        up,
        "1",
        join(root, "server"),
      ],
  {
    env: {
      SystemRoot: process.env.SystemRoot,
      NODE_USE_ENV_PROXY: "0",
      TEMP: root,
      TMP: root,
    },
    stdio: ["pipe", "pipe", "inherit"],
  },
);
const agent = new Client({ name: "bzt-design-experience", version: "1" });
const secret = "demo123";
const stop = setTimeout(() => app.kill(), 60000);
async function post(path, body, headers) {
  const response = await fetch(base + "/api/" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base, ...headers },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  return { response, result: await response.json() };
}
async function user(account) {
  const { response, result } = await post("login", {
    instanceId: "demo",
    account,
    password: secret,
  });
  assert.ok(response.ok);
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie && result.csrfToken);
  const call = async (tool, input = {}) =>
    (
      await post(
        "call",
        { role: account.toUpperCase(), tool, input },
        { cookie, "X-Bzt-Csrf": result.csrfToken },
      )
    ).result;
  call.adjust = (body) =>
    post("tasks/deadline-adjust", body, {
      cookie,
      "X-Bzt-Csrf": result.csrfToken,
    });
  call.notifications = async () => {
    const response = await fetch(base + "/api/notifications/preview", {
      headers: { cookie },
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  return call;
}
try {
  const ready = await Promise.race([
    once(app.stdout, "data").then(([b]) => JSON.parse(b)),
    once(app, "exit").then(() => {
      throw Error("隔离服务启动失败");
    }),
  ]);
  assert.equal(ready.ready, base);
  assert.equal(ready.notify, "dry-run");
  assert.equal(ready.readOnly, false);
  if (kit) {
    const loginPage = await fetch(base + "/");
    assert.match(await loginPage.text(), /隔离体验/u);
    const loginScript = await fetch(base + "/app.js");
    assert.match(await loginScript.text(), /请勿输入真实账号/u);
    const shell = await fetch(base + "/meridian-shell.js");
    assert.match(await shell.text(), /隔离体验 · 合成数据/u);
    // 同一标签页重启体验包时，上一轮的回执不能锁住这次的表单。
    const { run } = await (await fetch(origin(up) + "/stats")).json();
    assert.match(run, /^bzt-tg-[a-zA-Z0-9]{6}$/u);
    const writes = await (await fetch(base + "/write-views.js")).text();
    assert.ok(writes.includes(`bzt.demo.${run}.operation.`));
    assert.ok(!writes.includes("bzt.portal.operation."));
  }
  const wrong = await post("login", {
    instanceId: "demo",
    account: "ds",
    password: "ds",
  });
  assert.equal(wrong.response.ok, false);
  const ds = await user("ds"),
    rm = await user("rm"),
    qa = await user("qa");
  const home = await ds("get_my_work", { markSeen: false, homeView: "full" });
  assert.equal(home.completeness, "complete");
  const notices = await ds.notifications();
  const upcoming = notices.taskDeadline;
  assert.equal(upcoming.mode, "dry-run");
  assert.equal(upcoming.completeness, "complete");
  assert.equal(
    upcoming.digest.previewMessage.url,
    base + "/?view=notifications-preview",
  );
  const overdue = upcoming.items.find(({ id }) => id === 1182);
  assert.equal(overdue.timeState, "overdue");
  assert.equal(overdue.managerAccount, "dm");
  assert.equal(
    overdue.previewMessage.url,
    base + "/?view=task-deadline&taskId=1182",
  );
  assert.ok(
    !(await qa.notifications()).taskDeadline.items.some(
      ({ id }) => id === 1182,
    ),
  );
  assert.equal(notices.bugLifecycle.mode, "off");
  assert.ok(
    home.data.action.dueToday.length && home.data.action.overdue.length,
  );
  const adjustment = {
    taskId: overdue.id,
    expectedOldDeadline: overdue.deadline,
    newDeadline: home.data.action.dueToday[0].deadline,
    reason: "演示中已重新核对设计交接时间",
    requestId: "demo-ds-deadline-1182",
  };
  const refused = await qa.adjust({
    ...adjustment,
    requestId: "demo-qa-deadline-1182",
  });
  assert.equal(refused.response.ok, false);
  const adjusted = await ds.adjust(adjustment);
  assert.equal(adjusted.result.writeState, "confirmed", adjusted.result.code);
  const changed = (await ds.notifications()).taskDeadline.items.find(
    ({ id }) => id === 1182,
  );
  assert.equal(changed.deadline, adjustment.newDeadline);
  assert.equal(changed.timeState, "due_today");
  const refreshed = await ds("get_my_work", {
    homeView: "tasks",
    markSeen: false,
  });
  assert.ok(refreshed.data.action.dueToday.some(({ id }) => id === 1182));
  assert.ok(!refreshed.data.action.overdue.some(({ id }) => id === 1182));
  const source = async () =>
    (await ds("get_story_progress", { storyId: 116 })).data;
  assert.equal((await source()).progress.value, "待移交");
  const request = { storyId: 116, mode: "from_design", notify: false };
  assert.equal((await qa("handoff_story", request)).ok, false);
  const preview = await ds("handoff_story", request);
  assert.equal(preview.level, "W2", preview.code);
  assert.equal(
    (await ds("confirm_operation", { opId: preview.opId })).code,
    "PREVIEW_REQUIRED",
  );
  assert.deepEqual((await source()).related.features, []);
  await delay(3100);
  const receipt = await ds("confirm_operation", {
    opId: preview.opId,
    previewAck: true,
  });
  assert.equal(receipt.status, "confirmed", receipt.code);
  const id = receipt.created[0].id;
  const op = { opId: preview.opId };
  assert.equal(
    (await ds("confirm_operation", { ...op, previewAck: true })).code,
    "PERMISSION_DENIED",
  );
  assert.equal((await qa("get_operation", op)).code, "PERMISSION_DENIED");
  assert.deepEqual(
    (await ds("get_operation", op)).data.created,
    receipt.created,
  );
  assert.deepEqual((await source()).related.features, [id]);
  assert.equal((await source()).progress.value, "已移交");
  const target = await rm("get_story_progress", { storyId: id });
  assert.equal(target.data.people.currentOwner, "rm");
  const tasks = await rm("decompose_stories", {
    storyIds: [id],
    template: "feature",
    execution: "7",
    assignees: { dev: "rd", test: "qa", acceptance: "ds" },
    notify: false,
  });
  assert.equal(tasks.level, "W2", tasks.code);
  await delay(3100);
  const created = await rm("confirm_operation", {
    opId: tasks.opId,
    previewAck: true,
  });
  assert.equal(created.status, "confirmed", created.code);
  const follow = await ds("get_story_progress", { storyId: id });
  assert.equal(follow.completeness, "complete");
  assert.deepEqual(
    follow.data.stages.filter((row) => row.required).map((row) => row.state),
    ["not_started", "not_started", "not_started"],
  );
  assert.equal((await ds("get_story_progress", { storyId: 201 })).ok, false);
  const team = designAgentTeam(dataset());
  assert.deepEqual(Object.keys(team.products), ["29"]);
  assert.deepEqual(Object.keys(team.modules), ["29:4", "29:5"]);
  const teamFile = join(root, "design-team.json");
  await writeFile(teamFile, JSON.stringify(team), { flag: "wx", mode: 0o600 });
  const env = {
    BZT_HOME: join(root, "profile"),
    BZT_CONFIG: teamFile,
    HOME: root,
    USERPROFILE: root,
    APPDATA: root,
    LOCALAPPDATA: root,
    TMP: root,
    TEMP: root,
    ZENTAO_ACCOUNT: "ds",
    ZENTAO_PASSWORD: secret,
    ZENTAO_BASE_URL: origin(up) + "/",
    NODE_USE_ENV_PROXY: "0",
  };
  await agent.connect(
    new StdioClientTransport({
      command: node,
      args: kit
        ? ["--no-use-env-proxy", starter, "--mcp", "ds"]
        : [resolve(directory, "../../dist/adapters/cli/bzt.js"), "mcp"],
      cwd: root,
      env: kit
        ? {
            SystemRoot: process.env.SystemRoot,
            TEMP: root,
            TMP: root,
            // 企业宿主可能开启系统代理，隔离 MCP 必须始终直连本机。
            NODE_USE_ENV_PROXY: "1",
            HTTP_PROXY: "http://127.0.0.1:1/",
            HTTPS_PROXY: "http://127.0.0.1:1/",
            NO_PROXY: "",
            ZENTAO_ACCOUNT: "qa",
            ZENTAO_BASE_URL: "http://127.0.0.1:1/",
          }
        : env,
      stderr: "pipe",
    }),
  );
  if (kit) {
    const { version } = JSON.parse(
      await readFile(join(kit, "integrity.json"), "utf8"),
    );
    assert.equal(agent.getServerVersion()?.version, version);
  }
  const catalog = (await agent.listTools()).tools;
  assert.equal(catalog.length, 19);
  for (const name of [
    "handoff_story",
    "decompose_stories",
    "create_story",
    "confirm_operation",
    "get_operation",
  ])
    assert.ok(catalog.some((tool) => tool.name === name));
  const query = async (storyId) =>
    JSON.parse(
      (
        await agent.callTool({
          name: "get_story_progress",
          arguments: { storyId },
        })
      ).content[0].text,
    );
  assert.deepEqual((await query(116)).data.related.features, [id]);
  assert.deepEqual((await query(id)).data.stages, follow.data.stages);
  assert.equal((await query(201)).ok, false);
  console.log(
    JSON.stringify({
      verified: true,
      design: 116,
      feature: id,
      tasks: created.created.length,
      notifyMode: upcoming.mode,
      messagesSent: 0,
      tools: catalog.length,
    }),
  );
} finally {
  await agent.close();
  clearTimeout(stop);
  if (app.exitCode === null && app.signalCode === null) {
    const ended = once(app, "exit");
    app.kill();
    await ended;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
