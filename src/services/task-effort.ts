import { join } from "node:path";
import type { Clock } from "../core/clock.ts";
import { loadConfig, type ConfigEnv } from "../core/config.ts";
import { BztError } from "../core/errors.ts";
import {
  instanceHashOf,
  openLocalStore,
  sanitizeAccount,
} from "../core/store/index.ts";
import type {
  OperationResult,
  PreparedOperation,
} from "../contracts/operation.ts";
import { createZentaoReadClient } from "../api/client.ts";
import type { BusinessProvider } from "./ports/business-provider.ts";
import {
  portalRoles,
  type PortalRole,
  type RolePage,
} from "./portal-policy.ts";
import { createZentaoBusinessProvider } from "./providers/zentao-business-provider.ts";
import { TaskLifecycleService } from "./task-lifecycle.ts";
import { TrackingService } from "./tracking.ts";

export interface TaskEffortCandidate {
  readonly id: number;
  readonly name: string;
  readonly execution: Readonly<{ id: number; name: string }>;
  readonly untrusted: true;
}

export interface TaskEffortCandidateRead {
  readonly items: readonly TaskEffortCandidate[];
  readonly completeness: "complete" | "partial";
  readonly gaps: readonly Readonly<{ source: string; reason: string }>[];
  readonly issue?: string;
}

type Inspected = Awaited<ReturnType<TaskLifecycleService["inspect"]>>;
export type TaskEffortInspected = Inspected;

export interface TaskEffortSession {
  inspect(taskId: number): Promise<Inspected>;
  recordEffort(input: {
    taskId: number;
    date: string;
    consumed: number;
    left: number;
    work: string;
  }): Promise<PreparedOperation>;
  confirm(opId: string): Promise<OperationResult>;
}

export interface TaskEffortContext {
  readonly roles: readonly RolePage[];
  readonly timeZone: string;
  nativePath(taskId?: number): string;
  candidates(): Promise<TaskEffortCandidateRead>;
  session(role: PortalRole): TaskEffortSession;
  close(): void;
}

export interface TaskEffortOpenOptions {
  readonly taskId?: number;
  readonly config?: string;
  readonly env: ConfigEnv;
  readonly homeDir?: string;
  readonly clock: Clock;
  readonly interactive: boolean;
  readonly logSink?: (line: string) => void;
}

// docs/07 §2.4：未验证能力要给出禅道手工操作入口。
function nativeEffortPath(provider: BusinessProvider, taskId?: number): string {
  const link =
    taskId === undefined ? undefined : provider.formatObjectUrl("task", taskId);
  return `请在禅道任务详情页的“工时”区域由本人登记实际消耗、剩余工时和工作内容。${link === undefined ? "" : `任务：${link}`}`;
}

export async function openTaskEffort(
  options: TaskEffortOpenOptions,
): Promise<TaskEffortContext> {
  const config = await loadConfig({
    env: options.env,
    homeDir: options.homeDir,
    cli: { config: options.config },
  });
  const baseUrl = config.zentao.baseUrl;
  const configuredAccount = config.zentao.account.trim();
  const client = createZentaoReadClient({
    ...config.zentao,
    password: options.env.ZENTAO_PASSWORD ?? "",
    timezone: config.timezone,
    clock: options.clock,
    logSink: options.logSink,
    env: {
      ZENTAO_TIMEOUT_MS: String(config.zentao.timeoutMs),
      BZT_LOG_LEVEL: config.logLevel,
    },
  });
  const provider = createZentaoBusinessProvider({ client, baseUrl });
  const nativePath = (taskId?: number) => nativeEffortPath(provider, taskId);
  const refuse = (error: unknown): never => {
    const code =
      error instanceof BztError ? error.code : "CAPABILITY_UNVERIFIED";
    const reason =
      error instanceof BztError ? error.message : "该能力尚未验证。";
    throw new BztError(
      code,
      `${reason} task.recordEffort 的候选为原厂 v1 POST/GET /api.php/v1/tasks/{id}/estimate；本入口在真实能力验证前不接收工时事实。`,
      { nativePath: nativePath(options.taskId) },
    );
  };

  try {
    provider.checkCapability("task.recordEffort", { channel: "cli" });
  } catch (error) {
    refuse(error);
  }
  if (config.write.disableCapabilities.includes("task.recordEffort"))
    throw new BztError("CAPABILITY_DISABLED", "团队配置已禁用实际工时登记。", {
      nativePath: nativePath(options.taskId),
    });
  if (!options.interactive)
    throw new BztError(
      "CAPABILITY_CLI_ONLY",
      "实际工时须由本人在交互终端逐项录入并确认；脚本、管道和非 TTY 输入不能代为确认。",
      { nativePath: nativePath(options.taskId) },
    );

  // 身份和实例版本都以服务端回读为准，不能沿用配置里的账号或客户端传入的职责。
  const identity = await provider.getCurrentUser();
  if (identity.account !== configuredAccount)
    throw new BztError("AUTH_FAILED", "登录身份与配置账号不一致。");
  const instanceVersion = await provider.resolveInstanceVersion();
  try {
    provider.checkCapability("task.recordEffort", {
      channel: "cli",
      instanceVersion,
    });
  } catch (error) {
    refuse(error);
  }
  const roles = portalRoles(config.roles, identity.account);
  if (roles.length === 0)
    throw new BztError(
      "PERMISSION_DENIED",
      "当前账号在团队配置中没有可用职责，无法登记实际工时。",
      { nativePath: nativePath(options.taskId) },
    );

  const store = openLocalStore({
    baseUrl,
    account: identity.account,
    clock: options.clock,
    dbPath: join(
      config.stateDir,
      instanceHashOf(baseUrl),
      sanitizeAccount(identity.account),
      "state.db",
    ),
  });

  const session = (role: PortalRole): TaskEffortSession => {
    const service = new TaskLifecycleService({
      provider,
      store,
      config,
      clock: options.clock,
      channel: "cli",
      role,
    });
    return {
      inspect: (taskId) => service.inspect({ taskId }),
      recordEffort: (input) => service.recordEffort(input),
      confirm: (opId) => service.confirm({ opId, previewAck: true }),
    };
  };

  return {
    roles,
    timeZone: config.timezone,
    nativePath,
    async candidates() {
      try {
        // docs/07：研发人员查本人完整任务使用 get_team_work 的 all_open 视图。
        const result = await new TrackingService({
          provider,
          config,
          clock: options.clock,
          baseUrl,
          store,
        }).getTeamWork({
          members: [identity.account],
          view: "all_open",
        });
        const seen = new Set<number>();
        const items: TaskEffortCandidate[] = [];
        for (const group of result.data.groups)
          for (const item of group.items) {
            if (
              item.status !== "doing" ||
              item.isParent ||
              item.assignedTo?.account !== identity.account ||
              seen.has(item.id)
            )
              continue;
            seen.add(item.id);
            items.push({
              id: item.id,
              name: item.name,
              execution: {
                id: item.execution.id,
                name: item.execution.name,
              },
              untrusted: true,
            });
          }
        return {
          items,
          completeness: result.completeness,
          gaps: result.gaps,
        };
      } catch (error) {
        return {
          items: [],
          completeness: "partial" as const,
          gaps: [],
          issue:
            error instanceof BztError
              ? error.message
              : "无法读取本人工作目录中的任务。",
        };
      }
    },
    session,
    close: () => store.close(),
  };
}
