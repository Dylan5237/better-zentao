import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const skill = new URL("../../skills/better-zentao/", import.meta.url);
const script = new URL("scripts/am.mjs", skill);
const license = (name: string) =>
  readFileSync(new URL("licenses/answer-me-with-html/" + name, skill), "utf8");

it("AC-SKILL-01 固定渲染器字节与许可，Skill 使用内置入口", () => {
  const source = readFileSync(script);
  expect(source).toHaveLength(1_179_715);
  expect(createHash("sha256").update(source).digest("hex")).toBe(
    "18b4e7d794bc0d890608ba4bd88421c01d3783415559ac31d5181565d556b0c6",
  );
  expect(license("LICENSE")).toContain(
    "Copyright (c) 2026 Answer me with HTML contributors",
  );
  expect(license("OFL-Bangers.txt")).toContain(
    "SIL OPEN FONT LICENSE Version 1.1",
  );
  const notice = license("NOTICE.md");
  for (const term of [
    "0.6.3",
    "Temml",
    "Apache License 2.0",
    "dagre",
    "Bangers",
  ])
    expect(notice).toContain(term);
  const guide = readFileSync(new URL("SKILL.md", skill), "utf8");
  expect(guide).toContain("scripts/am.mjs");
  expect(guide).toContain("AM_NO_UPDATE_CHECK=1");
  expect(guide).not.toContain("skills/answer-me-with-html");
  expect(guide.match(/previewAck=true/gu)).toHaveLength(1);
});

it("US-DS-03 设计移交指明单条需求核对路径、默认接收人和缺口边界", () => {
  const guide = readFileSync(new URL("SKILL.md", skill), "utf8");
  expect(guide).toMatch(/view=full[^。]*related\.features/u);
  expect(guide).toMatch(/view=dev[^。]*验收/u);
  expect(guide).toMatch(/mode=from_design[^。]*省略[^。]*receiver/u);
  expect(guide).toContain("缺口不能解释成“尚未移交”");
});

it("AC-SKILL-01 NOTICE 引用的许可文件随 Skill 一起提供", () => {
  const links = Array.from(
    license("NOTICE.md").matchAll(/\[[^\]\n]+\]\(([^)\s:]+)\)/gu),
    ([, path]) => path!,
  );
  expect(links).toEqual(
    expect.arrayContaining([
      "LICENSE",
      "OFL-Bangers.txt",
      "dagre-LICENSE.txt",
      "Apache-2.0.txt",
    ]),
  );
  for (const path of links) expect(license(path).trim()).not.toBe("");
});

it("AC-SKILL-01 在隔离目录渲染 stdin，按 ID 修订并拒绝不存在的面板", () => {
  const home = mkdtempSync(join(tmpdir(), "bzt-skill-render-"));
  const amHome = join(home, "review-html");
  function run(args: string[], input?: string) {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(script), ...args],
      {
        cwd: home,
        input,
        encoding: "utf8",
        timeout: 40_000,
        windowsHide: true,
        env: {
          SystemRoot: process.env.SystemRoot,
          HOME: home,
          USERPROFILE: home,
          AM_HOME: amHome,
          AM_NO_UPDATE_CHECK: "1",
        },
      },
    );
    expect(result.error).toBeUndefined();
    return result;
  }
  try {
    const version = run(["--version"]);
    expect(version.status).toBe(0);
    expect(version.stdout.trim()).toBe("0.6.3");
    const draft = [
      "---",
      "title: 批量审阅",
      "---",
      "",
      "## P01 示例事项",
      "",
      "```kv",
      "状态: 草稿",
      "```",
      "",
      "```ask",
      "采用哪个模块？",
      "* 示例模块",
      "- 暂待确认",
      "```",
      "",
      "## P02 后续事项",
      "",
      "保留此面板。",
      "",
    ].join("\n");
    expect(run(["render", "-", "--no-open"], draft).status).toBe(0);
    const pages = join(amHome, "pages");
    const names = readdirSync(pages);
    expect(names).toHaveLength(1);
    const page = join(pages, names[0]!);
    expect(readFileSync(page, "utf8")).toContain('id="am-source"');
    const revised = "已补充验收标准。\n";
    expect(
      run(["patch", page, "--panel", "P01", "--no-open"], revised).status,
    ).toBe(0);
    const patched = readFileSync(page, "utf8");
    expect(patched).toContain("已补充验收标准");
    expect(patched).toContain("保留此面板");
    expect(
      run(["patch", page, "--panel", "P99", "--no-open"], revised).status,
    ).toBe(1);
    expect(readFileSync(page, "utf8")).toBe(patched);
    expect(readdirSync(home)).toEqual(["review-html"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
