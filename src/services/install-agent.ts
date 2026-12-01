import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { assertNoConfigCredentials } from "../core/config.ts";
import type { ConfigEnv } from "../core/config.ts";
import { BztError } from "../core/errors.ts";
import { mergeCodexToml } from "./install-agent-toml.ts";
import { normalizeCredentialInstance } from "./credentials.ts";
import {
  checkInstallTargetPaths,
  InstallTargetPathError,
} from "./credential-file-access.ts";
import {
  credentialReferences,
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
  const args = launcherArgs.safeParse(rawArgs).data;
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
  constructor() {
    super(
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
const journalSchema = z.strictObject({
  id: z.uuid(),
  targets: z
    .array(z.strictObject({ path: z.string(), existed: z.boolean() }))
    .min(1)
    .max(3),
});

type StagedTarget = {
  path: string;
  existed: boolean;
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
  needsRollback: boolean;
};

async function inspectTargets(
  targets: InstallTargets,
  env: ConfigEnv,
  ownerProcess?: InstallProcess,
): Promise<InterruptedInstall | undefined> {
  const { skill, config, guide, lock } = targets;
  const allowed = [skill, config, ...(guide ? [guide] : [])];
  const windowsRoot = env.SystemRoot ?? env.SYSTEMROOT;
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
    return {
      owner,
      staged,
      needsRollback:
        !(await statIfPresent(complete, false)) &&
        !!(await statIfPresent(ready, false)),
    };
  } catch (error) {
    if (error instanceof InstallTargetPathError) throw error;
    throw new InstallInterruptedError();
  }
}

async function originalPath(path: string, interrupted?: InterruptedInstall) {
  const target =
    interrupted?.needsRollback &&
    interrupted.staged.find((item) => item.path === path);
  if (!target) return path;
  if (!target.existed) return undefined;
  if (await statIfPresent(target.previous, false)) return target.previous;
  if (
    (await statIfPresent(target.pending, false)) &&
    (await statIfPresent(path, false))
  )
    return path;
  throw new InstallInterruptedError();
}

async function readOriginalFile(
  path: string,
  interrupted?: InterruptedInstall,
) {
  const original = await originalPath(path, interrupted);
  return original === undefined ? undefined : readExisting(original);
}

export async function readInstalledSetupRegistration(
  home: string,
  agent: z.infer<typeof agentName>,
  env: ConfigEnv,
  ownerProcess?: InstallProcess,
  cwd?: string,
) {
  const targets = installTargets(home, agent);
  const interrupted = await inspectTargets(targets, env, ownerProcess);
  const content = await readOriginalFile(targets.config, interrupted);
  return parseSetupRegistration(content, targets.config, agent, home, cwd);
}

async function restoreTargets(staged: StagedTarget[]) {
  for (const { path, pending, previous, existed } of [...staged].reverse()) {
    const hasPending = !!(await statIfPresent(pending, false));
    const hasPrevious = !!(await statIfPresent(previous, false));
    const hasCurrent = !!(await statIfPresent(path, false));
    if (existed) {
      if (!hasPending && (!hasCurrent || !hasPrevious))
        throw new InstallInterruptedError();
      if (!hasCurrent && !hasPrevious) throw new InstallInterruptedError();
      if (!hasPending) await rename(path, pending);
      if (hasPrevious && (!hasPending || !hasCurrent))
        await rename(previous, path);
    } else {
      if (hasPrevious || hasCurrent === hasPending)
        throw new InstallInterruptedError();
      if (hasCurrent) await rename(path, pending);
    }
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
    if (interrupted.needsRollback) {
      await restoreTargets(interrupted.staged);
      await writeFile(join(lock, "complete"), "", { flag: "wx", mode: 0o600 });
    }
    await finishTransaction(lock, interrupted.staged);
  } catch {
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
    targets: [...(skill.changed ? [skill] : []), ...changedFiles].map(
      ({ path, before }) => ({ path, existed: before !== undefined }),
    ),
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
        await restoreTargets(staged);
        await writeFile(join(lock, "complete"), "", {
          flag: "wx",
          mode: 0o600,
        });
      }
      await finishTransaction(lock, staged);
    } catch {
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

const skillSource = fileURLToPath(
  new URL("../../skills/better-zentao/", import.meta.url),
);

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
    existingEnvFile,
    ownerProcess,
  } = options;
  const launcherNode = node ?? defaultNode;
  const parsed = agentName.safeParse(options.agent);
  if (
    !parsed.success ||
    (inputConfig !== undefined && !safePath(inputConfig, env)) ||
    [entry, envFilePath, inputSkillDir].some(
      (path) =>
        path !== undefined && (!isAbsolute(path) || !safePath(path, env)),
    ) ||
    (existingEnvFile !== undefined &&
      (inputSkillDir === undefined ||
        !envFilePath ||
        credentialReferences(existingEnvFile.args, existingEnvFile.cwd).some(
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
    const interrupted = await inspectTargets(targets, env, ownerProcess);
    const priorSkillPath = await originalPath(skillDir, interrupted);
    const [before, oldSkill, skill, guide] = await Promise.all([
      readOriginalFile(configFile, interrupted),
      priorSkillPath === undefined ? undefined : readSkill(priorSkillPath),
      readSkill(inputSkillDir ?? skillSource),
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
          )
        : mergeJson(
            before,
            launcher,
            agent === "workbuddy",
            config,
            setup,
            setupTarget,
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
      error instanceof InstallTargetPathError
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
