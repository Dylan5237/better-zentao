import { z } from "zod";
import { taskLifecycleContracts as contract } from "../contracts/lifecycle/task-lifecycle.ts";
import type { OperationPlan, OperationStep } from "../contracts/operation.ts";
import type { Execution } from "../core/dto/execution.ts";
import type { StoryDetailV2 } from "../core/dto/story.ts";
import { BztError } from "../core/errors.ts";
import { designStages, type Stage } from "../domain/stage.ts";
import {
  assertSingleAssignee,
  assertTaskDates,
  taskTypeByStage,
} from "../domain/task-lifecycle.ts";
import { DirectoryService } from "./directory.ts";
import { storyRevision } from "./lifecycle-evidence.ts";
import {
  LifecycleSession,
  lifecycleCandidateFilters,
  lifecycleCandidates,
  lifecycleField,
  parseLifecycle,
  type LifecycleOptions,
} from "./lifecycle-session.ts";
import {
  designMembers,
  managesStoryModule,
  portalStoryRoles,
  readStoryRoleEvidence,
  teamContains,
} from "./portal-story-scope.ts";

type Story = StoryDetailV2["story"];
type StoryScope = Pick<Story, "product" | "module" | "openedBy"> & {
  id: number;
};
type Context = {
  readonly story: Story;
  readonly module: number | null;
  readonly stages: Stage[];
};
type ExecutionView = Pick<
  Execution,
  "id" | "name" | "begin" | "end" | "status"
>;

const taskStages: readonly Stage[] = [
  "design",
  "review",
  "handoff",
  "dev",
  "interface",
  "test",
  "acceptance",
  "delivery",
];
const stageLabels: Record<Stage, string> = {
  design: "设计",
  review: "评审",
  handoff: "传递",
  dev: "研发",
  interface: "接口",
  test: "测试",
  acceptance: "验收",
  delivery: "交付",
};
const createFields = [
  "execution",
  "stage",
  "name",
  "assignedTo",
  "estStarted",
  "deadline",
  "estimate",
];
const visibleStage = /\[bzt:stage=([a-z]+)\]/u;
const createRequest = z.strictObject({ storyId: z.int().positive() });
const candidateRequest = z.strictObject({
  storyId: z.int().positive().optional(),
  kind: z.enum(["story", "execution", "stage", "person"]),
  execution: z.int().positive().optional(),
  product: z.int().positive().optional(),
  ...lifecycleCandidateFilters,
});

function stageTag(stage: Stage) {
  return `<p style="color:#999;font-size:12px">[bzt:stage=${stage}]</p>`;
}

function stageOf(value: unknown): Stage | undefined {
  if (typeof value !== "string") return undefined;
  const found = visibleStage.exec(value)?.[1];
  return taskStages.find((stage) => stage === found);
}

/**
 * Issue #12：不套拆解模板、为已激活需求在指定执行创建一条普通单级任务。
 * 仅复用已验证 task.create 单步；L4 子任务与模板拆解仍走各自入口。
 */
export class TaskCreateService extends LifecycleSession {
  constructor(options: LifecycleOptions) {
    super(options, "task");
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

  private allowedStages(story: StoryScope): Stage[] {
    if (
      this.role === "RM" &&
      managesStoryModule(this.config, this.actor(), story)
    )
      return [...taskStages];
    if (
      this.role === "DM" &&
      managesStoryModule(this.config, this.actor(), story)
    )
      return [...designStages];
    if (
      this.role === "DS" &&
      this.trustedRoles(story).maintainer === this.account
    )
      return [...designStages];
    return [];
  }

  private async load(storyId: number): Promise<Context> {
    const detail = await this.provider.getStoryDetailV2(storyId);
    const story = detail.story;
    if (story.id !== storyId || story.type !== "story" || story.deleted)
      throw new BztError("NOT_FOUND", "未找到该研发需求。");
    if (!this.productAllowed(story.product))
      throw new BztError("PERMISSION_DENIED", "该产品未开放任务写入。");
    const stages = this.allowedStages(story);
    if (!stages.length)
      throw new BztError(
        "PERMISSION_DENIED",
        "当前职责无权在该需求下创建常规任务。",
      );
    return { story, module: story.module ?? null, stages };
  }

  private async requireModule(story: Story) {
    const module = story.module;
    if (module == null)
      throw new BztError("RULE_VIOLATION", "需求缺少模块，无法创建任务。");
    const modules = await this.provider.listProductModules(story.product);
    if (
      !modules.some(
        ({ id, productId }) => id === module && productId === story.product,
      )
    )
      throw new BztError(
        "RULE_VIOLATION",
        "需求模块不属于该产品，无法创建任务。",
      );
    return module;
  }

  private async executionOptions(story: Story): Promise<Execution[]> {
    if (story.status !== "active")
      throw new BztError("RULE_VIOLATION", "需求尚未激活，不能创建常规任务。");
    const list = await this.provider.listExecutions();
    if (list.truncated)
      throw new BztError(
        "ZENTAO_UNAVAILABLE",
        "执行列表读取不完整，无法确认任务归属。",
      );
    const linked = new Set(story.executions.map(({ id }) => id));
    const result: Execution[] = [];
    for (const execution of list.items) {
      if (
        !linked.has(execution.id) ||
        !["wait", "doing"].includes(execution.status) ||
        execution.begin === null ||
        execution.end === null
      )
        continue;
      if (
        !(await this.provider.getProjectProducts(execution.project)).includes(
          story.product,
        )
      )
        continue;
      if (this.role === "RM") {
        const team = await this.provider.getExecutionTeam(execution.id);
        if (!team.includes(this.account)) continue;
      }
      result.push(execution);
    }
    return result;
  }

  private allowedAssignees(
    story: Story,
    module: number,
    team: readonly string[],
  ) {
    if (this.role === "RM") {
      const configured = this.config.modules[`${story.product}:${module}`];
      const dominantLead =
        configured?.devLead ??
        this.config.moduleDefaults[story.product]?.devLead;
      const managed = Object.entries(this.config.teams).filter(
        ([id, entry]) =>
          entry.lead === this.account &&
          (configured?.team !== undefined
            ? id === configured.team
            : (dominantLead === undefined || dominantLead === this.account) &&
              (["dev", "fe", "be"].includes(id) ||
                entry.executionKinds?.some(
                  (kind) => kind === "dev" || kind === "ui",
                ))),
      );
      if (!team.includes(this.account)) return [];
      return team.filter((account) =>
        managed.some(([, entry]) => teamContains(entry, account)),
      );
    }
    if (this.role === "DM") {
      const managed = new Set([
        this.account,
        ...designMembers(this.config, this.actor()),
        ...(this.config.roles.DS ?? []),
      ]);
      return team.filter((account) => managed.has(account));
    }
    if (this.role === "DS") {
      const managed = new Set([this.account, ...(this.config.roles.DS ?? [])]);
      for (const [id, entry] of Object.entries(this.config.teams)) {
        if (id !== "design" && !entry.executionKinds?.includes("design"))
          continue;
        if (
          entry.lead !== this.account &&
          !entry.members.includes(this.account)
        )
          continue;
        managed.add(entry.lead);
        for (const account of entry.members) managed.add(account);
      }
      return team.filter((account) => managed.has(account));
    }
    return [];
  }

  private async assignee(
    story: Story,
    module: number,
    execution: Execution,
    account: string,
  ) {
    assertSingleAssignee(account);
    const [users, team] = await Promise.all([
      this.provider.listUsers(),
      this.provider.getExecutionTeam(execution.id),
    ]);
    if (users.truncated)
      throw new BztError(
        "ZENTAO_UNAVAILABLE",
        "人员目录不完整，无法确认负责人。",
      );
    const user = users.items.find(
      (row) => !row.deleted && row.account === account,
    );
    if (!user) throw new BztError("NOT_FOUND", "未找到有效负责人。");
    if (!team.includes(account))
      throw new BztError("PERMISSION_DENIED", "负责人不在指定执行的团队中。");
    if (!this.allowedAssignees(story, module, team).includes(account))
      throw new BztError(
        "PERMISSION_DENIED",
        "负责人不在当前职责可指派的团队范围内。",
      );
    return { account, realname: user.realname, team };
  }

  private taskName(stage: Stage, title: string) {
    const legacy = Object.values(this.config.naming.legacyTaskPrefixes).flatMap(
      (value) => value ?? [],
    );
    const prefixes = [
      ...Object.values(this.config.naming.taskPrefix),
      ...legacy,
    ];
    if (prefixes.some((prefix) => title.startsWith(prefix)))
      throw new BztError(
        "INVALID_INPUT",
        "任务名称不要自带阶段前缀，阶段由表单选择。",
      );
    return this.config.naming.taskPrefix[stage] + title;
  }

  private async duplicateWarnings(
    story: Story,
    execution: Execution,
    name: string,
  ) {
    const list = await this.provider.listExecutionTasks(execution.id);
    if (list.truncated)
      throw new BztError(
        "ZENTAO_UNAVAILABLE",
        "执行任务列表不完整，无法确认是否重复。",
      );
    const duplicate = list.items.find(
      (task) => !task.deleted && task.story === story.id && task.name === name,
    );
    return duplicate
      ? [
          {
            code: "EXISTING_TASK",
            message: `执行 #${execution.id} 下已存在同名任务 #${duplicate.id}，确认后会再创建一条。`,
          },
        ]
      : [];
  }

  private dateRangeIssue(
    execution: Execution,
    estStarted: string,
    deadline: string,
  ) {
    if (execution.begin === null || execution.end === null)
      return `执行 #${execution.id} 缺少起止日期，无法确认任务排期。`;
    if (estStarted < execution.begin || deadline > execution.end)
      return `计划日期需落在执行 #${execution.id} 的 ${execution.begin} 至 ${execution.end} 范围内。`;
    return undefined;
  }

  async createOptions(raw: unknown) {
    const { storyId } = parseLifecycle(createRequest, raw);
    await this.authorize();
    const { story, stages } = await this.load(storyId);
    let executions: Execution[] = [];
    const action = await this.availability(
      { action: "create", fields: createFields },
      async () => {
        await this.capabilityChecker()("task.create");
        await this.requireModule(story);
        executions = await this.executionOptions(story);
        if (!executions.length)
          throw new BztError(
            "RULE_VIOLATION",
            "需求没有可用于创建任务的执行迭代。",
          );
      },
    );
    return {
      ok: true as const,
      story: {
        id: story.id,
        product: story.product,
        module: story.module ?? null,
        title: story.title,
        category: story.category ?? null,
        status: story.status,
        pri: story.pri ?? null,
      },
      module: story.module ?? null,
      pri: story.pri ?? null,
      stages: stages.map((id) => ({
        id,
        name: stageLabels[id],
        prefix: this.config.naming.taskPrefix[id],
      })),
      executions: executions.map(
        ({ id, name, begin, end, status }): ExecutionView => ({
          id,
          name,
          begin,
          end,
          status,
        }),
      ),
      actions: [action],
      completeness: "complete" as const,
      gaps: [],
      untrusted: true as const,
    };
  }

  private async storyCandidates({
    product,
    query,
    limit,
  }: {
    product: number | undefined;
    query: string;
    limit: number;
  }) {
    if (!["DM", "DS", "RM"].includes(this.role))
      throw new BztError("PERMISSION_DENIED", "当前职责无权创建常规任务。");
    const products = Object.entries(this.config.products).filter(
      ([id, entry]) =>
        (product === undefined || Number(id) === product) &&
        entry.enabled !== false &&
        !entry.probeOnly,
    );
    if (product !== undefined && !products.length)
      throw new BztError("PERMISSION_DENIED", "该产品未开放任务写入。");
    const gaps: { source: string; reason: string }[] = [];
    if (!products.length)
      gaps.push({
        source: "products",
        reason: "缺少可信产品配置，无法确认可创建任务的需求范围。",
      });
    const needle = query
      .normalize("NFKC")
      .trim()
      .toLowerCase()
      .replace(/^#/u, "");
    const matches = (id: number, title: string) =>
      String(id) === needle ||
      title.normalize("NFKC").toLowerCase().includes(needle);
    const items = new Map<
      number,
      {
        id: number;
        title: string;
        status: string;
        category: Story["category"];
        product: number;
        module: number;
        pri: number | null;
        untrusted: true;
      }
    >();
    let truncated = false;
    for (const [key] of products) {
      const productId = Number(key);
      let modules: Set<number>;
      try {
        modules = new Set(
          (await this.provider.listProductModules(productId))
            .filter(({ id, productId: owner }) => id > 0 && owner === productId)
            .map(({ id }) => id),
        );
      } catch (error) {
        if (error instanceof BztError && error.code === "AUTH_FAILED")
          throw error;
        gaps.push({
          source: `modules:${productId}`,
          reason: "模块目录读取失败。",
        });
        continue;
      }
      try {
        const page = await this.provider.listProductStories(productId);
        truncated ||= page.truncated;
        if (page.truncated)
          gaps.push({
            source: `stories:${productId}`,
            reason: "需求目录已截断。",
          });
        for (const story of page.items) {
          if (
            story.type !== "story" ||
            story.product !== productId ||
            story.deleted ||
            story.status !== "active" ||
            story.module == null ||
            !modules.has(story.module) ||
            !this.productAllowed(productId) ||
            !matches(story.id, story.title)
          )
            continue;
          if (!this.allowedStages(story).length) continue;
          items.set(story.id, {
            id: story.id,
            title: story.title,
            status: story.status,
            category: story.category ?? null,
            product: productId,
            module: story.module,
            pri: story.pri ?? null,
            untrusted: true,
          });
        }
      } catch (error) {
        if (error instanceof BztError && error.code === "AUTH_FAILED")
          throw error;
        gaps.push({
          source: `stories:${productId}`,
          reason: "需求目录读取失败。",
        });
      }
    }
    const rows = [...items.values()];
    return lifecycleCandidates(
      "story",
      rows.slice(0, limit),
      truncated || rows.length > limit,
      gaps,
    );
  }

  async candidates(raw: unknown) {
    const { storyId, kind, execution, product, query, limit } = parseLifecycle(
      candidateRequest,
      raw,
    );
    this.assertWritable();
    await this.authorize();
    if (kind === "story") {
      if (storyId !== undefined)
        throw new BztError(
          "INVALID_INPUT",
          "需求候选不需要再提供目标需求编号。",
        );
      return this.storyCandidates({ product, query, limit });
    }
    if (storyId === undefined)
      throw new BztError("MISSING_REQUIRED", "请先提供需求编号。", {
        missing: ["storyId"],
      });
    const { story, stages } = await this.load(storyId);
    if (kind === "stage") {
      const items = stages.map((id) => ({
        id,
        name: stageLabels[id],
        prefix: this.config.naming.taskPrefix[id],
      }));
      return lifecycleCandidates(
        kind,
        items.slice(0, limit),
        items.length > limit,
        [],
      );
    }
    const executions = await this.executionOptions(story);
    if (kind === "execution") {
      const items = executions.map(
        ({ id, name, begin, end, status }): ExecutionView => ({
          id,
          name,
          begin,
          end,
          status,
        }),
      );
      return lifecycleCandidates(
        kind,
        items.slice(0, limit),
        items.length > limit,
        [],
      );
    }
    if (execution === undefined)
      throw new BztError("MISSING_REQUIRED", "请先选择执行迭代。", {
        missing: ["execution"],
      });
    const target = executions.find(({ id }) => id === execution);
    if (!target)
      throw new BztError("NOT_FOUND", "目标执行不属于该需求或不可用。");
    const checkedModule = await this.requireModule(story);
    const team = await this.provider.getExecutionTeam(target.id);
    const allowed = new Set(this.allowedAssignees(story, checkedModule, team));
    const directory = new DirectoryService({
      provider: this.provider,
      config: this.config,
      clock: this.options.clock,
    });
    const result = await directory.catalogPeople(
      query,
      Number.MAX_SAFE_INTEGER,
      allowed,
    );
    const items = result.truncated ? [] : result.items;
    return lifecycleCandidates(
      kind,
      items.slice(0, limit),
      result.truncated || items.length > limit,
      result.gaps,
    );
  }

  async create(raw: unknown) {
    const request = parseLifecycle(contract.task_create, raw);
    const executor = await this.forWrite("task.create");
    const { story, stages } = await this.load(request.storyId);
    if (!stages.includes(request.stage))
      throw new BztError("PERMISSION_DENIED", "当前职责无权创建该阶段任务。");
    const checkedModule = await this.requireModule(story);
    const executions = await this.executionOptions(story);
    const execution = executions.find(({ id }) => id === request.execution);
    if (!execution)
      throw new BztError(
        "RULE_VIOLATION",
        "目标执行不属于该需求或当前不可用。",
      );
    if (execution.begin === null || execution.end === null)
      throw new BztError(
        "RULE_VIOLATION",
        "目标执行缺少起止日期，无法创建任务。",
      );
    const estStarted = request.estStarted ?? execution.begin;
    const deadline = request.deadline ?? execution.end;
    assertTaskDates(estStarted, deadline);
    const range = this.dateRangeIssue(execution, estStarted, deadline);
    if (range) throw new BztError("RULE_VIOLATION", range);
    const person = await this.assignee(
      story,
      checkedModule,
      execution,
      request.assignedTo,
    );
    const name = this.taskName(request.stage, request.name);
    const warnings = await this.duplicateWarnings(story, execution, name);
    const pri =
      story.pri != null && story.pri >= 1 && story.pri <= 4 ? story.pri : 3;
    const fields: OperationStep["fields"] = {
      execution: lifecycleField(request.execution, "user"),
      module: lifecycleField(checkedModule, "derived"),
      story: lifecycleField(story.id, "user"),
      name: lifecycleField(name, "derived"),
      title: lifecycleField(name, "derived"),
      type: lifecycleField(taskTypeByStage[request.stage], "derived"),
      assignedTo: lifecycleField(request.assignedTo, "user"),
      pri: lifecycleField(
        pri,
        story.pri != null && story.pri === pri ? "derived" : "default",
      ),
      estStarted: lifecycleField(
        estStarted,
        request.estStarted === undefined ? "default" : "user",
      ),
      deadline: lifecycleField(
        deadline,
        request.deadline === undefined ? "default" : "user",
      ),
      desc: lifecycleField(stageTag(request.stage), "derived"),
      ...(request.estimate === undefined
        ? {}
        : { estimate: lifecycleField(request.estimate, "user") }),
    };
    return executor.prepare(
      this.protectedPlan(
        {
          kind: "task_create",
          summary: `为需求 #${story.id} 在迭代 #${execution.id} 创建一条常规任务。`,
          steps: [
            {
              action: "task.create",
              type: "task",
              product: story.product,
              fields,
              cacheKeys: [`tasks:${execution.id}`, `story:${story.id}`],
            },
          ],
          affects: [`${person.account} ${person.realname}`.trim()],
          warnings,
        },
        [
          {
            type: "story",
            id: story.id,
            product: story.product,
            revision: storyRevision(story),
          },
        ],
      ),
    );
  }

  override async recheckAccess(plan: OperationPlan) {
    await this.authorizePlan(plan);
    if (
      plan.kind !== "task_create" ||
      plan.steps.length !== 1 ||
      plan.lifecycleTargets?.length !== 1
    )
      throw new BztError("PERMISSION_DENIED", "不支持此任务创建操作。");
    const target = plan.lifecycleTargets[0];
    const step = plan.steps[0];
    if (
      !target ||
      !step ||
      target.type !== "story" ||
      step.action !== "task.create"
    )
      throw new BztError("PERMISSION_DENIED", "不支持此任务创建操作。");
    const { story, module, stages } = await this.load(target.id);
    if (
      story.id !== target.id ||
      story.product !== target.product ||
      story.deleted ||
      storyRevision(story) !== target.revision
    )
      throw new BztError("PLAN_STALE", "需求在预检后已变化，请重新预检。");
    if (story.status !== "active")
      throw new BztError("PLAN_STALE", "需求状态已变化，请重新预检。");
    const checkedModule = await this.requireModule(story);
    const executionId = step.fields.execution?.value;
    const assignedTo = step.fields.assignedTo?.value;
    const estStarted = step.fields.estStarted?.value;
    const deadline = step.fields.deadline?.value;
    const stage = stageOf(step.fields.desc?.value);
    if (
      typeof executionId !== "number" ||
      typeof assignedTo !== "string" ||
      typeof estStarted !== "string" ||
      typeof deadline !== "string" ||
      stage === undefined
    )
      throw new BztError("PLAN_STALE", "任务创建计划不完整，请重新预检。");
    if (!stages.includes(stage))
      throw new BztError("PERMISSION_DENIED", "当前职责无权创建该阶段任务。");
    if (
      step.fields.story?.value !== story.id ||
      step.fields.module?.value !== module ||
      step.fields.type?.value !== taskTypeByStage[stage] ||
      step.fields.desc?.value !== stageTag(stage) ||
      step.fields.name?.value !== step.fields.title?.value ||
      typeof step.fields.name?.value !== "string" ||
      !step.fields.name.value.startsWith(this.config.naming.taskPrefix[stage])
    )
      throw new BztError(
        "PLAN_STALE",
        "任务创建计划与需求不一致，请重新预检。",
      );
    const executions = await this.executionOptions(story);
    const execution = executions.find(({ id }) => id === executionId);
    if (!execution)
      throw new BztError("PLAN_STALE", "目标执行已不可用，请重新预检。");
    assertTaskDates(estStarted, deadline);
    const range = this.dateRangeIssue(execution, estStarted, deadline);
    if (range) throw new BztError("PLAN_STALE", range);
    await this.assignee(story, checkedModule, execution, assignedTo);
  }
}
