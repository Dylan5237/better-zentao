import { icon } from "./meridian-icons.js";
import { previewSkeleton, receiptSkeleton } from "./daily-skeleton.js";
import { buildIntakeWizard } from "./intake-wizard.js";
import { beginSkeleton } from "./skeleton.js";
import { buildStoryBatchFields } from "./story-batch-fields.js";
import { buildLegacyWorkflowFields } from "./workflow-entity-fields.js";

const reviewDelayMs = 3000;
const contextBindingPattern = /^[0-9a-f]{32}$/u;
let nextFormInstanceSeq = 0;
const intakeDraftHints = new WeakMap();
const monthPattern = /^\d{4}-(?:0[1-9]|1[0-2])$/u;
const separator = /[\s,，、;；]+/u;
const origins = { user: "用户填写", default: "默认值", derived: "规则推导" };
const states = {
  confirmed: "已确认",
  partial: "部分完成",
  unknown: "结果待核对",
  not_executed: "未执行",
  failed: "执行失败",
  done: "已执行",
  skipped: "已跳过",
  pending: "待执行",
};
const objects = { story: "需求", task: "任务", comment: "备注", link: "关联" };
const actions = {
  "story.create": "创建需求",
  "story.create.design": "创建设计需求",
  "story.create.feedbackBy": "创建需求",
  "story.assign": "指派需求",
  "story.activate": "激活需求",
  "story.edit": "更新需求",
  "story.close": "关闭需求",
  "story.comment": "记录需求备注",
  "story.linkStory": "关联需求",
  "requirement.linkStory": "关联用户需求",
  "story.linkExecution": "关联执行",
  "story.edit.fields": "编辑需求字段",
  "story.change": "提交需求变更",
  "story.review": "登记审核结论",
  "story.submitReview": "提交需求送审",
  "story.unlinkStory": "解除需求关联",
  "requirement.unlinkStory": "解除用户需求关联",
  "story.reopen": "重开需求",
  "task.create": "创建任务",
  "task.close": "关闭任务",
  "task.edit": "更新任务",
  "task.assign": "指派任务",
  "task.start": "开始任务",
  "task.pause": "暂停任务",
  "task.restart": "继续任务",
  "task.cancel": "取消任务",
  "task.activate": "激活任务",
  "task.finish": "完成任务",
  "task.comment": "记录任务备注",
  "task.recordEffort": "登记人工工时",
  "task.create.subtask": "创建 L4 子任务",
};

function field(name, label, kind = "text", options = {}) {
  return { name, label, kind, ...options };
}

const required = { required: true };
const closeReasons = new Map([
  ["done", "已完成"],
  ["cancel", "已取消"],
  ["duplicate", "重复"],
  ["postponed", "延期"],
  ["willnotdo", "不做"],
]);

export function storyCloseReasonLabel(value) {
  return closeReasons.get(value) ?? value;
}

const storyId = field("storyId", "需求编号", "id", required);
const storyIds = field("storyIds", "需求编号", "ids", {
  required: true,
  placeholder: "多个编号用逗号或顿号分隔",
});
const notify = field("notify", "发送企微提醒", "checkbox", { value: true });
const months = { required: true, placeholder: "例如 2026-12 或 下月" };
const fromDesign = ({ mode }) => mode === "from_design";
const storyClose = ({ mode }) => mode === "story";
const cleanup = ({ mode }) => mode === "cleanup";
const decomposeStories = ({ template }) => template !== "subtasks";
const subtasks = ({ template }) => template === "subtasks";
const intakeModes = [
  ["standard", "常规提需"],
  ["pair", "设计态+运行态双建"],
  ["crossModule", "跨模块找后端"],
  ["backfilled", "急事先做后补录"],
];
const channels = [
  ["wecom", "企微"],
  ["meeting", "会议"],
  ["zentao", "禅道"],
  ["verbal", "口头"],
  ["other", "其他"],
];
const businessFeedback = [
  field("product", "产品名称或编号", "text", required),
  field("module", "功能模块", "text", required),
  field("intake.channel", "反馈渠道", "select", {
    choices: [
      ["", "选择反馈渠道"],
      ["wecom", "企微沟通"],
      ["meeting", "业务评审会"],
      ["other", "邮件或客户反馈"],
      ["verbal", "口头反馈"],
    ],
    required: true,
  }),
  field("title", "一句话诉求简述", "text", {
    ...required,
    full: true,
    placeholder: "例如：运营导出审批清单时希望能按二级部门筛选…",
  }),
  field("spec.background", "具体场景与期望效果（可选）", "textarea", {
    full: true,
    placeholder: "描述现在遇到什么不便、希望达到什么效果…",
  }),
  field("spec.scope", "本次实现范围", "textarea", {
    ...required,
    full: true,
    advanced: true,
  }),
  field("verify", "验收标准", "textarea", {
    ...required,
    full: true,
    advanced: true,
  }),
];
const whenIntake =
  (mode) =>
  ({ intakeMode }) =>
    intakeMode === mode;
const paired = whenIntake("pair");
const crossModule = whenIntake("crossModule");
const backfilled = whenIntake("backfilled");

const stages = [
  ["design", "设计"],
  ["review", "评审"],
  ["handoff", "传递"],
  ["dev", "研发"],
  ["interface", "接口"],
  ["test", "测试"],
  ["acceptance", "验收"],
  ["delivery", "交付"],
];
const stageFields = stages.flatMap(([stage, label], index) => {
  const when = ({ template }) =>
    template === "next_stage" ||
    (template === "design" && index < 3) ||
    (template === "feature" && index >= 3);
  const options = { when, advanced: true };
  return [
    field(`assignees.${stage}`, `${label}负责人`, "text", options),
    field(`dates.${stage}.estStarted`, `${label}预计开始`, "date", options),
    field(`dates.${stage}.deadline`, `${label}截止日期`, "date", options),
    field(`estimates.${stage}`, `${label}预计工时`, "hours", options),
  ];
});

const forms = {
  create_story: [
    field("product", "产品名称或编号", "text", required),
    field("module", "模块路径或编号", "text", required),
    field("category", "需求推进路径", "segments", {
      choices: [
        ["", "按规范推荐"],
        ["design", "先走设计（设计类）"],
        ["feature", "直接研发（研发类）"],
      ],
      full: true,
    }),
    field("plan", "计划月份 / L3 计划", "text", {
      placeholder: "自动匹配本月计划，或填 2026-12 / 计划编号",
    }),
    field("version", "目标版本标签", "text", {
      placeholder: "暂不绑定版本",
    }),
    field("title", "需求标题", "text", {
      ...required,
      full: true,
      placeholder: "用清晰的结果描述诉求…",
    }),
    field("feedbackBy", "提出人 / 反馈者"),
    field("intake.channel", "来源渠道", "select", {
      choices: [["", "选择渠道"], ...channels],
    }),
    field("requirementId", "关联用户需求编号（可选）", "id", {
      full: true,
      placeholder: "可从待关联清单带入",
    }),
    field("pair.product", "配对产品名称或编号", "text", {
      ...required,
      when: paired,
    }),
    field("pair.module", "配对模块路径或编号", "text", {
      ...required,
      when: paired,
    }),
    field("pair.plan", "配对产品计划", "text", {
      placeholder: "自动匹配本月计划，或填月份 / 计划编号",
      when: paired,
    }),
    field("derivesFrom", "触发源需求编号", "id", {
      when: crossModule,
      placeholder: "可选：填写触发本次跨模块依赖的原需求编号",
    }),
    field("backfilled.actualStartedAt", "研发实际开始日期", "date", {
      ...required,
      full: true,
      when: backfilled,
    }),
    field("spec.background", "背景与目标", "textarea", {
      full: true,
      advanced: true,
      placeholder: "说明业务背景与要解决的核心问题…",
    }),
    field("spec.scope", "本次实现范围", "textarea", {
      ...required,
      full: true,
      placeholder: "写清本次要做的工作…",
    }),
    field("spec.notInScope", "本次不做什么（排除边界）", "text", {
      full: true,
      placeholder: "可选：明确本期排除边界，减少返工",
    }),
    field("spec.designRef.doc", "设计文档（可选）", "text", {
      placeholder: "如：《权限系统架构详设》",
    }),
    field("spec.designRef.section", "设计文档章节", "text", {
      placeholder: "章节（如 §3.2）",
    }),
    field("spec.designRef.version", "设计文档版本", "text", { advanced: true }),
    field("verify", "验收标准", "textarea", {
      ...required,
      full: true,
      placeholder: "写清可验证、可测量的完成标准…",
    }),
    field("pri", "优先级", "priority", {
      choices: [
        ["", "按规范默认"],
        ["1", "1"],
        ["2", "2"],
        ["3", "3"],
        ["4", "4"],
      ],
      advanced: true,
    }),
    field("maintainer", "状态维护人", "text", { advanced: true }),
    field("assignTo", "指派给", "text", { advanced: true }),
    field("pair.title", "配对需求标题（可选，留空共享主标题）", "text", {
      full: true,
      when: paired,
      placeholder: "留空则与主需求使用相同标题",
    }),
    field("intake.rawText", "反馈原话", "textarea", { advanced: true }),
  ],
  import_stories: [],
  assign_story: [
    storyIds,
    field("to", "接收人姓名或账号", "text", required),
    field("comment", "指派说明", "textarea"),
    notify,
  ],
  handoff_story: [
    storyId,
    field("mode", "移交方式", "select", {
      choices: [
        ["from_design", "由设计需求生成研发需求"],
        ["activate", "激活现有需求并移交"],
      ],
    }),
    field("receiver", "研发接收人姓名或账号"),
    field("comment", "移交说明", "textarea"),
    notify,
    field("feature.product", "目标产品", "text", {
      when: fromDesign,
      advanced: true,
    }),
    field("feature.module", "目标模块", "text", {
      when: fromDesign,
      advanced: true,
    }),
    field("feature.title", "研发需求标题", "text", {
      when: fromDesign,
      advanced: true,
    }),
    field("feature.scope", "研发实现范围", "textarea", {
      when: fromDesign,
      advanced: true,
    }),
    field("feature.designRef.doc", "设计文档", "text", {
      when: fromDesign,
      advanced: true,
    }),
    field("feature.designRef.section", "设计文档章节", "text", {
      when: fromDesign,
      advanced: true,
    }),
    field("feature.designRef.version", "设计文档版本", "text", {
      when: fromDesign,
      advanced: true,
    }),
  ],
  decompose_stories: [
    { ...storyIds, when: decomposeStories },
    field("execution", "所属执行名称或编号", "text", {
      when: decomposeStories,
    }),
    field("taskId", "父任务编号", "id", { when: subtasks, required: true }),
    notify,
    ...stageFields,
    ...["interface", "delivery"].map((stage) =>
      field(
        `include.${stage}`,
        stage === "interface" ? "接口阶段" : "交付阶段",
        "triState",
        {
          when: ({ template }) =>
            template === "feature" || template === "next_stage",
          choices: [
            ["", "按规范判断"],
            ["yes", "需要"],
            ["no", "不需要"],
          ],
          advanced: true,
        },
      ),
    ),
  ],
  reschedule_story: [
    storyIds,
    field("toMonth", "目标月份", "month", months),
    field("reason", "挪月原因", "textarea", required),
    field("moveTasks", "同时调整未完成任务", "checkbox"),
  ],
  close_stories: [
    field("mode", "关闭方式", "select", {
      choices: [
        ["story", "关闭指定需求"],
        ["cleanup", "查看待关闭任务"],
      ],
    }),
    { ...storyIds, when: storyClose },
    field("closedReason", "关闭原因", "select", {
      when: storyClose,
      choices: [["", "选择关闭原因"], ...closeReasons],
      required: true,
    }),
    field("comment", "关闭说明", "textarea", {
      when: ({ mode, closedReason }) =>
        mode === "story" && Boolean(closedReason) && closedReason !== "done",
      required: true,
    }),
    field("cleanup.scope.team", "团队", "text", { when: cleanup }),
    field("cleanup.scope.execution", "执行名称或编号", "text", {
      when: cleanup,
    }),
    field("cleanup.scope.beforeMonth", "截止月份", "month", {
      when: cleanup,
      placeholder: months.placeholder,
    }),
    field("cleanup.classes", "任务类别", "classes", {
      when: cleanup,
      placeholder: "例如 A、B",
    }),
    field("cleanup.reason", "清理原因", "textarea", { when: cleanup }),
  ],
  set_story_meta: [
    storyId,
    field("waiver.reason", "R13 发布门禁例外原因", "textarea", required),
  ],
};

function fieldsFor(tool, role) {
  if (tool === "decompose_stories") {
    const choices =
      role === "RM"
        ? [
            ["feature", "研发需求拆解"],
            ["next_stage", "补齐缺失阶段"],
            ["subtasks", "创建子任务"],
            ["design", "设计需求拆解"],
          ]
        : [["design", "设计需求拆解"]];
    return [
      field("template", "拆解模板", "select", { choices }),
      ...forms[tool],
    ];
  }
  if (tool === "close_stories") {
    // 只展示当前职责能用的关闭方式：历史任务清理仅 RM；服务端仍会复检。
    const modes =
      role === "RM"
        ? [
            ["story", "关闭指定需求"],
            ["cleanup", "查看待关闭任务"],
          ]
        : [["story", "关闭指定需求"]];
    return forms[tool].map((spec) =>
      spec.name === "mode" ? { ...spec, choices: modes } : spec,
    );
  }
  return forms[tool];
}

function fieldError(message, fieldName) {
  return Object.assign(new Error(message), { fieldName });
}

function valueOf(spec, control) {
  if (spec.kind === "checkbox") return control.checked;
  const value = control.value.trim();
  if (!value) {
    if (spec.required) throw fieldError(`请填写${spec.label}。`, spec.name);
    return undefined;
  }
  if (spec.choices && !spec.choices.some(([choice]) => choice === value)) {
    throw fieldError(`请选择有效的${spec.label}。`, spec.name);
  }
  if (spec.kind === "id" || spec.kind === "ids") {
    const values = spec.kind === "ids" ? value.split(separator) : [value];
    const ids = values
      .filter(Boolean)
      .map((id) => (/^\d+$/u.test(id) ? Number(id) : 0));
    if (
      ids.length === 0 ||
      ids.length > 100 ||
      ids.some((id) => !Number.isSafeInteger(id) || id < 1)
    ) {
      throw fieldError("请输入 1 至 100 个有效的正整数编号。", spec.name);
    }
    return spec.kind === "id" ? ids[0] : [...new Set(ids)];
  }
  if (spec.kind === "hours") {
    const hours = Number(value);
    if (!Number.isFinite(hours) || hours < 0)
      throw fieldError("预计工时应为非负数字。", spec.name);
    return hours;
  }
  if (
    spec.kind === "month" &&
    !monthPattern.test(value) &&
    !["本月", "下月", "上月"].includes(value)
  ) {
    throw fieldError(
      "请输入 YYYY-MM 格式的月份，或填写本月、下月、上月。",
      spec.name,
    );
  }
  if (spec.kind === "classes") {
    const classes = [...new Set(value.split(separator).filter(Boolean))];
    if (classes.some((entry) => !["A", "B", "C"].includes(entry)))
      throw fieldError("任务类别可选 A、B、C。", spec.name);
    return classes;
  }
  if (spec.kind === "triState") return value === "yes";
  if (spec.kind === "priority") return Number(value);
  return value;
}

function setValue(object, name, value) {
  const keys = name.split(".");
  const final = keys.pop();
  let target = object;
  for (const [index, key] of keys.entries()) {
    target[key] ??= /^\d+$/u.test(keys[index + 1] ?? final) ? [] : {};
    target = target[key];
  }
  target[final] = value;
}

function selectedIntakeMode(input) {
  if (input?.pair) return "pair";
  if (input?.crossModule) return "crossModule";
  if (input?.backfilled) return "backfilled";
}

function adorn(node, name, size = 14) {
  if (node.ownerDocument.createElementNS)
    node.prepend(icon(name, size, node.ownerDocument));
}

function catalogEntries(intakeCatalog) {
  return (intakeCatalog?.products ?? []).flatMap((product) =>
    product.modules.map((module) => ({
      key: `${product.id}:${module.id}`,
      product,
      module,
    })),
  );
}

function buildForm(make, tool, role, initial, options) {
  const isIntake = tool === "create_story";
  const intakePolicy = options.intakePolicy;
  const simple =
    isIntake &&
    role === "FB" &&
    options.intakePage &&
    options.intakeVariant !== "standard";
  const intakePage = isIntake && options.intakePage;
  const wizardMode = Boolean(intakePage && !simple);
  const choices = intakeModes.filter(([mode]) =>
    intakePolicy?.modes
      ? intakePolicy.modes.includes(mode)
      : mode === "standard" ||
        ["DM", "DS"].includes(role) ||
        (role === "RD" && mode !== "pair"),
  );
  const defaultIntakeMode = "standard";
  const requestedMode =
    options.intakeMode ?? selectedIntakeMode(initial) ?? defaultIntakeMode;
  let intakeMode = choices.some(([mode]) => mode === requestedMode)
    ? requestedMode
    : defaultIntakeMode;
  let draftOrigin = initial;
  let batch = false;
  let completing = false;
  let locked = false;
  let wizard = null;
  let entityFields;
  const form = make(
    "form",
    "",
    isIntake
      ? `write-form daily-intake-form${wizardMode ? " is-wizard" : ""}`
      : "write-form",
  );
  form.noValidate = true;
  const fieldset = make("fieldset", "", "write-fieldset");
  if (intakePage) fieldset.className += " intake-form-body";
  const grid = make("div", "", "form-grid");
  const details = make("details");
  details.append(make("summary", simple ? "提交所需补充内容" : "补充信息"));
  const extra = make("div", "", "form-grid");
  details.append(extra);
  const fields = [];
  const settings = [];
  const manualCatalog = new Set();
  const catalog = intakePage ? [] : catalogEntries(options.intakeCatalog);

  // ==================== 当前会话受信提需目录（CR-009 §12） ====================
  // 产品/模块/计划/人员/需求全部经 /api/intake/candidates 从已认证会话读取；
  // 本地 intakeCatalog 仅保留给非提需表单的历史路径，不参与实体选择或授权。
  const useDirectory =
    isIntake && (intakePage || typeof options.loadCandidates === "function");
  const canManageAssignment =
    intakePolicy?.canManageAssignment ?? ["DM", "DS"].includes(role);
  const widgets = new Map();
  const groups = new Map(
    ["", "pair."].map((prefix) => [prefix, { month: "", resolveSeq: 0 }]),
  );
  const preparedCandidates = new Map();
  const rawField = (name) => locate(name)?.control.value.trim() ?? "";
  const fieldPrefix = (name) => (name.startsWith("pair.") ? "pair." : "");
  const manualChanges = new Map();
  const optionFor = (value, label) => {
    const option = make("option", label);
    option.value = value;
    return option;
  };

  async function requestCandidates(input, month) {
    if (!options.loadCandidates) throw new Error("当前入口无法读取授权目录。");
    const result = await options.loadCandidates(input, {
      signal: options.signal,
      ...(month ? { month } : {}),
    });
    if (!result || result.ok !== true) throw new Error("未取得授权目录。");
    if (result.completeness !== "complete") {
      const reason = result.gaps
        ?.map((gap) => gap.reason)
        .filter(Boolean)
        .join("、");
      throw new Error(`读取不完整${reason ? "：" + reason : "，请重试。"}`);
    }
    return result;
  }

  function candidateSelection(prefix = "") {
    const group = groups.get(prefix);
    return {
      product: widgets.get(prefix + "product")?.selected,
      module: widgets.get(prefix + "module")?.selected,
      plan: widgets.get(prefix + "plan")?.selected,
      month: group.month,
      resolve: group.resolve,
      resolveError: group.resolveError,
    };
  }

  function sharedAssignment(w) {
    return ["maintainer", "assignTo"].includes(w.name);
  }

  function queryFor(widget, query, context) {
    const { kind, prefix, name } = widget;
    const product = context
      ? context[prefix + "product"]
      : rawField(prefix + "product");
    const module = context
      ? context[prefix + "module"]
      : rawField(prefix + "module");
    return {
      kind,
      ...(kind !== "product" && product ? { product } : {}),
      ...(["plan", "person", "story", "requirement", "resolve"].includes(
        kind,
      ) && module
        ? { module }
        : {}),
      ...(kind === "person" ? { purpose: name } : {}),
      ...(intakeMode === "pair" && sharedAssignment(widget)
        ? {
            pairProduct: context
              ? context["pair.product"]
              : rawField("pair.product"),
            pairModule: context
              ? context["pair.module"]
              : rawField("pair.module"),
          }
        : {}),
      ...(query ? { query } : {}),
    };
  }

  function idOf(item) {
    return String(item.account ?? item.id);
  }

  function exactCandidate(items, value, truncated = false) {
    const text = String(value).trim();
    const byId = items.find((item) => idOf(item) === text);
    if (byId) return byId;
    if (truncated) return;
    const byName = items.filter(
      (item) =>
        !item.ambiguous &&
        [item.realname, item.name, item.path, item.title].includes(text),
    );
    return byName.length === 1 ? byName[0] : undefined;
  }

  function dependenciesReady(widget) {
    if (widget.kind === "product" || widget.name === "feedbackBy") return true;
    if (!rawField(widget.prefix + "product")) return false;
    if (
      intakeMode === "pair" &&
      sharedAssignment(widget) &&
      !rawField("pair.module")
    )
      return false;
    if (["plan", "person"].includes(widget.kind))
      return Boolean(rawField(widget.prefix + "module"));
    return true;
  }

  function resultLabel(item) {
    if (item.kind === "person") return `${item.realname}（${item.account}）`;
    if (["story", "requirement"].includes(item.kind))
      return `#${item.id} ${item.title}`;
    return item.path ?? item.name ?? item.title;
  }

  function clearWidget(w, notice = "") {
    if (!w) return;
    w.seq++;
    w.busy = false;
    w.error = "";
    w.message = notice;
    w.items = [];
    w.truncated = false;
    w.selected = undefined;
    w.pending = "";
    w.query = "";
    w.external = false;
    if (w.kind !== "version") w.control.value = "";
    if (w.search) w.search.value = "";
    if (w.filter) w.filter.value = "";
    w.refresh();
  }

  function choose(w, item, notice = "") {
    w.selected = item;
    w.pending = "";
    w.external = false;
    w.query = "";
    w.control.value = item ? idOf(item) : "";
    w.message = notice;
    if (w.search) {
      w.items = [];
      w.search.value = item ? resultLabel(item) : "";
    }
    w.refresh();
  }

  async function loadWidget(w, wanted = "", query = "") {
    if (!w || !dependenciesReady(w)) return;
    const token = ++w.seq;
    const originalValue = w.control.value;
    w.error = "";
    w.busy = true;
    w.pending = wanted;
    w.query = query;
    w.refresh();
    try {
      const result = await requestCandidates(
        queryFor(w, query),
        groups.get(w.prefix).month,
      );
      if (token !== w.seq || options.signal?.aborted) return;
      w.items = result.items ?? [];
      w.truncated = Boolean(result.truncated) || w.items.length >= 30;
      if (wanted) {
        let item = exactCandidate(w.items, wanted, w.truncated);
        if (!item && w.truncated && !query) {
          const exact = await requestCandidates(
            queryFor(w, String(wanted)),
            groups.get(w.prefix).month,
          );
          if (token !== w.seq || options.signal?.aborted) return;
          item = exactCandidate(exact.items, wanted, exact.truncated);
          if (item) w.items.push(item);
        }
        if (item) choose(w, item);
        else {
          w.selected = undefined;
          w.control.value = "";
          if (w.search) w.search.value = "";
          w.pending = "";
          w.message = "原选择在当前归属下不可用，请重新选择。";
        }
      }
      if (
        !w.selected &&
        !w.truncated &&
        !query &&
        w.items.length === 1 &&
        ["product", "module"].includes(w.kind) &&
        w.autoContext !== candidateContext(w)
      ) {
        choose(
          w,
          w.items[0],
          wanted ? "原选择已失效，已选当前唯一候选。" : "已自动选择唯一候选。",
        );
      }
    } catch (error) {
      if (token !== w.seq) return;
      w.items = [];
      w.error = error.message || "候选目录暂不可用";
    } finally {
      if (token === w.seq) {
        w.busy = false;
        if (w.control.value !== originalValue) {
          bumpDraftRevision(w.name);
          updateForm();
        } else sync();
      }
    }
  }

  async function resolveDefaults(prefix) {
    const group = groups.get(prefix);
    const token = ++group.resolveSeq;
    group.resolve = undefined;
    group.resolveError = "";
    group.resolving = false;
    const product = rawField(prefix + "product");
    const module = rawField(prefix + "module");
    if (!product || !module) return;
    group.resolving = true;
    sync();
    try {
      const plan = rawField(prefix + "plan");
      const result = await requestCandidates(
        {
          kind: "resolve",
          product,
          module,
          mode: intakeMode,
          ...(plan ? { plan } : {}),
        },
        group.month,
      );
      if (token !== group.resolveSeq || options.signal?.aborted) return;
      if (!result.resolve) throw new Error("未取得归属解析，请重试。");
      group.resolve = result.resolve;
    } catch (error) {
      if (token === group.resolveSeq) group.resolveError = error.message;
    } finally {
      if (token === group.resolveSeq) {
        group.resolving = false;
        sync();
      }
    }
  }

  // 修改上游时立即撤下旧值。待新目录返回后，保留其中仍合法的人工选择。
  async function refreshDependents(name, saved = {}) {
    const prefix = fieldPrefix(name);
    const group = groups.get(prefix);
    const productChanged = name === prefix + "product";
    const moduleChanged = name === prefix + "module";
    if (!productChanged && !moduleChanged) {
      if (name === prefix + "plan") await resolveDefaults(prefix);
      return;
    }
    const revision = (group.dependencyRevision =
      (group.dependencyRevision ?? 0) + 1);
    group.resolveSeq++;
    group.resolve = undefined;
    group.resolveError = "";
    group.resolving = false;
    const reload = [];
    const old = {};
    for (const w of widgets.values()) {
      const shared = prefix === "pair." && sharedAssignment(w);
      if (
        (!shared && w.prefix !== prefix) ||
        w.name === name ||
        w.kind === "product"
      )
        continue;
      if (w.kind === "module" && !productChanged) continue;
      if (w.kind === "version" && !productChanged && w.items.length) continue;
      if (w.external && w.name === "feedbackBy") continue;
      old[w.name] = saved[w.name] ?? (w.control.value || w.pending);
      clearWidget(w);
      w.pending = old[w.name];
      reload.push(w);
    }
    const module = widgets.get(prefix + "module");
    if (productChanged && rawField(name))
      await loadWidget(module, old[module.name]);
    if (revision !== group.dependencyRevision) return;
    await Promise.all(
      reload
        .filter((w) => w.kind !== "module")
        .map(async (w) => {
          const previous = old[w.name];
          if (!dependenciesReady(w)) {
            if (previous) w.message = "归属已变化，请在选择模块后重新核对。";
            return;
          }
          if (w.kind === "version") await loadWidget(w);
          else if (w.kind === "plan") {
            const monthValue = monthPattern.test(previous);
            if (monthValue) {
              group.month = previous;
              w.control.value = previous;
            }
            await loadWidget(w, monthValue ? "" : previous);
          } else if (previous) {
            await loadWidget(w, previous, previous);
          }
        }),
    );
    if (revision === group.dependencyRevision) await resolveDefaults(prefix);
    sync();
  }

  function editSelection(w, item) {
    w.seq++;
    w.busy = false;
    choose(w, item);
    w.autoContext = item ? undefined : candidateContext(w);
    groups.get(w.prefix).restoreSeq =
      (groups.get(w.prefix).restoreSeq ?? 0) + 1;
    markManualEdit(w.name);
    void refreshDependents(w.name);
    updateForm();
  }

  function candidateField(spec, kind, target, prefix = "") {
    const wrapper = make("div", "", "bzt-field intake-candidate-field");
    const label = make("label", spec.label);
    const control = make("input");
    control.type = "hidden";
    control.name = spec.name;
    const status = make("span", "", "intake-candidate-status");
    status.setAttribute("aria-live", "polite");
    const retry = make("button", "重试", "btn-ghost btn-xs");
    retry.type = "button";
    retry.hidden = true;
    const w = {
      kind,
      spec,
      name: spec.name,
      prefix,
      wrapper,
      label,
      control,
      status,
      retry,
      seq: 0,
      items: [],
      message: "",
      error: "",
      pending: "",
      query: "",
    };
    widgets.set(w.name, w);
    fields.push({ spec, wrapper, control });
    wrapper.append(label, control, status, retry);
    target.append(wrapper);
    retry.addEventListener("click", async () => {
      if (locked) return;
      if (
        groups.get(prefix).resolveError &&
        ["module", "plan"].includes(kind) &&
        !w.error
      )
        await resolveDefaults(prefix);
      else {
        const wanted = w.pending;
        await loadWidget(w, wanted, w.query);
        if (["product", "module", "plan"].includes(kind) && !w.error)
          await refreshDependents(w.name);
      }
    });
    return w;
  }

  function fieldStatus(w, message) {
    const group = groups.get(w.prefix);
    const resolveError =
      (w.kind === "plan" || (simple && w.kind === "module")) &&
      group.resolveError;
    w.retry.hidden = !(w.error || resolveError);
    w.retry.disabled = locked || w.busy;
    w.status.textContent = w.error
      ? `候选目录加载失败：${w.error}`
      : resolveError
        ? `归属解析失败：${resolveError}`
        : w.busy
          ? "正在读取候选…"
          : w.message || message;
  }

  function appendCandidateSelect(spec, kind, target, prefix = "") {
    const labels = { product: "产品", module: "模块", plan: "L3 计划" };
    const w = candidateField(
      { ...spec, label: (prefix ? "配对" : "") + labels[kind] },
      kind,
      target,
      prefix,
    );
    const picker = make("select", "", "bzt-input intake-candidate-select");
    picker.name = spec.name + ".picker";
    picker.setAttribute("aria-label", w.spec.label);
    const filter = make("input", "", "bzt-input intake-candidate-search");
    filter.type = "search";
    filter.name = w.name + ".filter";
    filter.placeholder = "输入名称或编号查找更多候选";
    filter.maxLength = 100;
    filter.setAttribute("aria-label", "搜索" + w.spec.label);
    w.filter = filter;
    filter.addEventListener("input", () => {
      if (!locked && dependenciesReady(w))
        void loadWidget(w, "", filter.value.trim());
    });
    w.label.append(picker);
    w.wrapper.append(filter);
    locate(w.name).focusControl = picker;
    const group = groups.get(prefix);
    if (kind === "plan") {
      const month = make("input", "", "bzt-input");
      month.type = "month";
      month.name = w.name + ".month";
      month.setAttribute("aria-label", "计划月份");
      const monthLabel = make("label", "计划月份（默认工作月）");
      monthLabel.append(month);
      w.wrapper.append(monthLabel);
      w.month = month;
      month.addEventListener("change", async () => {
        if (locked || !dependenciesReady(w)) return;
        const wanted = w.selected ? idOf(w.selected) : "";
        group.month = month.value;
        group.resolveSeq++;
        group.resolve = undefined;
        group.resolveError = "";
        clearWidget(w);
        w.control.value = group.month;
        markManualEdit(w.name);
        updateForm();
        await loadWidget(w, wanted);
        if (!w.selected) w.control.value = group.month;
        await resolveDefaults(prefix);
      });
    }
    w.refresh = () => {
      const ready = dependenciesReady(w);
      picker.disabled = locked || !ready || w.busy || Boolean(w.error);
      const hint =
        kind === "product"
          ? "请选择归属产品"
          : kind === "module"
            ? ready
              ? "请选择模块"
              : "请先选择产品"
            : ready
              ? "按所选月份自动匹配 L3"
              : "请先选择产品与模块";
      filter.hidden = !w.truncated && !filter.value;
      filter.disabled = locked || !ready;
      const visible =
        w.selected && !w.items.some((item) => idOf(item) === idOf(w.selected))
          ? [w.selected, ...w.items]
          : w.items;
      picker.replaceChildren(
        optionFor("", hint),
        ...visible.map((item) => optionFor(idOf(item), resultLabel(item))),
      );
      picker.value = w.selected ? idOf(w.selected) : "";
      if (w.month) {
        w.month.value = group.month;
        w.month.disabled = locked || !ready;
      }
      fieldStatus(
        w,
        ready && !w.items.length && !w.busy
          ? kind === "plan"
            ? "本月无可选 L3 计划"
            : "无匹配候选"
          : w.truncated
            ? "可输入名称或编号查找更多候选。"
            : "",
      );
    };
    picker.addEventListener("change", () => {
      if (locked || picker.disabled) return;
      const item = w.items.find((item) => idOf(item) === picker.value);
      editSelection(w, item);
      if (kind === "plan" && !item && group.month) {
        w.control.value = group.month;
        void resolveDefaults(prefix);
      }
    });
    return w;
  }

  function appendCandidateVersion(spec, target, prefix = "") {
    const w = candidateField(spec, "version", target, prefix);
    const input = w.control;
    input.type = "text";
    input.className = "bzt-input";
    input.setAttribute("aria-label", spec.label);
    input.placeholder = spec.placeholder;
    const list = make("datalist");
    list.id = "intake-versions-" + (nextFormInstanceSeq + 1);
    input.setAttribute("list", list.id);
    w.label.append(input, list);
    w.refresh = () => {
      list.replaceChildren(
        ...w.items.map((item) => optionFor(item.value, item.value)),
      );
      fieldStatus(w, "自由版本标签，可参考当前产品的版本记录。");
    };
  }

  function appendCandidateSearch(spec, kind, target, settings = {}) {
    const w = candidateField(spec, kind, target);
    const search = make("input", "", "bzt-input intake-candidate-search");
    w.search = search;
    search.type = "search";
    search.name = spec.name + ".search";
    search.maxLength = 100;
    search.placeholder =
      kind === "person" ? "输入中文姓名或账号搜索" : "输入需求标题或编号搜索";
    search.setAttribute("aria-label", spec.label);
    locate(w.name).focusControl = search;
    const list = make("ul", "", "intake-candidate-results");
    const clear = make("button", "清除", "btn-ghost btn-xs");
    const external = make("button", "用作外部反馈者署名", "btn-ghost btn-xs");
    clear.type = external.type = "button";
    w.label.append(search);
    w.wrapper.append(list, clear);
    if (settings.external) w.wrapper.append(external);
    function cancel() {
      clearWidget(w);
      markManualEdit(w.name);
      updateForm();
    }
    clear.addEventListener("click", cancel);
    search.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !locked) {
        event.preventDefault();
        cancel();
      } else if (event.key === "Enter" && !locked) {
        event.preventDefault();
        list.querySelector?.("button")?.focus?.();
      }
    });
    search.addEventListener("input", () => {
      if (locked) return;
      const query = search.value.trim();
      clearWidget(w);
      search.value = query;
      markManualEdit(w.name);
      if (query) void loadWidget(w, "", query);
      updateForm();
    });
    external.addEventListener("click", () => {
      if (locked || !settings.external || !search.value.trim()) return;
      const text = search.value.trim();
      clearWidget(w, "已使用外部反馈者署名。");
      w.external = true;
      search.value = text;
      w.control.value = text;
      markManualEdit(w.name);
      updateForm();
    });
    let displayedItems = [];
    let buttonsDisabled;
    function refreshResults() {
      const disabled = Boolean(locked || w.busy);
      // 点击结果时，搜索框先发 change。候选没有变化时保留按钮和键盘焦点。
      if (
        disabled === buttonsDisabled &&
        displayedItems.length === w.items.length &&
        displayedItems.every((item, index) => item === w.items[index])
      )
        return;
      displayedItems = [...w.items];
      buttonsDisabled = disabled;
      list.replaceChildren(
        ...w.items.map((item) => {
          const row = make("li");
          const btn = make(
            "button",
            resultLabel(item),
            "intake-candidate-result-btn",
          );
          btn.type = "button";
          btn.disabled = disabled;
          if (kind === "person") btn.dataset.candidateAccount = item.account;
          else btn.dataset.candidateId = String(item.id);
          btn.addEventListener("click", () => {
            if (!locked && w.items.includes(item)) editSelection(w, item);
          });
          row.append(btn);
          return row;
        }),
      );
      list.hidden = !w.items.length;
    }
    w.refresh = () => {
      const ready = dependenciesReady(w);
      search.disabled = locked || !ready;
      clear.hidden = !search.value;
      clear.disabled = locked;
      external.disabled = locked || !search.value.trim() || Boolean(w.selected);
      refreshResults();
      fieldStatus(
        w,
        !ready
          ? "请先选择业务归属"
          : w.selected
            ? "已选目录候选"
            : w.query
              ? w.items.length
                ? w.items.length > 1
                  ? "多个匹配，请选择具体候选。"
                  : "请选择匹配的候选。"
                : "无匹配候选"
              : "",
      );
    };
    return w;
  }

  function directoryIssue() {
    if (!useDirectory) return;
    for (const w of widgets.values()) {
      if (w.spec.when && !w.spec.when({ intakeMode })) continue;
      const needsEntity =
        w.spec.required || w.pending || w.search?.value.trim();
      if (
        needsEntity &&
        (w.busy || w.error || (!w.selected && !w.external && w.kind !== "plan"))
      )
        return fieldError(
          w.error ||
            (w.busy
              ? "正在核对候选，请稍候。"
              : `请从候选中选择${w.spec.label}。`),
          w.name,
        );
    }
    for (const prefix of intakeMode === "pair" ? ["", "pair."] : [""]) {
      const g = groups.get(prefix);
      if (!g.resolve || g.resolving || g.resolveError)
        return fieldError(
          g.resolveError || "请等待业务归属解析。",
          prefix + "module",
        );
    }
  }

  function candidateContext(w, values) {
    return (
      JSON.stringify(queryFor(w, undefined, values)) +
      "/" +
      groups.get(w.prefix).month
    );
  }
  function preparedKey(w, value, values) {
    return w.name + "/" + candidateContext(w, values) + "/" + String(value);
  }
  function findCandidate(w, value) {
    const key = preparedKey(w, value);
    return preparedCandidates.has(key)
      ? preparedCandidates.get(key)
      : exactCandidate(
          [...(w.selected ? [w.selected] : []), ...w.items],
          value,
          w.truncated,
        );
  }
  async function prepareAiProposal(proposal) {
    if (
      !useDirectory ||
      !proposal ||
      proposal.formId !== formInstanceId ||
      proposal.baseRevision !== draftRevision
    )
      return;
    const values = readRawFields();
    const patches = orderedPatches(proposal.patches ?? []);
    const resolved = new Map();
    for (const patch of patches) {
      const w = widgets.get(patch.field);
      if (!w || w.kind === "version" || w.control.disabled || !patch.value)
        continue;
      const input = queryFor(w, String(patch.value), values);
      if (
        ["module", "plan", "story", "requirement"].includes(w.kind) &&
        !input.product
      )
        continue;
      if (w.kind === "plan" && !input.module) continue;
      resolved.set(preparedKey(w, patch.value, values), undefined);
      try {
        const result = await requestCandidates(
          input,
          groups.get(w.prefix).month,
        );
        const item = exactCandidate(
          result.items,
          patch.value,
          result.truncated,
        );
        if (item) {
          resolved.set(preparedKey(w, patch.value, values), item);
          if (
            !values[w.name] &&
            !userEditedFields.has(w.name) &&
            patch.mode === "fill_empty"
          )
            values[w.name] = idOf(item);
        }
      } catch {
        // 目录不可用时保留人工选择；任何未验证实体均不能写入草稿。
      }
      if (proposal.baseRevision !== draftRevision || options.signal?.aborted)
        return;
    }
    preparedCandidates.clear();
    for (const [key, item] of resolved) preparedCandidates.set(key, item);
  }
  function orderedPatches(patches) {
    const rank = (field) =>
      ({ product: 0, module: 1, plan: 2 })[field.replace(/^pair\./, "")] ?? 3;
    return [...patches].sort((a, b) => rank(a.field) - rank(b.field));
  }
  function candidateValueAllowed(fieldName, value) {
    if (fieldName === "backfilled.actualStartedAt") return false;
    const entry = locate(fieldName);
    if (
      entry?.spec.choices &&
      !entry.spec.choices.some(([choice]) => choice === String(value))
    )
      return false;
    const w = widgets.get(fieldName);
    if (!w) return true;
    if (w.kind === "version")
      return /^v?\d+\.\d+\.\d+$/iu.test(String(value).trim());
    return dependenciesReady(w) && Boolean(findCandidate(w, value));
  }

  function updateForm() {
    sync();
    form.dispatchEvent?.(new Event("change", { bubbles: true }));
  }

  function segments(label, entries, read, select, full = false) {
    const group = make("div", "", `segmented-tabs${full ? " is-full" : ""}`);
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", label);
    const buttons = entries.map(([value, name]) => {
      const button = make("button", name, "seg-tab");
      button.type = "button";
      button.addEventListener("click", () => {
        if (locked || value === read()) return;
        select(value);
        updateForm();
      });
      group.append(button);
      return [value, button];
    });
    settings.push(() => {
      for (const [value, button] of buttons) {
        const selected = value === read();
        button.setAttribute("aria-pressed", String(selected));
        button.className = selected ? "seg-tab is-active" : "seg-tab";
        button.disabled = locked;
      }
    });
    return group;
  }

  function switchIntakeMode(mode) {
    if (mode === "batchImport" && !options.showBatch) return;
    const prevBatch = batch;
    const prevMode = intakeMode;
    batch = mode === "batchImport";
    if (!batch && choices.some(([value]) => value === mode)) intakeMode = mode;
    options.showBatch?.(batch);
    if (useDirectory && prevMode !== intakeMode) {
      if (prevMode === "pair") {
        for (const w of widgets.values()) if (w.prefix) clearWidget(w);
        void resolveDefaults("pair.");
      }
      if (prevMode === "crossModule") clearWidget(widgets.get("derivesFrom"));
      if (intakeMode === "pair") {
        const pairProduct = widgets.get("pair.product");
        void loadWidget(pairProduct).then(() => {
          if (pairProduct?.selected) return refreshDependents("pair.product");
        });
      }
      if (prevMode === "pair" || intakeMode === "pair")
        void refreshDependents("module");
      else void resolveDefaults("");
    }
    if (prevBatch !== batch || prevMode !== intakeMode) {
      bumpDraftRevision?.();
    }
  }

  if (wizardMode) {
    if (options.showBatch) {
      (options.modeBar ?? form).append(
        segments(
          "录入模式",
          [
            ["single", "单条提需向导"],
            ["batchImport", "批量导入草稿"],
          ],
          () => (batch ? "batchImport" : "single"),
          (value) =>
            switchIntakeMode(
              value === "batchImport" ? "batchImport" : intakeMode,
            ),
        ),
      );
    }
  } else if (isIntake && !simple) {
    const entries = options.showBatch
      ? [...choices, ["batchImport", "批量导入草稿"]]
      : choices;
    (options.modeBar ?? form).append(
      segments(
        "提需方式",
        entries,
        () => (batch ? "batchImport" : intakeMode),
        switchIntakeMode,
      ),
    );
  }

  const locate = (name) => fields.find(({ spec }) => spec.name === name);
  function matchingModule(prefix = "") {
    const selected = candidateSelection(prefix);
    if (selected.product && selected.module)
      return {
        key: `${selected.product.id}:${selected.module.id}`,
        product: selected.product,
        module: selected.module,
      };
    const productValue = locate(`${prefix}product`)?.control.value.trim() ?? "";
    const moduleValue = locate(`${prefix}module`)?.control.value.trim() ?? "";
    const matches = catalog.filter(
      ({ product, module }) =>
        [String(product.id), product.name].includes(productValue) &&
        [String(module.id), module.path].includes(moduleValue),
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  function appendCatalog(prefix, label, when, target = grid) {
    if (!catalog.length) return;
    const wrapper = make(
      "label",
      "",
      prefix ? "bzt-field is-full" : "bzt-field is-full",
    );
    const picker = make("select", "", "bzt-input");
    picker.name = `${prefix}catalog`;
    const placeholder = make("option", `请选择${label}`);
    placeholder.value = "";
    picker.append(placeholder);
    for (const { key, product, module } of catalog) {
      const option = make("option", `${product.name} / ${module.path}`);
      option.value = key;
      picker.append(option);
    }
    const manual = make("option", "手动填写");
    manual.value = "manual";
    picker.append(manual);
    const findFields = () => [
      locate(`${prefix}product`),
      locate(`${prefix}module`),
    ];
    wrapper.append(make("span", label), picker);
    target.append(wrapper);
    picker.addEventListener("change", () => {
      if (locked) return;
      if (picker.value === "manual") manualCatalog.add(prefix);
      else {
        manualCatalog.delete(prefix);
        const choice = catalog.find(({ key }) => key === picker.value);
        const [product, module] = findFields();
        product.control.value = choice ? String(choice.product.id) : "";
        module.control.value = choice ? String(choice.module.id) : "";
        markManualEdit?.(`${prefix}product`);
        markManualEdit?.(`${prefix}module`);
      }
      updateForm();
    });
    settings.push((selection) => {
      const [productField, moduleField] = findFields();
      const entry = matchingModule(prefix);
      const manuallyEntered =
        manualCatalog.has(prefix) ||
        (!entry &&
          Boolean(productField.control.value || moduleField.control.value));
      wrapper.hidden = when ? !when(selection) : false;
      picker.value = manuallyEntered ? "manual" : (entry?.key ?? "");
      if (!manuallyEntered) {
        productField.wrapper.hidden = true;
        moduleField.wrapper.hidden = true;
      }
    });
  }

  function appendField(spec, target = spec.advanced ? extra : grid) {
    const checkbox = spec.kind === "checkbox";
    const segmented = spec.kind === "segments";
    const wrapper = make(
      segmented ? "div" : "label",
      "",
      checkbox
        ? "check-label"
        : `bzt-field${spec.full ? " is-full" : ""}${spec.required ? " is-required" : ""}`,
    );
    const label = make("span", spec.label);
    const control = make(
      spec.choices && !segmented
        ? "select"
        : spec.kind === "textarea"
          ? "textarea"
          : "input",
      "",
      checkbox ? "bzt-checkbox" : "bzt-input",
    );
    control.name = spec.name;
    if (segmented) {
      control.type = "hidden";
      control.value = spec.choices[0][0];
      wrapper.append(
        label,
        control,
        segments(
          spec.label,
          spec.name === "category"
            ? spec.choices.filter(([value]) => value)
            : spec.choices,
          () => control.value,
          (value) => {
            control.value = value;
            markManualEdit?.(spec.name);
          },
          true,
        ),
      );
    } else if (spec.choices) {
      for (const [value, title] of spec.choices) {
        const option = make("option", title);
        option.value = value;
        control.append(option);
      }
      control.value = spec.choices[0][0];
    } else if (spec.kind !== "textarea") {
      control.type = checkbox
        ? "checkbox"
        : spec.kind === "date"
          ? "date"
          : spec.kind === "hours"
            ? "number"
            : "text";
      if (spec.kind === "hours") {
        control.min = "0";
        control.step = "any";
      }
      if (spec.kind === "id") control.inputMode = "numeric";
    }
    if (spec.placeholder) control.placeholder = spec.placeholder;
    if (spec.kind === "textarea")
      control.rows = simple && !spec.advanced ? 3 : 2;
    if (checkbox) {
      control.checked = spec.value === true;
      control.defaultChecked = control.checked;
      wrapper.append(control, label);
    } else if (!segmented) {
      wrapper.append(label, control);
    }
    fields.push({ spec, wrapper, control });
    target.append(wrapper);
  }

  const specs = simple ? businessFeedback : fieldsFor(tool, role);
  const specByName = (name) => specs.find((entry) => entry.name === name);
  if (wizardMode) {
    wizard = buildIntakeWizard({
      make,
      adorn,
      choices,
      getIntakeMode: () => intakeMode,
      setIntakeMode: (mode) => switchIntakeMode(mode),
      isLocked: () => locked,
      locate,
      matchingModule,
      appendFieldInto: (spec, target) => appendField(spec, target),
      appendCandidateSelectInto: appendCandidateSelect,
      appendCandidateSearchInto: appendCandidateSearch,
      appendCandidateVersionInto: appendCandidateVersion,
      getCandidateSelection: candidateSelection,
      directoryIssue,
      canManageAssignment,
      specByName,
      markManualEdit: (fieldName) => markManualEdit?.(fieldName),
      updateForm,
      onResetForm: () => resetForm(),
      onStepChange: () => {
        for (const update of draftSubscribers.values()) update?.();
      },
      onTriggerPreview: () => options.onTriggerPreview?.(),
      onClearPreview: () => options.onClearPreview?.(),
      hasValidPreview: () => Boolean(options.hasValidPreview?.()),
      hasActiveReceipt: () => Boolean(options.hasActiveReceipt?.()),
      inlineHost: options.inlineHost,
      call: options.call,
      canQuery: Boolean(options.canQuery),
      aiEnabled: Boolean(options.aiEnabled),
      onOpenStory: options.onOpenStory,
    });
  } else {
    const useCandidates = useDirectory;
    // 业务实体与自由文本共用原表单草稿、预检和回执。
    const entityFieldOptions = {
      make,
      tool,
      role,
      initial,
      options,
      mode: () => locate("mode")?.control.value,
      template: () => locate("template")?.control.value,
      account: options.account,
    };
    entityFields =
      buildStoryBatchFields(entityFieldOptions) ??
      buildLegacyWorkflowFields(entityFieldOptions);
    const alongsideCatalog = isIntake && !useCandidates && catalog.length > 0;
    if (alongsideCatalog) {
      appendCatalog("", simple ? "涉及平台与功能模块" : "产品与模块");
      if (!simple)
        appendField({
          ...specs.find(({ name }) => name === "category"),
          full: false,
        });
    }
    for (const spec of specs) {
      const entity = entityFields?.control(spec);
      if (entity) {
        fields.push({ spec, wrapper: entity.wrapper, control: entity.control });
        (spec.advanced ? extra : grid).append(entity.wrapper);
        continue;
      }
      if (useCandidates) {
        if (spec.name === "product") {
          appendCandidateSelect(spec, "product", grid, "");
          continue;
        }
        if (spec.name === "module") {
          appendCandidateSelect(spec, "module", grid, "");
          continue;
        }
        if (spec.name === "pair.product") {
          appendCandidateSelect(spec, "product", grid, "pair.");
          continue;
        }
        if (spec.name === "pair.module") {
          appendCandidateSelect(spec, "module", grid, "pair.");
          continue;
        }
        if (spec.name === "plan" || spec.name === "pair.plan") {
          const prefix = spec.name === "pair.plan" ? "pair." : "";
          appendCandidateSelect(spec, "plan", grid, prefix);
          continue;
        }
        if (spec.name === "version") {
          appendCandidateVersion(spec, grid, "");
          continue;
        }
        if (spec.name === "maintainer" || spec.name === "assignTo") {
          if (canManageAssignment) appendCandidateSearch(spec, "person", extra);
          continue;
        }
        if (spec.name === "requirementId") {
          appendCandidateSearch(spec, "requirement", extra);
          continue;
        }
        if (spec.name === "derivesFrom") {
          appendCandidateSearch(spec, "story", grid);
          continue;
        }
        if (spec.name === "feedbackBy") {
          appendCandidateSearch(spec, "person", grid, { external: true });
          continue;
        }
        appendField(spec);
        continue;
      }
      if (alongsideCatalog && spec.name === "category") continue;
      if (spec.name === "pair.product")
        appendCatalog("pair.", "配对产品与模块", paired);
      appendField(spec);
    }
  }

  const modeField = locate("mode")?.control;
  const closeReasonField = locate("closedReason")?.control;
  const templateField = locate("template")?.control;
  const children = make("div");
  const childRows = make("div");
  const addChild = make("button", "添加子任务", "btn-secondary btn-sm");
  addChild.type = "button";
  children.append(childRows, addChild);
  const routing = make("p", "", "form-footer-note");
  const missingScope = make("p", "请写清本次实现范围。", "field-warn is-full");
  const missingSection = make(
    "p",
    "R05 提醒：填写了设计文档名但未注明章节，请补充章节编号或标题。",
    "field-warn is-full",
  );
  const pairedNote = make(
    "div",
    "将为所选产品与配对产品生成草稿，关联方式以预览为准。",
    "bzt-alert tone-info",
  );
  if (intakePage && !simple && !wizardMode) {
    locate("spec.scope").wrapper.append(missingScope);
    grid.insertBefore?.(missingSection, locate("verify").wrapper);
  }
  const routeStrip =
    options.routeStrip ??
    (simple ? make("div", "", "intake-resolved-strip") : undefined);
  if (simple && !options.routeStrip) fieldset.append(routeStrip);
  const routeValues =
    routeStrip &&
    [
      "归属产品",
      "L3 月度计划",
      "草稿默认指派给（状态维护人 · N05）",
      "后续移交研发主管（接收人 · N10）",
    ].map((label) => {
      const cell = make("div", "", "routing-cell");
      const value = make("strong");
      cell.append(make("span", label), value);
      routeStrip.append(cell);
      return value;
    });

  function sync() {
    const selection = {
      mode: modeField?.value,
      closedReason: closeReasonField?.value,
      template: templateField?.value,
      intakeMode,
    };
    children.hidden =
      !subtasks(selection) || Boolean(entityFields?.subtaskMode);
    if (entityFields?.subtaskMode) submit.hidden = entityFields.subtaskMode();
    for (const { spec, wrapper, control } of fields) {
      const visible =
        !(simple && spec.advanced && !completing) &&
        (!spec.when || spec.when(selection));
      wrapper.hidden = !visible;
      control.disabled = locked || !visible;
      control.required = visible && spec.required === true;
    }
    for (const update of settings) update(selection);
    for (const widget of widgets.values()) widget.refresh();
    entityFields?.refresh();
    details.hidden = !fields.some(
      ({ spec, wrapper }) => spec.advanced && !wrapper.hidden,
    );
    if (wizardMode) {
      wizard?.sync();
      return;
    }
    if (isIntake) {
      const entry = matchingModule();
      routing.textContent = simple
        ? completing
          ? "补齐实际信息后，核对预览并提交草稿。"
          : "提交时先核对诉求内容。"
        : "预览会展示字段来源、计划、状态维护人与指派对象。";
      submitLabel = simple && !completing ? "提交诉求" : "预览并创建";
      if (!locked) updateSubmitLabel(submitLabel);
      if (routeValues) {
        const [product, plan, maintainer, receiver] = routeValues;
        product.textContent =
          entry?.product.name ??
          (locate("product").control.value || "请选择模块");
        plan.textContent =
          candidateSelection().resolve?.plan?.title ??
          (candidateSelection().resolve?.planState === "missing"
            ? "所选月份无匹配计划"
            : "待解析");
        maintainer.textContent =
          rawField("assignTo") ||
          rawField("maintainer") ||
          candidateSelection().resolve?.assignTo ||
          "待解析";
        receiver.textContent =
          candidateSelection().resolve?.receiver || "待解析";
      }
      if (!simple) {
        missingScope.hidden = Boolean(
          locate("spec.scope").control.value.trim(),
        );
        missingSection.hidden =
          !locate("spec.designRef.doc").control.value.trim() ||
          Boolean(locate("spec.designRef.section").control.value.trim());
        pairedNote.hidden = intakeMode !== "pair";
      }
    }
  }

  if (
    tool === "decompose_stories" &&
    role === "RM" &&
    !entityFields?.subtaskMode
  ) {
    let nextChild = 0;
    function appendChild() {
      const index = nextChild++;
      const group = make("fieldset", "", "filter-grid");
      group.append(make("legend", `子任务 ${index + 1}`));
      const start = fields.length;
      const options = { when: subtasks, required: true };
      appendField(
        field(`subtasks.${index}.name`, "子任务名称", "text", options),
        group,
      );
      appendField(
        field(`subtasks.${index}.assignTo`, "子任务负责人", "text", options),
        group,
      );
      appendField(
        field(`subtasks.${index}.deadline`, "子任务截止日期", "date", {
          when: subtasks,
        }),
        group,
      );
      appendField(
        field(`subtasks.${index}.estimate`, "子任务预计工时", "hours", {
          when: subtasks,
        }),
        group,
      );
      const rowFields = fields.slice(start);
      if (index > 0) {
        const remove = make("button", "移除子任务", "btn-ghost btn-sm");
        remove.type = "button";
        remove.addEventListener("click", () => {
          for (const entry of rowFields)
            fields.splice(fields.indexOf(entry), 1);
          group.remove();
          form.dispatchEvent(new Event("change"));
        });
        group.append(remove);
      }
      childRows.append(group);
      sync();
    }
    const rows = Array.isArray(initial?.subtasks) ? initial.subtasks.length : 0;
    for (let index = 0; index < Math.max(rows, 1); index++) appendChild();
    addChild.addEventListener("click", () => {
      appendChild();
      form.dispatchEvent(new Event("change"));
    });
    fieldset.append(grid, children, details);
  } else if (wizardMode) {
    // wizard.root 直接挂载到 form，避免 setLocked 时 fieldset.disabled 误禁用步骤 4 的回执操作按钮。
  } else {
    fieldset.append(grid, details);
  }
  let submitLabel = isIntake ? "预览并创建" : "生成预览";
  const submit = make("button", "", "btn-primary");
  function updateSubmitLabel(label) {
    submit.textContent = label;
    if (intakePage) adorn(submit, simple && !completing ? "Send" : "Sparkles");
  }
  updateSubmitLabel(submitLabel);
  submit.type = "submit";
  const footer = make(
    "div",
    "",
    intakePage ? "form-footer-bar" : "filter-actions",
  );
  if (isIntake) footer.append(routing);
  footer.append(submit);
  if (intakePage && !simple && !wizardMode) fieldset.append(pairedNote);
  if (simple)
    details.addEventListener("toggle", () => {
      if (completing) return;
      completing = details.open;
      if (completing) sync();
    });
  if (wizardMode) form.append(wizard.root);
  else form.append(fieldset, footer);
  for (const name of [
    "title",
    "spec.background",
    "spec.scope",
    "spec.designRef.doc",
    "spec.designRef.section",
    "product",
    "module",
    "plan",
    "pair.product",
    "pair.module",
    "pair.plan",
    "backfilled.actualStartedAt",
    "verify",
  ])
    locate(name)?.control.addEventListener("input", sync);
  form.addEventListener("change", sync);

  function apply(input) {
    if (input?.product != null || input?.module != null)
      manualCatalog.delete("");
    if (input?.pair?.product != null || input?.pair?.module != null)
      manualCatalog.delete("pair.");
    let advanced = false;
    for (const { spec, control } of fields) {
      const value = spec.name
        .split(".")
        .reduce((part, name) => part?.[name], input);
      if (value == null || (widgets.has(spec.name) && spec.name !== "version"))
        continue;
      if (spec.kind === "checkbox") control.checked = value === true;
      else if (Array.isArray(value)) control.value = value.join(", ");
      else if (spec.kind === "triState" && typeof value === "boolean")
        control.value = value ? "yes" : "no";
      else if (typeof value === "number" || typeof value === "string")
        control.value = String(value);
      advanced ||= spec.advanced === true;
    }
    sync();
    if (advanced) details.open = true;
  }

  async function restoreDirectory(input = {}) {
    if (!useDirectory) return;
    await Promise.all(
      [...groups.keys()].map(async (prefix) => {
        const group = groups.get(prefix);
        const seq = (group.restoreSeq = (group.restoreSeq ?? 0) + 1);
        const product = widgets.get(prefix + "product");
        if (!product || (prefix && intakeMode !== "pair")) return;
        const values = Object.fromEntries(
          [...widgets.values()]
            .filter((w) => w.prefix === prefix)
            .map((w) => [
              w.name,
              w.name.split(".").reduce((v, k) => v?.[k], input),
            ]),
        );
        const wanted = values[product.name];
        for (const w of widgets.values())
          if (
            w.prefix === prefix &&
            intakeDraftHints.get(input)?.cleared?.[w.name]
          )
            w.autoContext = intakeDraftHints.get(input).cleared[w.name];
        if (
          prefix === "" &&
          intakeDraftHints.get(input)?.externalFeedback &&
          widgets.has("feedbackBy")
        ) {
          const w = widgets.get("feedbackBy");
          w.external = true;
          w.control.value = String(values.feedbackBy ?? "");
          w.search.value = w.control.value;
        }
        groups.get(prefix).month =
          intakeDraftHints.get(input)?.months?.[prefix] ??
          groups.get(prefix).month;
        if (wanted == null && product.items.length) {
          if (Object.values(values).every((v) => v == null)) return;
        } else {
          const selected = product.selected;
          await loadWidget(
            product,
            wanted == null ? (selected ? idOf(selected) : "") : String(wanted),
          );
        }
        if (seq !== group.restoreSeq || options.signal?.aborted) return;
        if (
          wanted &&
          rawField(product.name) !== String(wanted) &&
          !product.selected
        )
          return;
        if (product.selected) await refreshDependents(product.name, values);
        else if (
          !prefix &&
          values.requirementId &&
          widgets.has("requirementId")
        ) {
          widgets.get("requirementId").pending = String(values.requirementId);
          widgets.get("requirementId").message =
            "请先选择归属产品，再核对关联需求。";
        }
      }),
    );
  }
  function readDraft() {
    const out = structuredClone(draftOrigin ?? {});
    for (const { spec, control } of fields) {
      if (spec.when && !spec.when({ intakeMode })) continue;
      const w = widgets.get(spec.name);
      setValue(
        out,
        spec.name,
        w?.pending || readControlValue({ spec, control }),
      );
    }
    intakeDraftHints.set(out, {
      cleared: Object.fromEntries(
        [...widgets.values()]
          .filter((w) => w.autoContext)
          .map((w) => [w.name, w.autoContext]),
      ),
      externalFeedback:
        widgets.get("feedbackBy")?.external ??
        intakeDraftHints.get(draftOrigin)?.externalFeedback,
      months: Object.fromEntries(
        [...groups].map(([key, g]) => [
          key,
          g.month || intakeDraftHints.get(draftOrigin)?.months?.[key] || "",
        ]),
      ),
    });
    return out;
  }

  function payload() {
    const issue = directoryIssue();
    if (issue) throw issue;
    const entityIssue = entityFields?.issue();
    if (entityIssue) throw entityIssue;
    const input = {};
    for (const { spec, control } of fields) {
      if (control.disabled) continue;
      const value = valueOf(spec, control);
      if (value !== undefined) setValue(input, spec.name, value);
    }
    if (input.subtasks) input.subtasks = input.subtasks.filter(Boolean);
    if (isIntake && crossModule({ intakeMode })) input.crossModule = true;
    if (isIntake && input.spec) input.spec.background ??= "";
    if (isIntake && input.intake?.channel && !input.intake.rawText)
      input.intake.rawText = [input.title, input.spec?.background]
        .filter(Boolean)
        .join("\n");
    if (isIntake && role === "FB") input.feedbackBy ??= options.account;
    if (useDirectory) {
      for (const prefix of intakeMode === "pair" ? ["", "pair."] : [""]) {
        // 只有人工选择计划或人工指定月份才作为用户输入提交；自动匹配的默认计划
        // 由服务端按 defaultMonth 重新解析并标为 default，避免预检显示“用户填写”。
        const selectedPlan = candidateSelection(prefix).plan;
        const rawPlan = rawField(prefix + "plan");
        if (selectedPlan) {
          setValue(input, prefix + "plan", idOf(selectedPlan));
        } else if (
          rawPlan &&
          (monthPattern.test(rawPlan) || /^\d+$/u.test(rawPlan))
        ) {
          setValue(input, prefix + "plan", rawPlan);
        }
      }
    }
    if (input.mode === "cleanup") {
      input.cleanup ??= {};
      input.cleanup.scope ??= {};
    }
    if (input.intake && (!input.intake.channel || !input.intake.rawText))
      throw new Error("请同时填写反馈渠道和反馈原话。");
    const ref = input.spec?.designRef ?? input.feature?.designRef;
    if (ref && (!ref.doc || !ref.section))
      throw new Error("请同时填写设计文档和章节。");
    if (tool === "set_story_meta") input.waiver.rule = "R13";
    return input;
  }

  function setLocked(value) {
    // 原生选择器先发 input，再发 change。撤销旧预览时保留控件中尚待 change 接收的新值。
    if (locked === value) {
      wizard?.sync();
      return;
    }
    locked = value;
    fieldset.disabled = value;
    submit.disabled = value;
    entityFields?.setLocked(value);
    sync();
  }

  function prefill(input) {
    if (locked) return false;
    const mode = selectedIntakeMode(input);
    if (choices.some(([value]) => value === mode)) intakeMode = mode;
    if (batch) {
      batch = false;
      options.showBatch?.(false);
    }
    apply(input);
    void restoreDirectory(input);
    wizard?.onExternalPrefill?.();
    updateForm();
    bumpDraftRevision?.();
    return true;
  }

  function resetForm() {
    form.reset?.();
    entityFields?.reset();
    draftOrigin = {};
    for (const group of groups.values()) {
      group.month = "";
      group.resolve = undefined;
      group.resolveError = "";
      group.resolveSeq++;
      group.dependencyRevision = (group.dependencyRevision ?? 0) + 1;
    }
    for (const w of widgets.values()) {
      w.autoContext = undefined;
      clearWidget(w);
    }
    preparedCandidates.clear();
    manualChanges.clear();
    void restoreDirectory();
    manualCatalog.clear();
    userEditedFields?.clear?.();
    aiFilledFields?.clear?.();
    if (aiUndoStack) aiUndoStack.length = 0;
    for (const entry of fields) setAiMarker?.(entry, false);
    draftRevision += 1;
    intakeMode = defaultIntakeMode;
    if (isIntake && !simple) locate("category").control.value = "";
    if (simple) {
      completing = false;
      details.open = false;
    }
    wizard?.onDraftReset?.();
    updateForm();
    emitDraftChange();
  }

  function prepareForm() {
    if (!simple || completing) return true;
    payload();
    completing = true;
    sync();
    details.open = true;
    return false;
  }

  function clearInvalid() {
    for (const { wrapper, control, focusControl } of fields) {
      focusControl?.removeAttribute?.("aria-invalid");
      wrapper.classList?.remove?.("is-invalid");
      control.removeAttribute?.("aria-invalid");
    }
  }
  function markInvalid(fieldName) {
    clearInvalid();
    if (!fieldName) return;
    if (wizardMode) wizard?.jumpToField?.(fieldName);
    const entry = locate(fieldName);
    if (!entry) return;
    if (entry.spec.advanced) details.open = true;
    entry.wrapper.classList?.add?.("is-invalid");
    (entry.focusControl ?? entry.control).setAttribute?.(
      "aria-invalid",
      "true",
    );
    entry.wrapper.scrollIntoView?.({ block: "nearest" });
    (entry.focusControl ?? entry.control).focus?.();
  }

  // CR-009 ADR-28：人工与 AI 共享的受控表单草稿状态（唯一实例 ID、目标对象绑定、版本号、手工编辑集合与精细化撤销栈）。
  const formInstanceId = `${tool}:${++nextFormInstanceSeq}`;
  let draftRevision = 1;
  const userEditedFields = new Set();
  const aiFilledFields = new Set();
  const aiUndoStack = [];
  const draftSubscribers = new Map();

  function emitDraftChange(changedField = null) {
    const snap = getDraftSnapshot();
    options.onDraftChange?.(snap, changedField);
    for (const listener of draftSubscribers.keys()) {
      listener(snap, changedField);
    }
  }

  function bumpDraftRevision(changedField = null) {
    draftRevision += 1;
    emitDraftChange(changedField);
  }

  function readTargetObjectId() {
    if (
      typeof options.targetObjectId === "number" &&
      Number.isInteger(options.targetObjectId) &&
      options.targetObjectId > 0
    ) {
      return options.targetObjectId;
    }
    const storyIdCtrl = locate("storyId")?.control;
    if (storyIdCtrl && !storyIdCtrl.disabled) {
      const n = Number.parseInt(String(storyIdCtrl.value ?? "").trim(), 10);
      if (Number.isInteger(n) && n > 0) return n;
    }
    const storyIdsCtrl = locate("storyIds")?.control;
    if (storyIdsCtrl && !storyIdsCtrl.disabled) {
      const parts = String(storyIdsCtrl.value ?? "")
        .split(/[\s,，]+/u)
        .filter(Boolean);
      if (parts.length === 1) {
        const n = Number.parseInt(parts[0], 10);
        if (Number.isInteger(n) && n > 0) return n;
      }
    }
    return undefined;
  }

  function readRawFields() {
    const out = {};
    for (const { spec, control } of fields) {
      if (control.disabled) continue;
      out[spec.name] =
        spec.kind === "checkbox"
          ? Boolean(control.checked)
          : String(control.value ?? "");
    }
    return out;
  }

  function readControlValue(entry) {
    return entry.spec.kind === "checkbox"
      ? Boolean(entry.control.checked)
      : String(entry.control.value ?? "");
  }

  function setAiMarker(entry, active) {
    entry.wrapper.classList?.toggle?.("is-ai-filled", active);
    const existing = entry.wrapper.querySelector?.(".ai-field-badge");
    if (active && !existing) {
      const label = entry.wrapper.querySelector?.("span");
      if (label) label.append(make("span", "AI 辅助填充", "ai-field-badge"));
    } else if (!active && existing) {
      existing.remove();
    }
  }

  function applyFieldRawValue(entry, rawValue, previousFields, verifiedItem) {
    const w = widgets.get(entry.spec.name);
    if (w && w.kind !== "version") {
      const item =
        verifiedItem ?? (rawValue ? findCandidate(w, rawValue) : undefined);
      w.seq++;
      w.busy = false;
      choose(w, item);
      if (
        item &&
        !w.search &&
        !w.items.some((option) => idOf(option) === idOf(item))
      ) {
        w.items.push(item);
        if (w.kind === "module") void loadWidget(w, idOf(item));
      }
      void refreshDependents(w.name, previousFields);
    } else if (entry.spec.kind === "checkbox") {
      entry.control.checked = rawValue === true;
    } else {
      entry.control.value = rawValue == null ? "" : String(rawValue);
    }
    if (entry.spec.advanced && rawValue) details.open = true;
  }

  function getDraftSnapshot() {
    const targetObjectId = readTargetObjectId();
    return {
      formId: formInstanceId,
      tool,
      ...(isIntake ? { intakeMode: simple ? "minimal" : intakeMode } : {}),
      ...(targetObjectId === undefined ? {} : { targetObjectId }),
      revision: draftRevision,
      fields: readRawFields(),
      userEditedFields: [...userEditedFields],
    };
  }

  function markManualEdit(fieldName) {
    const entry = locate(fieldName);
    if (!entry) return;
    // P1-7：用户主动编辑或主动清空字段均保留手工编辑标记，防止 AI 再次静默填回。
    userEditedFields.add(fieldName);
    manualChanges.set(fieldName, draftRevision + 1);
    aiFilledFields.delete(fieldName);
    setAiMarker(entry, false);
    bumpDraftRevision(fieldName);
  }

  for (const { spec, control } of fields) {
    const onUserEdit = () => markManualEdit(spec.name);
    control.addEventListener("input", onUserEdit);
    control.addEventListener("change", onUserEdit);
  }

  function applyAiPatch(proposal) {
    const currentTargetId = readTargetObjectId();
    const targetBound = [
      "assign_story",
      "reschedule_story",
      "handoff_story",
    ].includes(tool);
    const validBinding =
      typeof proposal?.contextBinding === "string" &&
      contextBindingPattern.test(proposal.contextBinding);
    if (
      locked ||
      !proposal ||
      proposal.formId !== formInstanceId ||
      proposal.tool !== tool ||
      proposal.baseRevision !== draftRevision ||
      (proposal.contextBinding !== undefined && !validBinding) ||
      (targetBound &&
        (!validBinding ||
          proposal.targetObjectId === undefined ||
          proposal.targetObjectId !== currentTargetId)) ||
      (proposal.targetObjectId !== undefined &&
        proposal.targetObjectId !== currentTargetId)
    ) {
      return {
        stale: true,
        applied: 0,
        conflicts: [],
        revision: draftRevision,
      };
    }
    const mutatedEntries = [];
    let applied = 0;
    const conflicts = [];
    for (const patch of orderedPatches(proposal.patches ?? [])) {
      const entry = locate(patch.field);
      if (!entry || entry.control.disabled) continue;
      if (!candidateValueAllowed(patch.field, patch.value)) {
        conflicts.push({
          field: patch.field,
          label: entry.spec.label,
          currentValue: String(readControlValue(entry)),
          proposedValue: String(patch.value),
          rawProposedValue: patch.value,
          blocked: true,
          rationale: "未能唯一匹配当前授权候选，请在表单中选择。",
        });
        continue;
      }
      const beforeValue = readControlValue(entry);
      const isCheckbox = entry.spec.kind === "checkbox";
      const currentVal = isCheckbox
        ? Boolean(beforeValue)
        : String(beforeValue).trim();
      const isEmpty = isCheckbox ? !currentVal : currentVal === "";
      const sameValue = isCheckbox
        ? currentVal === Boolean(patch.value)
        : String(currentVal) === String(patch.value);
      if (
        patch.mode === "fill_empty" &&
        isEmpty &&
        !userEditedFields.has(patch.field)
      ) {
        const beforeWasAi = aiFilledFields.has(patch.field);
        if (patch.field === "product" || patch.field === "module")
          manualCatalog.delete("");
        const dependencies = widgets.has(patch.field)
          ? readRawFields()
          : undefined;
        applyFieldRawValue(entry, patch.value);
        const aiValue = readControlValue(entry);
        aiFilledFields.add(patch.field);
        setAiMarker(entry, true);
        mutatedEntries.push({
          field: patch.field,
          dependencies,
          beforeValue,
          beforeWasAi,
          aiValue,
        });
        applied += 1;
      } else if (!sameValue) {
        conflicts.push({
          field: patch.field,
          label: entry.spec.label,
          currentValue: isCheckbox
            ? currentVal
              ? "是"
              : "否"
            : String(currentVal),
          proposedValue: isCheckbox
            ? patch.value === true
              ? "是"
              : "否"
            : String(patch.value),
          rawProposedValue: isCheckbox ? patch.value === true : patch.value,
          rationale: patch.rationale || "AI 建议优化该字段",
        });
      }
    }
    if (applied > 0) {
      // P1-7：撤销栈仅记录本次 AI 实际修改的字段快照，绝不回滚后续人工编辑字段。
      aiUndoStack.push({ revision: draftRevision, entries: mutatedEntries });
      draftRevision += 1;
      sync();
      form.dispatchEvent?.(new Event("change"));
      emitDraftChange();
    }
    return { stale: false, applied, conflicts, revision: draftRevision };
  }

  function acceptAiSuggestion(fieldName, value) {
    if (locked) return false;
    const entry = locate(fieldName);
    if (!entry || entry.control.disabled) return false;
    if (!candidateValueAllowed(fieldName, value)) return false;
    const beforeValue = readControlValue(entry);
    const beforeWasAi = aiFilledFields.has(fieldName);
    if (fieldName === "product" || fieldName === "module")
      manualCatalog.delete("");
    const w = widgets.get(fieldName);
    const dependencies = w ? readRawFields() : undefined;
    const beforeItem = w?.selected;
    const beforeContext = w ? candidateContext(w) : undefined;
    applyFieldRawValue(entry, value);
    const aiValue = readControlValue(entry);
    aiFilledFields.add(fieldName);
    setAiMarker(entry, true);
    aiUndoStack.push({
      revision: draftRevision,
      entries: [
        {
          field: fieldName,
          beforeValue,
          beforeWasAi,
          beforeItem,
          beforeContext,
          aiValue,
          dependencies,
        },
      ],
    });
    draftRevision += 1;
    sync();
    form.dispatchEvent?.(new Event("change"));
    // P1-7：传入具体 fieldName，只失效被采纳的该条冲突，保留其余待采纳建议。
    emitDraftChange(fieldName);
    return true;
  }

  function undoLastAiPatch() {
    if (locked || aiUndoStack.length === 0) return false;
    const frame = aiUndoStack.pop();
    let restored = 0;
    for (const item of [...frame.entries].reverse()) {
      const entry = locate(item.field);
      if (!entry || entry.control.disabled) continue;
      // P1-7：若该字段后续已被人工再编辑（不再持有 AI 写入值或已失去 AI 标记），跳过恢复以保护人工输入。
      if (
        !aiFilledFields.has(item.field) ||
        readControlValue(entry) !== item.aiValue
      ) {
        continue;
      }
      const w = widgets.get(item.field);
      const beforeItem =
        w && item.beforeContext === candidateContext(w)
          ? item.beforeItem
          : undefined;
      if (
        item.beforeValue &&
        !beforeItem &&
        !candidateValueAllowed(item.field, item.beforeValue)
      )
        continue;
      const restore = { ...item.dependencies };
      for (const [name, rev] of manualChanges)
        if (rev > frame.revision) delete restore[name];
      applyFieldRawValue(entry, item.beforeValue, restore, beforeItem);
      if (item.beforeWasAi) {
        aiFilledFields.add(item.field);
        setAiMarker(entry, true);
      } else {
        aiFilledFields.delete(item.field);
        setAiMarker(entry, false);
      }
      restored += 1;
    }
    draftRevision += 1;
    sync();
    form.dispatchEvent?.(new Event("change"));
    emitDraftChange();
    return restored > 0;
  }

  const draftBridge = {
    getDraftSnapshot,
    prepareAiProposal,
    applyAiPatch,
    acceptAiSuggestion,
    undoLastAiPatch,
    hasAiUndo: () => aiUndoStack.length > 0,
    getWizardMeta: () => wizard?.getMeta?.() ?? null,
    onExternalPrefill: () => wizard?.onExternalPrefill?.(),
    subscribe(listener, onStepChange) {
      draftSubscribers.set(listener, onStepChange);
      return () => draftSubscribers.delete(listener);
    },
  };

  apply(initial);
  void restoreDirectory(initial);
  form.addEventListener("input", clearInvalid);
  return {
    form,
    payload,
    readDraft,
    prefill,
    resetForm,
    setLocked,
    prepareForm,
    clearInvalid,
    markInvalid,
    draftBridge,
    wizard,
    wizardMode,
    selectIntakeMode(mode) {
      if (locked || simple) return;
      switchIntakeMode(mode);
      updateForm();
    },
  };
}

function buildBatchForm(make, options) {
  const form = make("form", "", "write-form daily-intake-form");
  form.noValidate = true;
  const fieldset = make("fieldset", "", "write-fieldset intake-form-body");
  const defaults = make("div", "", "form-grid");
  const rows = make("div", "", "import-rows-list");
  const footer = make("div", "", "form-footer-bar");
  const add = make("button", "添加一行", "btn-secondary btn-xs");
  const submit = make("button", "预览并批量导入", "btn-primary");
  const count = make("span", "", "form-footer-note");
  add.type = "button";
  adorn(add, "Plus", 12);
  submit.type = "submit";
  adorn(submit, "Sparkles");
  fieldset.append(defaults, rows);
  footer.append(add, count, submit);
  form.append(fieldset, footer);
  const entries = [];
  let nextRow = 0;
  let locked = false;

  function control(parent, name, label, placeholder = "", choices) {
    const wrap = make("label", "", "bzt-field");
    const input = make(choices ? "select" : "input", "", "bzt-input");
    input.name = name;
    input.placeholder = placeholder;
    for (const [value, text] of choices ?? []) {
      const option = make("option", text);
      option.value = value;
      input.append(option);
    }
    wrap.append(make("span", label), input);
    parent.append(wrap);
    return { wrap, input };
  }
  const { input: version } = control(
    defaults,
    "batch.version",
    "批次目标版本（N04）",
    "暂不绑定版本",
  );
  const { input: channel } = control(
    defaults,
    "batch.channel",
    "统一来源渠道（N01）",
    "",
    [["", "批量导入"], ...channels],
  );

  function directoryField(parent, name, label, kind, parentProduct) {
    const hint = "请选择" + label;
    const group = make("div", "", "bzt-field");
    parent.append(group);
    const { input } = control(group, name, label, "", [["", hint]]);
    const search = make("input", "", "bzt-input");
    search.type = "search";
    search.placeholder = "搜索" + label;
    search.setAttribute("aria-label", search.placeholder);
    search.hidden = true;
    const status = make("span", "", "readonly-muted-note");
    status.setAttribute("role", "status");
    const retry = make("button", "重试", "btn-secondary btn-xs");
    retry.type = "button";
    retry.hidden = true;
    group.append(search, status, retry);
    let generation = 0;
    async function load() {
      const current = ++generation;
      const product = parentProduct?.value;
      input.value = "";
      const placeholder = make("option", hint);
      placeholder.value = "";
      input.replaceChildren(placeholder);
      input.disabled = true;
      retry.hidden = true;
      status.textContent = "";
      if (parentProduct && !product) return;
      status.textContent = "正在读取…";
      try {
        if (!options.loadCandidates)
          throw new Error("当前入口无法读取授权目录。");
        const result = await options.loadCandidates({
          kind,
          ...(product && { product }),
          ...(search.value.trim() && { query: search.value.trim() }),
          limit: 50,
        });
        if (current !== generation || options.signal?.aborted) return;
        if (result.completeness !== "complete")
          throw new Error(result.gaps?.[0]?.reason || "候选读取不完整");
        for (const item of result.items) {
          const option = make("option", item.name ?? item.path);
          option.value = String(item.id);
          input.append(option);
        }
        search.hidden = !result.truncated && !search.value;
        input.disabled = !result.items.length;
        status.textContent = result.truncated
          ? "请搜索以缩小范围。"
          : result.items.length
            ? ""
            : "没有匹配的候选。";
      } catch (error) {
        if (current !== generation || options.signal?.aborted) return;
        status.textContent = error.message || "读取失败，请重试。";
        retry.hidden = false;
      }
    }
    search.addEventListener("input", () => {
      void load();
      input.dispatchEvent?.(new Event("change", { bubbles: true }));
    });
    retry.addEventListener("click", load);
    parentProduct?.addEventListener("change", () => {
      search.value = "";
      search.hidden = true;
      return load();
    });
    void load();
    return input;
  }

  function sync() {
    count.textContent = `共 ${entries.length} 行，缺项由服务在预览中逐行说明。`;
    add.disabled = locked || entries.length >= 50;
    for (const [index, entry] of entries.entries()) {
      entry.label.textContent = `第 ${index + 1} 行 · 模块`;
      entry.remove.hidden = entries.length < 2;
      const missingScope = !entry.scope.value.trim();
      entry.badge.textContent = missingScope ? "缺范围将被跳过" : "待校验";
      entry.badge.className = `bzt-badge tone-${missingScope ? "warn" : "primary"}`;
    }
  }

  function addRow() {
    const name = `row.${nextRow++}`;
    const card = make("div", "", "import-row-card");
    const moduleCol = make("div", "", "batch-row-column");
    const head = make("div", "", "batch-row-head");
    const label = make("span");
    const badge = make("span");
    const remove = make("button", "移除", "btn-ghost btn-xs");
    remove.type = "button";
    adorn(remove, "X", 12);
    head.append(label, badge, remove);
    moduleCol.append(head);
    const product = directoryField(
      moduleCol,
      `${name}.product`,
      "产品",
      "product",
    );
    const module = directoryField(
      moduleCol,
      `${name}.module`,
      "模块",
      "module",
      product,
    );
    const source = make("div", "", "batch-row-column");
    const { input: title } = control(
      source,
      `${name}.title`,
      "需求标题",
      "填写清晰的需求标题…",
    );
    const { input: feedbackBy } = control(
      source,
      `${name}.feedbackBy`,
      "提出人（N01）",
    );
    const scopeColumn = make("div", "", "batch-row-column");
    const { input: scope } = control(
      scopeColumn,
      `${name}.scope`,
      "本次实现范围（N03）",
      "必填，否则按规范跳过",
    );
    const { input: verify } = control(
      scopeColumn,
      `${name}.verify`,
      "验收标准",
    );
    const entry = {
      label,
      badge,
      remove,
      product,
      module,
      title,
      feedbackBy,
      scope,
      verify,
    };
    remove.addEventListener("click", () => {
      if (locked || entries.length < 2) return;
      entries.splice(entries.indexOf(entry), 1);
      card.remove();
      form.dispatchEvent(new Event("change"));
    });
    card.append(moduleCol, source, scopeColumn);
    rows.append(card);
    entries.push(entry);
    sync();
  }
  add.addEventListener("click", () => {
    if (locked || entries.length >= 50) return;
    addRow();
    form.dispatchEvent?.(new Event("change"));
  });
  form.addEventListener("input", sync);
  form.addEventListener("change", sync);
  addRow();

  function payload() {
    const rows = entries.map((entry) => {
      const input = {};
      for (const key of [
        "product",
        "module",
        "title",
        "feedbackBy",
        "verify",
      ]) {
        const value = entry[key].value.trim();
        if (value) input[key] = value;
      }
      const scope = entry.scope.value.trim();
      if (scope) input.spec = { background: "", scope };
      if (channel.value && input.title)
        input.intake = { rawText: input.title, channel: channel.value };
      return input;
    });
    const tag = version.value.trim();
    return {
      source: { kind: "table", rows },
      defaults: { ...(tag && { version: tag }) },
    };
  }

  return {
    form,
    payload,
    prefill: () => false,
    prepareForm: () => true,
    clearInvalid: () => {},
    markInvalid: () => {},
    resetForm() {
      form.reset?.();
      rows.replaceChildren();
      entries.length = 0;
      nextRow = 0;
      addRow();
    },
    setLocked(value) {
      locked = value;
      fieldset.disabled = value;
      submit.disabled = value;
      sync();
    },
  };
}

function display(value) {
  if (typeof value === "boolean") return value ? "是" : "否";
  if (typeof value === "object" && value !== null) return JSON.stringify(value);
  return String(value ?? "空");
}

function list(make, tag, entries) {
  const node = make(tag);
  for (const entry of entries) node.append(make("li", entry));
  return node;
}

const previewFieldLabels = {
  product: "产品",
  module: "模块",
  title: "需求标题",
  category: "需求类别",
  status: "初始状态",
  assignedTo: "指派给",
  pri: "优先级",
  plan: "L3 计划",
  verify: "验收标准",
  feedbackBy: "提出人",
  source: "来源",
  sourceNote: "来源说明",
  keywords: "版本标签",
  derivesFrom: "触发源需求",
  requirementId: "关联用户需求",
  pairFromStep: "配对关联步骤",
  name: "任务名称",
  estStarted: "预计开始",
  realStarted: "实际开始",
  deadline: "截止日期",
  estimate: "预计工时",
  consumed: "消耗工时",
  left: "剩余工时",
  work: "工作内容",
  result: "审核结论",
  reviewer: "审核人",
  comment: "意见或备注",
  assignedTo: "指派给",
  execution: "执行迭代",
  version: "版本标签",
  subtasks: "L4 子任务",
  designRef: "设计文档",
  targetId: "关联对象",
  kind: "关联类型",
  linkedStoryId: "关联的另一端",
  priorVersion: "变更前版本",
  priorEffortId: "上次工时记录",
  expectedStatus: "目标状态",
};

function friendlyValue(name, value) {
  if (name === "result") {
    if (value === "pass") return "通过";
    if (value === "clarify") return "有待明确";
  }
  if (name === "closedReason") return storyCloseReasonLabel(value);
  if (name === "category") {
    if (value === "design") return "设计类（先走设计）";
    if (value === "feature") return "研发类（直接研发）";
  }
  if (name === "status" || name === "expectedStatus") {
    if (value === "draft") return "草稿";
    if (value === "active") return "激活";
    if (value === "reviewing") return "评审中";
    if (value === "changing") return "变更中";
    if (value === "closed") return "已关闭";
    if (value === "wait") return "待开始";
    if (value === "doing") return "进行中";
    if (value === "pause") return "已暂停";
    if (value === "done") return "已完成";
    if (value === "cancel") return "已取消";
  }
  if (name === "result")
    return (
      { pass: "通过", revert: "退回", clarify: "需澄清", reject: "拒绝" }[
        value
      ] ?? display(value)
    );
  return display(value);
}

function renderTextWithLinks(make, parent, text) {
  const pattern = /https?:\/\/[^\s<>"'）)]+/gu;
  let position = 0;
  for (const match of text.matchAll(pattern)) {
    const raw = match[0].replace(/[.,;。，；]+$/u, "");
    const start = match.index ?? 0;
    if (start > position)
      parent.append(make("span", text.slice(position, start)));
    parent.append(link(make, raw, raw));
    position = start + raw.length;
  }
  if (position < text.length) parent.append(make("span", text.slice(position)));
}

function previewBody(make, output, plan, showHeading, friendly = false) {
  let heading;
  if (showHeading) {
    heading = make("h2", "操作预览");
    heading.setAttribute("tabindex", "-1");
    output.append(heading);
  }
  const summary = make("div", "", "bzt-alert tone-info");
  const summaryBody = make("div");
  const blocked = !plan.opId || plan.preview.steps.length === 0;
  summaryBody.append(
    make(
      "strong",
      blocked ? plan.preview.summary : `即将执行：${plan.preview.summary}`,
    ),
  );
  if (plan.preview.affects.length)
    summaryBody.append(
      make("p", `影响范围 ${plan.preview.affects.join("、")}`, "alert-sub"),
    );
  summary.append(summaryBody);
  adorn(summary, "Info", 16);
  output.append(summary);
  if (plan.opId && showHeading)
    output.append(
      make("p", `${plan.level} · 操作编号 ${plan.opId}`, "invariant-note"),
    );
  const steps = make("ol", "", "preview-steps-list");
  const createsStory = plan.preview.steps.some(
    (step) => step.action === "story.create",
  );
  for (const step of plan.preview.steps) {
    const item = make("li", "", "preview-step-card");
    const target = make("div", "", "preview-step-target");
    target.append(
      make("span", `#${step.seq}`, "mono req-id"),
      make("strong", `${actions[step.action] ?? step.action} · ${step.target}`),
    );
    item.append(target);
    const fields = make("div", "", "preview-fields-wrap");
    for (const [name, { value, origin }] of Object.entries(step.fields)) {
      if (
        friendly &&
        (name === "spec" ||
          name === "modules" ||
          (name === "reviewer" && Array.isArray(value) && value.length === 0) ||
          [
            "priorActionId",
            "priorRelations",
            "expectedRelations",
            "priorTaskRevision",
            "priorEffortRevision",
            "expectedRealStartedAt",
            "expectedConsumed",
            "expectedEditFacts",
            "expectedEditLeft",
          ].includes(name) ||
          ((step.action === "story.submitReview" ||
            step.action === "story.review") &&
            [
              "priorModule",
              "priorAssignedTo",
              "priorInvariant",
              "priorChanged",
            ].includes(name)) ||
          (name === "estimate" && value === 0))
      ) {
        continue;
      }
      const pill = make("div", "", "preview-field-pill");
      pill.append(
        make(
          "span",
          friendly ? (previewFieldLabels[name] ?? name) : name,
          "preview-field-k",
        ),
        make("strong", friendly ? friendlyValue(name, value) : display(value)),
        make(
          "span",
          createsStory &&
            step.action === "story.edit" &&
            name === "plan" &&
            origin === "derived"
            ? "按所选月份匹配"
            : origins[origin],
          `bzt-badge${origin === "derived" ? " tone-purple" : origin === "default" ? " tone-primary" : ""}`,
        ),
      );
      fields.append(pill);
    }
    if (fields.childElementCount !== 0) item.append(fields);
    steps.append(item);
  }
  if (plan.preview.steps.length) output.append(steps);
  const planStep = plan.preview.steps.find(
    (step) => step.action === "story.edit" && step.fields?.plan !== undefined,
  );
  if (planStep) {
    const attachment = make("div", "", "bzt-alert tone-info");
    attachment.append(
      make(
        "p",
        `L3 挂接预检：已解析 L3 计划 #${display(planStep.fields.plan.value)}；预检只表示待写入，执行后以操作回执和需求详情回读为准。`,
      ),
    );
    output.append(attachment);
  }
  if (plan.warnings.length) {
    const warnings = make("div", "", "bzt-alert tone-warn");
    const body = make("div");
    const items = make("ul");
    for (const { code, message } of plan.warnings) {
      const item = make("li");
      renderTextWithLinks(
        make,
        item,
        friendly ? message : `${code} ${message}`,
      );
      items.append(item);
    }
    body.append(make("strong", "操作提示"), items);
    warnings.append(body);
    adorn(warnings, "TriangleAlert", 16);
    output.append(warnings);
  }
  if (
    !plan.opId &&
    plan.warnings.some(({ code }) => code === "CAPABILITY_UNVERIFIED")
  )
    output.append(
      make(
        "p",
        "未生成操作编号：该能力尚未验证，工作台不会执行写操作；请按提示在禅道网页手工处理，完成后再回读核对。",
        "invariant-note",
      ),
    );
  if (plan.gaps?.length)
    output.append(
      make("p", "部分数据未读取"),
      list(
        make,
        "ul",
        plan.gaps.map(({ source, reason }) => `${source} ${reason}`),
      ),
    );
  return heading;
}

function link(make, label, href) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return make("span", label);
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password
  )
    return make("span", label);
  const anchor = make("a", label);
  anchor.setAttribute("href", url.href);
  anchor.setAttribute("target", "_blank");
  anchor.setAttribute("rel", "noopener noreferrer");
  return anchor;
}

function receiptBody(make, output, receipt, plan) {
  const complete = receipt.status === "confirmed";
  const state = make(
    "p",
    states[receipt.status] ?? receipt.status,
    `bzt-alert tone-${complete ? "success" : "warn"}`,
  );
  adorn(state, complete ? "CircleCheck" : "TriangleAlert", 16);
  output.append(state);
  if (receipt.steps.length) {
    const steps = make("ol", "", "preview-steps-list");
    for (const step of receipt.steps) {
      const item = make(
        "li",
        `${actions[step.action] ?? step.action} · ${states[step.state] ?? step.state}`,
        "preview-step-card",
      );
      if (step.zentaoId)
        item.append(link(make, ` #${step.zentaoId}`, step.url));
      if (step.error) item.append(make("p", step.error));
      steps.append(item);
    }
    output.append(steps);
  }
  if (
    plan?.preview?.steps?.some(
      (step) => step.action === "story.edit" && step.fields?.plan !== undefined,
    )
  ) {
    const attached = receipt.steps?.some(
      (step) => step.action === "story.edit" && step.state === "done",
    );
    output.append(
      make(
        "p",
        attached
          ? "L3 挂接：执行回执显示需求计划已更新；请以需求详情的计划字段回读为准。"
          : "L3 挂接：本次回执未确认需求计划更新，需求可能仍待手工挂接。",
        "invariant-note",
      ),
    );
  }
  if (receipt.created.length) {
    const created = make("ul");
    for (const { type, id, url } of receipt.created) {
      const item = make("li");
      item.append(link(make, `${objects[type]} #${id}`, url));
      created.append(item);
    }
    output.append(make("p", "已创建对象"), created);
  }
  const next = receipt.nextActions?.filter(
    (action) => !/^confirm_operation\(/u.test(action),
  );
  if (next?.length) output.append(list(make, "ul", next));
  if (receipt.notified?.length)
    output.append(
      list(
        make,
        "ul",
        receipt.notified.map(
          ({ target, state }) =>
            `企微 · ${target} · ${{ sent: "已发送", queued: "排队中", failed: "发送失败" }[state]}`,
        ),
      ),
    );
}

export function renderWrite(
  container,
  tool,
  call,
  role,
  account,
  initial,
  options = {},
) {
  if (!options.customForm && !Object.hasOwn(forms, tool)) return;
  function make(tag, text, className) {
    const node = container.ownerDocument.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  const page = options.intakePage || tool === "import_stories";
  const view = make("div", "", page ? "daily-write-view" : "view-results");
  const inline = make("section", "", "daily-write-inline");
  inline.hidden = true;
  let attempt;
  let busy = false;
  let timer;
  let finishPreview;
  const built = options.customForm
    ? options.customForm({ make, tool, role, initial, options })
    : tool === "import_stories"
      ? buildBatchForm(make, options)
      : buildForm(make, tool, role, initial, {
          ...options,
          account,
          inlineHost: inline,
          call,
          onTriggerPreview: () => preview(),
          onClearPreview: () => reset(),
          hasValidPreview: () => Boolean(attempt && !attempt.acted),
          hasActiveReceipt: () => Boolean(attempt?.acted),
        });
  const {
    form,
    payload,
    readDraft,
    prefill,
    resetForm,
    setLocked,
    prepareForm,
    clearInvalid,
    markInvalid,
    draftBridge,
    wizard,
    wizardMode,
    selectIntakeMode,
  } = built;
  if (draftBridge) options.onDraftBridge?.(draftBridge);
  else if (options.customForm) options.onDraftBridge?.(null);
  const dialog = make("dialog", "", "write-modal daily-write-dialog");
  const usesDialog =
    !options.inModal && !wizardMode && typeof dialog.showModal === "function";
  const title = make("h3");
  const opIdChip = make("span", "", "bzt-badge mono");
  opIdChip.hidden = true;
  const head = make("header", "", "modal-head");
  const heading = make("div", "", "modal-head-title");
  heading.append(title, opIdChip);
  adorn(heading, "ShieldCheck", 16);
  const close = make("button", "", "icon-btn-subtle");
  close.type = "button";
  close.setAttribute("aria-label", "关闭确认弹窗");
  adorn(close, "X", 16);
  close.addEventListener("click", () => dialog.close());
  head.append(heading, close);
  const detail = make("section", "", "modal-body");
  const foot = make("footer", "", "modal-foot");
  const reopen = make("button", "查看原操作回执", "btn-secondary btn-sm");
  reopen.type = "button";
  reopen.hidden = true;
  reopen.addEventListener("click", () => {
    if (current() && attempt?.acted && !dialog.open) openDialog("操作回执");
  });
  dialog.append(head, detail, foot);
  if (wizardMode) view.append(form);
  else view.append(form, inline);
  if (usesDialog) view.append(reopen, dialog);
  let output = inline;
  container.replaceChildren(view);
  const current = () =>
    !options.signal?.aborted && view.isConnected && container.contains(view);
  const loading = { signal: options.signal, current };
  const storeKey = options.instanceId
    ? `bzt.portal.operation.${JSON.stringify([options.instanceId, account, role, tool])}`
    : `bzt.portal.operation.${JSON.stringify([account, role, tool])}`;
  const fieldLabels = new Map(
    (options.customForm
      ? (built.fieldLabels ?? [])
      : tool === "create_story" &&
          role === "FB" &&
          options.intakePage &&
          options.intakeVariant !== "standard"
        ? businessFeedback
        : fieldsFor(tool, role)
    ).map(({ name, label }) => [name, label]),
  );

  function openDialog(label, { opId, level } = attempt?.plan ?? attempt ?? {}) {
    if (!usesDialog) return;
    inline.hidden = true;
    inline.replaceChildren();
    output = detail;
    title.textContent = level ? `${level} · ${label}` : label;
    opIdChip.textContent = opId ?? "";
    opIdChip.hidden = !opId;
    dialog.setAttribute("aria-label", label);
    reopen.hidden = true;
    if (!dialog.open) dialog.showModal();
  }

  dialog.addEventListener("close", () => {
    if (!current() || dialog.open) return;
    if (attempt?.acted) reopen.hidden = false;
    else if (output === detail) reset();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const bounds = dialog.getBoundingClientRect();
    if (
      event.clientX < bounds.left ||
      event.clientX > bounds.right ||
      event.clientY < bounds.top ||
      event.clientY > bounds.bottom
    )
      dialog.close();
  });

  function show(message, error = false) {
    output.hidden = !message;
    output.replaceChildren();
    foot.replaceChildren();
    if (!message) return;
    const notice = make(
      "p",
      message,
      `bzt-alert tone-${error ? "warn" : "info"}`,
    );
    notice.setAttribute("role", error ? "alert" : "status");
    output.append(notice);
  }

  function showError(error, fallback) {
    show(error?.message || fallback, true);
    const details = error?.details;
    if (!details) return;
    for (const [name, label] of [
      ["missing", "需要补齐"],
      ["fields", "请核对字段"],
    ]) {
      if (!Array.isArray(details[name])) continue;
      const labels = details[name]
        .filter((entry) => typeof entry === "string")
        .map((entry) => fieldLabels.get(entry) ?? entry);
      if (labels.length) {
        const line = make("p", `${label} ${labels.join("、")}`);
        if (wizardMode) {
          const firstField = details[name].find((e) => typeof e === "string");
          if (firstField) {
            const jump = make(
              "button",
              "定位到字段修改",
              "btn-secondary btn-xs",
            );
            jump.type = "button";
            jump.addEventListener("click", () => markInvalid(firstField));
            line.append(" ", jump);
          }
        }
        output.append(line);
      }
    }
    if (Array.isArray(details.candidates) && details.candidates.length) {
      const values = details.candidates
        .map((candidate) => {
          if (typeof candidate === "string") return candidate;
          return [
            candidate?.realname || candidate?.name || candidate?.title,
            candidate?.account,
            candidate?.id && `#${candidate.id}`,
          ]
            .filter(Boolean)
            .join(" · ");
        })
        .filter(Boolean);
      if (values.length)
        output.append(make("p", "候选项"), list(make, "ul", values));
    }
    if (Array.isArray(details.links)) {
      const links = make("ul");
      for (const entry of details.links) {
        if (typeof entry?.label !== "string" || typeof entry?.url !== "string")
          continue;
        const item = make("li");
        item.append(link(make, entry.label, entry.url));
        links.append(item);
      }
      if (links.childElementCount !== 0) output.append(links);
    }
  }

  function reset(message, error) {
    finishPreview?.();
    finishPreview = undefined;
    clearTimeout(timer);
    attempt = undefined;
    if (output === detail) {
      output = inline;
      detail.replaceChildren();
      if (dialog.open) dialog.close();
    }
    reopen.hidden = true;
    if (error) showError(error, message);
    else show(message, Boolean(message));
    setLocked(busy);
  }

  function existingOperation() {
    if (!account || !role) throw new Error("当前账号无法保存操作回执。");
    const stored = sessionStorage.getItem(storeKey);
    if (!stored) return undefined;
    const record = JSON.parse(stored);
    if (
      record?.account !== account ||
      record.role !== role ||
      record.tool !== tool ||
      typeof record.opId !== "string" ||
      record.opId.trim() === ""
    )
      throw new Error("当前标签页的操作记录无法核对。");
    return record.opId;
  }

  function forgetOperation(entry) {
    try {
      if (existingOperation() === entry.opId)
        sessionStorage.removeItem(storeKey);
      return true;
    } catch {
      renderReceipt(entry, new Error("未能清除当前标签页的操作记录。"));
      return false;
    }
  }

  function invalidateOnEdit(event) {
    const target = event?.target;
    if (target && (target.name === "previewAck" || inline.contains?.(target)))
      return;
    if (attempt && !attempt.acted && !busy) reset();
  }
  inline.addEventListener("input", (event) => event.stopPropagation?.());
  inline.addEventListener("change", (event) => event.stopPropagation?.());
  form.addEventListener("input", invalidateOnEdit);
  form.addEventListener("change", invalidateOnEdit);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    return preview();
  });

  async function preview() {
    if (!current() || busy || attempt?.acted) return;
    reset();
    let input;
    try {
      clearInvalid();
      if (!prepareForm()) return;
      input = payload();
    } catch (error) {
      markInvalid(error?.fieldName);
      showError(error, "请核对表单字段。");
      return;
    }
    busy = true;
    setLocked(true);
    if (!usesDialog) {
      inline.hidden = false;
      inline.append(make("h2", "操作预览"));
    }
    const host = usesDialog ? detail : make("div");
    if (!usesDialog) inline.append(host);
    const finish = beginSkeleton(
      host,
      (doc) => {
        openDialog("操作前预览确认");
        return previewSkeleton(doc);
      },
      loading,
    );
    finishPreview = finish;
    const pending = () =>
      current() &&
      finishPreview === finish &&
      (output !== detail || dialog.open);
    try {
      const plan = await call(tool, input);
      if (!pending()) return;
      finish();
      openDialog("操作前预览确认", plan);
      show();
      output.hidden = false;
      const previewHeading = previewBody(
        make,
        output,
        plan,
        output === inline,
        options.friendlyPreview ?? wizardMode,
      );
      const focusTarget =
        output === detail ? title : (previewHeading ?? output);
      focusTarget?.setAttribute?.("tabindex", "-1");
      focusTarget?.focus?.();
      if (
        !plan.opId ||
        plan.preview.steps.length === 0 ||
        plan.level === "W0" ||
        plan.level === "W3"
      )
        return;
      attempt = {
        opId: plan.opId,
        expires: Date.parse(plan.expiresAt),
        ready:
          Date.now() +
          (plan.level === "W2" || plan.requiresPreviewAck ? reviewDelayMs : 0),
        plan,
        acted: false,
      };
      busy = false;
      showConfirmation(attempt);
    } catch (error) {
      if (pending()) reset("生成预览失败。", error);
    } finally {
      finish();
      if (finishPreview === finish) finishPreview = undefined;
      busy = false;
      if (current()) setLocked(false);
    }
  }

  function confirmControls(
    entry,
    label,
    onConfirm,
    usable = () => true,
    checkLabel = "我已核对上述操作及影响",
  ) {
    const controls = make("div", "", "write-confirm-controls");
    const check = make("label", "", "check-label");
    const ack = make("input", "", "bzt-checkbox");
    ack.type = "checkbox";
    ack.name = "previewAck";
    check.append(ack, make("span", checkLabel));
    const destructive = ["close_stories", "reschedule_story"].includes(tool);
    const button = make(
      "button",
      label,
      destructive && label === "确认执行" ? "btn-danger" : "btn-primary",
    );
    button.type = "button";
    button.disabled = true;
    const update = () => {
      button.disabled =
        !current() ||
        busy ||
        !controls.isConnected ||
        entry !== attempt ||
        !ack.checked ||
        !usable();
    };
    ack.addEventListener("change", update);
    button.addEventListener("click", async () => {
      update();
      if (!button.disabled) await onConfirm();
    });
    controls.append(check, button);
    return { controls, update };
  }

  function showConfirmation(entry) {
    const hold = make("p", "", "invariant-note");
    hold.setAttribute("role", "status");
    const { controls, update } = confirmControls(
      entry,
      "确认执行",
      () => execute(entry),
      () => Date.now() >= entry.ready && Date.now() < entry.expires,
    );
    output.append(hold);
    if (output === detail) {
      const cancel = make("button", "取消", "btn-ghost");
      cancel.type = "button";
      cancel.addEventListener("click", () => dialog.close());
      controls.insertBefore(cancel, controls.lastElementChild);
      foot.append(controls);
    } else output.append(controls);
    function refresh() {
      if (!current() || attempt !== entry || entry.acted) return;
      const now = Date.now();
      if (now >= entry.expires || !Number.isFinite(entry.expires)) {
        reset("预览已过期，请重新生成预览。");
        return;
      }
      hold.textContent =
        now < entry.ready ? "请先查看预览，等待确认按钮可用。" : "";
      hold.hidden = now >= entry.ready;
      update();
      clearTimeout(timer);
      timer = setTimeout(
        refresh,
        Math.min(
          entry.expires,
          now < entry.ready ? entry.ready : entry.expires,
        ) - now,
      );
    }
    refresh();
  }

  function matchedReceipt(entry, receipt) {
    if (receipt?.opId !== entry.opId)
      throw new Error("回执与当前操作编号不匹配。");
    return receipt;
  }

  async function execute(entry, resume = false) {
    clearTimeout(timer);
    try {
      const recorded = existingOperation();
      if (recorded && recorded !== entry.opId)
        throw new Error("当前操作与已保存的编号不一致。");
      sessionStorage.setItem(
        storeKey,
        JSON.stringify({ account, role, tool, opId: entry.opId }),
      );
    } catch {
      const error = new Error("无法保存操作编号，请检查当前标签页的会话存储。");
      if (resume) renderReceipt(entry, error);
      else {
        showError(error);
        previewBody(make, output, entry.plan, output === inline);
        showConfirmation(entry);
      }
      return;
    }
    busy = true;
    entry.acted = true;
    setLocked(true);
    const finish = pendingReceipt(entry);
    try {
      const result = await call("confirm_operation", {
        opId: entry.opId,
        previewAck: true,
        ...(resume ? { resume: true } : {}),
      });
      if (!current()) return;
      entry.receipt = matchedReceipt(entry, result);
      renderReceipt(entry);
      options.onReceipt?.(entry.receipt);
    } catch (error) {
      if (!current()) return;
      const invalid = ["PLAN_EXPIRED", "PLAN_STALE"].includes(error.code);
      if (!resume && invalid) {
        if (forgetOperation(entry))
          reset("预览已失效，请重新生成预览。", error);
      } else if (
        !resume &&
        ["PREVIEW_TOO_FAST", "PREVIEW_REQUIRED"].includes(error.code)
      ) {
        if (!forgetOperation(entry)) return;
        entry.acted = false;
        entry.ready = Date.now() + reviewDelayMs;
        busy = false;
        if (output === detail && !dialog.open) reset(undefined, error);
        else {
          showError(error, "请重新核对预览并等待确认。");
          previewBody(make, output, entry.plan, output === inline, wizardMode);
          showConfirmation(entry);
        }
      } else {
        if (invalid) {
          entry.expires = 0;
          entry.receipt = undefined;
        }
        renderReceipt(entry, error);
      }
    } finally {
      finish();
      busy = false;
      if (current()) setLocked(Boolean(attempt?.acted));
    }
  }

  async function lookupReceipt(entry) {
    if (!current() || busy || entry !== attempt) return;
    busy = true;
    const finish = pendingReceipt(entry);
    try {
      const response = await call("get_operation", { opId: entry.opId });
      if (!current()) return;
      entry.receipt = matchedReceipt(entry, response.data);
      entry.inaccessible = false;
      renderReceipt(entry);
      options.onReceipt?.(entry.receipt);
    } catch (error) {
      if (current()) {
        entry.inaccessible = [
          "AUTH_FAILED",
          "PERMISSION_DENIED",
          "NOT_FOUND",
        ].includes(error.code);
        renderReceipt(entry, error);
      }
    } finally {
      finish();
      busy = false;
    }
  }

  function startNewOperation(entry) {
    if (!current() || busy || entry !== attempt || !forgetOperation(entry))
      return;
    if (entry.receipt?.status === "confirmed") {
      resetForm();
    }
    reset();
  }

  function receiptHeading(entry) {
    output.hidden = false;
    if (output === detail) {
      const level = entry.plan?.level;
      title.textContent = level ? `${level} · 操作回执` : "操作回执";
      title.setAttribute("tabindex", "-1");
      dialog.setAttribute("aria-label", "操作回执");
      title.focus?.();
    } else {
      const heading = make("h2", "操作回执");
      heading.setAttribute("tabindex", "-1");
      output.append(
        heading,
        make("p", `操作编号 ${entry.opId}`, "invariant-note"),
      );
      heading.focus?.();
    }
  }

  function pendingReceipt(entry) {
    show();
    receiptHeading(entry);
    const host = make("div");
    output.append(host);
    return beginSkeleton(host, receiptSkeleton, loading);
  }

  function renderReceipt(entry, error) {
    if (error) showError(error, "未取得操作回执。");
    else show();
    receiptHeading(entry);
    const receipt = entry.receipt;
    if (receipt) receiptBody(make, output, receipt, entry.plan);
    else
      output.append(make("p", "结果待核对，请先查询该编号的回执。", "notice"));

    if (receipt?.status === "confirmed" && entry.plan?.intakes?.length)
      output.append(
        list(
          make,
          "ul",
          entry.plan.intakes.map(({ message }) => message),
        ),
      );
    const buttons = make("div", "", "row-actions is-end");
    const lookup = make("button", "查询回执", "btn-secondary btn-sm");
    lookup.type = "button";
    lookup.addEventListener("click", () => {
      if (lookup.isConnected) return lookupReceipt(entry);
    });
    buttons.append(lookup);
    (output === detail ? foot : output).append(buttons);

    if (entry.inaccessible) {
      output.append(
        make(
          "p",
          "当前会话无法查询该操作。请在禅道核对原操作结果，核对后再开始新操作。",
          "notice",
        ),
      );
      const { controls } = confirmControls(
        entry,
        "核对后开始新操作",
        () => startNewOperation(entry),
        undefined,
        "我已在禅道核对原操作",
      );
      output.append(controls);
      return;
    }
    if (
      receipt?.status === "confirmed" ||
      (receipt?.status === "not_executed" && entry.expires === 0)
    ) {
      if (receipt?.status === "confirmed" && tool === "create_story") {
        const createdIds = (receipt.created ?? [])
          .filter(
            (item) => item?.type === "story" && typeof item.id === "number",
          )
          .map((item) => item.id);
        if (options.onOpenStory && createdIds[0]) {
          const openBtn = make(
            "button",
            createdIds.length > 1
              ? `查看需求 #${createdIds[0]}`
              : "查看已创建需求",
            "btn-primary btn-sm",
          );
          openBtn.type = "button";
          openBtn.addEventListener("click", () => {
            options.onOpenStory(createdIds[0], "maint");
          });
          buttons.append(openBtn);
        }
        if (options.onDecompose && options.canDecompose && createdIds.length) {
          const decompBtn = make("button", "拆解任务", "btn-secondary btn-sm");
          decompBtn.type = "button";
          decompBtn.addEventListener("click", () => {
            options.onDecompose(createdIds);
          });
          buttons.append(decompBtn);
        }
      }
      const start = make(
        "button",
        wizardMode ? "继续提需求" : "开始新操作",
        "btn-secondary btn-sm",
      );
      start.type = "button";
      start.addEventListener("click", () => {
        if (start.isConnected) startNewOperation(entry);
      });
      buttons.append(start);
      if (options.onClose) {
        const done = make("button", "完成并关闭", "btn-primary btn-sm");
        done.type = "button";
        done.addEventListener("click", () => {
          if (!done.isConnected) return;
          if (forgetOperation(entry)) options.onClose();
        });
        buttons.append(done);
      }
    }
    if (
      receipt?.steps.some(({ state }) =>
        ["unknown", "pending", "failed"].includes(state),
      ) &&
      Date.now() < entry.expires
    ) {
      const { controls } = confirmControls(
        entry,
        "恢复此操作",
        () => execute(entry, true),
        () => Date.now() < entry.expires,
      );
      output.append(controls);
    }
  }

  try {
    const opId = existingOperation();
    if (opId) {
      attempt = { opId, expires: Infinity, acted: true };
      setLocked(true);
      if (wizardMode) wizard?.goToStep(4, { skipAutoPreview: true });
      else openDialog("操作回执");
      void lookupReceipt(attempt);
    } else if (options.preview) void preview();
  } catch (error) {
    showError(error, "无法读取当前标签页的操作编号。");
  }
  return {
    prefill,
    readDraft,
    canSwitchDraft: () => !busy && !attempt?.acted,
    selectIntakeMode,
    draftBridge,
    wizard,
  };
}
