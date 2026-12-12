import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildColleague } from "../../scripts/build-colleague.ts";
// @ts-expect-error Native browser module.
import * as today from "../../web/colleague/today.js";

const { visibleSections, emptyText, adjacentMonth } = today;

const privateKeys = [
  "ZENTAO_PASSWORD",
  "ZENTAO_ACCOUNT",
  "teamConfigPath",
  "fake-zentao",
  "/api/agent",
  "/api/updates",
  "/api/admin",
  "centralAgent",
  "demo-lab",
  "mcp --central",
];
const profile = {
  origin: "https://portal.example.test",
  instanceId: "office",
  baseHash: "d".repeat(64),
};
const folders: string[] = [];
async function temp() {
  const folder = await mkdtemp(join(tmpdir(), "bzt-019-"));
  folders.push(folder);
  return folder;
}
afterEach(async () => {
  for (const folder of folders.splice(0))
    await rm(folder, { recursive: true, force: true });
});
describe("AC-019-1/3 · 交给同事的内网入口", () => {
  it("独立入口不接收口令，客户端不带配置、模拟服务、写入或通知通道", async () => {
    const path = await temp();
    await buildColleague(path, profile);
    expect((await readdir(path)).sort()).toEqual([
      "THIRD-PARTY.txt",
      "start.html",
      "today.mjs",
    ]);
    const page = await readFile(join(path, "start.html"), "utf8");
    expect(page).toContain('href="' + profile.origin + '/"');
    expect(page).not.toMatch(
      /<form|password|type=.password|__PORTAL__|<iframe|https?:\/\/(?!portal\.example\.test)/iu,
    );
    const app = await readFile(join(path, "today.mjs"), "utf8");
    expect(app).toContain(profile.origin);
    for (const key of privateKeys) expect(app.includes(key)).toBe(false);
    expect(app.includes("file:///")).toBe(false);
    expect(await readFile(join(path, "THIRD-PARTY.txt"), "utf8")).toMatch(
      /MIT License|Permission is hereby granted/u,
    );
    await expect(buildColleague(path, profile)).rejects.toThrow();
  });
  it.each([
    { origin: "http://untrusted.test" },
    { origin: "https://host.test/login?to=foo" },
    { instanceId: "x?instance=z" },
    { baseHash: "" },
    { password: "sample-only" },
  ])("拒绝非指定配置与多余信息", async (extra) => {
    const path = await temp();
    await expect(
      buildColleague(path, { ...profile, ...extra }),
    ).rejects.toThrow();
    expect(await readdir(path)).toEqual([]);
  });
  it("查询和本地筛选分开，父风险不混入任务", () => {
    const rows = [
      { kind: "task", id: 5, title: "example", group: "parent" },
      {
        kind: "task",
        id: 6,
        title: "Example 2",
        group: "overdue",
        deadline: "2026-12-02",
      },
      { kind: "story", id: 7, title: "follow", group: "toReview" },
      {
        kind: "task",
        id: 9,
        title: "example 1",
        group: "overdue",
        deadline: "2026-12-01",
      },
    ];
    expect(
      visibleSections(rows, "tasks", "example").flatMap(
        (s: { items: { id: number }[] }) => s.items.map((i) => i.id),
      ),
    ).toEqual([9, 6]);
    expect(visibleSections(rows, "handoff", "#7")).toHaveLength(1);
    expect(visibleSections(rows, "all", "absent")).toHaveLength(0);
    expect(adjacentMonth("2027-01", -1)).toBe("2026-12");
    expect(adjacentMonth("2026-12", 1)).toBe("2027-01");
    expect(emptyText("action", true, false)).toContain("未能核实");
    expect(emptyText("action", false, false)).toContain("尚未临期");
    expect(emptyText("raised", false, false)).toContain("反馈");
    expect(emptyText("action", false, true)).toContain("筛选");
  });
});
