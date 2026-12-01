#!/usr/bin/env node
import { writeSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  nodeUnsupported,
  setupFailureHelp,
  supportedNode,
} from "../setup/node-version.ts";

const args = process.argv.slice(2);
if (!supportedNode.test(process.versions.node)) {
  if (args.includes("--json"))
    writeSync(1, JSON.stringify(nodeUnsupported) + "\n");
  else {
    writeSync(2, nodeUnsupported.code + " " + nodeUnsupported.message + "\n");
    if (args[0] === "setup") writeSync(2, setupFailureHelp + "\n");
  }
  process.exit(2);
}

const shutdownHooks: Array<() => Promise<void> | void> = [];
let shuttingDown = false;
function handleSignal() {
  if (shuttingDown) return;
  shuttingDown = true;
  void Promise.allSettled(shutdownHooks.map((hook) => hook())).finally(() => {
    process.exit(0);
  });
}
process.on("SIGINT", handleSignal);
process.on("SIGTERM", handleSignal);

try {
  // The literal target is fixed. Defer its SQLite import until the runtime check succeeds.
  const { runCli } = await import("./run-cli.ts");
  // Let Node emit startup warnings before setup prints its result and help footer.
  if (args[0] === "setup")
    await new Promise<void>((done) => setImmediate(done));
  process.exitCode = await runCli(args, {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    env: process.env,
    homeDir: homedir(),
    clock: () => Date.now(),
    nodeVersion: process.versions.node,
    nodePath: process.execPath,
    entryPath: process.argv[1] && resolve(process.argv[1]),
    execArgs: process.execArgv,
    cwd: process.cwd(),
    ownerProcess: {
      pid: process.pid,
      isAlive: (pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          return !(
            error instanceof Error &&
            "code" in error &&
            error.code === "ESRCH"
          );
        }
      },
    },
    onShutdown: (hook) => {
      shutdownHooks.push(hook);
    },
  });
} catch {
  process.stderr.write("bzt 启动失败。\n");
  if (args[0] === "setup" && !args.includes("--json"))
    process.stderr.write(setupFailureHelp + "\n");
  process.exitCode = 1;
}
