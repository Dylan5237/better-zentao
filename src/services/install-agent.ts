import { createHash, randomUUID } from "node:crypto";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { assertNoConfigCredentials } from "../core/config.ts";
import type { ConfigEnv } from "../core/config.ts";
import { BztError } from "../core/errors.ts";
import { hasCodexLegacyServer, mergeCodexToml } from "./install-agent-toml.ts";
import { normalizeCredentialInstance } from "./credentials.ts";
import {
  checkInstallTargetPaths,
  InstallTargetPathError,
  SecurityCheckError,
} from "./credential-file-access.ts";
import {
  centralEnvironment,
  matchesDestination,
  type CentralDestination,
  credentialReferences,
  isFullyQualifiedPath,
  parseSetupRegistration,
} from "./setup-registration.ts";
import {
  checkRenderer,
  mergeInstalledSkill,
  readSkill,
  rendererPath,
  sameSkill,
  SkillAssetError,
  statIfPresent,
  type SkillTree,
} from "./skill-assets.ts";

export const agentName = z.enum(["codex", "claude", "gemini", "workbuddy"]);
const record = z.record(z.string(), z.json());
const ioError = z.object({ code: z.string() });
const launcherArgs = z.array(z.string());
const pathControl = /[\p{Cc}\u2028\u2029]/u;
const credentialAssignment =
  /(?:pass(?:word|wd|phrase)|pwd|token|secret|auth(?:orization)?|api[_-]?key|cookie|credential|webhook|private[_-]?key|session[_-]?id|\bkey)["']?\s*[:=]/iu;

export interface InstallAgentOptions {
  readonly agent?: string;
  readonly config?: string;
  readonly project?: string;
  readonly dryRun?: boolean;
  readonly entry?: string;
  readonly node?: string;
  readonly defaultNode?: string;
  readonly envFilePath?: string;
  readonly skillDir?: string;
  readonly setupTarget?: string;
  readonly central?: CentralDestination;
  /** Setup can retain the original Node flags of the selected host. */
  readonly existingEnvFile?: { args: string[]; cwd?: string };
  readonly homeDir?: string;
  readonly ownerProcess?: InstallProcess;
  readonly env: ConfigEnv;
}

function safePath(path: string, env: ConfigEnv): boolean {
  if (!path.trim() || pathControl.test(path)) return false;
  try {
    const decoded = path.replace(/(?:%[\da-f]{2})+/giu, (fragment) =>
      decodeURIComponent(fragment),
    );
    assertNoConfigCredentials([path, decoded], env);
    return (
      !pathControl.test(decoded) &&
      !credentialAssignment.test(decoded) &&
      !/^[a-z]+:\/\//iu.test(decoded) &&
      !/^(?:[/\\]{2})[^/\\]*@/u.test(decoded)
    );
  } catch {
    return false;
  }
}

async function readExisting(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (ioError.safeParse(error).data?.code !== "ENOENT") throw error;
    return undefined;
  }
}

interface Launcher {
  command: string;
  args: string[];
}

const entrySuffix = /[/\\]dist[/\\]adapters[/\\]cli[/\\]bzt\.js$/iu;
const envFileOption = /^--env-file(?:-if-exists)?=/u;
const nodeCommand = /(?:^|[/\\])node(?:\.exe)?$/iu;

function assertManagedLauncher(
  command: unknown,
  rawArgs: unknown,
  launcher: Launcher,
  setup?: { entry: string; appDir: string },
): void {
  if (command === undefined && rawArgs === undefined) return;
  const parsed = launcherArgs.safeParse(rawArgs).data;
  const args =
    launcher.args.at(-1) === "--central" && parsed?.at(-1) === "--central"
      ? parsed.slice(0, -1)
      : parsed;
  if (typeof command === "string" && args) {
    if (
      command === launcher.command &&
      args.length === launcher.args.length &&
      launcher.args.every((arg, index) => arg === args[index])
    )
      return;
    if (
      args.length === 1 &&
      args[0] === "mcp" &&
      (command === "bzt" || (isAbsolute(command) && entrySuffix.test(command)))
    )
      return;
    if (command === launcher.command || nodeCommand.test(command)) {
      const [optionOrEntry, next, action] = args;
      const entry =
        args.length === 2 && next === "mcp"
          ? optionOrEntry
          : args.length === 3 &&
              action === "mcp" &&
              typeof optionOrEntry === "string" &&
              envFileOption.test(optionOrEntry)
            ? next
            : setup !== undefined &&
                args.length === 4 &&
                args[3] === "mcp" &&
                /^--env-file(?:-if-exists)?$/u.test(optionOrEntry ?? "")
              ? args[2]
              : undefined;
      if (
        typeof entry === "string" &&
        isAbsolute(entry) &&
        (entrySuffix.test(entry) ||
          (setup !== undefined &&
            (entry === setup.entry ||
              (isBundleEntry(entry, setup.appDir) &&
                isBundleEntry(setup.entry, setup.appDir)))))
      )
        return;
    }
  }
  throw new BztError("INVALID_INPUT", "同名 MCP 条目未指向 better-zentao。");
}

function isBundleEntry(entry: string, appDir: string) {
  const parts = relative(appDir, entry).split(/[/\\]/u);
  const version = parts[0];
  return (
    version !== undefined &&
    version !== ".." &&
    /^v?[0-9][A-Za-z0-9.+-]*$/iu.test(version) &&
    (parts.length === 2 || (parts.length === 3 && parts[1] === "agent")) &&
    parts.at(-1) === "bzt.mjs"
  );
}

function mergeJson(
  original: string | undefined,
  launcher: Launcher,
  workbuddy: boolean,
  config?: string,
  setup?: { entry: string; appDir: string },
  setupTarget?: string,
  central?: CentralDestination,
) {
  const bom = original?.startsWith("\uFEFF") ? "\uFEFF" : "";
  const old =
    original === undefined
      ? {}
      : record.parse(JSON.parse(original.slice(bom.length)));
  const servers = record.parse(
    old.mcpServers === undefined ? {} : old.mcpServers,
  );
  const current = record.parse(
    servers["better-zentao"] === undefined ? {} : servers["better-zentao"],
  );
  const { command, args, env } = current;
  if (
    (current.type !== undefined && current.type !== "stdio") ||
    current.url !== undefined
  )
    throw new BztError("INVALID_INPUT", "同名 MCP 条目未指向 better-zentao。");
  assertManagedLauncher(command, args, launcher, setup);
  const managedEnv = {
    ...centralEnvironment(central),
    ...(config !== undefined && { BZT_CONFIG: config }),
    ...(setupTarget !== undefined && { BZT_SETUP_TARGET: setupTarget }),
  };
  const currentEnv =
    config !== undefined || setupTarget !== undefined
      ? record.parse(env === undefined ? {} : env)
      : {};
  const existed = servers["better-zentao"] !== undefined;
  if (
    command === launcher.command &&
    Array.isArray(args) &&
    args.length === launcher.args.length &&
    launcher.args.every((arg, index) => arg === args[index]) &&
    (!workbuddy || current.type === "stdio") &&
    Object.entries(managedEnv).every(
      ([key, value]) => currentEnv[key] === value,
    )
  ) {
    return { after: original ?? "", existed };
  }
  const entry = {
    ...current,
    ...(workbuddy ? { type: "stdio" } : {}),
    ...launcher,
  };
  const updated =
    config === undefined && setupTarget === undefined
      ? entry
      : { ...entry, env: { ...currentEnv, ...managedEnv } };
  const json = JSON.stringify(
    { ...old, mcpServers: { ...servers, "better-zentao": updated } },
    null,
    2,
  );
  const after =
    bom +
    (original?.includes("\r\n")
      ? json.replaceAll("\n", "\r\n") + "\r\n"
      : json + "\n");
  return { after, existed };
}

function mergeGuide(original: string, agent: "codex" | "gemini"): string {
  const newline = original.includes("\r\n") ? "\r\n" : "\n";
  const start = "<!-- better-zentao:start -->";
  const end = "<!-- better-zentao:end -->";
  const block = [
    start,
    "处理禅道需求、工作、排期或风险时，请先阅读 " +
      "~/" +
      (agent === "codex" ? ".codex" : ".gemini") +
      "/skills/better-zentao/SKILL.md，再使用 better-zentao MCP。",
    end,
  ].join(newline);
  const positions = [
    ...original.matchAll(/^<!-- better-zentao:(start|end) -->(?=\r?$)/gmu),
  ];
  if (!positions.length) {
    const separator =
      original === ""
        ? ""
        : original.endsWith("\n")
          ? newline
          : newline.repeat(2);
    return original + separator + block + newline;
  }
  const [opening, closing] = positions;
  if (
    positions.length !== 2 ||
    opening?.[1] !== "start" ||
    closing?.[1] !== "end"
  )
    throw new Error("接入说明标记不完整。");
  return (
    original.slice(0, opening.index) +
    block +
    original.slice(closing.index + end.length)
  );
}

interface FileUpdate {
  path: string;
  before: string | undefined;
  after: string;
}

interface SkillUpdate {
  path: string;
  before: SkillTree | undefined;
  after: SkillTree;
  changed: boolean;
}

class InstallInterruptedError extends Error {
  readonly code = "INSTALL_INTERRUPTED";
  constructor(message?: string) {
    super(
      message ??
        "安装正在运行或无法自动恢复。请确认没有其他安装进程，再检查宿主 skills 目录下 .bzt-install-lock 的恢复记录和暂存备份。",
    );
  }
}

export interface InstallProcess {
  pid: number;
  isAlive: (pid: number) => boolean;
}

function installTargets(
  home: string,
  agent: z.infer<typeof agentName>,
  project?: string,
) {
  const host = resolve(home, "." + agent);
  const config =
    agent === "claude"
      ? project === undefined
        ? resolve(home, ".claude.json")
        : resolve(project, ".mcp.json")
      : join(
          host,
          {
            codex: "config.toml",
            gemini: "settings.json",
            workbuddy: "mcp.json",
          }[agent],
        );
  const skill = join(host, "skills", "better-zentao");
  const guide =
    agent === "codex"
      ? join(host, "AGENTS.md")
      : agent === "gemini"
        ? join(host, "GEMINI.md")
        : undefined;
  return {
    skill,
    config,
    guide,
    lock: join(dirname(skill), ".bzt-install-lock"),
  };
}

type InstallTargets = ReturnType<typeof installTargets>;
const ownerPattern = /^owner-([1-9]\d*)-[a-f0-9-]{36}$/u;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const journalTarget = z.strictObject({
  path: z.string(),
  existed: z.boolean(),
  beforeDigest: digest.nullable().optional(),
  afterDigest: digest.optional(),
});
const journalSchema = z.strictObject({
  id: z.uuid(),
  targets: z.array(journalTarget).min(1).max(3),
});

type StagedTarget = z.infer<typeof journalTarget> & {
  stage: string;
  pending: string;
  previous: string;
};
function stagedTargets(journal: z.infer<typeof journalSchema>): StagedTarget[] {
  return journal.targets.map((target, index) => {
    const stage = join(
      dirname(target.path),
      ".bzt-install-" + journal.id + "-" + index,
    );
    return {
      ...target,
      stage,
      pending: join(stage, "pending"),
      previous: join(stage, "previous"),
    };
  });
}

type InterruptedInstall = {
  owner: string;
  staged: StagedTarget[];
  skill: string;
  rollback?: RollbackTarget[];
};

async function inspectTargets(
  targets: InstallTargets,
  ownerProcess?: InstallProcess,
  archiveConflicts = false,
  windowsRoot?: string,
): Promise<InterruptedInstall | undefined> {
  const { skill, config, guide, lock } = targets;
  const allowed = [skill, config, ...(guide ? [guide] : [])];
  await checkInstallTargetPaths([...allowed, lock], windowsRoot);
  if (!(await statIfPresent(lock, false))) return;
  try {
    const owners = (await readdir(lock)).filter((name) =>
      ownerPattern.test(name),
    );
    const owner = owners[0];
    const pid = Number(owner && ownerPattern.exec(owner)?.[1]);
    if (
      owners.length !== 1 ||
      !owner ||
      !ownerProcess ||
      !Number.isSafeInteger(pid) ||
      ownerProcess.isAlive(pid)
    )
      throw new InstallInterruptedError();
    const journalPath = join(lock, "transaction.json");
    const ready = join(lock, "ready");
    const complete = join(lock, "complete");
    await checkInstallTargetPaths(
      [journalPath, ready, complete, join(lock, owner)],
      windowsRoot,
    );
    const journal = journalSchema.parse(
      JSON.parse(await readFile(journalPath, "utf8")),
    );
    const staged = stagedTargets(journal);
    if (
      new Set(staged.map(({ path }) => path)).size !== staged.length ||
      staged.some(({ path }) => !allowed.includes(path))
    )
      throw new InstallInterruptedError();
    await checkInstallTargetPaths(
      staged.flatMap(({ pending, previous }) => [pending, previous]),
      windowsRoot,
    );
    const interrupted: InterruptedInstall = { owner, staged, skill };
    if (
      !(await statIfPresent(complete, false)) &&
      (await statIfPresent(ready, false))
    ) {
      interrupted.rollback = await planRollback(staged, skill);
      if (!interrupted.rollback)
        throw await preserveConflict(lock, staged, archiveConflicts);
    }
    return interrupted;
  } catch (error) {
    if (
      error instanceof InstallTargetPathError ||
      error instanceof InstallInterruptedError ||
      error instanceof SecurityCheckError
    )
      throw error;
    throw new InstallInterruptedError();
  }
}

function originalPath(path: string, interrupted?: InterruptedInstall) {
  const rollback = interrupted?.rollback?.find(
    (item) => item.target.path === path,
  );
  return rollback
    ? rollback.target.existed
      ? rollback.target.previous
      : undefined
    : path;
}

async function readOriginalFile(
  path: string,
  interrupted?: InterruptedInstall,
) {
  const original = originalPath(path, interrupted);
  return original === undefined ? undefined : readExisting(original);
}

export async function readInstalledSetupRegistration(
  home: string,
  agent: z.infer<typeof agentName>,
  env: ConfigEnv,
  ownerProcess?: InstallProcess,
  cwd?: string,
  project?: string,
  archiveConflicts = false,
) {
  const targets = installTargets(home, agent, project);
  const interrupted = await inspectTargets(
    targets,
    ownerProcess,
    archiveConflicts,
    env.SystemRoot ?? env.SYSTEMROOT,
  );
  const content = await readOriginalFile(targets.config, interrupted);
  return parseSetupRegistration(
    content,
    targets.config,
    agent,
    home,
    project ?? (agent === "codex" ? cwd : undefined),
  );
}

export async function hasClaudeProjectRegistration(
  home: string,
  cwd: string,
  windowsRoot?: string,
) {
  const { config } = installTargets(home, "claude", cwd);
  try {
    await checkInstallTargetPaths([config], windowsRoot);
    return (
      parseSetupRegistration(
        await readExisting(config),
        config,
        "claude",
        home,
        cwd,
      ).registered === true
    );
  } catch (error) {
    if (error instanceof SecurityCheckError) throw error;
    return false;
  }
}

export async function hasLegacyZentaoMcp(
  home: string,
  agent: z.infer<typeof agentName>,
  project?: string,
  windowsRoot?: string,
): Promise<string | undefined> {
  const { config } = installTargets(home, agent, project);
  try {
    await checkInstallTargetPaths([config], windowsRoot);
    const raw = await readExisting(config);
    if (raw === undefined) return undefined;
    if (agent === "codex") {
      return hasCodexLegacyServer(raw, "zentao-mcp") ? config : undefined;
    }
    const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
    const parsed = record.safeParse(JSON.parse(raw.slice(bom.length))).data;
    const servers = parsed
      ? record.safeParse(parsed.mcpServers).data
      : undefined;
    return servers && Object.hasOwn(servers, "zentao-mcp") ? config : undefined;
  } catch (error) {
    if (error instanceof SecurityCheckError) throw error;
    return undefined;
  }
}

function hash(bytes: Buffer | string) {
  return createHash("sha256").update(bytes).digest("hex");
}

function hashSkill(tree: SkillTree | undefined) {
  if (!tree) return null;
  return hash(
    JSON.stringify(
      [...tree.keys()].sort().map((name) => {
        const bytes = tree.get(name);
        return [name, bytes ? hash(bytes) : null];
      }),
    ),
  );
}

async function targetDigest(path: string, directory: boolean) {
  const info = await statIfPresent(path, false);
  if (!info) return null;
  if (directory && info.isDirectory()) return hashSkill(await readSkill(path));
  if (!directory && info.isFile()) return hash(await readFile(path));
  return undefined;
}

type RollbackTarget = {
  target: StagedTarget;
  directory: boolean;
  hasCurrent: boolean;
};

async function planRollback(staged: StagedTarget[], skill: string) {
  const rollback: RollbackTarget[] = [];
  // Check every live destination before restoring any of them.
  try {
    for (const target of staged) {
      const { path, pending, previous, existed, beforeDigest, afterDigest } =
        target;
      if (
        beforeDigest === undefined ||
        !afterDigest ||
        existed !== (beforeDigest !== null)
      )
        return undefined;
      const directory = path === skill;
      const current = await targetDigest(path, directory);
      if (current === beforeDigest) continue;
      if (current !== afterDigest) {
        // A directory rename can be interrupted between moving the original aside and publishing.
        if (!(
          directory &&
          current === null &&
          (await targetDigest(pending, true)) === afterDigest
        ))
          return undefined;
      }
      if (existed && (await targetDigest(previous, directory)) !== beforeDigest)
        return undefined;
      rollback.push({ target, directory, hasCurrent: current !== null });
    }
    return rollback;
  } catch {
    return undefined;
  }
}

async function preserveConflict(
  lock: string,
  staged: StagedTarget[],
  archive: boolean,
) {
  const message =
    "安装恢复发现目标已变更或无法核对，已停止。请根据恢复记录比对当前文件与暂存内容，保留手工修改，移出已核对的锁和暂存目录后再重跑。";
  if (!archive) return new InstallInterruptedError(message);
  let backup: string | undefined;
  try {
    const transactionTime = Math.trunc((await stat(lock)).mtimeMs);
    backup = await mkdtemp(
      join(dirname(lock), ".bzt-install-backup-" + transactionTime + "-"),
    );
    const locations = [];
    await cp(lock, join(backup, basename(lock)), {
      recursive: true,
      verbatimSymlinks: true,
    });
    for (const [index, { path, stage }] of staged.entries()) {
      const directory = "target-" + index;
      await mkdir(join(backup, directory));
      const sources = [];
      for (const source of [path, stage]) {
        const present = !!(await statIfPresent(source, false));
        if (present)
          await cp(source, join(backup, directory, basename(source)), {
            recursive: true,
            verbatimSymlinks: true,
          });
        sources.push({ path: source, present });
      }
      locations.push({ directory, sources });
    }
    await writeFile(
      join(backup, "locations.json"),
      JSON.stringify(locations, null, 2),
      { flag: "wx", mode: 0o600 },
    );
  } catch {
    return new InstallInterruptedError(
      message +
        " 自动备份未完成，请先手工保全现场。" +
        (backup ? " 部分备份位于 " + backup : ""),
    );
  }
  return new InstallInterruptedError(message + " 现场备份位于 " + backup);
}

async function restoreTargets(rollback: RollbackTarget[]) {
  for (const {
    target: { path, pending, previous, existed },
    directory,
    hasCurrent,
  } of [...rollback].reverse()) {
    if (hasCurrent && (directory || !existed)) await rename(path, pending);
    if (existed) await rename(previous, path);
  }
}

async function finishTransaction(lock: string, staged: StagedTarget[]) {
  await Promise.all(
    staged.map(({ stage }) => rm(stage, { recursive: true, force: true })),
  );
  await rm(lock, { recursive: true, force: true });
}

function ownerName(ownerProcess?: InstallProcess) {
  return "owner-" + (ownerProcess?.pid ?? "unknown") + "-" + randomUUID();
}

async function recover(
  lock: string,
  interrupted: InterruptedInstall,
  ownerProcess?: InstallProcess,
) {
  try {
    // Only one process can rename this particular owner marker, even if several see a dead PID.
    await rename(
      join(lock, interrupted.owner),
      join(lock, ownerName(ownerProcess)),
    );
    if (interrupted.rollback) {
      const rollback = await planRollback(
        interrupted.staged,
        interrupted.skill,
      );
      if (!rollback)
        throw await preserveConflict(lock, interrupted.staged, true);
      await restoreTargets(rollback);
      await writeFile(join(lock, "complete"), "", { flag: "wx", mode: 0o600 });
    }
    await finishTransaction(lock, interrupted.staged);
  } catch (error) {
    if (error instanceof InstallInterruptedError) throw error;
    throw new InstallInterruptedError();
  }
}

async function publish(
  lock: string,
  skill: SkillUpdate,
  updates: FileUpdate[],
  interrupted?: InterruptedInstall,
  ownerProcess?: InstallProcess,
): Promise<void> {
  if (interrupted) await recover(lock, interrupted, ownerProcess);
  const changedFiles = updates.filter(({ before, after }) => before !== after);
  if (!skill.changed && !changedFiles.length) return;
  await mkdir(dirname(lock), { recursive: true });
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (ioError.safeParse(error).data?.code === "EEXIST")
      throw new InstallInterruptedError();
    throw error;
  }

  const journal = {
    id: randomUUID(),
    targets: [
      ...(skill.changed
        ? [
            {
              path: skill.path,
              existed: skill.before !== undefined,
              beforeDigest: hashSkill(skill.before),
              afterDigest: hashSkill(skill.after) ?? undefined,
            },
          ]
        : []),
      ...changedFiles.map(({ path, before, after }) => ({
        path,
        existed: before !== undefined,
        beforeDigest: before === undefined ? null : hash(before),
        afterDigest: hash(after),
      })),
    ],
  };
  const staged = stagedTargets(journal);
  let ready = false;
  try {
    await writeFile(join(lock, ownerName(ownerProcess)), "", {
      flag: "wx",
      mode: 0o600,
    });
    // Record every staging path before any staged or published file can exist.
    await writeFile(join(lock, "transaction.json"), JSON.stringify(journal), {
      flag: "wx",
      mode: 0o600,
    });
    for (const { path, stage, pending, previous, existed } of staged) {
      await mkdir(dirname(path), { recursive: true });
      await mkdir(stage, { mode: 0o700 });
      if (path === skill.path) {
        await mkdir(pending);
        for (const [name, content] of skill.after) {
          const destination = join(pending, name);
          if (content === null) await mkdir(destination);
          else if (skill.before?.get(name)?.equals(content))
            await copyFile(join(skill.path, name), destination);
          else await writeFile(destination, content, { flag: "wx" });
        }
      } else {
        const update = changedFiles.find((item) => item.path === path);
        if (!update) throw new Error("安装暂存记录不完整。");
        const mode = existed ? (await stat(path)).mode & 0o777 : 0o600;
        await writeFile(pending, update.after, {
          encoding: "utf8",
          mode,
          flag: "wx",
        });
        if (existed) await copyFile(path, previous);
      }
    }
    for (const { path, before } of updates) {
      if ((await readExisting(path)) !== before)
        throw new Error("安装目标已在准备期间变更。");
    }
    if (!sameSkill(skill.before, await readSkill(skill.path)))
      throw new Error("Skill 已在准备期间变更。");

    await writeFile(join(lock, "ready"), "", { flag: "wx", mode: 0o600 });
    ready = true;
    for (const { path, pending, previous, existed } of staged) {
      if (path === skill.path && existed) await rename(path, previous);
      await rename(pending, path);
    }
  } catch (error) {
    try {
      if (ready) {
        const rollback = await planRollback(staged, skill.path);
        if (!rollback) throw await preserveConflict(lock, staged, true);
        await restoreTargets(rollback);
        await writeFile(join(lock, "complete"), "", {
          flag: "wx",
          mode: 0o600,
        });
      }
      await finishTransaction(lock, staged);
    } catch (rollbackError) {
      if (rollbackError instanceof InstallInterruptedError) throw rollbackError;
      throw new InstallInterruptedError();
    }
    throw error;
  }

  try {
    await writeFile(join(lock, "complete"), "", { flag: "wx", mode: 0o600 });
    await finishTransaction(lock, staged);
  } catch {
    throw new InstallInterruptedError();
  }
}

export async function resolveSkillSource(
  entry = fileURLToPath(import.meta.url),
  explicit?: string,
): Promise<string | undefined> {
  const entryDir = dirname(entry);
  const paths =
    explicit !== undefined
      ? explicit.trim()
        ? [resolve(explicit)]
        : []
      : [
          ...(entrySuffix.test(entry)
            ? [resolve(entryDir, "../../../skills/better-zentao")]
            : /[/\\]services[/\\]install-agent\.[jt]s$/iu.test(entry)
              ? [resolve(entryDir, "../../skills/better-zentao")]
              : []),
          join(entryDir, "skills", "better-zentao"),
        ];
  for (const path of paths) {
    if ((await statIfPresent(join(path, "SKILL.md")))?.isFile()) return path;
  }
  return undefined;
}

type InstallStatus = "installed" | "upgraded" | "unchanged";
type FileAction = { path: string; action: "create" | "update" | "unchanged" };

export type InstallAgentResult =
  | {
      ok: false;
      invalidArgs: boolean;
      message: string;
      code?:
        | "SKILL_ASSET_INVALID"
        | "INSTALL_INTERRUPTED"
        | "TARGET_PATH_LINKED"
        | "SECURITY_CHECK_UNAVAILABLE"
        | "CREDENTIAL_INSTANCE_MISMATCH";
    }
  | {
      ok: true;
      agent: z.infer<typeof agentName>;
      dryRun: boolean;
      status: InstallStatus;
      skill: { dir: string; files: string[]; changed: boolean };
      mcp: Launcher & { path: string; status: InstallStatus };
      config: string | null;
      envFilePath: string | null;
      files: FileAction[];
    };

function installStatus(changed: boolean, existed: boolean): InstallStatus {
  return !changed ? "unchanged" : existed ? "upgraded" : "installed";
}

export async function installAgent(
  options: InstallAgentOptions,
): Promise<InstallAgentResult> {
  const {
    config: inputConfig,
    project,
    homeDir,
    env,
    dryRun,
    entry,
    node,
    defaultNode,
    envFilePath,
    skillDir: inputSkillDir,
    setupTarget,
    central,
    existingEnvFile,
    ownerProcess,
  } = options;
  const launcherNode = node ?? defaultNode;
  const parsed = agentName.safeParse(options.agent);
  if (
    !parsed.success ||
    (inputConfig !== undefined && !safePath(inputConfig, env)) ||
    (envFilePath !== undefined &&
      (!isFullyQualifiedPath(envFilePath) || !safePath(envFilePath, env))) ||
    [entry, inputSkillDir].some(
      (path) =>
        path !== undefined && (!isAbsolute(path) || !safePath(path, env)),
    ) ||
    (existingEnvFile !== undefined &&
      (inputSkillDir === undefined ||
        !envFilePath ||
        credentialReferences(
          existingEnvFile.args,
          existingEnvFile.cwd,
        ).resolved.some(
          (ref) =>
            ref.path === envFilePath &&
            ref.args.length === existingEnvFile.args.length &&
            ref.args.every((arg) =>
              safePath(
                /^(--env-file(?:-if-exists)?)=/u.test(arg)
                  ? arg.slice(arg.indexOf("=") + 1)
                  : arg,
                env,
              ),
            ),
        ) === false)) ||
    (entry === undefined &&
      (node !== undefined || envFilePath !== undefined)) ||
    (entry !== undefined &&
      (launcherNode === undefined ||
        !isAbsolute(launcherNode) ||
        !safePath(launcherNode, env))) ||
    (project !== undefined &&
      (parsed.data !== "claude" || !safePath(project, env)))
  ) {
    return {
      ok: false,
      invalidArgs: true,
      message: "安装参数不合法。请运行 bzt --help。",
    };
  }
  const agent = parsed.data;
  try {
    if (!homeDir) throw new Error("缺少用户目录。");
    const config =
      inputConfig === undefined
        ? undefined
        : /^~(?:[/\\]|$)/u.test(inputConfig)
          ? resolve(homeDir, ...inputConfig.slice(1).split(/[/\\]+/u))
          : resolve(inputConfig);
    if (config !== undefined) assertNoConfigCredentials(config, env);
    if (
      setupTarget !== undefined &&
      (inputSkillDir === undefined ||
        normalizeCredentialInstance(setupTarget) !== setupTarget)
    )
      throw new Error("??? setup ?????");
    const setup =
      inputSkillDir !== undefined && entry !== undefined
        ? {
            entry,
            appDir: resolve(
              env.BZT_HOME?.trim() || join(homeDir, ".better-zentao"),
              "app",
            ),
          }
        : undefined;
    let launcher: Launcher = { command: "bzt", args: ["mcp"] };
    if (entry !== undefined && launcherNode !== undefined) {
      launcher = {
        command: launcherNode,
        args: [
          ...(envFilePath === undefined
            ? []
            : (existingEnvFile?.args ?? [
                "--env-file-if-exists=" + envFilePath,
              ])),
          entry,
          "mcp",
          ...(central ? ["--central"] : []),
        ],
      };
    }
    const targets = installTargets(homeDir, agent, project);
    const {
      skill: skillDir,
      config: configFile,
      guide: guideFile,
      lock,
    } = targets;
    const interrupted = await inspectTargets(
      targets,
      ownerProcess,
      !dryRun,
      env.SystemRoot ?? env.SYSTEMROOT,
    );
    const source = await resolveSkillSource(undefined, inputSkillDir);
    if (source === undefined) throw new Error("安装包缺少 Skill。");
    const priorSkillPath = originalPath(skillDir, interrupted);
    const [before, oldSkill, skill, guide] = await Promise.all([
      readOriginalFile(configFile, interrupted),
      priorSkillPath === undefined ? undefined : readSkill(priorSkillPath),
      readSkill(source),
      guideFile && readOriginalFile(guideFile, interrupted),
    ]);
    if (setupTarget !== undefined) {
      const current = parseSetupRegistration(
        before,
        configFile,
        agent,
        homeDir,
      );
      if (
        !matchesDestination(current, central) ||
        (central && central.baseUrl !== setupTarget) ||
        [current.setupTarget, current.registeredBaseUrl].some(
          (saved) =>
            saved !== undefined &&
            normalizeCredentialInstance(saved) !== setupTarget,
        )
      )
        return {
          ok: false,
          invalidArgs: false,
          code: "CREDENTIAL_INSTANCE_MISMATCH",
          message: "现有 MCP 注册的禅道实例与目标实例不匹配。",
        };
    }
    if (!skill?.get("SKILL.md")) throw new Error("安装包缺少 Skill。");
    if (inputSkillDir !== undefined) checkRenderer(skill.get(rendererPath));
    const installedSkill = mergeInstalledSkill(oldSkill, skill);
    const changed = !sameSkill(oldSkill, installedSkill);
    const mcp =
      agent === "codex"
        ? mergeCodexToml(
            before ?? "",
            launcher,
            (command, args) =>
              assertManagedLauncher(command, args, launcher, setup),
            config,
            setupTarget,
            centralEnvironment(central),
          )
        : mergeJson(
            before,
            launcher,
            agent === "workbuddy",
            config,
            setup,
            setupTarget,
            central,
          );
    const updates = [{ path: configFile, before, after: mcp.after }];
    if (guideFile && (agent === "codex" || agent === "gemini"))
      updates.push({
        path: guideFile,
        before: guide,
        after: mergeGuide(guide ?? "", agent),
      });
    if (!dryRun)
      await publish(
        lock,
        { path: skillDir, before: oldSkill, after: installedSkill, changed },
        updates,
        interrupted,
        ownerProcess,
      );
    return {
      ok: true,
      agent,
      dryRun: dryRun ?? false,
      status: installStatus(
        changed || updates.some((file) => file.before !== file.after),
        oldSkill !== undefined || mcp.existed,
      ),
      skill: {
        dir: skillDir,
        files: [...skill]
          .flatMap(([name, content]) => (content === null ? [] : [name]))
          .sort(),
        changed,
      },
      mcp: {
        path: configFile,
        status: installStatus(before !== mcp.after, mcp.existed),
        ...launcher,
      },
      config: config ?? null,
      envFilePath: envFilePath ?? null,
      files: [
        {
          path: join(skillDir, "SKILL.md"),
          action: !oldSkill?.has("SKILL.md")
            ? "create"
            : changed
              ? "update"
              : "unchanged",
        },
        ...updates.map<FileAction>(({ path, before, after }) => ({
          path,
          action:
            before === undefined
              ? "create"
              : before === after
                ? "unchanged"
                : "update",
        })),
      ],
    };
  } catch (error) {
    if (
      error instanceof InstallInterruptedError ||
      error instanceof InstallTargetPathError ||
      error instanceof SecurityCheckError
    )
      return {
        ok: false,
        invalidArgs: false,
        code: error.code,
        message: error.message,
      };
    if (error instanceof SkillAssetError)
      return {
        ok: false,
        invalidArgs: false,
        code: error.code,
        message: error.message,
      };
    return {
      ok: false,
      invalidArgs: false,
      message: "Agent 接入失败。请检查配置格式、文件权限和安装目录。",
    };
  }
}
