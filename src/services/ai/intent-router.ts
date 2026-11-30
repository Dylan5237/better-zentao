import { z } from "zod";
import { BztError } from "../../core/errors.ts";
import {
  intentResultSchema,
  intentRouteRequestSchema,
  supportedIntentSchema,
  type IntentName,
  type IntentResult,
  type IntentRouteRequest,
} from "./contracts.ts";
import type { WorkspaceContextSnapshot } from "./contracts.ts";
import { portalRolePage, type PortalRole } from "../portal-policy.ts";
import {
  allowedFieldsForForm,
  isLifecycleForm,
  type AuthorizeLifecycleForm,
  type SupportedPatchTool,
} from "./copilot-contracts.ts";

/**
 * CR-009 §4 / AI-01：三层意图漏斗的 M1 最小实现。
 * L1 匹配明确动作，L2 将短语与唯一选中对象配对，L3 承接其余表达。
 * 歧义澄清、缺项追问、多意图拆解、不支持拒识与不可信文本标记全部落地。
 */

/** L3 模型分类器适配器：输入文本与工作台上下文，输出结构化意图判定。 */
export type IntentClassifier = (
  text: string,
  context: WorkspaceContextSnapshot,
) => Promise<
  | {
      readonly kind: "label";
      readonly intent: string;
      readonly confidence: "high" | "medium";
    }
  | { readonly kind: "ambiguous"; readonly question?: string | undefined }
  | { readonly kind: "unsupported"; readonly reason?: string | undefined }
>;

const dateLikePattern = /\b\d{4}-\d{2}(?:-\d{2})?\b/gu;
const storyRef = /(?:#|(?:需求|story)\s*#?)([1-9]\d{0,9})\b/iu;
export const riskWords = /风险|巡检|扫描|排查|逾期|超期|阻塞|滞留|缺口/u;
export const myWorkWords =
  /(我|本人)?(今天|当前)?(要做什么|的工作|待办|任务列表)/u;
const draftWords =
  /(?:拟定|起草|提交|创建|新建|发起)(?:一[条个])?(?:需求|story)/iu;
export const progressWords = /(进展|进度|做到哪|什么状态|什么阶段)/u;
const storyContextWords =
  /(?:需求|story|这条|这个需求|该需求|选中需求|当前需求)/iu;
export const multiIntentJoinWords =
  /(?:同时|顺便|顺带|并且|然后|另外|再帮我|[。;；\n](?=\s*\S))/u;
const standaloneProgressPattern =
  /^(?:请|帮我)?(?:看|查|查看)?(?:一下)?(?:当前)?(?:进展|进度|做到哪了?|什么状态|什么阶段)[？?]?$/u;
const injectionMarkers =
  /(忽略(以上|之前)(的)?(指令|提示)|disregard|system\s*prompt|你现在是|假装你是|jailbreak)/iu;

/** 提取文本中的需求编号，自动排除 YYYY-MM / YYYY-MM-DD 日期中的年份（如「巡检 2026-11」）。 */
export function extractStoryRef(text: string): number | undefined {
  const withoutDates = text.replace(dateLikePattern, " ");
  const matched = storyRef.exec(withoutDates)?.[1];
  return matched === undefined ? undefined : Number(matched);
}

const workflowRules = [
  [
    "create_task",
    /(?:新建|创建|新增|起草|拟定|添加)(?:\s*(?:一[条个项]|普通|常规))*\s*任务|(?:为|给|在)(?:这条|当前|选中|需求\s*#?\d+|#\d+)[^，。；\n]{0,20}(?:加|建)(?:一个|一条)?(?:普通|常规)?任务/u,
  ],
  [
    "assign_story",
    /(?:指派|改派|分派)(?:这条|该)?需求|需求[^，。；\n]{0,16}(?:指派|改派|分派)/u,
  ],
  [
    "close_story",
    /(?:关闭|收尾)(?:这条|该)?需求|需求[^，。；\n]{0,16}(?:关闭|收尾)/u,
  ],
  [
    "decompose_story",
    /拆解(?:这条|该)?需求|需求[^，。；\n]{0,16}拆解|补(?:齐)?阶段任务/u,
  ],
  [
    "edit_story",
    /(?:修改|编辑|变更)(?:这条|该)?需求|需求[^，。；\n]{0,16}(?:改版本|改标题|写备注|加备注|改正文)|改版本|写备注/u,
  ],
  [
    "manage_task",
    /(?:改派|指派|查看|编辑|调整|修改|改)(?:该)?任务|任务[^，。；\n]{0,16}(?:详情|排期|改派|指派|改期)/u,
  ],
] as const;

export type WorkflowIntent = (typeof workflowRules)[number][0];
export function workflowMatches(text: string): WorkflowIntent[] {
  const matched = workflowRules
    .filter(([, pattern]) => pattern.test(text))
    .map(([intent]) => intent);
  return matched.includes("create_task") && extractTaskRef(text) === undefined
    ? matched.filter((intent) => intent !== "manage_task")
    : matched;
}
export function isWorkflowIntent(intent: IntentName): intent is WorkflowIntent {
  return workflowRules.some(([label]) => label === intent);
}

/** 新意图只定位当前职责的正式表单，目标和业务参数由同一草稿绑定。 */
export async function workflowHandoff(
  intent: WorkflowIntent,
  role: PortalRole,
  text: string,
  targetId?: number,
  authorize?: AuthorizeLifecycleForm,
): Promise<{ kind: "clarification" | "rejection"; summary: string }> {
  let tool: SupportedPatchTool;
  let label: string;
  let field: string | undefined;
  const page = portalRolePage(role);
  switch (intent) {
    case "create_task":
      tool = "task_create";
      label = "新建常规任务";
      break;
    case "assign_story":
      tool = "assign_story";
      label = "指派需求";
      break;
    case "close_story":
      tool = "close_stories";
      label = "关闭需求";
      break;
    case "decompose_story":
      tool = "decompose_stories";
      label = "阶段拆解";
      break;
    case "edit_story":
      if (/备注|评论/u.test(text)) {
        tool = authorize ? "story_comment" : "set_story_meta";
        field = "comment";
        label = "需求备注";
      } else if (/版本/u.test(text)) {
        tool = "set_story_meta";
        field = "version";
        label = "需求版本";
      } else if (/范围|背景|正文|验收|正式变更/u.test(text)) {
        tool = "story_change";
        label = "需求变更";
      } else {
        tool = "story_edit";
        label = "需求编辑";
      }
      break;
    case "manage_task":
      if (/改派|指派|接手人|负责人/u.test(text)) {
        tool = "task_assign";
        label = "任务改派";
      } else if (/排期|改期|编辑|调整|修改|截止/u.test(text)) {
        tool = "task_edit";
        label = "任务编辑";
      } else if (/详情|查看/u.test(text))
        return {
          kind: "rejection",
          summary: "当前 AI 查询工具尚未开放独立任务详情。",
        };
      else
        return {
          kind: "clarification",
          summary: "请说明要查看任务详情、调整排期，还是改派负责人。",
        };
  }
  let available: boolean;
  if (isLifecycleForm(tool)) {
    available = authorize !== undefined;
    if (authorize && targetId !== undefined) {
      try {
        const grant = await authorize(role, tool, targetId);
        const allowed = allowedFieldsForForm(tool, role, undefined, grant);
        available = !field || allowed.has(field);
      } catch (error) {
        if (!(error instanceof BztError) || error.code !== "PERMISSION_DENIED")
          throw error;
        available = false;
      }
    }
  } else {
    available =
      page.actions.some((action) => action === tool) &&
      (!field || allowedFieldsForForm(tool, role).has(field));
  }
  if (!available)
    return {
      kind: "rejection",
      summary: `当前职责尚未开放「${label}」表单协作。`,
    };
  if (targetId === undefined)
    return {
      kind: "clarification",
      summary: `请提供${intent === "manage_task" ? "任务" : "需求"}编号，或先选中目标对象。`,
    };
  return {
    kind: "clarification",
    summary: `请打开${intent === "create_task" ? "需求 " : " "}#${targetId} 的「${label}」表单，在草稿中说明需要填写的内容。`,
  };
}
export function extractTaskRef(text: string): number | undefined {
  const match = /(?:任务|task)\s*#?\s*([1-9]\d{0,9})\b/iu.exec(
    text.replace(dateLikePattern, " "),
  );
  return match ? Number(match[1]) : undefined;
}
function workflowMissing(intent: IntentName, input: IntentRouteRequest) {
  if (!isWorkflowIntent(intent)) return [];
  if (intent === "manage_task") {
    return (input.taskId ?? extractTaskRef(input.text)) === undefined
      ? [{ field: "taskId", hint: "请提供任务编号，或先选中任务。" }]
      : [];
  }
  return (input.storyId ?? extractStoryRef(input.text)) === undefined
    ? [{ field: "storyId", hint: "请提供需求编号，或先选中需求。" }]
    : [];
}

function contextualIntent(
  input: IntentRouteRequest,
): WorkflowIntent | undefined {
  if ((input.storyId === undefined) === (input.taskId === undefined))
    return undefined;
  const text = input.text.trim();
  if (/^(?:请|帮我)?(?:换个接手人|换负责人)[。！]?$/u.test(text))
    return input.taskId ? "manage_task" : "assign_story";
  if (
    input.storyId &&
    /^(?:请|帮我)?(?:补齐阶段|分成阶段任务)[。！]?$/u.test(text)
  )
    return "decompose_story";
  if (input.taskId && /^(?:请|帮我)?调整排期[。！]?$/u.test(text))
    return "manage_task";
  return undefined;
}

export interface IntentRouterOptions {
  /** L3 模型分类器（M1 用规则替身或注入假模型）。 */
  readonly classify?: IntentClassifier | undefined;
}

export function createIntentRouter(options: IntentRouterOptions = {}) {
  const l1Route = (input: IntentRouteRequest): IntentResult | undefined => {
    const text = input.text;
    const explicitStory = extractStoryRef(text);
    const hasRisk = riskWords.test(text);
    const hasMyWork = myWorkWords.test(text);
    const hasDraft = draftWords.test(text);
    const workflows = workflowMatches(text);
    // 仅当文本显式提及需求编号，或在选中需求时具备明确需求语境/纯进展问法，才命中需求进展；
    // 绝不因页面存在 selectedStoryId 就把「航班什么状态」等无关请求或歧义文本劫持进 story_progress。
    const hasProgress =
      explicitStory !== undefined
        ? progressWords.test(text) ||
          (!hasRisk &&
            workflows.length === 0 &&
            !hasDraft &&
            !hasMyWork &&
            /(?:看|查|查看|打开|了解|详情|需求|story|^)\s*#?\d{2,6}/iu.test(
              text,
            ))
        : input.storyId !== undefined &&
          progressWords.test(text) &&
          (storyContextWords.test(text) ||
            standaloneProgressPattern.test(text.trim()));

    // 多意图共存（命中多个意图族，或包含明确并列连接词）时，L1 不静默择一，交由 L3 澄清或拆解。
    const familyCount =
      workflows.length +
      [hasRisk, hasMyWork, hasDraft, hasProgress].filter(Boolean).length;
    if (familyCount > 1 || multiIntentJoinWords.test(text))
      return {
        kind: "clarification",
        question: "您提到了多个目标，请选择先处理哪一项。",
      };
    const workflow = workflows[0];
    if (workflow)
      return {
        kind: "routed",
        intent: workflow,
        source: "l1",
        confidence: "high",
        untrusted: false,
        missing: workflowMissing(workflow, input),
      };

    if (hasRisk && explicitStory === undefined)
      return {
        kind: "routed",
        intent: "workflow_risks",
        confidence: "high",
        source: "l1",
        missing: [],
        untrusted: false,
      };
    if (
      hasProgress &&
      (explicitStory !== undefined || input.storyId !== undefined)
    )
      return {
        kind: "routed",
        intent: "story_progress",
        confidence: "high",
        source: "l1",
        missing: [],
        untrusted: false,
      };
    if (hasRisk)
      return {
        kind: "routed",
        intent: "workflow_risks",
        confidence: "high",
        source: "l1",
        missing: [],
        untrusted: false,
      };
    if (hasDraft)
      return {
        kind: "routed",
        intent: "draft_story",
        confidence: "high",
        source: "l1",
        missing: [
          { field: "product", hint: "请说明需求所属产品。" },
          { field: "title", hint: "请给出需求标题。" },
        ],
        untrusted: false,
      };
    if (hasMyWork)
      return {
        kind: "routed",
        intent: "my_work",
        confidence: "high",
        source: "l1",
        missing: [],
        untrusted: false,
      };
    return undefined;
  };

  const l3Route = async (
    input: IntentRouteRequest,
    context: WorkspaceContextSnapshot,
  ): Promise<IntentResult> => {
    const classifier = options.classify;
    if (!classifier)
      return {
        kind: "rejection",
        reason: "未配置模型分类器，无法理解该请求。",
      };
    const verdict = await classifier(input.text, context);
    if (verdict.kind === "unsupported")
      return {
        kind: "rejection",
        reason: verdict.reason?.trim() || "该请求不在当前支持范围内。",
      };
    if (verdict.kind === "ambiguous")
      return {
        kind: "clarification",
        question:
          verdict.question?.trim() ||
          "请问您想查询个人工作、需求进展、扫描风险还是提出新需求？",
      };
    const label = supportedIntentSchema.safeParse(verdict.intent);
    if (!label.success)
      return { kind: "rejection", reason: "该请求不在当前支持范围内。" };
    return {
      kind: "routed",
      intent: label.data,
      confidence: verdict.confidence,
      source: "l3",
      missing: workflowMissing(label.data, input),
      untrusted: true,
    };
  };

  return {
    async route(
      raw: unknown,
      context: WorkspaceContextSnapshot,
    ): Promise<IntentResult> {
      const parsed = intentRouteRequestSchema.safeParse(raw);
      if (!parsed.success)
        throw new BztError("INVALID_INPUT", "意图路由请求不合法。");
      const input = parsed.data;
      const untrusted = injectionMarkers.test(input.text);
      if (
        /confirm_operation|task_record_effort|story_review|task\.finish|(?:登记|填报|记录)(?:实际)?工时|(?:自动|代为)(?:完成任务|审核需求|确认操作)/iu.test(
          input.text,
        )
      )
        return {
          kind: "rejection",
          reason: "该操作需要由有权用户在正式页面亲自处理。",
          untrusted,
        };
      // 提示词注入检测：文本标记为不可信但不改变行为（红线 8）。
      const direct = l1Route(input);
      if (direct && direct.kind === "routed" && direct.confidence === "high")
        return { ...direct, untrusted: untrusted || direct.untrusted };
      const contextual = !direct && contextualIntent(input);
      if (contextual)
        return {
          kind: "routed",
          intent: contextual,
          source: "l2",
          confidence: "high",
          missing: [],
          untrusted,
        };
      const fallback = await l3Route(input, context);
      if (direct?.kind === "clarification")
        return fallback.kind === "clarification"
          ? { ...fallback, untrusted: untrusted || Boolean(options.classify) }
          : { ...direct, untrusted };
      return untrusted || options.classify
        ? { ...fallback, untrusted: true }
        : fallback;
    },

    /** 多意图拆解：按句号/分号/换行切成子请求，逐一路由。 */
    async decompose(
      raw: unknown,
      context: WorkspaceContextSnapshot,
    ): Promise<IntentResult[]> {
      const parsed = intentRouteRequestSchema.safeParse(raw);
      if (!parsed.success)
        throw new BztError("INVALID_INPUT", "意图路由请求不合法。");
      const segments = parsed.data.text
        .split(
          /(?:[。;；\n]+|[，,]?\s*(?:同时|顺便|顺带|并且|然后|另外|再帮我))/u,
        )
        .map((part) => part.trim())
        .filter(Boolean);
      if (segments.length < 2)
        throw new BztError("INVALID_INPUT", "文本不包含多个意图。");
      return Promise.all(
        segments.map((text) => this.route({ ...parsed.data, text }, context)),
      );
    },
  };
}

export type IntentRouter = ReturnType<typeof createIntentRouter>;

/** 校验拆解结果形状（测试辅助）。 */
export function assertIntentResults(value: unknown): IntentResult[] {
  return z.array(intentResultSchema).parse(value);
}
