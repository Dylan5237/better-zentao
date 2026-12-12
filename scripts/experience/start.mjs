// 仅由隔离体验包调用。启动时解压只读候选，退出时清理本次临时目录。
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isolate, origin } from "./isolate.mjs";

const root = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const temp = realpathSync(tmpdir());
const web = "18481",
  up = "18482";
const system32 = join(process.env.SystemRoot, "System32");
const [mode, account] = process.argv.slice(2);
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const digest = (file) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");
const browser = () =>
  execFile(
    join(process.env.SystemRoot, "explorer.exe"),
    [origin(web) + "/"],
    { windowsHide: true },
    () => {},
  );

function verify() {
  const manifest = read(join(root, "integrity.json"));
  if (
    process.versions.node !== manifest.node ||
    process.platform !== "win32" ||
    process.arch !== "x64" ||
    !/^[0-9a-f]{40}$/u.test(manifest.sourceSha) ||
    ![
      "node/node.exe",
      "server.tar.gz",
      "agent/bzt.mjs",
      "experience/demo.mjs",
      "agent/MANIFEST.json",
    ].every((x) => manifest.files[x])
  )
    throw Error();
  for (const [key, hash] of Object.entries(manifest.files)) {
    if (!/^[a-zA-Z0-9_./\-\u4e00-\u9fa5 ]+$/u.test(key) || key.includes(".."))
      throw Error();
    const file = join(root, key);
    if (
      !lstatSync(file).isFile() ||
      relative(root, realpathSync(file)).startsWith("..") ||
      digest(file) !== hash
    )
      throw Error();
  }
  const agent = read(join(root, "agent", "MANIFEST.json"));
  if (
    agent.sourceSha !== manifest.sourceSha ||
    agent.version !== manifest.version ||
    !agent.files.every((f) => manifest.files["agent/" + f.path] === f.sha256)
  )
    throw Error();
  return manifest.sourceSha;
}

// 仅共享同一轮合成记录。不同演示、账号和真实宿主的会话及写入账本相互隔离。
async function active(sha) {
  const response = await fetch(origin(up) + "/stats", {
    redirect: "error",
    signal: AbortSignal.timeout(1250),
  });
  const { run } = await response.json();
  if (
    !response.ok ||
    typeof run !== "string" ||
    !/^bzt-tg-[a-zA-Z0-9]{6}$/u.test(run)
  )
    throw Error();
  const dir = join(temp, run);
  if (
    lstatSync(dir).isSymbolicLink() ||
    realpathSync(dir) !== dir ||
    readFileSync(join(dir, "source"), "utf8") !== sha
  )
    throw Error();
  return dir;
}

async function main() {
  const sha = verify();
  if (mode === "--verify") {
    console.log("体验包校验通过 " + sha);
    return;
  }
  if (mode === "--mcp") {
    // Node 在进入脚本前就可能读取代理。首次探测演示端口前检查，避免本机请求走出回环。
    if (
      !process.execArgv.includes("--no-use-env-proxy") &&
      (process.env.NODE_USE_ENV_PROXY === "1" ||
        process.execArgv.includes("--use-env-proxy") ||
        process.env.NODE_OPTIONS?.includes("--use-env-proxy"))
    ) {
      console.error(
        "请在隔离 MCP 的 Node 启动参数首位加入 --no-use-env-proxy。",
      );
      process.exitCode = 1;
      return;
    }
    if (
      !["ds", "rm", "qa", "dm", "rd"].includes(account) ||
      process.argv.length !== 4
    )
      throw Error();
    const run = await active(sha);
    const home = mkdtempSync(join(run, "host-"));
    await isolate(root, up, join(home, "local"));
    Object.assign(process.env, {
      BZT_HOME: join(run, "profile-" + account),
      BZT_CONFIG: join(root, "agent", "config", "team.json"),
      ZENTAO_ACCOUNT: account,
      ZENTAO_PASSWORD: "demo123",
      ZENTAO_BASE_URL: origin(up) + "/",
    });
    process.argv = [process.execPath, join(root, "agent", "bzt.mjs"), "mcp"];
    await import("../agent/bzt.mjs");
    return;
  }
  if (mode === "--stop") {
    writeFileSync(join(await active(sha), "stop"), "", { flag: "wx" });
    console.log("已请求停止本机隔离体验。");
    return;
  }
  if (mode !== undefined && mode !== "--serve") throw Error();
  if (!mode && (await active(sha).catch(() => false))) {
    browser();
    return;
  }
  if (/^[\\/]{2}/u.test(temp)) throw Error();
  const dir = mkdtempSync(join(temp, "bzt-tg-"));
  process.once("exit", () => {
    try {
      process.chdir(root);
      if (
        dirname(dir) !== temp ||
        realpathSync(dir) !== dir ||
        lstatSync(dir).isSymbolicLink()
      )
        throw Error();
      rmSync(dir, { recursive: true, force: true });
      if (existsSync(dir)) throw Error();
    } catch {
      console.error("本次本机演示临时目录仍被占用，请核对 " + basename(dir));
    }
  });
  const project = join(dir, "app");
  mkdirSync(project);
  execFileSync(
    join(system32, "tar.exe"),
    ["-xzf", join(root, "server.tar.gz"), "-C", project],
    {
      env: { SystemRoot: process.env.SystemRoot },
      timeout: 90000,
      windowsHide: true,
      stdio: "ignore",
    },
  );
  const info = read(join(project, "candidate.json"));
  if (info.sourceSha !== sha || info.production !== false || info.sql !== false)
    throw Error();
  // 只改临时解压的演示页面。交付的 Server 仍保留真实的登录提示。
  for (const name of ["index.html", "app.js", "meridian-shell.js"]) {
    const file = join(project, "web", name);
    const before = readFileSync(file, "utf8");
    const after = before
      .replaceAll("禅道协作工作台", "隔离体验 · 合成数据")
      .replace(
        "当前为团队集中工作台，请使用本人禅道账号登录。",
        "仅供隔离体验，请勿输入真实账号。设计填 ds，研发主管填 rm，口令 demo123。",
      );
    if (!after.includes(name === "app.js" ? "请勿输入真实账号" : "隔离体验"))
      throw Error();
    writeFileSync(file, after);
  }
  // 重开时端口和演示账号不变，但账本已换新。只隔离临时页面的回执键，
  // 同一轮刷新仍按原编号恢复，不清除浏览器或真实工作台里的任何记录。
  const run = basename(dir);
  if (!/^bzt-tg-[a-zA-Z0-9]{6}$/u.test(run)) throw Error();
  const writes = join(project, "web", "write-views.js");
  const script = readFileSync(writes, "utf8");
  if (!script.includes("bzt.portal.operation.")) throw Error();
  writeFileSync(
    writes,
    script.replaceAll("bzt.portal.operation.", `bzt.demo.${run}.operation.`),
  );
  writeFileSync(join(dir, "source"), sha, { flag: "wx" });
  process.env.BZT_DEMO_RUN = run;
  process.env.BZT_DEMO_LAUNCHER = mode ? "0" : "1";
  process.argv = [
    process.execPath,
    "demo.mjs",
    project,
    web,
    up,
    "5",
    join(dir, "state"),
  ];
  await import("./demo.mjs");
  const check = setInterval(() => {
    if (existsSync(join(dir, "stop"))) {
      clearInterval(check);
      process.emit("SIGTERM");
    }
  }, 750);
  check.unref();
  if (!mode) browser();
}

try {
  await main();
} catch {
  console.error(
    mode === "--mcp" || mode === "--stop"
      ? "请先启动相同版本的本机隔离体验，核对演示角色与本机临时目录。"
      : "体验包校验或启动失败。请完整解压并核对文件校验值和本机端口。",
  );
  process.exitCode = 1;
}
