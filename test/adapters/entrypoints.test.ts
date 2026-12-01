import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { assertNoSensitiveData } from "../helpers/assert-no-sensitive-data.ts";

const command = fileURLToPath(
  new URL("../../dist/adapters/cli/bzt.js", import.meta.url),
);
const repo = fileURLToPath(new URL("../../", import.meta.url));
const blockNetwork =
  "data:text/javascript," +
  encodeURIComponent(String.raw`globalThis.fetch = () => {
    process.stderr.write("UNEXPECTED_FETCH\n");
    throw new Error("离线测试禁止发送请求。");
  };`);
const syntheticCredential = "bzt-integration-test-secret";
const credentialsEnv = {
  ZENTAO_BASE_URL: "https://fixture.test",
  ZENTAO_ACCOUNT: "acct_test",
  ZENTAO_PASSWORD: syntheticCredential,
};
let homeDir: string;
beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), "bzt-cli-"));
});
afterEach(() => {
  rmSync(homeDir, { recursive: true, force: true });
});

function run(args: string[], input?: string, env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(
    process.execPath,
    ["--import", blockNetwork, command, ...args],
    {
      input,
      encoding: "utf8",
      timeout: 40_000,
      windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot,
        USERPROFILE: homeDir,
        HOME: homeDir,
        ...env,
      },
    },
  );
  expect(result.error).toBeUndefined();
  expect(result.stderr).not.toContain("UNEXPECTED_FETCH");
  assertNoSensitiveData(result.stderr, [syntheticCredential]);
  assertNoSensitiveData(result.stdout, [syntheticCredential]);
  return result;
}

it("WP-00 编译后的 bzt --help 可用", () => {
  const result = run(["--help"]);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("bzt doctor");
  expect(result.stdout).toContain("bzt probe capture");
  expect(result.stdout).toContain("bzt mcp");
  expect(result.stdout).toContain("bzt install-agent");
});

it.each([
  ["codex", ".codex"],
  ["claude", ".claude"],
  ["gemini", ".gemini"],
  ["workbuddy", ".workbuddy"],
])("WP-21 编译入口可安装 %s Skill", (agent, dir) => {
  expect(run(["install-agent", agent], undefined, credentialsEnv).status).toBe(
    0,
  );
  expect(
    existsSync(join(homeDir, dir, "skills", "better-zentao", "SKILL.md")),
  ).toBe(true);
  const renderer = join("skills", "better-zentao", "scripts", "am.mjs");
  expect(
    readFileSync(join(homeDir, dir, renderer)).equals(
      readFileSync(join(repo, renderer)),
    ),
  ).toBe(true);
});

it("AC-SKILL-02 编译入口升级旧 WorkBuddy Skill 并输出启动器与结构化结果", () => {
  const dir = join(homeDir, ".workbuddy", "skills", "better-zentao");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "旧版 Skill");
  const envFile = join(homeDir, "路径测试.env");
  mkdirSync(envFile);
  const result = run([
    "install-agent",
    "workbuddy",
    "--entry",
    command,
    "--credentials",
    envFile,
    "--json",
  ]);
  expect(result.status).toBe(0);
  const launcher = {
    command: process.execPath,
    args: ["--env-file-if-exists=" + envFile, command, "mcp"],
  };
  expect(JSON.parse(result.stdout)).toMatchObject({
    status: "upgraded",
    skill: { dir, changed: true },
    mcp: { status: "installed", ...launcher },
    envFilePath: envFile,
  });
  const config = JSON.parse(
    readFileSync(join(homeDir, ".workbuddy", "mcp.json"), "utf8"),
  );
  expect(config.mcpServers["better-zentao"]).toEqual({
    type: "stdio",
    ...launcher,
  });
  expect(existsSync(join(dir, "references", "html-review.md"))).toBe(true);
});

it.each(["config-ui", "snapshot", "digest", "schedule-task"])(
  "WP-38 编译后的帮助列出 %s",
  (command) => {
    const result = run(["--help"]);
    expect(result.stdout).toContain("bzt " + command);
  },
);

it("WP-21 编译入口拒绝同时传入两种 Agent 参数", () => {
  expect(run(["install-agent", "codex", "--agent", "gemini"]).status).toBe(2);
});

it("N7 安装包缺少 Skill 时不读取包外同名文件", () => {
  const fixture = mkdtempSync(join(repo, ".tmp-package-"));
  try {
    const pkg = join(fixture, "package");
    cpSync(join(repo, "dist"), join(pkg, "dist"), { recursive: true });
    const outside = join(fixture, "skills", "better-zentao");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "SKILL.md"), "包外替身");
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        blockNetwork,
        join(pkg, "dist", "adapters", "cli", "bzt.js"),
        "install-agent",
        "codex",
      ],
      {
        encoding: "utf8",
        timeout: 40_000,
        windowsHide: true,
        env: {
          SystemRoot: process.env.SystemRoot,
          USERPROFILE: homeDir,
          HOME: homeDir,
        },
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(existsSync(join(homeDir, ".codex", "config.toml"))).toBe(false);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

it("WP-00 错误命令只写 stderr 且不复述参数", () => {
  const result = run(["--" + syntheticCredential]);
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("参数不合法");
});

it("CFG-01 编译后的 doctor 离线检查配置", () => {
  const result = run(["doctor"], undefined, credentialsEnv);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, missingEnv: [] });
});

it.each(["team", "user"])(
  "CFG-10 %s 错误路径隐藏短密码和机器人密钥",
  (source) => {
    const state = join(homeDir, ".better-zentao");
    mkdirSync(state);
    const path =
      source === "team"
        ? join(homeDir, "team.json")
        : join(state, "config.json");
    const password = "q7x9";
    const key = "g4k2";
    writeFileSync(
      path,
      JSON.stringify({ ["setting_" + password]: 1, ["setting_" + key]: 2 }),
    );
    const result = run(["doctor"], undefined, {
      ...credentialsEnv,
      ZENTAO_PASSWORD: password,
      BZT_WECOM_WEBHOOK: "https://fixture.test/cgi-bin/webhook/send?key=" + key,
      ...(source === "team" ? { BZT_CONFIG: path } : {}),
    });
    expect(result.status).toBe(1);
    assertNoSensitiveData([result.stdout, result.stderr], [password, key]);
    expect(JSON.parse(result.stdout).configError.details.fields).toEqual([
      "[已脱敏]",
    ]);
  },
);

it("WP-02 doctor 可加载有效的 BZT_CONFIG，日历未覆盖时告警但退出码为 0", () => {
  const path = join(homeDir, "team.json");
  writeFileSync(
    path,
    '{"version":1,"probe":{"productId":29},"calendar":{"holidays":[]}}',
  );
  const webhook =
    "https://fixture.test/cgi-bin/webhook/send?key=fixture-integration-key";
  const result = run(["doctor"], undefined, {
    ...credentialsEnv,
    BZT_CONFIG: path,
    BZT_WECOM_WEBHOOK: webhook,
  });
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: true,
    warnings: [{ check: "CFG-07", severity: "warning" }],
  });
  assertNoSensitiveData(
    [result.stdout, result.stderr],
    [path, webhook, "fixture-integration-key"],
  );
});

it("CFG-08 / S01 doctor 拒绝含内嵌凭据或片段的企微地址且输出脱敏", () => {
  const user = "fixture-webhook-user";
  const password = "fixture-webhook-password";
  const key = "fixture-webhook-key";
  const fragment = "fixture-webhook-fragment";
  const path = "/cgi-bin/webhook/send?key=" + key;
  const addresses = [
    `https://${user}:${password}@fixture.test${path}`,
    `https://fixture.test${path}#${fragment}`,
  ];
  for (const webhook of addresses) {
    const result = run(["doctor"], undefined, {
      ...credentialsEnv,
      BZT_WECOM_WEBHOOK: webhook,
    });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      configError: {
        code: "INVALID_INPUT",
        details: { fields: ["BZT_WECOM_WEBHOOK"] },
      },
    });
    assertNoSensitiveData(
      [result.stdout, result.stderr],
      [webhook, user, password, key, fragment],
    );
  }
});

it("CFG-10 / S01 doctor 拒绝包含凭据的团队文件，标准输出与错误输出均脱敏", () => {
  const path = join(homeDir, "team.json");
  const key = "bzt-file-key-fixture-only";
  writeFileSync(
    path,
    JSON.stringify({
      aliases: { 角色: "https://fixture.test/webhook?key=" + key },
    }),
  );
  const result = run(["doctor"], undefined, {
    ...credentialsEnv,
    BZT_CONFIG: path,
  });
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: false,
    configError: {
      code: "INVALID_INPUT",
      message: expect.stringContaining("疑似凭据"),
      details: { fields: ["aliases.角色"] },
    },
  });
  assertNoSensitiveData([result.stdout, result.stderr], [path, key]);
});

it("CFG-12 doctor 检查个人配置并阻止越权覆盖", () => {
  const state = join(homeDir, ".better-zentao");
  mkdirSync(state);
  writeFileSync(join(state, "config.json"), '{"probe":{"productId":43}}');
  const result = run(["doctor"], undefined, credentialsEnv);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: false,
    configError: { code: "INVALID_INPUT", details: { fields: ["probe"] } },
  });
});

it("CFG-12 传入 CLI 覆盖时，--config 优先且 --product 不能改写探查产品", () => {
  const path = join(homeDir, "cli-team.json");
  writeFileSync(path, '{"probe":{"productId":29}}');
  const args = ["doctor", "--config", path, "--product", "43"];
  const env = { ...credentialsEnv, BZT_CONFIG: join(homeDir, "missing.json") };
  expect(run(args, undefined, env).status).toBe(0);
  writeFileSync(path, '{"probe":{"productId":43}}');
  const result = run(args, undefined, env);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: false,
    configError: {
      code: "INVALID_INPUT",
      details: { fields: ["probe.productId"] },
    },
  });
});

it("CFG-01 缺少必填环境变量时返回非零状态和变量名", () => {
  const result = run(["doctor"]);
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toMatchObject({
    ok: false,
    missingEnv: ["ZENTAO_BASE_URL", "ZENTAO_ACCOUNT", "ZENTAO_PASSWORD"],
  });
});

it("WP-03 编译后的采集命令缺少必填环境变量时只输出安全错误", () => {
  const out = join(homeDir, "fixtures");
  const result = run(["probe", "capture", "--out", out]);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("CONFIG_MISSING");
  expect(result.stderr).toContain("ZENTAO_BASE_URL");
  expect(result.stderr).toContain("ZENTAO_ACCOUNT");
  expect(result.stderr).toContain("ZENTAO_PASSWORD");
  expect(existsSync(out)).toBe(false);
  assertNoSensitiveData(result.stderr, [out]);
});

it.each([
  ["缺少子命令", ["probe"]],
  ["未知子命令", ["probe", syntheticCredential]],
  ["未知选项", ["probe", "capture", "--" + syntheticCredential]],
  ["空输出目录", ["probe", "capture", "--out", "  "]],
  ["非法产品编号", ["probe", "capture", "--product", "0"]],
  ["空配置路径", ["probe", "capture", "--config", "  "]],
])("WP-03 编译后的采集命令拒绝%s", (_name, args) => {
  const result = run(args, undefined, credentialsEnv);
  expect(result.status).toBe(2);
  expect(result.stdout).toBe("");
  expect(result.stderr).not.toBe("");
});

it("WP-03 编译后的采集命令不回显损坏的配置内容和路径", () => {
  const out = join(homeDir, "fixtures");
  const config = join(homeDir, "invalid-team.json");
  writeFileSync(config, `{"version":"${syntheticCredential}`, "utf8");
  const result = run(
    ["probe", "capture", "--out", out, "--config", config],
    undefined,
    credentialsEnv,
  );
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("INVALID_INPUT");
  expect(existsSync(out)).toBe(false);
  assertNoSensitiveData(result.stderr, [out, config]);
});

it("WP-00 离线 MCP initialize 的 stdout 只有一条 JSON-RPC 响应", () => {
  const init = {
    jsonrpc: "2.0",
    id: 17,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "offline-test", version: "1.0.0" },
    },
  };
  const result = run(["mcp"], JSON.stringify(init) + "\n");
  expect(result.status).toBe(0);
  const frames = result.stdout.trimEnd().split("\n");
  expect(frames).toHaveLength(1);
  expect(JSON.parse(frames[0] ?? "")).toMatchObject({
    jsonrpc: "2.0",
    id: 17,
    result: {
      protocolVersion: init.params.protocolVersion,
      serverInfo: { name: "better-zentao" },
    },
  });
});

it("WP-38 编译后配置页、摘要、默认快照与任务计划均走各自入口", () => {
  const team = join(homeDir, "team.json");
  const env = { BZT_HOME: homeDir, ZENTAO_ACCOUNT: "collector" };
  writeFileSync(
    team,
    JSON.stringify({
      notify: { digest: { collector: "collector" } },
      snapshot: { collector: "snapshot-collector", day: 3 },
    }),
  );
  expect(run(["config-ui", "--config", team], undefined, env).status).toBe(0);
  expect(existsSync(join(homeDir, "team-config-editor.html"))).toBe(true);
  expect(
    run(["digest", "--config", team, "--force"], undefined, env).status,
  ).toBe(0);
  expect(run(["snapshot", "--config", team], undefined, env).status).toBe(1);
  const task = run(
    ["schedule-task", "install", "snapshot", "--dry-run", "--config", team],
    undefined,
    { ...env, ZENTAO_ACCOUNT: "snapshot-collector" },
  );
  expect(task.status, task.stderr).toBe(0);
  expect(task.stdout).toContain("bzt snapshot capture");
  expect(task.stdout).toContain("<Day>3</Day>");
  expect(existsSync(join(homeDir, "scheduler"))).toBe(false);
  for (const cmd of ["config-ui", "snapshot", "digest", "schedule-task"])
    expect(run([cmd, "--" + syntheticCredential], undefined, env).status).toBe(
      2,
    );
}, 20_000);
