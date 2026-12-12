import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { loadFileConfig, type ConfigEnv } from "../core/config.ts";
import { BztError } from "../core/errors.ts";
import {
  isCredentialPermissionMismatch,
  SecurityCheckError,
} from "./credential-file-access.ts";
import {
  discoverCredentialCandidates,
  loadCredentialEnv,
  normalizeCredentialInstance,
  readEnvFile,
  type CredentialCandidate,
} from "./credentials.ts";
import {
  agentName,
  hasClaudeProjectRegistration,
  hasLegacyZentaoMcp,
  installAgent,
  readInstalledSetupRegistration,
  resolveSkillSource,
  type InstallAgentOptions,
  type InstallAgentResult,
  type InstallProcess,
} from "./install-agent.ts";
import {
  credentialReferences,
  isFullyQualifiedPath,
  type CredentialReference,
  type SetupAgentName,
  type SetupRegistration,
  matchesDestination,
  type CentralDestination,
} from "./setup-registration.ts";
import {
  checkRenderer,
  containsSkill,
  readSkill,
  rendererPath,
  SkillAssetError,
  statIfPresent,
} from "./skill-assets.ts";

export const setupNext = "新开一个会话说：帮我梳理本月绩效，先不要提交";

type ErrorCode =
  | "NODE_UNSUPPORTED"
  | "SKILL_DIR_MISSING"
  | "CONFIG_REQUIRED"
  | "CREDENTIAL_INSTANCE_MISMATCH"
  | "INVALID_INPUT"
  | "INSTALL_FAILED"
  | "INSTALL_INTERRUPTED"
  | "TARGET_PATH_LINKED"
  | "SECURITY_CHECK_UNAVAILABLE"
  | "CREDENTIAL_INIT_FAILED"
  | "VERIFICATION_FAILED";

class SetupError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

type Install = Extract<InstallAgentResult, { ok: true }>;
type ConfigSource = "explicit" | "bundle" | "existing-registration";
type CredentialSource =
  CredentialCandidate["kind"] | "explicit" | "initialize" | "skipped";
type Check = "passed" | "skipped";
type SetupWarning = {
  code:
    | "CREDENTIAL_FILE_INSECURE"
    | "CLAUDE_PROJECT_AVAILABLE"
    | "LEGACY_MCP_DETECTED";
  message: string;
  path?: string;
};
type CredentialSelection = {
  reference?: CredentialReference;
  warning?: SetupWarning;
  candidate?: CredentialCandidate;
} & (
  | { source: "initialize"; defaultPath: string; target: string }
  | { source: Exclude<CredentialSource, "initialize"> }
);
export interface SetupPlan {
  central?: CentralDestination;
  agent: SetupAgentName;
  configSource: ConfigSource;
  credentialSource: CredentialSource;
  installStatus: Install["status"];
  mcpStatus: Install["status"];
  skillChanged: boolean;
  warnings?: SetupWarning[];
}

export interface SetupOptions {
  readonly central?: CentralDestination;
  agent?: string;
  config?: string;
  project?: string;
  entry?: string;
  skillDir?: string;
  homeDir?: string;
  credentials?: string;
  skipCredentials?: boolean;
  relogin?: boolean;
  dryRun?: boolean;
  env: ConfigEnv;
  node?: string;
  nodeVersion: string;
  cwd?: string;
  ownerProcess?: InstallProcess;
  clock: () => number;
  onPlan?: (plan: SetupPlan) => void;
}

interface SetupDependencies {
  install?: typeof installAgent;
  discover?: typeof discoverCredentialCandidates;
  load?: typeof loadCredentialEnv;
  initialize: (
    baseUrl: string,
    runtime: {
      env: ConfigEnv;
      homeDir: string;
      clock: () => number;
    },
  ) => Promise<string>;
  verifyRenderer: (node: string, renderer: string) => Promise<void>;
  doctor: (env: ConfigEnv, homeDir: string, live: boolean) => Promise<boolean>;
}

type SetupResult =
  | {
      ok: false;
      exitCode: number;
      code: string;
      message: string;
      warnings?: SetupWarning[];
      plan?: SetupPlan;
      status?: Install["status"];
    }
  | {
      ok: true;
      dryRun: true;
      status: "planned";
      plan: SetupPlan;
      warnings?: SetupWarning[];
    }
  | {
      ok: true;
      dryRun: false;
      status: Install["status"];
      plan: SetupPlan;
      warnings?: SetupWarning[];
      credentialStatus: "initialized" | "reused" | "skipped";
      verification: { assets: "passed"; offline: "passed"; live: Check };
      next: string;
    };

const instanceConfig = z.strictObject({ baseUrl: z.string() });

function configRequired(message: string): SetupError {
  return new SetupError("CONFIG_REQUIRED", message);
}

function invalidInput(message: string): SetupError {
  return new SetupError("INVALID_INPUT", message, 2);
}

function instanceMismatch(): SetupError {
  return new SetupError(
    "CREDENTIAL_INSTANCE_MISMATCH",
    "本机凭据的禅道实例与目标实例不匹配，请指定正确的凭据文件。",
  );
}

/** An unfinished Windows check says nothing about the file: stop and ask to run again. */
function unfinishedCheck(error: unknown) {
  return error instanceof SecurityCheckError
    ? new SetupError("SECURITY_CHECK_UNAVAILABLE", error.message)
    : undefined;
}

async function fileExists(path: string): Promise<boolean> {
  return (await statIfPresent(path))?.isFile() ?? false;
}

async function selectAgent(
  homeDir: string,
  explicit?: string,
): Promise<SetupAgentName> {
  if (explicit !== undefined) {
    const agent = agentName.safeParse(explicit).data;
    if (!agent) throw invalidInput("请用 --agent 指定受支持的宿主。");
    return agent;
  }
  const detected = await Promise.all(
    agentName.options.map(async (agent) => {
      const dir = await statIfPresent(join(homeDir, "." + agent));
      return (
        dir?.isDirectory() ||
        (agent === "claude" &&
          (await fileExists(join(homeDir, ".claude.json"))))
      );
    }),
  );
  const agents = agentName.options.filter((_, index) => detected[index]);
  if (agents.includes("workbuddy")) return "workbuddy";
  if (agents.length === 1 && agents[0]) return agents[0];
  const message = agents.length
    ? "检测到多个宿主（" + agents.join("、") + "），请用 --agent 指定。"
    : "未检测到受支持的宿主，请用 --agent 指定。";
  throw invalidInput(message);
}

async function selectConfig(
  entry: string,
  homeDir: string,
  options: SetupOptions,
  registration: SetupRegistration,
) {
  const bundled = join(dirname(entry), "config", "team.json");
  let path: string;
  let source: ConfigSource;
  if (options.config !== undefined) {
    path = options.config;
    source = "explicit";
  } else if (await fileExists(bundled)) {
    path = bundled;
    source = "bundle";
  } else if (registration.config?.trim()) {
    path = registration.config;
    source = "existing-registration";
  } else {
    throw configRequired(
      "需要有效的团队配置，请指定 --config 或取得含 config/team.json 的分发包。",
    );
  }
  if (!path.trim()) throw configRequired("团队配置路径不能为空。");
  const config = /^~(?:[/\\]|$)/u.test(path)
    ? resolve(homeDir, ...path.slice(1).split(/[/\\]+/u))
    : resolve(
        source === "existing-registration" ? (registration.cwd ?? ".") : ".",
        path,
      );
  const env: ConfigEnv = { ...options.env, BZT_CONFIG: config };
  let target: string | undefined;
  try {
    await loadFileConfig({ env, homeDir });
    const descriptor = join(dirname(config), "instance.json");
    if (await fileExists(descriptor)) {
      const info = await stat(descriptor);
      if (info.size > 4096) throw new Error("无效的实例配置。");
      const data = instanceConfig.parse(
        JSON.parse(await readFile(descriptor, "utf8")),
      );
      target = normalizeCredentialInstance(data.baseUrl);
    } else if (env.ZENTAO_BASE_URL?.trim()) {
      target = normalizeCredentialInstance(env.ZENTAO_BASE_URL);
    }
  } catch {
    throw configRequired(
      "团队配置或目标实例配置无效，请核对团队配置、instance.json 或 ZENTAO_BASE_URL。",
    );
  }
  if (
    !target &&
    (!options.skipCredentials || options.credentials !== undefined)
  )
    throw configRequired(
      "需要明确的目标禅道地址，请设置 ZENTAO_BASE_URL 或提供团队配置旁的 instance.json。",
    );
  return { config, source, env, target };
}

async function credentialAt(
  path: string,
  target: string,
  env: ConfigEnv,
): Promise<CredentialCandidate> {
  const values = await readEnvFile(path, env.SystemRoot ?? env.SYSTEMROOT);
  const baseUrl = values.ZENTAO_BASE_URL?.trim()
    ? normalizeCredentialInstance(values.ZENTAO_BASE_URL)
    : undefined;
  const account = values.ZENTAO_ACCOUNT?.trim();
  return {
    path,
    kind: "credentials-file",
    hasAll: Boolean(baseUrl && account && values.ZENTAO_PASSWORD?.trim()),
    matchesTarget: baseUrl === target,
    baseUrl,
    account,
  };
}

async function prepareCredentials(
  options: SetupOptions,
  deps: SetupDependencies,
  homeDir: string,
  env: ConfigEnv,
  target: string | undefined,
  registration: SetupRegistration,
): Promise<CredentialSelection> {
  const { resolved: refs, hasUnresolved } = credentialReferences(
    registration.args ?? [],
    registration.cwd,
  );
  if (
    target &&
    [registration.setupTarget, registration.registeredBaseUrl].some(
      (saved) =>
        saved !== undefined && normalizeCredentialInstance(saved) !== target,
    )
  )
    throw instanceMismatch();
  if (hasUnresolved && options.credentials === undefined)
    throw invalidInput(
      "无法确定旧 MCP 注册的凭据路径。请核对宿主启动目录，并用 --credentials 指定原凭据文件的绝对路径。",
    );
  if (!target) {
    if (options.relogin)
      throw invalidInput(
        "重新登录需要明确的禅道实例，请提供 --config 或使用分发包。",
      );
    if (refs.length > 1)
      throw invalidInput("旧注册含多个凭据文件，请明确目标实例后再升级。");
    const reference = refs[0];
    if (reference && !(await requireProtectedReference(reference.path, env)))
      return retainInsecureReference(reference);
    return { source: "skipped" as const, reference };
  }
  const defaultPath = resolve(
    env.BZT_HOME?.trim() || join(homeDir, ".better-zentao"),
    "credentials.env",
  );
  if (options.credentials !== undefined) {
    if (!isFullyQualifiedPath(options.credentials))
      throw invalidInput("--credentials 必须是绝对路径。");
    let candidate;
    try {
      candidate = await credentialAt(resolve(options.credentials), target, env);
    } catch (error) {
      throw (
        unfinishedCheck(error) ?? invalidInput("无法读取显式指定的本机凭据。")
      );
    }
    if (candidate.baseUrl && !candidate.matchesTarget) throw instanceMismatch();
    if (!candidate.hasAll) throw invalidInput("显式指定的本机凭据不完整。");
    return {
      source: "explicit" as const,
      candidate,
      reference: refs.find(({ path }) => path === candidate.path),
    };
  }
  const candidates = await (deps.discover ?? discoverCredentialCandidates)({
    homeDir,
    registeredPaths: refs.map(({ path }) => path),
    env,
    targetBaseUrl: target,
  }).catch((error: unknown) => {
    if (error instanceof BztError && error.code === "PERMISSION_DENIED")
      throw unusableCredentialPath();
    throw error;
  });
  if (!options.relogin) {
    const inaccessible = refs.find(({ path }) =>
      candidates.some(
        (file) =>
          file.kind === "mcp-env-file" &&
          file.path === path &&
          file.accessDenied,
      ),
    );
    if (inaccessible) {
      if (options.central) throw unusableCredentialPath();
      if (refs.length > 1)
        throw invalidInput(
          "旧注册含多个凭据文件，请用 --credentials 指定受保护的凭据文件。",
        );
      return retainInsecureReference(inaccessible);
    }
    const candidate = candidates.find(
      ({ hasAll, matchesTarget }) => hasAll && matchesTarget,
    );
    if (candidate) {
      if (
        candidate.kind === "ambient-env" &&
        registration.accountInRegistration
      )
        throw new SetupError(
          "INSTALL_FAILED",
          "旧 MCP 注册含独立账号，请移除旧账号或指定受保护的凭据文件。",
        );
      return {
        source: candidate.kind,
        candidate,
        reference: refs.find(({ path }) => path === candidate.path),
      };
    }
  }
  if (
    candidates.some(
      ({ baseUrl, hasAll, matchesTarget }) =>
        (baseUrl || hasAll) && !matchesTarget,
    )
  )
    throw instanceMismatch();

  if (options.skipCredentials) {
    if (refs.length > 1)
      throw invalidInput("旧注册含多个凭据文件，请指定正确的凭据文件。");
    const reference = refs[0];
    if (reference && !(await requireProtectedReference(reference.path, env))) {
      if (options.central) throw unusableCredentialPath();
      return retainInsecureReference(reference);
    }
    return { source: "skipped" as const, reference };
  }
  // An unreadable existing file may belong to an instance we cannot identify.
  if (
    !candidates.some(
      ({ path, baseUrl }) => path === defaultPath && baseUrl === target,
    ) &&
    (await statIfPresent(defaultPath, false))
  )
    throw new SetupError(
      "CREDENTIAL_INIT_FAILED",
      "本机已有无法确认实例的凭据文件，请检查后重试。",
    );
  return { source: "initialize" as const, defaultPath, target };
}

async function requireProtectedReference(path: string, env: ConfigEnv) {
  try {
    await readEnvFile(path, env.SystemRoot ?? env.SYSTEMROOT);
    return true;
  } catch (error) {
    if (isCredentialPermissionMismatch(error)) return false;
    throw unfinishedCheck(error) ?? unusableCredentialPath();
  }
}

function unusableCredentialPath() {
  return new SetupError(
    "INSTALL_FAILED",
    "本机凭据文件无法安全读取。请使用路径中没有链接的普通文件，或显式指定受保护的凭据文件。",
  );
}

function retainInsecureReference(reference: CredentialReference) {
  const warning: SetupWarning = {
    code: "CREDENTIAL_FILE_INSECURE",
    path: reference.path,
    message:
      "已保留宿主凭据引用并跳过只读联机自检。请修正文件属主和权限后重跑，或完成一次本机凭据初始化后用 --credentials 显式指定受保护文件。",
  };
  return { source: "skipped" as const, reference, warning };
}

export async function setupAgent(
  options: SetupOptions,
  deps: SetupDependencies,
): Promise<SetupResult> {
  let plan: SetupPlan | undefined;
  let status: Install["status"] | undefined;
  let warnings: SetupWarning[] | undefined;
  try {
    const minor = /^24\.(\d+)\.\d+$/u.exec(options.nodeVersion)?.[1];
    if (minor === undefined || Number(minor) < 11) {
      throw new SetupError(
        "NODE_UNSUPPORTED",
        "需要 Node 24.x（至少 24.11.0）。请按公司 IT 指引安装，可在 nodejs.org 的 Previous Releases 获取 24.x 安装包。请勿安装 Node 26。",
        2,
      );
    }
    if (options.credentials !== undefined && options.skipCredentials)
      throw invalidInput("--credentials 和 --skip-credentials 不能同时使用。");
    if (
      options.relogin &&
      (options.skipCredentials || options.credentials !== undefined)
    )
      throw invalidInput(
        "--relogin 不能与 --skip-credentials 或 --credentials 同时使用。",
      );
    const { env: inputEnv, homeDir, node, entry } = options;
    if (
      !homeDir?.trim() ||
      !node ||
      !entry ||
      !isAbsolute(entry) ||
      !isAbsolute(node) ||
      !(await fileExists(entry)) ||
      !(await fileExists(node))
    )
      throw invalidInput("请提供有效的用户目录、Node 与 bzt 绝对入口路径。");

    const agent = await selectAgent(homeDir, options.agent);
    if (
      options.project !== undefined &&
      (agent !== "claude" || !options.project.trim())
    )
      throw invalidInput("--project 仅用于 Claude Code，请指定项目目录。");
    const project =
      options.project === undefined ? undefined : resolve(options.project);
    if (
      agent === "claude" &&
      !project &&
      options.cwd &&
      (await hasClaudeProjectRegistration(
        homeDir,
        options.cwd,
        inputEnv.SystemRoot ?? inputEnv.SYSTEMROOT,
      ))
    ) {
      warnings = [
        {
          code: "CLAUDE_PROJECT_AVAILABLE",
          message:
            "当前目录已有 Claude 项目接入。可用 --project . 升级项目中的 .mcp.json。",
        },
      ];
    }
    const legacyMcpPath = await hasLegacyZentaoMcp(
      homeDir,
      agent,
      project,
      inputEnv.SystemRoot ?? inputEnv.SYSTEMROOT,
    );
    if (legacyMcpPath) {
      warnings = [
        ...(warnings ?? []),
        {
          code: "LEGACY_MCP_DETECTED",
          path: legacyMcpPath,
          message:
            "检测到宿主配置中同时存在旧版 zentao-mcp，可能与 better-zentao 工具重名冲突；建议确认后移除旧版 zentao-mcp 条目。",
        },
      ];
    }
    const skillDir = await resolveSkillSource(entry, options.skillDir);
    if (!skillDir)
      throw new SetupError(
        "SKILL_DIR_MISSING",
        "找不到 better-zentao Skill，请检查分发包或指定 --skill-dir。",
      );
    const expected = await readSkill(skillDir).catch(() => {
      throw new SkillAssetError();
    });
    if (!expected?.get("SKILL.md")) throw new SkillAssetError();
    checkRenderer(expected.get(rendererPath));

    const registration = await readInstalledSetupRegistration(
      homeDir,
      agent,
      inputEnv,
      options.ownerProcess,
      options.cwd,
      project,
      !options.dryRun,
    ).catch((error: unknown) => {
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "INSTALL_INTERRUPTED" ||
          error.code === "TARGET_PATH_LINKED")
      )
        throw new SetupError(error.code, error.message);
      throw (
        unfinishedCheck(error) ??
        new SetupError(
          "INSTALL_FAILED",
          "无法读取现有宿主注册，请检查配置格式。",
        )
      );
    });
    if (!matchesDestination(registration, options.central))
      throw instanceMismatch();
    if (registration.passwordInRegistration)
      throw new SetupError(
        "INSTALL_FAILED",
        "现有 better-zentao MCP 注册含密码字段，请先移除并改用本机凭据文件。",
      );

    const {
      config,
      source,
      env,
      target: selectedTarget,
    } = await selectConfig(
      entry,
      homeDir,
      { ...options, env: inputEnv },
      registration,
    );
    const target =
      selectedTarget ??
      (registration.setupTarget === undefined
        ? undefined
        : normalizeCredentialInstance(registration.setupTarget));
    if (options.central && target !== options.central.baseUrl)
      throw instanceMismatch();
    // 首装及跨宿主安装只能自动发现同一集中目的地的文件。
    const credentialEnv = options.central
      ? {
          ...env,
          ZENTAO_ACCOUNT: undefined,
          ZENTAO_PASSWORD: undefined,
          ZENTAO_BASE_URL: target,
          BZT_HOME: join(
            env.BZT_HOME?.trim() || join(homeDir, ".better-zentao"),
            "central",
            createHash("sha256")
              .update(
                JSON.stringify([
                  options.central.origin,
                  options.central.instance,
                  target,
                ]),
              )
              .digest("hex"),
          ),
        }
      : env;
    const credentials = await prepareCredentials(
      options,
      deps,
      homeDir,
      credentialEnv,
      target,
      registration,
    );
    const { reference } = credentials;
    let candidate = credentials.candidate;
    const install = deps.install ?? installAgent;
    const installOptions: InstallAgentOptions = {
      agent,
      project,
      config,
      entry,
      node,
      skillDir,
      homeDir,
      env,
      ownerProcess: options.ownerProcess,
      setupTarget: target,
      central: options.central,
      envFilePath: reference?.path ?? candidate?.path,
      ...(reference &&
        (credentials.warning ||
          registration.cwdIsStable ||
          credentialReferences(reference.args).resolved.length > 0) && {
          existingEnvFile: { args: reference.args, cwd: registration.cwd },
        }),
    };
    async function checkedInstall(input: InstallAgentOptions) {
      const result = await install(input);
      if (!result.ok) {
        if (result.code === "SKILL_ASSET_INVALID") throw new SkillAssetError();
        if (
          result.code === "INSTALL_INTERRUPTED" ||
          result.code === "TARGET_PATH_LINKED" ||
          result.code === "SECURITY_CHECK_UNAVAILABLE" ||
          result.code === "CREDENTIAL_INSTANCE_MISMATCH"
        )
          throw new SetupError(result.code, result.message);
        throw new SetupError(
          "INSTALL_FAILED",
          "Agent 接入失败，请检查配置格式、文件权限和安装目录。",
        );
      }
      return result;
    }
    const preview = await checkedInstall({ ...installOptions, dryRun: true });
    if (credentials.warning)
      warnings = [...(warnings ?? []), credentials.warning];
    plan = {
      ...(options.central && { central: options.central }),
      agent,
      configSource: source,
      credentialSource: credentials.source,
      installStatus: preview.status,
      mcpStatus: preview.mcp.status,
      skillChanged: preview.skill.changed,
      ...(warnings && { warnings }),
    };
    if (options.dryRun)
      return {
        ok: true,
        dryRun: true,
        status: "planned",
        plan,
        ...(warnings && { warnings }),
      };
    options.onPlan?.(plan);
    const verifyEnv = {
      BZT_CONFIG: config,
      BZT_HOME: env.BZT_HOME,
      ZENTAO_TIMEOUT_MS: env.ZENTAO_TIMEOUT_MS,
    };
    const verifyLogin = async (): Promise<Check> => {
      if (candidate && !options.skipCredentials) {
        try {
          const values = await (deps.load ?? loadCredentialEnv)(candidate, env);
          if (!(await deps.doctor({ ...verifyEnv, ...values }, homeDir, true)))
            throw new Error();
        } catch (error) {
          const message = options.central
            ? "集中登录检查未通过，请核对服务地址、实例、授权及凭据。若密码已修改，请运行 bzt setup --relogin。"
            : candidate.kind === "ambient-env"
              ? "禅道只读连接自检未通过，请检查当前环境变量中的凭据和团队配置。"
              : "禅道只读连接自检未通过，请检查凭据和团队配置；若已修改禅道密码，可运行 bzt setup --relogin 重新登录更新本机凭据。";
          throw (
            unfinishedCheck(error) ??
            new SetupError("VERIFICATION_FAILED", message)
          );
        }
        return "passed";
      }
      return "skipped";
    };
    // 保留历史本地模式的中断恢复能力。集中模式等新凭据核验通过才切换注册。
    const firstInstall = options.central
      ? undefined
      : await checkedInstall(installOptions);
    status = firstInstall?.status;
    if (credentials.source === "initialize") {
      try {
        const path = await deps.initialize(credentials.target, {
          env: credentialEnv,
          homeDir,
          clock: options.clock,
        });
        if (path !== credentials.defaultPath)
          throw new Error("无效的凭据文件路径。");
        candidate = await credentialAt(path, credentials.target, env);
        if (!candidate.hasAll || !candidate.matchesTarget)
          throw new Error("凭据不可复用。");
      } catch (error) {
        throw (
          unfinishedCheck(error) ??
          new SetupError(
            "CREDENTIAL_INIT_FAILED",
            "本机凭据初始化未完成，请检查浏览器提示并重新运行 setup。",
          )
        );
      }
    }
    let live: Check = options.central ? await verifyLogin() : "skipped";
    const installation =
      firstInstall && credentials.source !== "initialize"
        ? firstInstall
        : await checkedInstall({
            ...installOptions,
            ...(credentials.source === "initialize" && {
              envFilePath: candidate?.path,
            }),
          });
    if (!status || status === "unchanged") status = installation.status;

    const installed = await readSkill(installation.skill.dir).catch(() => {
      throw new SkillAssetError();
    });
    if (!containsSkill(installed, expected)) throw new SkillAssetError();
    try {
      await deps.verifyRenderer(
        node,
        join(installation.skill.dir, rendererPath),
      );
    } catch {
      throw new SkillAssetError();
    }

    const launcherFiles = [installation.mcp.path, node, entry, config];
    const credentialPath = installation.envFilePath;
    if (
      credentialPath &&
      !credentials.warning &&
      (candidate || !options.skipCredentials)
    )
      launcherFiles.push(credentialPath);
    if (!(await Promise.all(launcherFiles.map(fileExists))).every(Boolean))
      throw new SetupError(
        "VERIFICATION_FAILED",
        "MCP 启动器引用的文件无法读取。",
      );
    if (!(await deps.doctor(verifyEnv, homeDir, false)))
      throw new SetupError("VERIFICATION_FAILED", "离线自检未通过。");
    if (!options.central) live = await verifyLogin();
    return {
      ok: true,
      dryRun: false,
      status,
      plan,
      ...(warnings && { warnings }),
      credentialStatus:
        credentials.source === "initialize"
          ? "initialized"
          : candidate
            ? "reused"
            : "skipped",
      verification: { assets: "passed", offline: "passed", live },
      next:
        options.central && !installation.envFilePath
          ? "运行 setup 完成本人登录后再启动集中 Agent。"
          : options.central
            ? "重启宿主并新开会话，询问「我有哪些待办工作？」"
            : setupNext,
    };
  } catch (error) {
    const failure =
      error instanceof SetupError || error instanceof SkillAssetError
        ? error
        : (unfinishedCheck(error) ??
          new SetupError(
            "INSTALL_FAILED",
            "Agent 接入未完成，请检查配置和本机文件权限。",
          ));
    return {
      ok: false,
      exitCode: failure instanceof SetupError ? failure.exitCode : 1,
      code: failure.code,
      message: failure.message,
      ...(plan && { plan }),
      ...(status && { status }),
      ...(warnings && { warnings }),
    };
  }
}
