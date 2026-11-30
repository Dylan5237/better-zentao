import { z } from "zod";
import { allTools } from "../contracts/tools/index.ts";
import type { CreateStoryInput } from "../contracts/tools/create_story.ts";
import { importStoriesInputSchema } from "../contracts/tools/import_stories.ts";
import type { SetStoryMetaInput } from "../contracts/tools/set_story_meta.ts";
import type { TeamConfig } from "../core/config.ts";
import { BztError } from "../core/errors.ts";

/**
 * CR-009 CAP-01：单一来源的角色工具白名单与参数收窄策略（纯策略模块，零 src/api 依赖）。
 * 供 Portal（src/services/portal.ts）与统一能力调度（src/services/capability-runtime.ts）共同复用。
 */

const personal = [
  "get_my_work",
  "get_story_progress",
  "query_stories",
] as const;
const design = [
  ...personal,
  "get_monthly_dev_queue",
  "get_plan_progress",
  "scan_workflow_risks",
  "create_story",
  "handoff_story",
  "decompose_stories",
] as const;
const management = [
  ...personal,
  "get_member_schedule",
  "get_monthly_dev_queue",
  "get_plan_progress",
  "scan_workflow_risks",
] as const;

export const rolePages = {
  FB: {
    label: "业务反馈者",
    actions: [...personal, "create_story", "set_story_meta"],
  },
  PM: {
    label: "产品管理",
    actions: [...management, "create_story", "set_story_meta"],
  },
  PJ: {
    label: "项目管理",
    actions: [...management, "create_story", "get_team_work", "set_story_meta"],
  },
  DM: {
    label: "设计主管",
    actions: [
      ...design,
      "assign_story",
      "import_stories",
      "get_member_schedule",
      "close_stories",
      "set_story_meta",
    ],
  },
  DS: {
    label: "设计人员",
    actions: [
      ...design,
      "assign_story",
      "close_stories",
      "set_story_meta",
      "import_stories",
    ],
  },
  RM: {
    label: "研发主管",
    actions: [
      ...personal,
      "create_story",
      "get_monthly_dev_queue",
      "get_team_work",
      "get_member_schedule",
      "get_plan_progress",
      "scan_workflow_risks",
      "decompose_stories",
      "assign_story",
      "reschedule_story",
      "close_stories",
      "set_story_meta",
    ],
  },
  RD: {
    label: "研发人员",
    actions: [
      ...personal,
      "get_team_work",
      "create_story",
      "get_monthly_dev_queue",
      "get_member_schedule",
      "get_plan_progress",
      "scan_workflow_risks",
      "set_story_meta",
    ],
  },
  QA: {
    label: "测试人员",
    actions: [
      ...personal,
      "create_story",
      "scan_workflow_risks",
      "get_plan_progress",
      "get_monthly_dev_queue",
      "get_member_schedule",
      "set_story_meta",
    ],
  },
} as const;

export type PortalRole = keyof typeof rolePages;
export type PageTool = (typeof rolePages)[PortalRole]["actions"][number];
export type PortalTool = PageTool | "confirm_operation" | "get_operation";

/** 提需场景（CR-009 §12）：常规路径对所有职责开放；特殊路径按原授权保留。 */
export const createStoryModes = [
  "standard",
  "pair",
  "crossModule",
  "backfilled",
] as const;

export type CreateStoryMode = (typeof createStoryModes)[number];

export interface CreateStoryPolicy {
  /** 当前职责可用的提需场景；standard 为统一常规四步向导。 */
  readonly modes: readonly CreateStoryMode[];
  /** 是否可显式指定状态维护人与指派对象（设计侧原有权限）。 */
  readonly canManageAssignment: boolean;
  /** FB 保留极简提诉求路径，并可显式进入常规四步向导。 */
  readonly minimalPath: boolean;
  /** 禅道 22.6 版本以关键词自由标签保存，不存在可枚举 Release 实体。 */
  readonly versionMode: "label";
}

export function createStoryPolicy(role: PortalRole): CreateStoryPolicy {
  const design = role === "DM" || role === "DS";
  const modes: CreateStoryMode[] = ["standard"];
  if (design) modes.push("pair");
  if (design || role === "RD") modes.push("crossModule", "backfilled");
  return {
    modes,
    canManageAssignment: design,
    minimalPath: role === "FB",
    versionMode: "label",
  };
}

/** 仅保留预检与确认时需重新验证的目录引用，不在会话授权中保存正文。 */
export function intakeEntitySelection(
  data: CreateStoryInput,
): Record<string, string> {
  const selected: Record<string, string> = {
    product: data.product,
    module: data.module,
  };
  for (const key of [
    "plan",
    "maintainer",
    "assignTo",
    "requirementId",
    "derivesFrom",
    "version",
  ] as const) {
    if (data[key] !== undefined) selected[key] = String(data[key]);
  }
  if (data.pair) {
    selected["pair.product"] = data.pair.product;
    selected["pair.module"] = data.pair.module;
    if (data.pair.plan !== undefined) selected["pair.plan"] = data.pair.plan;
  }
  return selected;
}

function deniedCreateStory(fields: string[]): never {
  throw new BztError(
    "PERMISSION_DENIED",
    "当前职责无权使用该提需方式或字段。",
    {
      fields,
    },
  );
}

/**
 * CR-009 §12 / 能力审计：创建始终为草稿，服务端按职责收窄特殊场景与字段，
 * 不依赖前端隐藏；未授权的组合直接拒绝而不是静默忽略。
 */
export function authorizeCreateStoryInput(
  page: RolePage,
  data: Record<string, unknown>,
): Record<string, unknown> {
  const policy = createStoryPolicy(page.id);
  const denied: string[] = [];
  if (data.pair !== undefined && !policy.modes.includes("pair"))
    denied.push("pair");
  if (data.crossModule === true && !policy.modes.includes("crossModule"))
    denied.push("crossModule");
  if (data.backfilled !== undefined && !policy.modes.includes("backfilled"))
    denied.push("backfilled");
  if (data.derivesFrom !== undefined && !policy.modes.includes("crossModule"))
    denied.push("derivesFrom");
  if (!policy.canManageAssignment) {
    if (data.maintainer !== undefined) denied.push("maintainer");
    if (data.assignTo !== undefined) denied.push("assignTo");
  }
  if (denied.length) deniedCreateStory(denied);
  const modes = [
    data.pair !== undefined,
    data.crossModule === true,
    data.backfilled !== undefined,
  ];
  if (modes.filter(Boolean).length > 1)
    throw new BztError("INVALID_INPUT", "每次请选择一种提需场景。");
  if (data.derivesFrom !== undefined && data.crossModule !== true)
    throw new BztError("INVALID_INPUT", "触发源需求仅用于跨模块场景。", {
      field: "derivesFrom",
    });
  // 创建入口只接受草稿：没人能在 create_story 里间接打开激活/移交/拆解/关闭。
  if ("states" in data) deniedCreateStory(["states"]);
  return data;
}

export function authorizePortalMetaFields(
  role: PortalRole,
  data: SetStoryMetaInput,
) {
  const manager = role === "PM" || role === "DM" || role === "RM";
  if (
    data.scope ||
    (data.waiver &&
      (role !== "PM" ||
        !["R13", "RELEASE_GATE"].includes(data.waiver.rule.toUpperCase()))) ||
    ((data.version || data.stageRequirements) && !manager && role !== "DS") ||
    (data.roles &&
      (!manager ||
        (role === "DM" && data.roles.receiver) ||
        (role === "RM" && data.roles.maintainer)))
  )
    portalDenied();
}

export const snapshotTools = new Set<string>([
  ...personal,
  "get_team_work",
  "get_member_schedule",
  "get_plan_progress",
  "get_monthly_dev_queue",
  "scan_workflow_risks",
]);

export interface RolePage {
  id: PortalRole;
  label: string;
  actions: readonly PageTool[];
  intake?: CreateStoryPolicy;
}

const formFields = z.record(z.string(), z.unknown());

function isRole(id: string): id is PortalRole {
  return Object.hasOwn(rolePages, id);
}

const roleIds = Object.keys(rolePages).filter(isRole);
export const roleChoices = roleIds.map((id) => ({
  id,
  label: rolePages[id].label,
}));

export function portalRolePage(role: PortalRole): RolePage {
  return { id: role, ...rolePages[role], intake: createStoryPolicy(role) };
}

export function portalRoles(
  table: TeamConfig["roles"],
  account: string,
): RolePage[] {
  const result: RolePage[] = [];
  for (const id of roleIds) {
    if (
      table[id]?.includes(account) ||
      (id === "QA" && table.QA_LEAD?.includes(account))
    )
      result.push(portalRolePage(id));
  }
  return result;
}

function allowed(tool: string, page: RolePage): tool is PageTool {
  return page.actions.some((action) => action === tool);
}

export function portalDenied(): never {
  throw new BztError("PERMISSION_DENIED", "当前职责无权执行该操作。");
}

/**
 * 校验职责工具白名单并对表单参数执行角色收窄。
 */
export function authorizePortalToolInput(
  page: RolePage,
  name: string,
  input: unknown,
  account: string,
  month?: string,
): {
  readonly tool: PageTool;
  readonly data: Record<string, unknown>;
  readonly reportMonth: string | undefined;
} {
  if (!allowed(name, page)) portalDenied();
  const role = page.id;
  const fields = formFields.safeParse(input);
  if (
    role !== "PM" &&
    role !== "PJ" &&
    name === "get_plan_progress" &&
    fields.data?.view !== "release"
  )
    portalDenied();
  if (!fields.success || !allTools[name].input.safeParse(fields.data).success)
    throw new BztError("INVALID_INPUT", "请核对表单字段。");
  let data = { ...fields.data };
  if (name === "create_story") data = authorizeCreateStoryInput(page, data);
  if (name === "import_stories") {
    const { source, defaults } = importStoriesInputSchema.parse(data);
    if (source.kind !== "table") portalDenied();
    if (defaults) authorizeCreateStoryInput(page, defaults);
    for (const row of source.rows) {
      const fields = formFields.safeParse(row).data;
      if (fields) authorizeCreateStoryInput(page, { ...defaults, ...fields });
    }
  }
  if (name === "close_stories" && data.mode === "cleanup" && role !== "RM")
    portalDenied();
  if (name === "get_my_work") {
    data.markSeen = false;
    if (role === "FB") data.groups = ["raised"];
  }
  if (name === "get_team_work" && role === "RD") {
    if (data.view !== "all_open") portalDenied();
    delete data.team;
    data.members = [account];
  }
  if (name === "query_stories" && role === "FB") {
    data.role = "raised";
    data.who = account;
  }
  if (
    name === "query_stories" &&
    role === "DS" &&
    data.type === "requirement"
  ) {
    data.role = "assigned";
    data.who = account;
  }
  if (
    name === "decompose_stories" &&
    role !== "RM" &&
    data.template !== "design"
  )
    portalDenied();
  if (name === "get_member_schedule" && (role === "RD" || role === "QA")) {
    if (data.newTask) portalDenied();
    data.members = [account];
  }
  const reportMonth =
    name !== "get_story_progress" && snapshotTools.has(name)
      ? month
      : undefined;
  if (
    reportMonth &&
    (name === "get_plan_progress" || name === "get_monthly_dev_queue")
  )
    data.month = reportMonth;
  if (name === "scan_workflow_risks" && ["DM", "DS", "RD", "QA"].includes(role))
    data.scope = { ...formFields.parse(data.scope ?? {}), mine: true };
  if (reportMonth && name === "scan_workflow_risks")
    data.scope = {
      ...formFields.parse(data.scope ?? {}),
      month: reportMonth,
    };
  if (name === "set_story_meta")
    authorizePortalMetaFields(role, allTools.set_story_meta.input.parse(data));
  return { tool: name, data, reportMonth };
}
