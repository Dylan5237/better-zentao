import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { z } from "zod";
export { calendarMonth as portalMonthSchema } from "../core/calendar.ts";
import { allTools } from "../contracts/tools/index.ts";
import {
  loadFileConfig,
  readConfigEnvironment,
  type TeamConfig,
} from "../core/config.ts";
import { BztError } from "../core/errors.ts";
import { instanceWebRouteDto } from "../core/dto/org.ts";
import { portalLinkProjector } from "./portal-links.ts";
import {
  isLifecyclePreview,
  type LifecycleKind,
  type PortalLifecycleRoute,
} from "./portal-lifecycle.ts";
import {
  createPortalSnapshots,
  type PortalReadMode,
} from "./portal-snapshots.ts";
import { createPortalRoleSettings } from "./portal-role-settings.ts";
import {
  openAuthenticatedWorkbench,
  projectToolError,
  type PortalIntakeGrant,
  type Workbench,
  type WorkbenchRuntime,
} from "./workbench.ts";

import {
  authorizePortalToolInput,
  portalDenied as denied,
  portalRolePage,
  portalRoles,
  roleChoices,
  snapshotTools,
  type PageTool,
  type PortalRole,
  type PortalTool,
  type RolePage,
} from "./portal-policy.ts";

export {
  authorizePortalToolInput,
  portalRolePage,
  portalRoles,
  type PageTool,
  type PortalRole,
  type PortalTool,
  type RolePage,
};

export async function dispatchPortalTool(
  w: Workbench,
  tool: PortalTool,
  raw: unknown,
  role: PortalRole,
  fresh = false,
  month?: string,
  rememberIntake?: (opId: string, grant: PortalIntakeGrant) => void,
) {
  const tracking = fresh ? w.portalReadSources.freshTracking : w.tracking;
  switch (tool) {
    case "get_my_work":
      return tracking.getMyWork(raw, month);
    case "get_team_work":
      return tracking.getTeamWork(raw, month);
    case "get_story_progress":
      return tracking.getStoryProgress(raw, {
        raisedByMe: role === "FB",
        requirementAssignedToMe: role === "DS",
      });
    case "query_stories":
      return tracking.queryStories(raw, month);
    case "get_plan_progress":
      return w.management.getPlanProgress(raw);
    case "get_monthly_dev_queue":
      return w.management.getMonthlyDevQueue(raw);
    case "get_member_schedule":
      return w.schedule.getMemberSchedule(raw, month);
    case "scan_workflow_risks":
      return w.risk.scanWorkflowRisks(raw, w.portalActor(role));
    case "create_story":
      return w.createPortalStory(raw, role, month, rememberIntake);
    case "import_stories":
      return w.importPortalStories(
        raw,
        w.portalActor(role),
        month,
        rememberIntake,
      );
    case "handoff_story":
      return w.handoffStory(raw, w.portalActor(role));
    case "decompose_stories":
      return w.decomposeStories(raw);
    case "assign_story":
      return w.assignStory(raw, w.portalActor(role));
    case "reschedule_story":
      return w.rescheduleStory(raw);
    case "close_stories":
      return w.closeStories(raw, w.portalActor(role));
    case "set_story_meta":
      return w.setStoryMeta(raw, w.portalActor(role));
    case "confirm_operation":
      return w.confirmOperation(allTools.confirm_operation.input.parse(raw));
    case "get_operation":
      return w.getOperation(allTools.get_operation.input.parse(raw));
  }
}

const previewId = z.object({ opId: z.string().min(1), preview: z.object({}) });
const scopedMaintenanceTools = new Set<string>([
  "handoff_story",
  "assign_story",
  "close_stories",
  "set_story_meta",
]);
export function runPortalAction(
  execute: (
    tool: PortalTool,
    raw: unknown,
    role: PortalRole,
    fresh?: boolean,
    month?: string,
  ) => Promise<unknown>,
  account: string,
  readRoles: () => Promise<RolePage[]>,
  previews = new Map<string, PortalRole>(),
  snapshots?: {
    read(
      role: string,
      tool: string,
      input: unknown,
      mode: PortalReadMode,
      fetchReport: () => Promise<unknown>,
    ): Promise<unknown>;
    invalidate(): void;
  },
) {
  // 跨入口共用操作库，Web 确认须绑定用户在此会话及职责下看到的预览。
  return async (
    role: string,
    name: string,
    input: unknown,
    mode: PortalReadMode = "default",
    month?: string,
  ) => {
    const page = (await readRoles()).find((r) => r.id === role);
    if (!page || (mode !== "default" && !snapshotTools.has(name)))
      return denied();
    if (name === "confirm_operation" || name === "get_operation") {
      const query = allTools[name].input.safeParse(input);
      if (
        !query.success ||
        !query.data.opId ||
        previews.get(query.data.opId) !== role
      )
        return denied();
      if (
        name === "confirm_operation" &&
        !("previewAck" in query.data && query.data.previewAck === true)
      )
        throw new BztError("PREVIEW_REQUIRED", "请先确认已阅读预览。");
      const result = allTools[name].output.parse(
        await execute(name, query.data, page.id),
      );
      if (
        name === "confirm_operation" &&
        ["confirmed", "partial", "unknown"].includes(
          z.object({ status: z.string() }).parse(result).status,
        )
      )
        snapshots?.invalidate();
      return result;
    }
    const { tool, data, reportMonth } = authorizePortalToolInput(
      page,
      name,
      input,
      account,
      month,
    );
    const read = async () =>
      allTools[tool].output.parse(
        await (reportMonth ||
        (month && (tool === "create_story" || tool === "import_stories"))
          ? execute(tool, data, page.id, mode === "sync", reportMonth ?? month)
          : mode === "sync"
            ? execute(tool, data, page.id, true)
            : execute(tool, data, page.id)),
      );
    if (snapshots && snapshotTools.has(tool))
      return snapshots.read(
        role,
        tool,
        reportMonth ? { ...data, reportMonth } : data,
        mode,
        read,
      );
    const result = await read();
    const prepared = previewId.safeParse(result);
    if (prepared.success) previews.set(prepared.data.opId, page.id);
    return result;
  };
}

export async function loginPortal(
  runtime: WorkbenchRuntime,
  account: string,
  password: string,
  localOwner = false,
) {
  const loginAccount = account.trim();
  const configuredOwner = runtime.env.ZENTAO_ACCOUNT?.trim();
  const options = portalConfig({
    ...runtime,
    env: {
      ...runtime.env,
      ZENTAO_ACCOUNT: loginAccount,
      ZENTAO_PASSWORD: password,
    },
  });
  let revoked = false;
  const lifecycleWireGuards = new Map<string, () => Promise<void>>();
  const w = await openAuthenticatedWorkbench(options, true, {
    isRevoked: () => revoked,
    assertBeforeWrite: (opId) =>
      opId ? lifecycleWireGuards.get(opId)?.() : undefined,
  });
  try {
    const { cache, sampleActivity, instance, baseUrl, currentMonth } =
      w.portalReadSources;
    const snapshots = createPortalSnapshots(
      cache,
      runtime.clock,
      sampleActivity,
    );
    let linkProjector:
      Promise<ReturnType<typeof portalLinkProjector>> | undefined;
    async function linkSettings() {
      const key = "portal-link-route-v1";
      try {
        const saved = cache.get(key);
        if (saved) return instanceWebRouteDto.parse(JSON.parse(saved));
      } catch {
        // 路由缓存损坏时重新读取实例配置。
      }
      const info = await instance();
      try {
        cache.set(key, JSON.stringify(info), 7 * 24 * 60 * 60_000);
      } catch {
        // 数据读取不依赖路由缓存。
      }
      return info;
    }
    async function projectLinks(value: unknown) {
      linkProjector ??= linkSettings().then(
        (info) =>
          portalLinkProjector(
            baseUrl,
            info.requestType,
            info.moduleVar,
            info.methodVar,
          ),
        () => {
          linkProjector = undefined;
          return portalLinkProjector(baseUrl);
        },
      );
      return (await linkProjector)(value);
    }
    let configRevision = "";
    let intakeConfigRevision = "";
    // 工作台已经将表单账号与禅道回读的登录身份核对一致。
    const mayEdit = configuredOwner
      ? configuredOwner === loginAccount
      : localOwner === true;
    const roleSettings = mayEdit
      ? createPortalRoleSettings(options, loginAccount, roleChoices)
      : undefined;
    const initial = await roleSettings?.read();
    const identity = {
      account: loginAccount,
      displayName: w.viewer?.realname || loginAccount,
      get dataMonth() {
        return currentMonth();
      },
      roles: portalRoles(initial?.table ?? w.roles, loginAccount),
      get releaseCalendar(): Workbench["releaseCalendar"] | undefined {
        return this.roles.some((role) => role.id !== "FB")
          ? w.releaseCalendar
          : undefined;
      },
      get designMaintainers(): ReturnType<
        Workbench["portalTeams"]
      >["designMaintainers"] {
        return this.roles.some((role) => role.id === "DM")
          ? w.portalTeams().designMaintainers
          : undefined;
      },
      get developmentTeams():
        ReturnType<Workbench["portalTeams"]>["developmentTeams"] | undefined {
        return this.roles.some((role) =>
          ["DM", "PM", "PJ", "RM"].includes(role.id),
        )
          ? w.portalTeams().developmentTeams
          : undefined;
      },
      get intakeCatalog(): ReturnType<typeof w.intakeCatalog> | undefined {
        return mayEdit &&
          this.roles.some((page) => page.intake?.canManageAssignment)
          ? w.intakeCatalog()
          : undefined;
      },
      ...(initial && { roleSetup: initial.roleSetup }),
    };
    let granted = new Set(identity.roles.map(({ id }) => id));
    const previews = new Map<string, PortalRole>();
    const lifecyclePreviews = new Map<
      string,
      { kind: LifecycleKind; revision: string }
    >();
    const maintenancePreviews = new Map<string, string>();
    const intakePreviews = new Map<
      string,
      { grant: PortalIntakeGrant; revision: string }
    >();

    function updateRoles(table: TeamConfig["roles"], fromSave = false) {
      const current = portalRoles(table, loginAccount);
      // 外部撤销立即生效，外部新增待重登。本人在门户保存后即时应用。
      const allowed = fromSave
        ? current
        : current.filter(({ id }) => granted.has(id));
      granted = new Set(allowed.map(({ id }) => id));
      for (const [opId, role] of previews) {
        if (!granted.has(role)) {
          previews.delete(opId);
          lifecyclePreviews.delete(opId);
          maintenancePreviews.delete(opId);
          intakePreviews.delete(opId);
        }
      }
      w.updateRoles(table);
      identity.roles = allowed;
      return allowed;
    }

    async function readRoles() {
      const { config } = await loadFileConfig(options);
      configRevision = JSON.stringify(config);
      // 其他职责的增删不影响当前仍获授权的草稿，业务配置变更则须重新核对默认值。
      intakeConfigRevision = createHash("sha256")
        .update(JSON.stringify({ ...config, roles: undefined }))
        .digest("hex");
      w.updateTeam(config);
      return updateRoles(config.roles);
    }

    async function readIdentity() {
      if (roleSettings) {
        const { table, roleSetup } = await roleSettings.read();
        updateRoles(table);
        identity.roleSetup = roleSetup;
      } else await readRoles();
      return { ...identity };
    }

    async function verifyLifecycleAccess(role: PortalRole, revision: string) {
      const roles = await readRoles();
      const details = { phase: "pre_send", authRevoked: true };
      if (revoked)
        throw new BztError("AUTH_FAILED", "本次会话已结束。", details);
      if (!roles.some(({ id }) => id === role))
        throw new BztError("PERMISSION_DENIED", "当前职责已撤销。", details);
      if (revision !== configRevision)
        throw new BztError(
          "PLAN_STALE",
          "团队配置已变更，请重新生成预览。",
          details,
        );
    }

    const call = runPortalAction(
      async (tool, input, role, fresh, month) => {
        const revision = intakeConfigRevision;
        const previewRevision = configRevision;
        async function verifyIntakeAccess() {
          const roles = await readRoles();
          const details = { phase: "pre_send", authRevoked: true };
          if (revoked)
            throw new BztError("AUTH_FAILED", "本次会话已结束。", details);
          if (!roles.some(({ id }) => id === role))
            throw new BztError(
              "PERMISSION_DENIED",
              "当前职责已撤销。",
              details,
            );
          if (revision !== intakeConfigRevision)
            throw new BztError(
              "PLAN_STALE",
              "提需配置已变更，请重新核对归属与指派。",
              details,
            );
        }
        if (tool === "confirm_operation") {
          const args = allTools.confirm_operation.input.parse(input);
          const { opId } = args;
          const lifecycleGrant = lifecyclePreviews.get(opId);
          if (lifecycleGrant) {
            const { kind, revision } = lifecycleGrant;
            const verify = () => verifyLifecycleAccess(role, revision);
            await verify();
            const lifecycle = w.portalLifecycle(role, false);
            if (lifecycleWireGuards.has(opId))
              throw new BztError(
                "INVALID_INPUT",
                "本地操作正在执行，请稍后查询回执。",
                { conflict: true },
              );
            lifecycleWireGuards.set(opId, async () => {
              await verify();
              try {
                await lifecycle.recheck(kind, opId);
              } catch (error) {
                if (!(error instanceof BztError)) throw error;
                throw new BztError(error.code, error.message, {
                  ...error.details,
                  phase: "pre_send",
                  authRevoked: true,
                });
              }
              await verify();
            });
            try {
              return await lifecycle.confirm(kind, args, verify);
            } finally {
              lifecycleWireGuards.delete(opId);
            }
          }
          const selection = intakePreviews.get(opId);
          const maintenance = maintenancePreviews.get(opId);
          if (maintenance !== undefined) {
            const actor = w.portalActor(role);
            const verifyMaintenance = async () => {
              await verifyIntakeAccess();
              if (maintenance !== configRevision)
                throw new BztError(
                  "PLAN_STALE",
                  "团队配置已变更，请重新生成预览。",
                  { phase: "pre_send", authRevoked: true },
                );
            };
            const guard = async (seq?: number) => {
              await verifyMaintenance();
              await w.checkPortalWrite(opId, actor, seq);
              await verifyMaintenance();
            };
            return w.confirmOperation(args, guard);
          }
          if (selection) {
            if (selection.revision !== revision)
              throw new BztError(
                "PLAN_STALE",
                "提需配置已变更，请重新生成预览。",
              );
            await w.checkIntakeGrant(selection.grant, role);
            await verifyIntakeAccess();
            const result = await w.confirmOperation(args, verifyIntakeAccess);
            if (result.status === "confirmed") intakePreviews.delete(opId);
            return result;
          }
        }
        const result = await dispatchPortalTool(
          w,
          tool,
          input,
          role,
          fresh,
          month,
          (opId, grant) => intakePreviews.set(opId, { grant, revision }),
        );
        if (
          tool === "create_story" ||
          tool === "import_stories" ||
          scopedMaintenanceTools.has(tool)
        ) {
          const prepared = previewId.safeParse(result);
          await verifyIntakeAccess();
          if (scopedMaintenanceTools.has(tool) && prepared.success) {
            if (previewRevision !== configRevision) return denied();
            maintenancePreviews.set(prepared.data.opId, previewRevision);
          }
        }
        return result;
      },
      loginAccount,
      readRoles,
      previews,
      {
        read: (role, tool, input, mode, fetchReport) =>
          snapshots.read(role, tool, input, mode, fetchReport, configRevision),
        invalidate: () => snapshots.invalidate(),
      },
    );
    return {
      identity,
      revoke() {
        revoked = true;
      },
      close: w.close,
      readRoles,
      readIdentity,
      ...(roleSettings && {
        async readRoleSetup() {
          return (await readIdentity()).roleSetup;
        },
        async saveRoles(roles: string[], revision: string) {
          const saved = await roleSettings.save(roles, revision);
          updateRoles(saved.table, true);
          identity.roleSetup = saved.roleSetup;
          return { ...identity, roleSetup: saved.roleSetup };
        },
      }),
      projectError: (error: unknown) => projectToolError(error, options.env),
      async call(
        role: string,
        tool: string,
        input: unknown,
        mode?: PortalReadMode,
        month?: string,
      ) {
        const value = await call(
          role,
          tool,
          input,
          mode,
          month ?? currentMonth(),
        );
        return mode === "cached" && !reportExists(value)
          ? value
          : projectLinks(value);
      },
      async checkUpdates(role: string, acknowledge?: string, section?: string) {
        if (!(await readRoles()).some(({ id }) => id === role)) return denied();
        return snapshots.check(role, acknowledge, section);
      },
      async intakeCandidates(role: string, input: unknown, month?: string) {
        const page = (await readRoles()).find(({ id }) => id === role);
        if (!page?.actions.includes("create_story")) return denied();
        const revision = configRevision;
        const value = await w.intakeCandidates(input, page.id, month);
        if (!(await readRoles()).some(({ id }) => id === role)) return denied();
        if (configRevision !== revision) return denied();
        return value;
      },
      async lifecycle(
        route: PortalLifecycleRoute,
        role: string,
        input: unknown,
      ) {
        const page = (await readRoles()).find(({ id }) => id === role);
        if (!page) return denied();
        const revision = configRevision;
        const value = await w
          .portalLifecycle(page.id, false)
          .invoke(route, input);
        const projected =
          route.action === "candidates" ? value : await projectLinks(value);
        await verifyLifecycleAccess(page.id, revision);
        if (isLifecyclePreview(route)) {
          const { opId } = previewId.parse(value);
          previews.set(opId, page.id);
          lifecyclePreviews.set(opId, { kind: route.kind, revision });
        }
        return projected;
      },
    };
  } catch (error) {
    w.close();
    throw error;
  }
}

function reportExists(value: unknown) {
  return z.object({ ok: z.literal(true) }).safeParse(value).success;
}

function portalConfig(runtime: WorkbenchRuntime) {
  return {
    ...runtime,
    env: {
      ...runtime.env,
      BZT_CONFIG: resolve(
        runtime.env.BZT_CONFIG?.trim() || "config/team.local.json",
      ),
    },
    optionalTeamConfig: true,
  };
}

export async function checkPortalSettings(runtime: WorkbenchRuntime) {
  readConfigEnvironment(runtime.env);
  await loadFileConfig(portalConfig(runtime));
}
