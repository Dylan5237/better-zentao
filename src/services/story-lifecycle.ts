import { storyLifecycleContracts as contract } from "../contracts/lifecycle/story-lifecycle.ts";
import type { OperationPlan, OperationStep } from "../contracts/operation.ts";
import { walkProductPlans } from "../core/dto/plan.ts";
import type { RequirementDetail, StoryDetailV2 } from "../core/dto/story.ts";
import { BztError } from "../core/errors.ts";
import type { Task } from "../core/dto/task.ts";
import { DirectoryService } from "./directory.ts";
import { summarizeStages } from "../domain/stage.ts";
import { designProgress, featureProgress } from "../domain/progress.ts";
import { resolveStoryRoles } from "../domain/roles.ts";
import {
  updateStoryHtmlSpec,
  requireStoryScope,
} from "../domain/story-html-spec.ts";
import {
  assertStoryAccess,
  assertStoryEditable,
  storyLifecycleState,
  storyReviewStatus,
  storyTransition,
  updateStoryVersion,
  type StoryLifecycleAction,
} from "../domain/story-lifecycle.ts";
import {
  latestId,
  lifecycleHistory,
  storyRevision,
} from "./lifecycle-evidence.ts";
import {
  LifecycleSession,
  lifecycleField,
  lifecycleFields,
  parseLifecycle,
  plainLifecycleText,
  type LifecycleOptions,
} from "./lifecycle-session.ts";

type Story = StoryDetailV2["story"] | RequirementDetail["story"];

export class StoryLifecycleService extends LifecycleSession {
  constructor(options: LifecycleOptions) {
    super(options, "story");
  }

  private async story(id: number) {
    const detail = await this.provider.getStoryDetailV2(id);
    if (detail.story.id !== id || detail.story.deleted)
      throw new BztError("NOT_FOUND", "未找到该研发需求。");
    return detail;
  }

  private lead(story: Story, module = story.module) {
    return (
      this.config.modules[`${story.product}:${module}`]?.designLead ??
      this.config.moduleDefaults[story.product]?.designLead
    );
  }

  private async access(
    story: Story,
    action: StoryLifecycleAction,
    module = story.module,
  ) {
    const lead = this.lead(story, module);
    const feedback =
      this.options.role === "FB" && story.openedBy !== this.account;
    const directory = feedback ? await this.provider.listUsers() : undefined;
    let stored;
    try {
      stored = this.options.store.storyRoles.get(story.id);
    } catch (error) {
      if (!(error instanceof BztError) || error.code !== "NOT_FOUND")
        throw error;
    }
    const roles = resolveStoryRoles({
      story,
      ...(stored === undefined ? {} : { stored }),
      module: {
        maintainer: lead,
        devLead:
          this.config.modules[`${story.product}:${story.module}`]?.devLead ??
          this.config.moduleDefaults[story.product]?.devLead,
      },
      ...(directory?.truncated === false ? { directory: directory.items } : {}),
    });
    assertStoryAccess(this.options.role, action, {
      account: this.account,
      designLead: lead,
      maintainer: roles.maintainer,
      proposer: roles.proposer,
      feedback: roles.feedback.matches.some(
        (match) => "account" in match && match.account === this.account,
      ),
      productAllowed: this.productAllowed(story.product),
    });
    return roles;
  }

  private plan(
    kind: string,
    summary: string,
    story: Story,
    steps: OperationStep[],
    peers: NonNullable<OperationPlan["lifecycleTargets"]> = [],
    affects: string[] = [],
  ): OperationPlan {
    return this.protectedPlan({ kind, summary, steps, affects }, [
      {
        id: story.id,
        type: "story",
        product: story.product,
        revision: storyRevision(story),
      },
      ...peers,
    ]);
  }

  private step(
    story: Story,
    action: string,
    fields: OperationStep["fields"],
  ): OperationStep {
    return {
      action,
      type: "story",
      id: story.id,
      product: story.product,
      fields,
      cacheKeys: [`story:${story.id}`, `stories:${story.product}`],
    };
  }

  private async validateModule(story: Story, module: number) {
    if (
      !(await this.provider.listProductModules(story.product)).some(
        ({ id }) => id === module,
      )
    )
      throw new BztError("NOT_FOUND", "目标模块不属于该产品。");
    if (this.options.role === "DM") await this.access(story, "edit", module);
    if (this.options.role === "DS" && module !== story.module)
      throw new BztError("PERMISSION_DENIED", "状态维护人不可跨模块调整归属。");
  }

  private async validatePlan(
    story: Story,
    plan: number,
    module = story.module,
  ) {
    const modules = await this.provider.listProductModules(story.product);
    const path = modules.find(({ id }) => id === module)?.name;
    const list = await this.provider.listProductPlans(story.product);
    const selected = [...walkProductPlans(list.items)].find(
      (row) => row.id === plan,
    );
    if (!path || !selected?.begin || !selected.end || list.truncated)
      throw new BztError("NOT_FOUND", "未确认需求模块下有效的 L3 计划。");
    const directory = new DirectoryService({
      provider: this.provider,
      config: this.config,
      clock: this.options.clock,
    });
    const allowed = await directory.catalogPlans(
      story.product,
      path,
      selected.begin.slice(0, 7),
    );
    if (allowed.truncated || !allowed.items.some(({ id }) => id === plan))
      throw new BztError("NOT_FOUND", "未确认需求模块下有效的 L3 计划。");
  }

  async edit(raw: unknown) {
    const { storyId, plan, version, ...regular } = parseLifecycle(
      contract.story_edit,
      raw,
    );
    const fields = lifecycleFields(regular);
    const changesRegular = Object.keys(fields).length > 0;
    const executor = await this.forWrite(
      ...(changesRegular ? ["story.edit.fields"] : []),
      ...(plan !== undefined || version !== undefined ? ["story.edit"] : []),
    );
    const { story } = await this.story(storyId);
    await this.access(story, changesRegular ? "edit" : "planning");
    assertStoryEditable(story.status);
    if (regular.module !== undefined)
      await this.validateModule(story, regular.module);
    if (plan !== undefined)
      await this.validatePlan(story, plan, regular.module ?? story.module);
    if (
      version !== undefined &&
      (/[,，、;；\s]/u.test(version) ||
        !new RegExp(this.config.versionTag.pattern, "iu").test(version))
    )
      throw new BztError("INVALID_INPUT", "版本标签不符合团队规范。");
    const planningFields = lifecycleFields({ plan });
    if (version !== undefined)
      planningFields.keywords = lifecycleField(
        updateStoryVersion(
          story.keywords ?? null,
          this.config.versionTag.keywordPrefix,
          version,
        ),
        "derived",
      );
    const steps = [];
    if (changesRegular)
      steps.push(this.step(story, "story.edit.fields", fields));
    if (Object.keys(planningFields).length)
      steps.push(this.step(story, "story.edit", planningFields));
    return executor.prepare(
      this.plan("story_edit", "编辑研发需求。", story, steps),
    );
  }

  async change(raw: unknown) {
    const { storyId, title, spec, verify, comment } = parseLifecycle(
      contract.story_change,
      raw,
    );
    const executor = await this.forWrite("story.change");
    const { story } = await this.story(storyId);
    await this.access(story, "change");
    assertStoryEditable(story.status, true);
    // Formal change candidates may require the full form, not a lossy partial PUT.
    const body =
      spec === undefined
        ? (story.spec ?? "")
        : updateStoryHtmlSpec(story.spec ?? "", spec);
    requireStoryScope(body);
    const fields = lifecycleFields({
      title: title ?? story.title,
      spec: body,
      verify:
        verify === undefined
          ? (story.verify ?? "")
          : plainLifecycleText(verify),
      comment: comment === undefined ? undefined : plainLifecycleText(comment),
    });
    fields.priorVersion = lifecycleField(story.version ?? 0, "derived");
    return executor.prepare(
      this.plan("story_change", "正式变更研发需求正文或验收。", story, [
        this.step(story, "story.change", fields),
      ]),
    );
  }

  async review(raw: unknown) {
    const { storyId, result, comment } = parseLifecycle(
      contract.story_review,
      raw,
    );
    if (this.options.channel === "ai" || this.options.channel === "mcp")
      throw new BztError("PERMISSION_DENIED", "审核结论须由用户本人录入。");
    const executor = await this.forWrite("story.review");
    const { story, actions } = await this.story(storyId);
    await this.access(story, "review");
    const fields = lifecycleFields({
      result,
      comment: plainLifecycleText(comment),
    });
    fields.expectedStatus = lifecycleField(
      storyReviewStatus(story.status, result),
      "derived",
    );
    fields.priorActionId = lifecycleField(latestId(actions), "derived");
    return executor.prepare(
      this.plan("story_review", "登记人工审核结论。", story, [
        this.step(story, "story.review", fields),
      ]),
    );
  }

  async transition(raw: unknown) {
    const { storyId, action } = parseLifecycle(contract.story_transition, raw);
    const capability =
      action === "activate" ? "story.activate" : "story.reopen";
    const executor = await this.forWrite(
      capability,
      ...(action === "activate" ? ["story.assign"] : []),
    );
    const { story } = await this.story(storyId);
    const roles = await this.access(story, "transition");
    const status = storyTransition(story.status, action);
    const steps = [
      this.step(
        story,
        capability,
        action === "activate"
          ? { status: lifecycleField(status, "derived") }
          : {},
      ),
    ];
    if (action === "activate") {
      requireStoryScope(story.spec ?? "");
      const directory = await this.provider.listUsers();
      if (
        !roles.receiver ||
        directory.truncated ||
        !directory.items.some(
          ({ account, deleted }) => !deleted && account === roles.receiver,
        ) ||
        !this.config.roles.RM?.includes(roles.receiver)
      )
        throw new BztError(
          "MISSING_REQUIRED",
          "需要明确有效的研发接收人才能激活移交。",
        );
      steps.push(
        this.step(story, "story.assign", {
          assignedTo: lifecycleField(roles.receiver, "derived"),
          notify: lifecycleField(true, "derived"),
        }),
      );
    }
    return executor.prepare(
      this.plan(
        "story_transition",
        "流转研发需求原生状态。",
        story,
        steps,
        [],
        action === "activate" && roles.receiver ? [roles.receiver] : [],
      ),
    );
  }

  async comment(raw: unknown) {
    const { storyId, comment } = parseLifecycle(contract.story_comment, raw);
    const executor = await this.forWrite("story.comment");
    const { story, actions } = await this.story(storyId);
    await this.access(story, "comment");
    return executor.prepare(
      this.plan("story_comment", "添加普通需求评论。", story, [
        this.step(story, "story.comment", {
          comment: lifecycleField(plainLifecycleText(comment)),
          priorActionId: lifecycleField(latestId(actions), "derived"),
        }),
      ]),
    );
  }

  async link(raw: unknown) {
    const { storyId, kind, targetId } = parseLifecycle(
      contract.story_link,
      raw,
    );
    const capability =
      kind === "story" ? "story.linkStory" : "requirement.linkStory";
    const executor = await this.forWrite(capability);
    const { story } = await this.story(storyId);
    await this.access(story, "link");
    const { story: peer } =
      kind === "story"
        ? await this.story(targetId)
        : await this.provider.getRequirementDetail(targetId);
    if (peer.id !== targetId || peer.deleted || peer.product !== story.product)
      throw new BztError("NOT_FOUND", "关联目标不在本产品范围内。");
    await this.access(peer, "link");
    const step =
      kind === "story"
        ? this.step(story, capability, { stories: lifecycleField([targetId]) })
        : {
            ...this.step(story, capability, {
              stories: lifecycleField([storyId], "derived"),
            }),
            type: "requirement" as const,
            id: targetId,
          };
    return executor.prepare(
      this.plan(
        "story_link",
        "维护本产品的需求关联。",
        story,
        [step],
        [
          {
            id: targetId,
            type: kind,
            product: peer.product,
            revision: storyRevision(peer),
          },
        ],
      ),
    );
  }

  async getHistory(raw: unknown) {
    const { storyId } = parseLifecycle(contract.story_history, raw);
    await this.authorize();
    const { story, actions, relations, bugs } = await this.story(storyId);
    await this.access(story, "read");
    const gaps: { source: string; reason: string }[] = [];
    const tasks = new Map<number, Task>();
    for (const { id } of story.executions) {
      try {
        const result = await this.provider.listExecutionTasks(id);
        for (const task of result.items)
          if (task.story === storyId && !task.deleted) tasks.set(task.id, task);
        if (result.truncated)
          gaps.push({ source: `tasks:${id}`, reason: "执行任务列表被截断。" });
      } catch {
        gaps.push({ source: `tasks:${id}`, reason: "执行任务读取失败。" });
      }
    }
    if (
      story.tasks.some(({ id }) => !tasks.has(id)) ||
      [...tasks.values()].some(
        (task) =>
          (task.parent !== null && !tasks.has(task.parent)) ||
          (task.isParent &&
            ![...tasks.values()].some(({ parent }) => parent === task.id)),
      )
    ) {
      gaps.push({
        source: `story:${storyId}:tasks`,
        reason: "需求的阶段或父子任务未全部取到。",
      });
    }
    const relatedFeature =
      story.category === "design" &&
      (await this.hasRelatedFeature(story, relations, gaps));
    const stageSummary = summarizeStages(
      [...tasks.values()].map((task) => ({
        ...task,
        evidence: { prefixes: this.config.naming.taskPrefix },
      })),
    );
    const input = {
      ...stageSummary,
      status: story.status,
      tasksComplete: gaps.length === 0,
    };
    const { progress } =
      story.category === "design"
        ? designProgress({ ...input, hasRelatedFeature: relatedFeature })
        : featureProgress({
            ...input,
            closedReason: story.closedReason,
            bugs: bugs.flatMap((bug) =>
              bug.status && bug.severity !== undefined
                ? [{ status: bug.status, severity: bug.severity }]
                : [],
            ),
          });
    const prefix = this.config.versionTag.keywordPrefix;
    const versionTag =
      story.keywords
        ?.split(/[\s,，、;；]+/u)
        .find((word) => word.startsWith(prefix))
        ?.slice(prefix.length) ?? null;
    const seen = new Set(relations.map(({ type, id }) => `${type}:${id}`));
    const references = [
      ...(story.linkStories ?? []).map((id) => ({
        type: "story" as const,
        id,
      })),
      ...(story.linkRequirements ?? []).map((id) => ({
        type: "requirement" as const,
        id,
      })),
    ];
    return {
      ...storyLifecycleState(story.status, story.stage ?? null, progress),
      version: story.version ?? null,
      versionTag,
      history: lifecycleHistory(actions),
      links: [
        ...relations,
        ...references.filter(({ type, id }) => !seen.has(`${type}:${id}`)),
      ].map((link) => ({ ...link, untrusted: true as const })),
      completeness: gaps.length ? ("partial" as const) : ("complete" as const),
      gaps,
      untrusted: true as const,
    };
  }

  private async hasRelatedFeature(
    story: Story,
    relations: StoryDetailV2["relations"],
    gaps: { source: string; reason: string }[],
  ) {
    let feature = false;
    for (const { id, type } of relations) {
      if (type !== "story") continue;
      try {
        const linked = await this.provider.getStoryDetail(id);
        feature ||=
          linked.id === id &&
          !linked.deleted &&
          linked.product === story.product &&
          linked.category === "feature";
      } catch {
        gaps.push({ source: `story:${id}`, reason: "关联研发需求读取失败。" });
      }
    }
    return feature;
  }

  protected override async recheckAccess(plan: OperationPlan) {
    await this.authorize();
    const actions: Record<string, StoryLifecycleAction> = {
      story_edit: plan.steps.some(
        ({ action }) => action === "story.edit.fields",
      )
        ? "edit"
        : "planning",
      story_change: "change",
      story_review: "review",
      story_transition: "transition",
      story_comment: "comment",
      story_link: "link",
    };
    const action = actions[plan.kind];
    if (!action)
      throw new BztError("PERMISSION_DENIED", "不支持此需求生命周期操作。");
    for (const target of plan.lifecycleTargets ?? []) {
      const { story } =
        target.type === "requirement"
          ? await this.provider.getRequirementDetail(target.id)
          : await this.story(target.id);
      const roles = await this.access(story, action);
      for (const step of plan.steps) {
        const module = step.fields.module?.value;
        if (typeof module === "number")
          await this.validateModule(story, module);
        const targetPlan = step.fields.plan?.value;
        if (typeof targetPlan === "number")
          await this.validatePlan(
            story,
            targetPlan,
            plan.steps
              .map(({ fields }) => fields.module?.value)
              .find((module) => typeof module === "number") ?? story.module,
          );
        if (
          step.action === "story.assign" &&
          step.fields.assignedTo?.value !== roles.receiver
        )
          throw new BztError(
            "PLAN_STALE",
            "当前研发接收人已变化，请重新预检。",
          );
      }
    }
  }
}
