import { createHash, randomUUID } from "node:crypto";
import { constants, renameSync } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  assertNoConfigCredentials,
  roleProductScopeSchema,
  teamRoleAliasSchema,
  teamConfigSchema,
  type ConfigEnv,
  type TeamConfig,
} from "../core/config.ts";
import { BztError } from "../core/errors.ts";
import { isWecomOnlyPrincipalKey } from "../core/principal.ts";
import { portalRoleChoices } from "./portal.ts";

type PortalRole = (typeof portalRoleChoices)[number]["id"];
const teamRoleKeys = [
  "PM",
  "PJ",
  "DM",
  "RM",
  "QA_LEAD",
  "FB",
  "DS",
  "RD",
  "QA",
] as const;
type TeamRoleKey = (typeof teamRoleKeys)[number];
const teamRoleSchema = z.enum(teamRoleKeys);
const portalRoleIds = new Set<string>(portalRoleChoices.map(({ id }) => id));
const ioError = z.object({ code: z.string() });
const sqliteError = z.object({ errcode: z.number() });
const SQLITE_BUSY = 5;

export const teamRoleAdminSaveInput = z.strictObject({
  account: z.string().trim().min(1).max(128),
  roles: z.array(z.string()).max(portalRoleChoices.length),
  aliases: z.array(z.string()).max(20),
  revision: z.string().min(1),
  scopes: z
    .array(roleProductScopeSchema)
    .max(portalRoleChoices.length)
    .optional(),
});

export interface TeamRoleAdminView {
  readonly account: string;
  readonly roles: PortalRole[];
  readonly aliases: string[];
  readonly locked: PortalRole[];
  readonly scopes: readonly z.output<typeof roleProductScopeSchema>[];
  readonly revision: string;
  readonly choices: typeof portalRoleChoices;
}

function revisionOf(contents: string): string {
  return createHash("sha256")
    .update("file\0" + contents)
    .digest("hex");
}

function stale(): BztError {
  return new BztError("PLAN_STALE", "团队角色配置已变更，请刷新后重试。");
}

function invalid(message: string): BztError {
  return new BztError("INVALID_INPUT", message);
}

async function readDocument(path: string) {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if (ioError.safeParse(error).data?.code === "ENOENT")
      throw new BztError("CONFIG_MISSING", "当前实例未配置团队配置文件。");
    if (["EACCES", "EPERM"].includes(ioError.safeParse(error).data?.code ?? ""))
      throw new BztError("PERMISSION_DENIED", "服务进程无权读取团队配置文件。");
    throw new BztError("CONFIG_MISSING", "无法读取团队配置文件。");
  }
  let document: Record<string, unknown>;
  try {
    document = z.record(z.string(), z.unknown()).parse(JSON.parse(contents));
  } catch {
    throw invalid("团队配置不是合法 JSON。");
  }
  let config: TeamConfig;
  try {
    config = teamConfigSchema.parse(document);
  } catch {
    throw invalid("团队配置结构不合法。");
  }
  return { contents, document, config };
}

function viewOf(
  config: TeamConfig,
  account: string,
  revision: string,
): TeamRoleAdminView {
  const qaLead = config.roles.QA_LEAD?.includes(account) ?? false;
  const roles = portalRoleChoices
    .filter(
      ({ id }) =>
        config.roles[id]?.includes(account) || (qaLead && id === "QA"),
    )
    .map(({ id }) => id);
  const locked: PortalRole[] = qaLead ? ["QA"] : [];
  const aliases = Object.entries(config.aliases)
    .filter(([, value]) => value === account)
    .map(([alias]) => alias)
    .sort((first, second) => first.localeCompare(second, "zh-CN"));
  return {
    account,
    roles,
    aliases,
    locked,
    scopes: (config.roleProductScopes ?? [])
      .filter(
        (scope) => scope.account === account && roles.includes(scope.role),
      )
      .map(({ role, productIds }) => ({ role, productIds })),
    revision,
    choices: portalRoleChoices,
  };
}

export async function readTeamRoleAdmin(
  path: string,
  account: string,
  expectedRevision?: string,
): Promise<TeamRoleAdminView> {
  const { contents, config } = await readDocument(path);
  const revision = revisionOf(contents);
  if (expectedRevision !== undefined && revision !== expectedRevision)
    throw stale();
  return viewOf(config, account, revision);
}

export async function saveTeamRoleAdmin(
  path: string,
  input: unknown,
  env: ConfigEnv,
  guards: {
    readonly authorize?: () => void;
    readonly onCommitted?: () => void;
  } = {},
): Promise<TeamRoleAdminView> {
  const parsed = teamRoleAdminSaveInput.safeParse(input);
  if (!parsed.success) throw invalid("角色或别名字段不合法。");
  const { account, revision } = parsed.data;
  if (isWecomOnlyPrincipalKey(account))
    throw invalid("纯企微反馈者不支持禅道职责。");
  const roles: TeamRoleKey[] = [];
  for (const value of parsed.data.roles) {
    const role = teamRoleSchema.safeParse(value);
    if (
      !role.success ||
      role.data === "QA_LEAD" ||
      !portalRoleIds.has(role.data)
    )
      throw invalid("角色不在允许范围内。");
    if (!roles.includes(role.data)) roles.push(role.data);
  }
  if (parsed.data.scopes?.some(({ role }) => !roles.includes(role)))
    throw invalid("产品范围须关联本次保存的角色。");
  const aliases = [
    ...new Set(
      parsed.data.aliases
        .map((alias) => alias.trim().normalize("NFC"))
        .filter(Boolean),
    ),
  ];
  if (aliases.some((alias) => !teamRoleAliasSchema.safeParse(alias).success))
    throw invalid("反馈别名须为 1 到 64 个字符。");

  const directory = dirname(path);
  const filename = basename(path);
  const lockPath = join(directory, `.${filename}.bzt-roles.lock`);
  try {
    await access(path, constants.W_OK);
  } catch {
    throw new BztError("PERMISSION_DENIED", "服务进程无权写入团队配置文件。");
  }
  try {
    await mkdir(directory, { recursive: true });
    using lock = new DatabaseSync(lockPath, { timeout: 0 });
    lock.exec("BEGIN IMMEDIATE");
    const { contents, document, config } = await readDocument(path);
    if (revisionOf(contents) !== revision) throw stale();
    const qaLead = config.roles.QA_LEAD?.includes(account) ?? false;
    if (qaLead && !roles.includes("QA"))
      throw invalid("测试主管职责须同时保留测试人员入口。");

    const table: TeamConfig["roles"] = {};
    for (const role of teamRoleKeys) {
      const kept = (config.roles[role] ?? []).filter(
        (member) => member !== account,
      );
      if (kept.length) table[role] = kept;
    }
    for (const role of roles) table[role] = [...(table[role] ?? []), account];
    if (qaLead) table.QA_LEAD = [...(table.QA_LEAD ?? []), account];

    const nextAliases = { ...config.aliases };
    for (const [alias, member] of Object.entries(nextAliases))
      if (member === account) delete nextAliases[alias];
    for (const alias of aliases) {
      const owner = nextAliases[alias];
      if (owner !== undefined && owner !== account)
        throw invalid("该反馈别名已被其他账号占用。");
      nextAliases[alias] = account;
    }

    const oldScopes = config.roleProductScopes ?? [];
    const scopes = [
      ...oldScopes.filter(
        (scope) =>
          scope.account !== account ||
          (parsed.data.scopes === undefined && roles.includes(scope.role)),
      ),
      ...(parsed.data.scopes ?? []).map((scope) => ({ ...scope, account })),
    ];
    const next = {
      ...document,
      roles: table,
      aliases: nextAliases,
      ...(scopes.length > 0 || config.roleProductScopes !== undefined
        ? { roleProductScopes: scopes }
        : {}),
    };
    let nextConfig: TeamConfig;
    try {
      nextConfig = teamConfigSchema.parse(next);
    } catch {
      throw invalid("更新后的团队配置结构不合法。");
    }
    assertNoConfigCredentials(next, env);
    const nextContents = JSON.stringify(next, null, 2) + "\n";
    const info = await lstat(path);
    const pending = join(
      directory,
      `.${filename}.bzt-roles-${randomUUID()}.tmp`,
    );
    try {
      await writeFile(pending, nextContents, {
        encoding: "utf8",
        flag: "wx",
        flush: true,
        mode: info.mode & 0o777,
      });
      const latest = await readFile(path, "utf8");
      if (revisionOf(latest) !== revision) throw stale();
      // 最终提交前复核：等待锁与写临时文件期间操作人可能已被撤权或会话失效。
      guards.authorize?.();
      renameSync(pending, path);
      guards.onCommitted?.();
    } finally {
      await rm(pending, { force: true });
    }
    return viewOf(nextConfig, account, revisionOf(nextContents));
  } catch (error) {
    if (error instanceof BztError) throw error;
    if (
      sqliteError.safeParse(error).data?.errcode === SQLITE_BUSY ||
      ioError.safeParse(error).data?.code === "EEXIST"
    )
      throw stale();
    if (["EACCES", "EPERM"].includes(ioError.safeParse(error).data?.code ?? ""))
      throw new BztError("PERMISSION_DENIED", "服务进程无权写入团队配置文件。");
    throw invalid("无法保存团队角色配置。");
  }
}
