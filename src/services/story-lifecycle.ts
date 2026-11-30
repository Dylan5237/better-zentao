import { z } from "zod";
import { storyLifecycleContracts as contract } from "../contracts/lifecycle/story-lifecycle.ts";
import type { OperationPlan, OperationStep } from "../contracts/operation.ts";
import { calendarMonth, formatLocalDate } from "../core/calendar.ts";
import { walkProductPlans } from "../core/dto/plan.ts";
import type { RequirementDetail, StoryDetailV2 } from "../core/dto/story.ts";
import {
  assertNativeStoryWorkflowTarget,
  assertStoryReviewForm,
  type SupportedStoryReview,
} from "../core/dto/story-review.ts";
import { BztError } from "../core/errors.ts";
import type { Task } from "../core/dto/task.ts";
import { DirectoryService } from "./directory.ts";
import { summarizeStages } from "../domain/stage.ts";
import { designProgress, featureProgress } from "../domain/progress.ts";
import {
  updateStoryHtmlSpec,
  requireStoryScope,
} from "../domain/story-html-spec.ts";
import {
  assertStoryEditable,
  storyLifecycleState,
  storyNativeStatuses,
  storyReviewStatus,
  storySubmitReviewStatus,
  storyTransition,
  updateStoryVersion,
  type StoryLifecycleAction,
  type StoryTransition,
} from "../domain/story-lifecycle.ts";
import {
  latestId,
  lifecycleHistory,
  storyChangeInvariants,
  storyRevision,
  storyReviewReadbackBasis,
  storyUnlinkEvidence,
} from "./lifecycle-evidence.ts";
import {
  LifecycleSession,
  lifecycleCandidateFilters,
  lifecycleCandidates,
  lifecycleField,
  lifecycleFields,
  parseLifecycle,
  plainLifecycleText,
  type LifecycleOptions,
} from "./lifecycle-session.ts";
import {
  managesStoryModule,
  portalStoryRoles,
  readStoryHandoff,
  readStoryRoleEvidence,
  roleChangeInScope,
} from "./portal-story-scope.ts";

type Story = StoryDetailV2["story"] | RequirementDetail["story"];
type StoryScope = Pick<
  Story,
  "id" | "product" | "module" | "openedBy" | "assignedTo" | "feedbackBy"
> &
  Partial<Pick<Story, "tasks">>;
type StoryAction =
  | Exclude<StoryLifecycleAction, "transition">
  | StoryTransition
  | "submitReview"
  | "unlink";

const storyCandidateRequest = z.strictObject({
  storyId: z.int().positive(),
  kind: z.enum(["plan", "module", "story", "requirement", "reviewer"]),
  ...lifecycleCandidateFilters,
  module: z.int().positive().optional(),
  month: calendarMonth.optional(),
});

const planningFields = ["plan", "version"] as const;

export class StoryLifecycleService extends LifecycleSession {
  constructor(options: LifecycleOptions) {
    super(options, "story");
  }

  private async story(id: number) {
    const detail = await this.provider.getStoryDetailV2(id);
    if (
      detail.story.id !== id ||
      detail.story.type !== "story" ||
      detail.story.deleted
    )
      throw new BztError("NOT_FOUND", "未找到该研发需求。");
    return detail;
  }

  private actor() {
    return { role: this.role, account: this.account };
  }

  private trustedRoles(story: StoryScope) {
    return portalStoryRoles(
      this.config,
      story,
      readStoryRoleEvidence(this.options.store.cache, story),
    );
  }

  private raised(story: StoryScope) {
    return (
      story.openedBy === this.account ||
      story.feedbackBy === this.account ||
      this.hasIntakeSource(story.id, "feedbackByAccount")
    );
  }

  private hasIntakeSource(
    storyId: number,
    field: "createdBy" | "feedbackByAccount",
  ) {
    const { sourceLinks, intake } = this.options.store;
    return sourceLinks.listTo("story", String(storyId)).some((link) => {
      if (link.fromType !== "intake" || link.relation !== "source")
        return false;
      try {
        return intake.get(link.fromId)[field] === this.account;
      } catch (error) {
        if (error instanceof BztError && error.code === "NOT_FOUND")
          return false;
        throw error;
      }
    });
  }

  private access(story: StoryScope, action: StoryAction) {
    const role = this.role;
    if (this.productAllowed(story.product)) {
      const roles = this.trustedRoles(story);
      if (role === "DM" && managesStoryModule(this.config, this.actor(), story))
        return;
      if (
        role === "DS" &&
        roles.maintainer === this.account &&
        action !== "review" &&
        action !== "reopen" &&
        action !== "submitReview"
      )
        return;
      if (
        role === "PM" &&
        ["read", "planning", "edit", "review", "reopen", "comment"].includes(
          action,
        )
      )
        return;
      if (
        role === "RM" &&
        managesStoryModule(this.config, this.actor(), story) &&
        ["read", "planning", "edit", "comment"].includes(action)
      )
        return;
      if (action === "read" || action === "comment") {
        if (role === "FB" && this.raised(story)) return;
        if (
          (role === "PJ" || role === "RD" || role === "QA") &&
          (story.openedBy === this.account ||
            story.assignedTo === this.account ||
            roles.receiver === this.account ||
            story.tasks?.some(({ assignedTo }) => assignedTo === this.account))
        )
          return;
      }
    }
    throw new BztError("PERMISSION_DENIED", "当前职责无权对该需求执行此操作。");
  }

  private regularFields() {
    if (this.role === "PM") return ["pri"];
    if (this.role === "DS") return ["title", "pri"];
    return ["title", "pri", "module"];
  }

  private assertRegularFields(fields: readonly string[]) {
    if (fields.some((field) => !this.regularFields().includes(field)))
      throw new BztError("PERMISSION_DENIED", "当前职责无权修改该需求字段。");
  }

  private async receiver(story: StoryScope): Promise<string> {
    const { receiver } = this.trustedRoles(story);
    const module = this.config.modules[`${story.product}:${story.module ?? 0}`];
    const lead =
      module?.devLead ?? this.config.moduleDefaults[story.product]?.devLead;
    if (
      !receiver ||
      !this.config.roles.RM?.includes(receiver) ||
      ((lead !== undefined || module?.team !== undefined) &&
        !roleChangeInScope(
          this.config,
          { role: "RM", account: lead ?? receiver },
          story,
          "receiver",
          receiver,
        ))
    )
      throw new BztError(
        "MISSING_REQUIRED",
        "需要明确有效的研发接收人才能激活移交。",
      );

    const directory = await this.provider.listUsers();
    if (
      directory.truncated ||
      !directory.items.some(
        ({ account, deleted }) => !deleted && account === receiver,
      )
    )
      throw new BztError(
        "MISSING_REQUIRED",
        "需要明确有效的研发接收人才能激活移交。",
      );
    return receiver;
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
        ({ id, productId }) => id === module && productId === story.product,
      )
    )
      throw new BztError("NOT_FOUND", "目标模块不属于该产品。");
    this.access({ ...story, module }, "edit");
  }

  private directory() {
    return new DirectoryService({
      provider: this.provider,
      config: this.config,
      clock: this.options.clock,
    });
  }

  private async planCatalog(
    story: Story,
    module: number | null | undefined,
    month: string,
  ) {
    const modules = await this.provider.listProductModules(story.product);
    const path = modules.find(
      ({ id, productId }) => id === module && productId === story.product,
    )?.name;
    if (!path)
      throw new BztError("NOT_FOUND", "未确认需求模块下有效的 L3 计划。");
    return this.directory().catalogPlans(story.product, path, month);
  }

  private async validatePlan(
    story: Story,
    plan: number,
    module = story.module,
  ) {
    const list = await this.provider.listProductPlans(story.product);
    const selected = [...walkProductPlans(list.items)].find(
      (row) => row.id === plan,
    );
    if (!selected?.begin || !selected.end || list.truncated)
      throw new BztError("NOT_FOUND", "未确认需求模块下有效的 L3 计划。");
    const allowed = await this.planCatalog(
      story,
      module,
      selected.begin.slice(0, 7),
    );
    if (allowed.truncated || !allowed.items.some(({ id }) => id === plan))
      throw new BztError("NOT_FOUND", "未确认需求模块下有效的 L3 计划。");
  }

  private assertHumanReview() {
    if (this.options.channel === "ai" || this.options.channel === "mcp")
      throw new BztError("PERMISSION_DENIED", "审核结论须由用户本人录入。");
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
    if (changesRegular) {
      this.access(story, "edit");
      this.assertRegularFields(Object.keys(fields));
    }
    if (plan !== undefined || version !== undefined)
      this.access(story, "planning");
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
    const { story, actions } = await this.story(storyId);
    this.access(story, "change");
    assertStoryEditable(story.status, true);
    if (!story.module || !story.version || story.lastEditedDate == null)
      throw new BztError(
        "RULE_VIOLATION",
        "缺少正式变更所需的模块、版本或最后编辑时间。",
      );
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
    return executor.prepare(
      this.plan(
        "story_change",
        "保存研发需求的正式变更，等待提交评审。",
        story,
        [
          this.step(story, "story.change", {
            ...fields,
            expectedStatus: lifecycleField("changing", "derived"),
            priorModule: lifecycleField(story.module, "derived"),
            priorVersion: lifecycleField(story.version, "derived"),
            priorEditedAt: lifecycleField(story.lastEditedDate, "derived"),
            priorInvariant: lifecycleField(
              storyChangeInvariants(story),
              "derived",
            ),
            priorActionId: lifecycleField(latestId(actions), "derived"),
          }),
        ],
      ),
    );
  }

  private assertHumanWorkflow() {
    if (this.options.channel === "ai" || this.options.channel === "mcp")
      throw new BztError("PERMISSION_DENIED", "此需求操作须由用户本人发起。");
  }

  private workflowTarget(story: Story) {
    if (!story.module || !story.version)
      throw new BztError("MISSING_REQUIRED", "缺少可核对的需求模块或版本。");
    return {
      id: story.id,
      product: story.product,
      module: story.module,
      version: story.version,
    };
  }

  private reviewerInScope(story: StoryScope, account: string): boolean {
    return (
      this.config.roles.PM?.includes(account) === true ||
      (this.config.roles.DM?.includes(account) === true &&
        managesStoryModule(this.config, { role: "DM", account }, story))
    );
  }

  private async submissionDirectory(story: Story) {
    storySubmitReviewStatus(story.status);
    const target = this.workflowTarget(story);
    const [form, directory] = await Promise.all([
      this.provider.getStorySubmissionForm(story.id),
      this.provider.listUsers(),
    ]);
    assertNativeStoryWorkflowTarget(form, target);
    if (
      form.status !== story.status ||
      form.assignedTo !== (story.assignedTo ?? null)
    )
      throw new BztError("PLAN_STALE", "草稿原生状态或指派已变化。");
    if (!form.reviewByDefault)
      throw new BztError(
        "CAPABILITY_DISABLED",
        "当前禅道表单默认免审，需在禅道确认业务流程。",
      );
    if (directory.truncated)
      throw new BztError(
        "ZENTAO_SCHEMA_MISMATCH",
        "审核人目录不完整，无法安全筛选。",
      );
    const items = directory.items
      .filter(
        ({ account, deleted }) =>
          !deleted &&
          form.availableReviewers.includes(account) &&
          this.reviewerInScope(story, account),
      )
      .map(({ account, realname }) => ({
        account,
        realname,
        untrusted: true as const,
      }));
    const matches =
      form.currentReviewers.length === 1
        ? items.find(({ account }) => account === form.currentReviewers[0])
        : form.currentReviewers.length === 0 && items.length === 1
          ? items[0]
          : undefined;
    return { items, defaultReviewer: matches?.account };
  }

  private async nativeReview(story: Story) {
    storyReviewStatus(story.status, "pass");
    const target = this.workflowTarget(story);
    const form = await this.provider.getStoryReviewForm(story.id);
    assertNativeStoryWorkflowTarget(form, target);
    const retained = assertStoryReviewForm(form, this.account);
    if (
      retained.assignedTo !== story.assignedTo ||
      retained.pri !== story.pri ||
      retained.estimate !== story.estimate
    )
      throw new BztError("PLAN_STALE", "原生审核字段与当前需求详情不一致。");
    return { form, retained, target };
  }

  async submitReview(raw: unknown) {
    const { storyId, reviewer } = parseLifecycle(
      contract.story_submit_review,
      raw,
    );
    this.assertHumanWorkflow();
    const executor = await this.forWrite("story.submitReview");
    const { story, actions } = await this.story(storyId);
    this.access(story, "submitReview");
    const { items, defaultReviewer } = await this.submissionDirectory(story);
    const selected = reviewer ?? defaultReviewer;
    if (selected === undefined)
      throw new BztError(
        "MISSING_REQUIRED",
        "请从当前需求的有效目录选择审核人。",
      );
    if (!items.some(({ account }) => account === selected))
      throw new BztError(
        "PERMISSION_DENIED",
        "所选审核人不在当前需求的有效审核范围。",
      );
    const { module, version } = this.workflowTarget(story);
    return executor.prepare(
      this.plan("story_submit_review", "提交草稿需求审核。", story, [
        {
          ...this.step(story, "story.submitReview", {
            reviewer: lifecycleField(
              selected,
              reviewer === undefined ? "default" : "user",
            ),
            expectedStatus: lifecycleField("reviewing", "derived"),
            priorModule: lifecycleField(module, "derived"),
            priorVersion: lifecycleField(version, "derived"),
            priorAssignedTo: lifecycleField(
              story.assignedTo ?? null,
              "derived",
            ),
            priorActionId: lifecycleField(latestId(actions), "derived"),
          }),
          readbackBasis: storyReviewReadbackBasis(story, "story.submitReview"),
        },
      ]),
    );
  }

  async review(raw: unknown) {
    const { storyId, result, comment } = parseLifecycle(
      contract.story_review,
      raw,
    );
    this.assertHumanReview();
    const executor = await this.forWrite("story.review");
    const { story, actions } = await this.story(storyId);
    this.access(story, "review");
    storyReviewStatus(story.status, result);
    const { form, retained, target } = await this.nativeReview(story);
    if (
      (result !== "pass" && result !== "clarify") ||
      !form.results.includes(result)
    )
      throw new BztError("RULE_VIOLATION", "当前禅道表单未开放该审核结论。");
    const fields = {
      ...lifecycleFields({ result, comment: plainLifecycleText(comment) }),
      expectedStatus: lifecycleField(
        storyReviewStatus(story.status, result, Boolean(form.changedBy)),
        "derived",
      ),
      assignedTo: lifecycleField(retained.assignedTo, "derived"),
      estimate: lifecycleField(retained.estimate, "derived"),
      pri: lifecycleField(retained.pri, "derived"),
      priorModule: lifecycleField(target.module, "derived"),
      priorVersion: lifecycleField(target.version, "derived"),
      priorChanged: lifecycleField(Boolean(form.changedBy), "derived"),
      priorActionId: lifecycleField(latestId(actions), "derived"),
    };
    return executor.prepare(
      this.plan("story_review", "登记人工审核结论。", story, [
        {
          ...this.step(story, "story.review", fields),
          readbackBasis: storyReviewReadbackBasis(story, "story.review"),
        },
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
    this.access(story, action);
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
    const affects: string[] = [];
    if (action === "activate") {
      requireStoryScope(story.spec ?? "");
      const receiver = await this.receiver(story);
      steps.push(
        this.step(story, "story.assign", {
          assignedTo: lifecycleField(receiver, "derived"),
          notify: lifecycleField(true, "derived"),
        }),
      );
      affects.push(receiver);
    }
    return executor.prepare(
      this.plan(
        "story_transition",
        "流转研发需求原生状态。",
        story,
        steps,
        [],
        affects,
      ),
    );
  }

  async comment(raw: unknown) {
    const { storyId, comment } = parseLifecycle(contract.story_comment, raw);
    const executor = await this.forWrite("story.comment");
    const { story, actions } = await this.story(storyId);
    this.access(story, "comment");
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
    this.access(story, "link");
    const { story: peer } =
      kind === "story"
        ? await this.story(targetId)
        : await this.provider.getRequirementDetail(targetId);
    if (
      peer.id !== targetId ||
      peer.type !== kind ||
      peer.deleted ||
      peer.product !== story.product
    )
      throw new BztError("NOT_FOUND", "关联目标不在本产品范围内。");
    this.access(peer, "link");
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

  async unlink(raw: unknown) {
    const { storyId, kind, targetId } = parseLifecycle(
      contract.story_unlink,
      raw,
    );
    this.assertHumanWorkflow();
    const capability =
      kind === "story" ? "story.unlinkStory" : "requirement.unlinkStory";
    const executor = await this.forWrite(capability);
    const detail = await this.story(storyId);
    const { story } = detail;
    this.access(story, "unlink");
    const peer =
      kind === "story"
        ? await this.story(targetId)
        : await this.provider.getRequirementDetail(targetId);
    if (
      peer.story.id !== targetId ||
      peer.story.type !== kind ||
      peer.story.deleted ||
      peer.story.product !== story.product
    )
      throw new BztError("NOT_FOUND", "关联目标不在本产品范围内。");
    this.access(peer.story, "unlink");
    const [source, target] = kind === "story" ? [detail, peer] : [peer, detail];
    const evidence = storyUnlinkEvidence(source, target);
    if (evidence === undefined)
      throw new BztError(
        "ZENTAO_SCHEMA_MISMATCH",
        "未取得双方完整的需求关联证据。",
      );
    if (!evidence.linked)
      throw new BztError(
        "RULE_VIOLATION",
        "只允许解除双方均存在的指定需求关联。",
      );
    const step = this.step(story, capability, {
      linkedStoryId: lifecycleField(
        target.story.id,
        kind === "story" ? "user" : "derived",
      ),
      priorRelations: lifecycleField(evidence.before, "derived"),
      expectedRelations: lifecycleField(evidence.after, "derived"),
    });
    return executor.prepare(
      this.plan(
        "story_unlink",
        "解除指定的需求关联。",
        story,
        [
          {
            ...step,
            id: source.story.id,
            type: source.story.type,
            cacheKeys: [
              `story:${storyId}`,
              `${kind}:${targetId}`,
              `stories:${story.product}`,
              ...(kind === "requirement"
                ? [`requirements:${story.product}`]
                : []),
            ],
          },
        ],
        [
          {
            id: peer.story.id,
            type: kind,
            product: peer.story.product,
            revision: storyRevision(peer.story),
          },
        ],
      ),
    );
  }

  async inspect(raw: unknown) {
    const { storyId } = parseLifecycle(contract.story_history, raw);
    await this.authorize();
    let detail: StoryDetailV2;
    try {
      detail = await this.story(storyId);
      this.access(detail.story, "read");
    } catch (error) {
      if (error instanceof BztError && error.code === "PERMISSION_DENIED") {
        const creation = await this.createdStoryDetail(storyId);
        if (creation) return creation;
      }
      throw error;
    }
    const { story } = detail;
    const [history, actions] = await Promise.all([
      this.history(detail),
      this.availableActions(story, detail.relations),
    ]);
    return {
      ...history,
      id: story.id,
      product: story.product,
      title: story.title,
      module: story.module ?? null,
      plan: story.plan ?? [],
      pri: story.pri ?? null,
      spec: story.spec ?? "",
      verify: story.verify ?? "",
      actions,
    };
  }

  private async createdStoryDetail(storyId: number) {
    // Intake records this source link only after the creation step was read back.
    if (!this.hasIntakeSource(storyId, "createdBy")) return undefined;
    const story = await this.provider.getStoryDetail(storyId);
    if (
      story.id !== storyId ||
      story.type !== "story" ||
      story.deleted ||
      story.openedBy !== this.account ||
      !this.productAllowed(story.product)
    )
      return undefined;
    // Read the current native plan field from the same endpoint used to verify the attachment.
    const plan = story.plan ?? null;
    return {
      access: "created" as const,
      id: story.id,
      title: story.title,
      nativeStatus:
        storyNativeStatuses.find((status) => status === story.status) ?? null,
      plan,
      actions: [],
      completeness:
        plan === null ? ("partial" as const) : ("complete" as const),
      gaps:
        plan === null
          ? [
              {
                source: `story:${story.id}:plan`,
                reason: "未读到需求的计划字段。",
              },
            ]
          : [],
      untrusted: true as const,
    };
  }

  private async reviewAvailability(
    story: Story,
    check: (action: string) => Promise<void>,
  ) {
    let results: readonly SupportedStoryReview[] = [];
    const entry = await this.availability({ action: "review" }, async () => {
      this.assertHumanReview();
      this.access(story, "review");
      await check("story.review");
      results = (await this.nativeReview(story)).form.results;
    });
    return { ...entry, results };
  }

  private async submitReviewAvailability(
    story: Story,
    check: (action: string) => Promise<void>,
  ) {
    let defaultReviewer: string | undefined;
    const entry = await this.availability(
      { action: "submit-review" },
      async () => {
        this.assertHumanWorkflow();
        this.access(story, "submitReview");
        await check("story.submitReview");
        const directory = await this.submissionDirectory(story);
        if (!directory.items.length)
          throw new BztError(
            "MISSING_REQUIRED",
            "当前需求暂无符合原生资格和职责范围的审核人。",
          );
        defaultReviewer = directory.defaultReviewer;
      },
    );
    return { ...entry, defaultReviewer };
  }

  private async availableActions(
    story: Story,
    relations: StoryDetailV2["relations"],
  ) {
    const check = this.capabilityChecker();
    const [regular, planning] = await Promise.all([
      this.availability(
        { action: "edit", fields: this.regularFields() },
        async () => {
          this.access(story, "edit");
          await check("story.edit.fields");
          assertStoryEditable(story.status);
        },
      ),
      this.availability(
        { action: "edit", fields: planningFields },
        async () => {
          this.access(story, "planning");
          await check("story.edit");
          assertStoryEditable(story.status);
        },
      ),
    ]);
    const allowed = [regular, planning].flatMap((entry) =>
      entry.enabled ? (entry.fields ?? []) : [],
    );
    const edit = allowed.length
      ? { action: "edit", enabled: true as const, fields: allowed }
      : { ...planning, fields: [] };

    const actions = await Promise.all([
      this.availability(
        { action: "change", fields: ["title", "spec", "verify", "comment"] },
        async () => {
          this.access(story, "change");
          await check("story.change");
          assertStoryEditable(story.status, true);
        },
      ),
      this.reviewAvailability(story, check),
      this.submitReviewAvailability(story, check),
      this.availability(
        { action: "comment", fields: ["comment"] },
        async () => {
          this.access(story, "comment");
          await check("story.comment");
        },
      ),
      ...(["activate", "reopen"] as const).map((transition) =>
        this.availability({ action: "transition", transition }, async () => {
          this.access(story, transition);
          if (transition === "activate") {
            await check("story.activate", "story.assign");
            storyTransition(story.status, transition);
            requireStoryScope(story.spec ?? "");
            await this.receiver(story);
          } else {
            await check("story.reopen");
            storyTransition(story.status, transition);
          }
        }),
      ),
      ...(["story", "requirement"] as const).flatMap((kind) => [
        this.availability({ action: "link", kind }, async () => {
          this.access(story, "link");
          await check(
            kind === "story" ? "story.linkStory" : "requirement.linkStory",
          );
        }),
        this.availability({ action: "unlink", kind }, async () => {
          this.assertHumanWorkflow();
          this.access(story, "unlink");
          await check(
            kind === "story" ? "story.unlinkStory" : "requirement.unlinkStory",
          );
          const references =
            kind === "story" ? story.linkStories : story.linkRequirements;
          if (
            !references?.length &&
            !relations.some((relation) => relation.type === kind)
          )
            throw new BztError("RULE_VIOLATION", "暂无可解除的既有关联。");
        }),
      ]),
    ]);
    return [edit, ...actions];
  }

  async candidates(raw: unknown) {
    const { storyId, kind, module, month, query, limit } = parseLifecycle(
      storyCandidateRequest,
      raw,
    );
    this.assertWritable();
    await this.authorize();
    const { story } = await this.story(storyId);
    const check = this.capabilityChecker();
    const needle = query.toLowerCase();
    const matches = (id: number, label: string) =>
      String(id) === needle || label.toLowerCase().includes(needle);

    if (kind === "reviewer") {
      this.assertHumanWorkflow();
      this.access(story, "submitReview");
      await check("story.submitReview");
      const { items } = await this.submissionDirectory(story);
      const matches = items.filter(
        ({ account, realname }) =>
          account.toLowerCase().includes(needle) ||
          realname.toLowerCase().includes(needle),
      );
      return lifecycleCandidates(
        kind,
        matches.slice(0, limit),
        matches.length > limit,
        [],
      );
    }

    if (kind === "plan") {
      this.access(story, "planning");
      await check("story.edit");
      assertStoryEditable(story.status);
      if (module !== undefined && module !== story.module) {
        this.assertRegularFields(["module"]);
        await check("story.edit.fields");
        await this.validateModule(story, module);
      }
      let requestedMonth = month;
      if (requestedMonth === undefined && /^[1-9]\d*$/u.test(query)) {
        const result = await this.provider.listProductPlans(story.product);
        if (result.truncated) return lifecycleCandidates(kind, [], true, []);
        requestedMonth = [...walkProductPlans(result.items)]
          .find(({ id }) => String(id) === query)
          ?.begin?.slice(0, 7);
      }
      const result = await this.planCatalog(
        story,
        module ?? story.module,
        requestedMonth ??
          formatLocalDate(this.options.clock(), this.config.timezone).slice(
            0,
            7,
          ),
      );
      const items = result.items
        .filter(({ id, title }) => matches(id, title))
        .map(({ id, title }) => ({ id, title }));
      return lifecycleCandidates(
        kind,
        items.slice(0, limit),
        result.truncated || items.length > limit,
        result.gaps,
      );
    }

    if (kind === "module") {
      this.access(story, "edit");
      this.assertRegularFields(["module"]);
      await check("story.edit.fields");
      assertStoryEditable(story.status);
      const result = await this.directory().catalogModules(story.product);
      const items = result.items
        .filter(
          ({ id, path }) =>
            matches(id, path) &&
            this.inCandidateScope({ ...story, module: id }, "edit"),
        )
        .map(({ id, path }) => ({ id, path }));
      return lifecycleCandidates(
        kind,
        items.slice(0, limit),
        result.truncated || items.length > limit,
        result.gaps,
      );
    }

    this.access(story, "link");
    await check(kind === "story" ? "story.linkStory" : "requirement.linkStory");
    const result =
      kind === "story"
        ? await this.provider.listProductStories(story.product)
        : await this.provider.listProductRequirements(story.product);
    const items = result.items
      .filter(
        (peer) =>
          peer.id !== story.id &&
          peer.type === kind &&
          !peer.deleted &&
          peer.product === story.product &&
          matches(peer.id, peer.title) &&
          this.inCandidateScope(peer, "link"),
      )
      .map(({ id, title }) => ({ id, title }));
    return lifecycleCandidates(
      kind,
      items.slice(0, limit),
      result.truncated || items.length > limit,
      [],
    );
  }

  private inCandidateScope(story: StoryScope, action: StoryAction) {
    try {
      this.access(story, action);
      return true;
    } catch (error) {
      if (error instanceof BztError && error.code === "PERMISSION_DENIED")
        return false;
      throw error;
    }
  }

  async getHistory(raw: unknown) {
    const { storyId } = parseLifecycle(contract.story_history, raw);
    await this.authorize();
    const detail = await this.story(storyId);
    this.access(detail.story, "read");
    return this.history(detail);
  }

  private async history({ story, actions, relations, bugs }: StoryDetailV2) {
    const storyId = story.id;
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
            handedOff: readStoryHandoff(
              this.config,
              story,
              this.options.store.cache,
              actions,
            ).handedOff,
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
    if (story.status === "closed" && !story.closedReason)
      gaps.push({
        source: `story:${story.id}:closedReason`,
        reason: "未读到已关闭需求的原生关闭原因。",
      });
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
      ...(story.status === "closed" && {
        closedReason: story.closedReason ?? null,
      }),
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

  override async recheckAccess(plan: OperationPlan) {
    await this.authorizePlan(plan);
    const actions: Record<string, StoryAction> = {
      story_edit: plan.steps.some(
        ({ action }) => action === "story.edit.fields",
      )
        ? "edit"
        : "planning",
      story_change: "change",
      story_review: "review",
      story_submit_review: "submitReview",
      story_unlink: "unlink",
      story_transition: plan.steps.some(
        ({ action }) => action === "story.activate",
      )
        ? "activate"
        : "reopen",
      story_comment: "comment",
      story_link: "link",
    };
    const action = actions[plan.kind];
    if (action === undefined)
      throw new BztError("PERMISSION_DENIED", "不支持此需求生命周期操作。");
    if (action === "review") this.assertHumanReview();
    if (action === "submitReview" || action === "unlink")
      this.assertHumanWorkflow();
    for (const target of plan.lifecycleTargets ?? []) {
      const { story } =
        target.type === "requirement"
          ? await this.provider.getRequirementDetail(target.id)
          : await this.story(target.id);
      if (
        story.id !== target.id ||
        story.type !== target.type ||
        story.product !== target.product ||
        story.deleted
      )
        throw new BztError("PLAN_STALE", "需求归属已变化，请重新预检。");
      this.access(story, action);
      if (action === "submitReview") {
        const reviewer = plan.steps.find((step) => step.id === story.id)?.fields
          .reviewer?.value;
        if (
          typeof reviewer !== "string" ||
          !this.reviewerInScope(story, reviewer)
        )
          throw new BztError(
            "PLAN_STALE",
            "审核人的职责范围已变化，请重新预检。",
          );
      }

      const regular = plan.steps.find(
        (step) => step.action === "story.edit.fields",
      );
      const module = regular?.fields.module?.value;
      if (regular) this.assertRegularFields(Object.keys(regular.fields));
      if (typeof module === "number") await this.validateModule(story, module);
      const planning = plan.steps.find((step) => step.action === "story.edit");
      if (planning) {
        this.access(story, "planning");
        const planId = planning.fields.plan?.value;
        if (typeof planId === "number")
          await this.validatePlan(
            story,
            planId,
            typeof module === "number" ? module : story.module,
          );
      }

      const assignment = plan.steps.find(
        (step) => step.action === "story.assign",
      );
      if (
        assignment &&
        assignment.fields.assignedTo?.value !== (await this.receiver(story))
      )
        throw new BztError("PLAN_STALE", "当前研发接收人已变化，请重新预检。");
    }
  }
}
