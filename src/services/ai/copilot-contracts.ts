import { z } from "zod";
import { BztError } from "../../core/errors.ts";
import { civilDate } from "../../core/calendar.ts";
import {
  authorizePortalToolInput,
  createStoryModes,
  createStoryPolicy,
  portalRolePage,
  type PortalRole,
} from "../portal-policy.ts";

/**
 * CR-009 §11.2 / ADR-28：AI 原位协作（In-context Copilot）契约与受控表单变更校验器。
 * - AI 不直接操作 DOM、不执行任意脚本、不直接改库。
 * - 出站模型前严格按 (tool, role) 字段白名单投影草稿，绝不外发无关或越权字段。
 * - AI 输出的字段变更按当前可信职责、表单工具、目标对象、字段类型/枚举白名单、版本号与已有手工输入严格校验。
 * - 绝不编造事实性字段（如 backfilled.actualStartedAt）；绝不静默覆盖用户已编辑字段。
 */

const shortText = z.string().trim().min(1).max(200);
const longText = z.string().max(4000);

export const copilotSectionSchema = z.enum([
  "workbench",
  "intake",
  "stories",
  "schedule",
  "release-risks",
  "ai-workspace",
]);

export const supportedPatchToolSchema = z.enum([
  "create_story",
  "assign_story",
  "reschedule_story",
  "handoff_story",
  "decompose_stories",
  "close_stories",
  "set_story_meta",
  "story_edit",
  "story_change",
  "story_comment",
  "task_edit",
  "task_assign",
  "task_create",
]);

export type SupportedPatchTool = z.infer<typeof supportedPatchToolSchema>;
export const lifecycleFormTools = [
  "story_edit",
  "story_change",
  "story_comment",
  "task_edit",
  "task_assign",
  "task_create",
] as const;
export type LifecycleFormTool = (typeof lifecycleFormTools)[number];
export type AuthorizeLifecycleForm = (
  role: PortalRole,
  tool: LifecycleFormTool,
  targetId: number,
) => Promise<ReadonlySet<string>>;
export function isLifecycleForm(
  tool: SupportedPatchTool,
): tool is LifecycleFormTool {
  return lifecycleFormTools.some((id) => id === tool);
}

/** 需要绑定目标需求编号的写入表单工具。 */
export const targetBoundPatchTools = new Set<SupportedPatchTool>(
  supportedPatchToolSchema.options.filter((tool) => tool !== "create_story"),
);

/** 前端上报的当前活跃表单草稿快照（仅受控标量字段，不含凭据）。 */
export const formDraftSnapshotSchema = z.strictObject({
  formId: shortText,
  tool: supportedPatchToolSchema,
  intakeMode: z.enum(["minimal", ...createStoryModes]).optional(),
  targetObjectId: z.int().positive().optional(),
  revision: z.int().nonnegative(),
  fields: z.record(z.string().min(1).max(64), z.union([longText, z.boolean()])),
  userEditedFields: z.array(z.string().min(1).max(64)).max(64).default([]),
});

export type FormDraftSnapshot = z.infer<typeof formDraftSnapshotSchema>;

/** 当前页面与业务现场上下文快照（受服务端可信身份与职责再校验）。 */
export const pageContextSnapshotSchema = z.strictObject({
  view: copilotSectionSchema,
  selectedStoryId: z.int().positive().optional(),
  selectedTaskId: z.int().positive().optional(),
  filters: z.record(z.string().min(1).max(32), z.string().max(200)).optional(),
  form: formDraftSnapshotSchema.optional(),
});

export type PageContextSnapshot = z.infer<typeof pageContextSnapshotSchema>;

export const formFieldPatchSchema = z.strictObject({
  field: z.string().min(1).max(64),
  value: z.union([longText, z.boolean()]),
  rationale: z.string().trim().min(1).max(240),
  mode: z.enum(["fill_empty", "propose_replace"]),
});

export type FormFieldPatch = z.infer<typeof formFieldPatchSchema>;

export const formPatchProposalSchema = z.strictObject({
  proposalId: z.string().min(1).max(64),
  formId: shortText,
  tool: supportedPatchToolSchema,
  baseRevision: z.int().nonnegative(),
  targetObjectId: z.int().positive().optional(),
  contextBinding: z.string().min(1).max(64).optional(),
  patches: z.array(formFieldPatchSchema).max(24),
  warnings: z.array(z.string().max(240)).max(16).default([]),
  missingFields: z.array(z.string().max(64)).max(16).default([]),
});

export type FormPatchProposal = z.infer<typeof formPatchProposalSchema>;

export const copilotTurnRequestSchema = z.strictObject({
  role: z.string().min(1).max(16),
  prompt: z.string().trim().min(1).max(2000),
  month: z
    .string()
    .regex(/^\d{4}-(?:0[1-9]|1[0-2])$/u)
    .optional(),
  context: pageContextSnapshotSchema,
});

export type CopilotTurnRequest = z.infer<typeof copilotTurnRequestSchema>;

export const copilotTurnResponseSchema = z.strictObject({
  ok: z.literal(true),
  turnId: z.string().min(1),
  kind: z.enum([
    "form_patch",
    "open_form_patch",
    "tool_result",
    "filter_suggestion",
    "clarification",
    "rejection",
  ]),
  summary: z.string(),
  routeSource: z.enum(["l1", "l2", "l3", "in_context"]),
  untrusted: z.boolean().default(false),
  proposal: formPatchProposalSchema.optional(),
  openForm: z
    .strictObject({
      section: z.literal("intake"),
      tool: supportedPatchToolSchema,
    })
    .optional(),
  tool: z.string().optional(),
  toolResult: z.unknown().optional(),
  filters: z.record(z.string(), z.string()).optional(),
});

export type CopilotTurnResponse = z.infer<typeof copilotTurnResponseSchema>;

/**
 * 事实性字段禁令（AGENTS.md 红线 3）：
 * 实际开始日期、完成时间、工时等事实字段严禁 AI 编造或填充。
 */
const forbiddenFactualFields = new Set<string>([
  "backfilled.actualStartedAt",
  "actualStartedAt",
  "finishedDate",
  "consumed",
  "realStarted",
  "left",
  "effortDate",
  "reviewResult",
  "actualHours",
]);

/** 按 (tool, role) 声明允许 AI 建议与出站感知的表单字段白名单。 */
const fbCreateStoryFields = new Set<string>([
  "product",
  "module",
  "intake.channel",
  "title",
  "spec.background",
  "spec.scope",
  "verify",
]);

const baseCreateStoryFields = new Set<string>([
  ...fbCreateStoryFields,
  "category",
  "plan",
  "version",
  "feedbackBy",
  "requirementId",
  "spec.notInScope",
  "spec.designRef.doc",
  "spec.designRef.section",
  "spec.designRef.version",
  "pri",
  "intake.rawText",
]);

const pairCreateStoryFields = new Set<string>([
  "pair.product",
  "pair.module",
  "pair.title",
  "pair.plan",
]);

const crossModuleCreateStoryFields = new Set<string>(["derivesFrom"]);

/** 维护人/指派对象属于设计侧原有主管权限，新职责不得由 AI 代填。 */
const assignmentCreateStoryFields = new Set<string>(["maintainer", "assignTo"]);

const designStages = ["design", "review", "handoff"];
function stageFields(stages: string[]): string[] {
  return stages.flatMap((stage) => [
    `assignees.${stage}`,
    `dates.${stage}.estStarted`,
    `dates.${stage}.deadline`,
    `estimates.${stage}`,
  ]);
}
const designDecomposeFields = new Set([
  "template",
  "execution",
  "notify",
  ...stageFields(designStages),
]);

export const storyChangeSpecFields = [
  "spec.background",
  "spec.scope",
  "spec.notInScope",
  "spec.designRef.doc",
  "spec.designRef.section",
  "spec.designRef.version",
] as const;

export const taskCreatePlanFields = [
  "name",
  "estStarted",
  "deadline",
  "estimate",
] as const;

export const isTaskPlanDateField = (field: string) =>
  field === "estStarted" || field === "deadline";

const toolFieldAllowlist: Readonly<
  Record<Exclude<SupportedPatchTool, "create_story">, ReadonlySet<string>>
> = {
  decompose_stories: new Set([
    ...designDecomposeFields,
    ...stageFields(["dev", "interface", "test", "acceptance", "delivery"]),
    "include.interface",
    "include.delivery",
  ]),
  close_stories: new Set(["mode", "storyIds", "closedReason", "comment"]),
  set_story_meta: new Set(["version", "comment", "waiver.reason"]),
  story_edit: new Set(["title", "pri", "module", "plan", "version"]),
  story_change: new Set([
    "title",
    ...storyChangeSpecFields,
    "verify",
    "comment",
  ]),
  story_comment: new Set(["comment"]),
  task_edit: new Set(["name", "estStarted", "deadline", "estimate", "pri"]),
  task_assign: new Set(["assignedTo", "comment"]),
  task_create: new Set(taskCreatePlanFields),
  assign_story: new Set(["storyIds", "to", "comment"]),
  reschedule_story: new Set(["storyIds", "toMonth", "reason", "moveTasks"]),
  handoff_story: new Set([
    "storyId",
    "mode",
    "receiver",
    "comment",
    "feature.product",
    "feature.module",
    "feature.title",
    "feature.scope",
  ]),
};

const categoryChoices = new Set(["", "design", "feature"]);
const channelChoices = new Set([
  "",
  "wecom",
  "meeting",
  "zentao",
  "verbal",
  "other",
]);
const priChoices = new Set(["", "1", "2", "3", "4"]);
const handoffModeChoices = new Set(["from_design", "activate"]);
const positiveIdPattern = /^[1-9]\d{0,9}$/u;
const storyIdListPattern = /^[1-9]\d{0,9}(?:\s*[,，\s]\s*[1-9]\d{0,9})*$/u;
const monthPattern = /^\d{4}-(?:0[1-9]|1[0-2])$/u;

export function allowedFieldsForForm(
  tool: SupportedPatchTool,
  role: PortalRole,
  intakeMode?: FormDraftSnapshot["intakeMode"],
  lifecycleFields?: ReadonlySet<string>,
): ReadonlySet<string> {
  const page = portalRolePage(role);
  // 内部 GUI 动作无需新增 MCP 工具。生命周期服务须以可信主体和对象回读提供字段授权。
  if (
    isLifecycleForm(tool) &&
    lifecycleFields?.size &&
    intakeMode === undefined
  ) {
    const fields = new Set(
      [...toolFieldAllowlist[tool]].filter((field) =>
        lifecycleFields.has(field),
      ),
    );
    if (fields.size) return fields;
  }
  if (isLifecycleForm(tool) || !page.actions.some((action) => action === tool))
    throw new BztError("PERMISSION_DENIED", "当前职责无权辅助编辑该业务表单。");
  if (tool !== "create_story") {
    if (intakeMode !== undefined)
      throw new BztError("INVALID_INPUT", "当前表单没有提需场景。");
    if (tool === "decompose_stories" && role !== "RM") {
      if (role !== "DM" && role !== "DS")
        throw new BztError("PERMISSION_DENIED", "当前职责无权使用该拆解表单。");
      return designDecomposeFields;
    }
    if (tool === "set_story_meta") {
      // 复用门户的纯参数授权，未开放的元信息分支在出站之前即被剔除。
      return new Set(
        [...toolFieldAllowlist[tool]].filter((field) => {
          if (field === "waiver.reason" && role !== "PM") return false;
          const input =
            field === "waiver.reason"
              ? { waiver: { rule: "R13", reason: "字段校验" } }
              : { [field]: "字段校验" };
          try {
            authorizePortalToolInput(page, tool, { storyId: 1, ...input }, "");
            return true;
          } catch (error) {
            if (error instanceof BztError) return false;
            throw error;
          }
        }),
      );
    }
    return toolFieldAllowlist[tool];
  }
  const policy = createStoryPolicy(role);
  const mode = intakeMode ?? (policy.minimalPath ? "minimal" : "standard");
  if (mode === "minimal" && policy.minimalPath) return fbCreateStoryFields;
  if (mode === "minimal" || !policy.modes.includes(mode))
    throw new BztError("PERMISSION_DENIED", "当前职责无权使用该提需场景。");
  const allowed = new Set(baseCreateStoryFields);
  if (mode === "pair")
    for (const field of pairCreateStoryFields) allowed.add(field);
  if (mode === "crossModule")
    for (const field of crossModuleCreateStoryFields) allowed.add(field);
  if (policy.canManageAssignment)
    for (const field of assignmentCreateStoryFields) allowed.add(field);
  return allowed;
}

/**
 * 出站模型前的最小上下文投影（CR-009 P1-5）：
 * 仅保留当前 (tool, role) 字段白名单内的字段，剥离任何额外或事实性字段；
 * 目标绑定型表单强制收窄 storyId / storyIds 至已核对的目标对象编号。
 */
export function projectOutboundFormFields(
  tool: SupportedPatchTool,
  role: PortalRole,
  fields: Readonly<Record<string, string | boolean>>,
  targetObjectId?: number,
  intakeMode?: FormDraftSnapshot["intakeMode"],
  lifecycleFields?: ReadonlySet<string>,
): Record<string, string | boolean> {
  const allowed = allowedFieldsForForm(tool, role, intakeMode, lifecycleFields);
  const projected: Record<string, string | boolean> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!allowed.has(key) || forbiddenFactualFields.has(key)) continue;
    if (
      tool === "decompose_stories" &&
      key === "template" &&
      role !== "RM" &&
      value !== "design"
    )
      continue;
    if (
      tool === "close_stories" &&
      ((key === "mode" && value !== "story") ||
        (key === "closedReason" && value === "done"))
    )
      continue;
    if (
      targetBoundPatchTools.has(tool) &&
      targetObjectId !== undefined &&
      (key === "storyId" || key === "storyIds")
    ) {
      projected[key] = String(targetObjectId);
      continue;
    }
    projected[key] =
      typeof value === "string" && value.length > 2000
        ? value.slice(0, 2000)
        : value;
  }
  return projected;
}

/** 校验 formId 与表单工具及完整目标对象集合的独立一致性（涵盖 storyId 与 storyIds）。 */
export function assertValidFormContext(
  form: FormDraftSnapshot,
  selectedObjectId?: number,
  role?: PortalRole,
): void {
  if (form.tool === "decompose_stories") {
    const template = form.fields.template;
    if (
      role !== undefined &&
      role !== "RM" &&
      template &&
      template !== "design"
    )
      throw new BztError(
        "PERMISSION_DENIED",
        "当前职责只能协作填写设计拆解模板。",
      );
    if (
      template === "subtasks" &&
      (!form.targetObjectId ||
        form.fields.taskId !== String(form.targetObjectId))
    )
      throw new BztError("PLAN_STALE", "子任务拆解必须绑定当前父任务。", {
        conflict: true,
      });
  }
  if (
    form.tool === "set_story_meta" &&
    form.fields["waiver.rule"] !== undefined &&
    form.fields["waiver.rule"] !== "R13"
  )
    throw new BztError(
      "PERMISSION_DENIED",
      "该表单仅允许协作填写 R13 豁免原因。",
    );
  if (form.tool === "close_stories" && form.fields.mode === "cleanup")
    throw new BztError("PERMISSION_DENIED", "历史任务清理请在人工表单中处理。");
  if (form.formId !== form.tool && !form.formId.startsWith(`${form.tool}:`)) {
    throw new BztError(
      "INVALID_INPUT",
      "表单标识与表单工具不匹配，已拒绝本次原位建议。",
    );
  }
  if (targetBoundPatchTools.has(form.tool)) {
    if (form.targetObjectId === undefined) {
      throw new BztError(
        "INVALID_INPUT",
        "针对既有对象的表单必须绑定明确的目标编号。",
      );
    }
    if (
      selectedObjectId !== undefined &&
      form.targetObjectId !== selectedObjectId
    ) {
      throw new BztError(
        "PLAN_STALE",
        "表单目标与当前选中对象不一致，已拦截跨对象建议。",
        { conflict: true },
      );
    }
    const task =
      form.tool === "task_edit" ||
      form.tool === "task_assign" ||
      (form.tool === "decompose_stories" &&
        form.fields.template === "subtasks");
    for (const key of [task ? "taskId" : "storyId", "id", "targetObjectId"]) {
      const id = form.fields[key];
      if (
        id === undefined ||
        (typeof id === "string" &&
          (!id.trim() || id.trim() === String(form.targetObjectId)))
      )
        continue;
      throw new BztError(
        "PLAN_STALE",
        "表单内目标编号与上下文绑定不一致，已拦截。",
        { conflict: true },
      );
    }
    const rawStoryIds = form.fields.storyIds;
    if (!task && rawStoryIds !== undefined && rawStoryIds !== "") {
      if (typeof rawStoryIds !== "string")
        throw new BztError("PLAN_STALE", "表单目标需求列表已变更。");
      const parsedIds = rawStoryIds
        .split(/[\s,，、;；]+/u)
        .map((part) => part.trim())
        .filter(Boolean);
      if (
        parsedIds.length !== 1 ||
        parsedIds[0] !== String(form.targetObjectId)
      ) {
        throw new BztError(
          "PLAN_STALE",
          "表单内目标需求列表与绑定目标对象不一致，已拦截。",
          { conflict: true },
        );
      }
    }
  }
}

export interface RawFieldPatchCandidate {
  readonly field: string;
  readonly value: string | boolean;
  readonly rationale?: string | undefined;
}

/**
 * 校验并规范化 AI 生成的表单字段变更提议：
 * 1. 服务端校验 readOnly 与当前角色对该表单工具的授权；
 * 2. 强制核对 formId / targetObjectId / baseRevision（防跨对象与迟到覆盖）；
 * 3. 按 (tool, role) 白名单及字段类型/枚举契约过滤字段并拦截任何事实性字段；
 * 4. 对已有手工内容或非空字段强制设为 `propose_replace`（绝不静默覆盖）。
 */
export function validateFormPatchProposal(options: {
  readonly proposalId: string;
  readonly role: PortalRole;
  readonly readOnly: boolean;
  readonly currentForm: FormDraftSnapshot;
  readonly targetFormId: string;
  readonly targetTool: SupportedPatchTool;
  readonly baseRevision: number;
  readonly targetObjectId?: number | undefined;
  readonly contextBinding?: string | undefined;
  readonly instruction?: string | undefined;
  readonly lifecycleFields?: ReadonlySet<string>;
  readonly candidates: readonly RawFieldPatchCandidate[];
  readonly missingFields?: readonly string[] | undefined;
}): FormPatchProposal {
  const {
    proposalId,
    role,
    readOnly,
    currentForm,
    targetFormId,
    targetTool,
    baseRevision,
    targetObjectId,
    contextBinding,
    candidates,
  } = options;

  if (readOnly)
    throw new BztError(
      "PERMISSION_DENIED",
      "当前服务处于只读模式，不可修改写入表单。",
    );

  if (
    currentForm.formId !== targetFormId ||
    currentForm.tool !== targetTool ||
    currentForm.revision !== baseRevision ||
    currentForm.targetObjectId !== targetObjectId
  ) {
    throw new BztError(
      "PLAN_STALE",
      "表单上下文已变化或草稿已被更新，已拦截迟到的 AI 建议。",
      { conflict: true },
    );
  }
  assertValidFormContext(currentForm, undefined, role);

  const allowed = allowedFieldsForForm(
    targetTool,
    role,
    currentForm.intakeMode,
    options.lifecycleFields,
  );
  const edited = new Set(currentForm.userEditedFields);
  const patches: FormFieldPatch[] = [];
  const warnings = Object.keys(currentForm.fields)
    .filter((field) => forbiddenFactualFields.has(field))
    .map((field) => `已从模型上下文排除事实性字段 ${field}。`);
  const seen = new Set<string>();

  for (const candidate of candidates) {
    if (seen.has(candidate.field)) continue;
    if (forbiddenFactualFields.has(candidate.field)) {
      warnings.push(
        `已拦截事实性字段 ${candidate.field}（需由人工如实填写）。`,
      );
      continue;
    }
    if (!allowed.has(candidate.field)) {
      warnings.push(`已忽略当前角色未授权字段 ${candidate.field}。`);
      continue;
    }
    if (
      targetTool === "decompose_stories" &&
      candidate.field === "template" &&
      (candidate.value === "subtasks") !==
        (currentForm.fields.template === "subtasks")
    ) {
      warnings.push(
        "子任务模板必须由用户先绑定父任务，不能将需求目标改作任务目标。",
      );
      continue;
    }
    // 目标绑定型表单绝不允许 AI 篡改目标对象 ID。
    if (
      targetBoundPatchTools.has(targetTool) &&
      (candidate.field === "storyId" || candidate.field === "storyIds")
    ) {
      warnings.push(`已拦截对目标对象字段 ${candidate.field} 的修改。`);
      continue;
    }
    const normalized = normalizeFieldValue(
      targetTool,
      candidate.field,
      candidate.value,
      role,
      options.instruction,
    );
    if (normalized === undefined) {
      warnings.push(
        `字段 ${candidate.field} 的建议值不符合枚举或格式规范，已忽略。`,
      );
      continue;
    }
    const existing = currentForm.fields[candidate.field];
    const existingValue =
      typeof existing === "string" ? existing.trim() : existing;
    if (existingValue === normalized) continue;

    // 关键非破坏性规则：用户已编辑（含主动清空）或已有非空内容的字段绝不自动静默覆盖。
    const mode: FormFieldPatch["mode"] =
      edited.has(candidate.field) ||
      (existingValue !== undefined && existingValue !== "")
        ? "propose_replace"
        : "fill_empty";

    patches.push({
      field: candidate.field,
      value: normalized,
      rationale:
        candidate.rationale?.trim().slice(0, 240) || "基于当前业务语境生成建议",
      mode,
    });
    seen.add(candidate.field);
  }

  const missing = [...(options.missingFields ?? [])].filter((f) =>
    allowed.has(f),
  );
  if (targetTool === "create_story") {
    const projected = (name: string) => {
      const fromPatch = patches.find((p) => p.field === name)?.value;
      if (typeof fromPatch === "string" && fromPatch.trim()) return true;
      const cur = currentForm.fields[name];
      return typeof cur === "string" && cur.trim().length > 0;
    };
    for (const req of ["product", "module", "title", "spec.scope", "verify"]) {
      if (allowed.has(req) && !projected(req) && !missing.includes(req)) {
        missing.push(req);
      }
    }
  }

  return formPatchProposalSchema.parse({
    proposalId,
    formId: currentForm.formId,
    tool: currentForm.tool,
    baseRevision: currentForm.revision,
    ...(currentForm.targetObjectId === undefined
      ? {}
      : { targetObjectId: currentForm.targetObjectId }),
    ...(contextBinding === undefined ? {} : { contextBinding }),
    patches,
    warnings: warnings.slice(0, 16),
    missingFields: missing.slice(0, 16),
  });
}

/** 只接受用户明确给出的单一原因，不能用模型解释或草稿正文作为证据。 */
export function explicitCloseReason(instruction: string): string | undefined {
  const reasons: Readonly<Record<string, string>> = {
    取消: "cancel",
    已取消: "cancel",
    cancel: "cancel",
    重复: "duplicate",
    duplicate: "duplicate",
    延期: "postponed",
    postponed: "postponed",
    不做: "willnotdo",
    willnotdo: "willnotdo",
  };
  const found = new Set<string>();
  for (const clause of instruction.trim().split(/[，,。；;\n]/u)) {
    const text = clause.trim();
    if (
      !text ||
      /^(?:请|请帮我)?关闭(?:这条|该)?(?:需求)?(?:\s*#?\d+)?$/u.test(text)
    )
      continue;
    const value =
      /^(?:(?:关闭原因|原因|closedReason)\s*(?:为|是|[=:：])\s*|因(?:为)?\s*)?(?:(?:这条|该)?需求)?([\p{L}]+?)(?:而?关闭(?:该需求|需求)?)?$/u.exec(
        text,
      )?.[1];
    if (!value || !Object.hasOwn(reasons, value)) return undefined;
    found.add(reasons[value]!);
  }
  return found.size === 1 ? [...found][0] : undefined;
}

function normalizeFieldValue(
  tool: SupportedPatchTool,
  field: string,
  value: string | boolean,
  role: PortalRole,
  instruction?: string,
): string | boolean | undefined {
  if (field === "moveTasks" || field === "notify") {
    return typeof value === "boolean" ? value : undefined;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (
    (tool === "task_create" && field === "name" && !trimmed) ||
    trimmed.length > 4000 ||
    /(?:\[|&#(?:0*91|x0*5b);|&lbrack;)bzt:/iu.test(trimmed.normalize("NFKC"))
  )
    return undefined;
  if (tool === "close_stories") {
    if (field === "mode") return trimmed === "story" ? trimmed : undefined;
    if (field === "closedReason")
      return explicitCloseReason(instruction ?? "") === trimmed
        ? trimmed
        : undefined;
  }
  if (field === "template")
    return (role === "RM"
      ? ["design", "feature", "next_stage", "subtasks"]
      : ["design"]
    ).includes(trimmed)
      ? trimmed
      : undefined;
  if (field === "assignedTo" || field.startsWith("assignees."))
    return /^[\p{L}\p{N}._@-]{1,64}$/u.test(trimmed) ? trimmed : undefined;
  if (field.startsWith("include."))
    return ["yes", "no"].includes(trimmed) ? trimmed : undefined;
  if (field === "estimate" || field.startsWith("estimates."))
    return /^\d+(?:\.\d+)?$/u.test(trimmed) && Number.isFinite(Number(trimmed))
      ? trimmed
      : undefined;
  if (isTaskPlanDateField(field) || field.startsWith("dates."))
    return civilDate.safeParse(trimmed).success ? trimmed : undefined;
  if (field === "category")
    return categoryChoices.has(trimmed) ? trimmed : undefined;
  if (field === "intake.channel")
    return channelChoices.has(trimmed) ? trimmed : undefined;
  if (field === "pri") return priChoices.has(trimmed) ? trimmed : undefined;
  if (field === "toMonth")
    return monthPattern.test(trimmed) ? trimmed : undefined;
  if (
    field === "storyId" ||
    field === "derivesFrom" ||
    field === "requirementId"
  )
    return trimmed === "" || positiveIdPattern.test(trimmed)
      ? trimmed
      : undefined;
  if (field === "storyIds")
    return storyIdListPattern.test(trimmed) ? trimmed : undefined;
  if (tool === "handoff_story" && field === "mode")
    return handoffModeChoices.has(trimmed) ? trimmed : undefined;
  if (
    (field === "product" ||
      field === "module" ||
      field === "pair.product" ||
      field === "pair.module" ||
      field === "pair.plan" ||
      field === "plan" ||
      field === "feature.product" ||
      field === "feature.module") &&
    trimmed.length > 120
  ) {
    return undefined;
  }
  return trimmed;
}

const modelPatchEnvelopeSchema = z.object({
  formId: z.string().optional(),
  tool: z.string().optional(),
  targetObjectId: z.int().positive().optional(),
  baseRevision: z.int().nonnegative().optional(),
  summary: z.string().trim().min(1).max(400).optional(),
  patches: z
    .array(
      z.object({
        field: z.string().min(1).max(64),
        value: z.union([z.string(), z.boolean()]),
        rationale: z.string().optional(),
      }),
    )
    .max(24),
  missingFields: z.array(z.string().max(64)).max(16).optional(),
});

/** 从模型返回文本中安全解析受控 JSON 补丁（容忍 ```json 代码块，拒绝非对象或非法格式）。 */
export function parseModelPatchOutput(
  text: string,
  form?: FormDraftSnapshot,
): {
  readonly ok: boolean;
  readonly summary?: string;
  readonly patches: readonly RawFieldPatchCandidate[];
  readonly missingFields: readonly string[];
} {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(text);
  const candidate = (fenced?.[1] ?? text).trim();
  const startIdx = candidate.indexOf("{");
  const endIdx = candidate.lastIndexOf("}");
  if (startIdx === -1 || endIdx <= startIdx) {
    return { ok: false, patches: [], missingFields: [] };
  }
  try {
    const raw: unknown = JSON.parse(candidate.slice(startIdx, endIdx + 1));
    const parsed = modelPatchEnvelopeSchema.safeParse(raw);
    if (!parsed.success) return { ok: false, patches: [], missingFields: [] };
    const envelope = parsed.data;
    if (
      form &&
      ((envelope.formId !== undefined && envelope.formId !== form.formId) ||
        (envelope.tool !== undefined && envelope.tool !== form.tool) ||
        (envelope.targetObjectId !== undefined &&
          envelope.targetObjectId !== form.targetObjectId) ||
        (envelope.baseRevision !== undefined &&
          envelope.baseRevision !== form.revision))
    ) {
      throw new BztError(
        "PLAN_STALE",
        "模型响应指向其他表单、对象或草稿版本。",
        { conflict: true },
      );
    }
    return {
      ok: true,
      ...(parsed.data.summary === undefined
        ? {}
        : { summary: parsed.data.summary }),
      patches: parsed.data.patches,
      missingFields: parsed.data.missingFields ?? [],
    };
  } catch (error) {
    if (error instanceof BztError) throw error;
    return { ok: false, patches: [], missingFields: [] };
  }
}
