// Run after pnpm build: set BZT_TEST_BROWSER to a Chromium executable, then
// node --test test/browser/ai-workflow.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { copilotTurnRequestSchema } from "../../dist/services/ai/copilot-contracts.js";
import { runCopilotTurn } from "../../dist/services/ai/copilot-service.js";

test("正式阶段拆解表单保护手工输入、采纳、撤销和迟到响应", async (t) => {
  const browser = process.env.BZT_TEST_BROWSER;
  assert.ok(browser, "请将 BZT_TEST_BROWSER 指向 Chrome 或 Edge 可执行文件。");
  const profile = await mkdtemp(join(tmpdir(), "bzt-ai-browser-"));
  t.after(() =>
    rm(profile, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    }),
  );
  let modelCalls = 0;
  let dispatches = 0;
  const server = createServer(async (req, res) => {
    try {
      if (req.url === "/copilot" && req.method === "POST") {
        let raw = "";
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 16384) throw new Error("oversize");
        }
        const request = copilotTurnRequestSchema.parse(JSON.parse(raw));
        const response = await runCopilotTurn({
          principal: { account: "demo", instanceHash: "synthetic" },
          role: "DS",
          month: "2026-11",
          readOnly: false,
          runtime: {
            channel: "ai",
            invoke: () => {
              dispatches++;
              throw new Error("unexpected dispatch");
            },
          },
          gateway: {
            getMasked: () => ({ configured: true, verified: true }),
            complete: async () => {
              modelCalls++;
              return {
                text: JSON.stringify({
                  patches: [
                    { field: "estimates.design", value: "3" },
                    { field: "consumed", value: "4" },
                    { field: "template", value: "feature" },
                  ],
                }),
              };
            },
          },
          isRevoked: () => false,
          request,
        });
        assert.equal(response.proposal.patches.length, 1);
        assert.equal(response.proposal.patches[0].mode, "propose_replace");
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(response));
        return;
      }
      const fixture = req.url === "/";
      if (!fixture && !/^\/web\/[a-z0-9-]+\.js$/u.test(req.url)) {
        res.writeHead(404).end();
        return;
      }
      const path = fixture
        ? new URL("./ai-workflow.html", import.meta.url)
        : new URL("../.." + req.url, import.meta.url);
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; script-src 'self' 'unsafe-inline'; connect-src 'self'",
      );
      res.setHeader(
        "Content-Type",
        fixture ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8",
      );
      res.end(await readFile(path));
    } catch (error) {
      res.writeHead(400).end(String(error));
    }
  });
  await new Promise((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { stdout } = await promisify(execFile)(
    browser,
    [
      "--headless",
      "--disable-gpu",
      "--disable-background-networking",
      "--no-first-run",
      "--no-default-browser-check",
      "--user-data-dir=" + profile,
      "--dump-dom",
      "--virtual-time-budget=15000",
      "http://127.0.0.1:" + server.address().port + "/",
    ],
    { timeout: 45000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
  );
  assert.equal(
    /<output id="result">([^<]*)<\/output>/u.exec(stdout)?.[1],
    "passed",
  );
  assert.equal(modelCalls, 1);
  assert.equal(dispatches, 0);
});
