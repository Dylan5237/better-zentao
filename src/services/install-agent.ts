import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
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
import { credentialReferences } from "./setup-registration.ts";
import {
  checkRenderer,
  materializeRenderer,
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
  constructor() {
    super(
      "安装锁仍存在。若没有其他安装进程，请先查看宿主 skills 目录下 .bzt-install-lock 的恢复记录。",
    );
  }
}

async function publish(
  skill: SkillUpdate,
  updates: FileUpdate[],
): Promise<void> {
  if (!skill.changed && updates.every(({ before, after }) => before === after))
    return;
  const skills = dirname(skill.path);
  await mkdir(skills, { recursive: true });
  const lock = join(skills, ".bzt-install-lock");
  try {
    await mkdir(lock);
  } catch (error) {
    if (ioError.safeParse(error).data?.code === "EEXIST")
      throw new InstallInterruptedError();
    throw error;
  }
  const staged: Array<
    FileUpdate & { pending: string; previous: string; staging: string }
  > = [];
  const publishedFiles: typeof staged = [];
  const journal = join(lock, "transaction.json");
  let skillStaging: string | undefined;
  let backedUp = false;
  let installed = false;
  let rollbackFailed = false;
  try {
    await writeFile(
      journal,
      JSON.stringify({ phase: "preparing", skill: skill.path }),
      { mode: 0o600 },
    );
    if (skill.changed) {
      skillStaging = await mkdtemp(join(skills, ".bzt-install-"));
      const pending = join(skillStaging, "pending");
      await mkdir(pending);
      for (const [name, content] of skill.after) {
        const path = join(pending, name);
        if (content === null) await mkdir(path);
        else if (skill.before?.get(name)?.equals(content))
          await copyFile(join(skill.path, name), path);
        else await writeFile(path, content, { flag: "wx" });
      }
    }
    for (const update of updates) {
      const { path, before, after } = update;
      if (before === after) continue;
      const dir = dirname(path);
      await mkdir(dir, { recursive: true });
      const staging = await mkdtemp(join(dir, ".bzt-install-"));
      const pending = join(staging, "pending");
      const previous = join(staging, "previous");
      staged.push({ ...update, pending, previous, staging });
      const mode =
        before === undefined ? 0o600 : (await stat(path)).mode & 0o777;
      await writeFile(pending, after, { encoding: "utf8", mode, flag: "wx" });
      if (before !== undefined) await copyFile(path, previous);
    }
    for (const { path, before } of staged) {
      if ((await readExisting(path)) !== before) throw new Error("????????");
    }
    if (!sameSkill(skill.before, await readSkill(skill.path)))
      throw new Error("Skill ????????");

    // The presence of pending/previous distinguishes published files after interruption.
    await writeFile(
      join(lock, "prepared.json"),
      JSON.stringify({
        skill: skillStaging && {
          path: skill.path,
          staging: skillStaging,
          existed: skill.before !== undefined,
        },
        files: staged.map(({ path, staging, before }) => ({
          path,
          staging,
          existed: before !== undefined,
        })),
      }),
      { mode: 0o600, flag: "wx" },
    );
    if (skillStaging) {
      if (skill.before) {
        await rename(skill.path, join(skillStaging, "previous"));
        backedUp = true;
      }
      await rename(join(skillStaging, "pending"), skill.path);
      installed = true;
    }
    for (const file of staged) {
      await rename(file.pending, file.path);
      publishedFiles.push(file);
    }
    await writeFile(join(lock, "committed"), "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    for (const file of publishedFiles.reverse()) {
      try {
        if (file.before === undefined) await rm(file.path);
        else await rename(file.previous, file.path);
      } catch {
        rollbackFailed = true;
      }
    }
    if (skillStaging) {
      try {
        if (installed) await rename(skill.path, join(skillStaging, "pending"));
        if (backedUp) await rename(join(skillStaging, "previous"), skill.path);
      } catch {
        rollbackFailed = true;
      }
    }
    throw error;
  } finally {
    if (!rollbackFailed) {
      const cleanup = staged.map(({ staging }) => staging);
      if (skillStaging) cleanup.push(skillStaging);
      await Promise.all(
        cleanup.map((dir) => rm(dir, { recursive: true, force: true })),
      );
      await rm(lock, { recursive: true, force: true });
    }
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
      code?: "SKILL_ASSET_INVALID" | "INSTALL_INTERRUPTED";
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
    const agentDir = resolve(homeDir, "." + agent);
    const configFile =
      agent === "claude"
        ? project === undefined
          ? resolve(homeDir, ".claude.json")
          : resolve(project, ".mcp.json")
        : join(
            agentDir,
            {
              codex: "config.toml",
              gemini: "settings.json",
              workbuddy: "mcp.json",
            }[agent],
          );
    const skillDir = join(agentDir, "skills", "better-zentao");
    if (
      await statIfPresent(join(dirname(skillDir), ".bzt-install-lock"), false)
    )
      throw new InstallInterruptedError();
    const guideFile =
      agent === "codex"
        ? join(agentDir, "AGENTS.md")
        : agent === "gemini"
          ? join(agentDir, "GEMINI.md")
          : undefined;
    const [before, oldSkill, skill, guide] = await Promise.all([
      readExisting(configFile),
      readSkill(skillDir),
      readSkill(inputSkillDir ?? skillSource),
      guideFile && readExisting(guideFile),
    ]);
    if (!skill?.get("SKILL.md")) throw new Error("安装包缺少 Skill。");
    materializeRenderer(skill);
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
        { path: skillDir, before: oldSkill, after: installedSkill, changed },
        updates,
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
    if (error instanceof InstallInterruptedError)
      return {
        ok: false,
        invalidArgs: false,
        code: "INSTALL_INTERRUPTED",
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
