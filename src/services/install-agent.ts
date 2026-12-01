import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { assertNoConfigCredentials } from "../core/config.ts";
import type { ConfigEnv } from "../core/config.ts";
import { BztError } from "../core/errors.ts";
import { mergeCodexToml } from "./install-agent-toml.ts";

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
            : undefined;
      if (
        typeof entry === "string" &&
        isAbsolute(entry) &&
        entrySuffix.test(entry)
      )
        return;
    }
  }
  throw new BztError("INVALID_INPUT", "同名 MCP 条目未指向 better-zentao。");
}

function mergeJson(
  original: string | undefined,
  launcher: Launcher,
  workbuddy: boolean,
  config?: string,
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
  assertManagedLauncher(command, args, launcher);
  const existed = servers["better-zentao"] !== undefined;
  if (
    command === launcher.command &&
    Array.isArray(args) &&
    args.length === launcher.args.length &&
    launcher.args.every((arg, index) => arg === args[index]) &&
    (!workbuddy || current.type === "stdio") &&
    (config === undefined ||
      record.parse(env === undefined ? {} : env).BZT_CONFIG === config)
  ) {
    return { after: original ?? "", existed };
  }
  const entry = {
    ...current,
    ...(workbuddy ? { type: "stdio" } : {}),
    ...launcher,
  };
  const updated =
    config === undefined
      ? entry
      : {
          ...entry,
          env: {
            ...record.parse(env === undefined ? {} : env),
            BZT_CONFIG: config,
          },
        };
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

type SkillTree = Map<string, Buffer | null>;

async function readSkill(path: string): Promise<SkillTree | undefined> {
  const info = await lstat(path).catch((error: unknown) => {
    if (ioError.safeParse(error).data?.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!info) return undefined;
  if (!info.isDirectory()) throw new Error("Skill 安装目标不是目录。");
  const tree: SkillTree = new Map();
  async function visit(relative: string): Promise<void> {
    for (const item of await readdir(join(path, relative), {
      withFileTypes: true,
    })) {
      const name = posix.join(relative, item.name);
      if (item.isDirectory()) {
        tree.set(name, null);
        await visit(name);
      } else if (item.isFile()) {
        tree.set(name, await readFile(join(path, name)));
      } else {
        throw new Error("Skill 目录包含不支持的文件类型。");
      }
    }
  }
  await visit("");
  return tree;
}

function sameSkill(
  left: SkillTree | undefined,
  right: SkillTree | undefined,
): boolean {
  if (!left || !right) return left === right;
  if (left.size !== right.size) return false;
  for (const [name, content] of left) {
    const other = right.get(name);
    if (content === null ? other !== null : !other || !content.equals(other))
      return false;
  }
  return true;
}

interface SkillUpdate {
  path: string;
  before: SkillTree | undefined;
  after: SkillTree;
  changed: boolean;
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
  await mkdir(lock);
  const staged = [];
  let skillStaging: string | undefined;
  let backedUp = false;
  let installed = false;
  let published = false;
  try {
    if (skill.changed) {
      skillStaging = await mkdtemp(join(skills, ".bzt-install-"));
      const pending = join(skillStaging, "pending");
      await mkdir(pending);
      for (const [name, content] of skill.after) {
        const path = join(pending, name);
        if (content === null) await mkdir(path);
        else await writeFile(path, content, { flag: "wx" });
      }
    }
    for (const { path, before, after } of updates) {
      if (before === after) continue;
      const dir = dirname(path);
      await mkdir(dir, { recursive: true });
      const staging = await mkdtemp(join(dir, ".bzt-install-"));
      const pending = join(staging, "pending");
      staged.push({ path, before, pending, staging });
      const mode =
        before === undefined ? 0o600 : (await stat(path)).mode & 0o777;
      await writeFile(pending, after, { encoding: "utf8", mode, flag: "wx" });
    }
    for (const { path, before } of staged) {
      if ((await readExisting(path)) !== before)
        throw new Error("安装目标已变更。");
    }
    if (!sameSkill(skill.before, await readSkill(skill.path)))
      throw new Error("Skill 安装目标已变更。");
    if (skillStaging) {
      // A nonempty directory cannot be replaced in a single portable rename.
      if (skill.before) {
        await rename(skill.path, join(skillStaging, "previous"));
        backedUp = true;
      }
      await rename(join(skillStaging, "pending"), skill.path);
      installed = true;
    }
    for (const { path, pending } of staged) await rename(pending, path);
    published = true;
  } catch (error) {
    if (skillStaging) {
      if (installed) await rename(skill.path, join(skillStaging, "pending"));
      if (backedUp) {
        await rename(join(skillStaging, "previous"), skill.path);
        backedUp = false;
      }
    }
    throw error;
  } finally {
    try {
      const cleanup = staged.map(({ staging }) => staging);
      if (skillStaging && (!backedUp || published)) cleanup.push(skillStaging);
      await Promise.all(
        cleanup.map((dir) => rm(dir, { recursive: true, force: true })),
      );
    } finally {
      await rmdir(lock);
    }
  }
}

const skillSource = fileURLToPath(
  new URL("../../skills/better-zentao/", import.meta.url),
);

type InstallStatus = "installed" | "upgraded" | "unchanged";
type FileAction = { path: string; action: "create" | "update" | "unchanged" };

export type InstallAgentResult =
  | { ok: false; invalidArgs: boolean; message: string }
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
  } = options;
  const launcherNode = node ?? defaultNode;
  const parsed = agentName.safeParse(options.agent);
  if (
    !parsed.success ||
    (inputConfig !== undefined && !safePath(inputConfig, env)) ||
    [entry, envFilePath].some(
      (path) =>
        path !== undefined && (!isAbsolute(path) || !safePath(path, env)),
    ) ||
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
    let launcher: Launcher = { command: "bzt", args: ["mcp"] };
    if (entry !== undefined && launcherNode !== undefined) {
      launcher = {
        command: launcherNode,
        args: [
          ...(envFilePath === undefined
            ? []
            : ["--env-file-if-exists=" + envFilePath]),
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
    const guideFile =
      agent === "codex"
        ? join(agentDir, "AGENTS.md")
        : agent === "gemini"
          ? join(agentDir, "GEMINI.md")
          : undefined;
    const [before, oldSkill, skill, guide] = await Promise.all([
      readExisting(configFile),
      readSkill(skillDir),
      readSkill(skillSource),
      guideFile && readExisting(guideFile),
    ]);
    if (!skill?.get("SKILL.md")) throw new Error("安装包缺少 Skill。");
    const changed = !sameSkill(oldSkill, skill);
    const mcp =
      agent === "codex"
        ? mergeCodexToml(
            before ?? "",
            launcher,
            (command, args) => assertManagedLauncher(command, args, launcher),
            config,
          )
        : mergeJson(before, launcher, agent === "workbuddy", config);
    const updates = [{ path: configFile, before, after: mcp.after }];
    if (guideFile && (agent === "codex" || agent === "gemini"))
      updates.push({
        path: guideFile,
        before: guide,
        after: mergeGuide(guide ?? "", agent),
      });
    if (!dryRun)
      await publish(
        { path: skillDir, before: oldSkill, after: skill, changed },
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
  } catch {
    return {
      ok: false,
      invalidArgs: false,
      message: "Agent 接入失败。请检查配置格式、文件权限和安装目录。",
    };
  }
}
