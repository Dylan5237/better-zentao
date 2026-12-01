/**
 * Issue #12：手工创建单条常规任务（不套拆解模板、不建 L4）。
 *
 * 约束：
 * - 服务端 `create-options` 是入口可用性与执行/阶段目录的唯一来源；
 * - 负责人只从当前执行团队与当前职责授权范围读取；
 * - 预览、W2 人工确认与回执复用 write-views，不另造写链路；
 * - 需求标题等禅道文本按不可信文本渲染。
 */
import { createDraftBridge } from "./lifecycle-views.js";
import { createDirectoryPicker } from "./story-batch-fields.js";
import { renderWrite } from "./write-views.js";

const roles = new Set(["DM", "DS", "RM"]);
const planFields = ["name", "estStarted", "deadline", "estimate"];
let draftSequence = 0;
const storyStatus = {
  draft: "草稿",
  reviewing: "评审中",
  active: "激活",
  closed: "已关闭",
  changing: "变更中",
};
const storyCategory = {
  feature: "研发需求",
  design: "设计需求",
  other: "其他需求",
};

function node(parent, tag, text, className) {
  const element = parent.ownerDocument.createElement(tag);
  if (text !== undefined) element.textContent = String(text);
  if (className) element.className = className;
  parent.append(element);
  return element;
}

function button(parent, label, click, className = "btn-secondary btn-sm") {
  const control = node(parent, "button", label, className);
  control.type = "button";
  if (click) control.addEventListener("click", click);
  return control;
}

function notice(parent, message, tone = "info") {
  const box = node(parent, "div", undefined, `bzt-alert tone-${tone}`);
  box.setAttribute(
    "role",
    tone === "warn" || tone === "danger" ? "alert" : "status",
  );
  node(box, "p", message);
  return box;
}

function describe(error) {
  return error?.message || "操作未完成，请稍后重试。";
}

function errorCode(error) {
  return typeof error?.code === "string" ? error.code : undefined;
}

function fieldError(message, fieldName) {
  return Object.assign(new Error(message), { fieldName });
}

function readValue(control) {
  return typeof control.value === "string" ? control.value.trim() : "";
}

function text(value, fallback = "—") {
  return value === undefined || value === null || value === ""
    ? fallback
    : String(value);
}

function storySummary(story) {
  return [
    story?.product !== undefined && `产品 #${story.product}`,
    story?.module !== undefined &&
      story.module !== null &&
      `模块 #${story.module}`,
    story?.pri !== undefined && story.pri !== null && `P${story.pri}`,
    storyCategory[story?.category] ?? null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function executionLabel(execution) {
  return `${text(execution?.name, "执行")}（#${text(execution?.id)} · ${text(execution?.begin)} ~ ${text(execution?.end)}）`;
}

function personLabel(person) {
  const name = person?.realname || person?.account || "人员";
  return person?.ambiguous
    ? `${name}（${text(person?.account)} · 重名请核对账号）`
    : `${name}（${text(person?.account)}）`;
}

/**
 * 打开普通任务创建表单。
 * - `storyId` 已知时（如从需求详情进入）直接读取该需求；
 * - 未提供时先渲染需求编号查找，读取成功后进入表单。
 */
export async function renderTaskCreate(container, ctx, storyId) {
  container.replaceChildren();
  ctx.unbindForm?.();
  const allowed = roles.has(ctx.role?.id);
  const panel = node(container, "section", undefined, "lifecycle-panel");
  const head = node(panel, "div", undefined, "drawer-title-block");
  node(head, "h3", "新建常规任务");
  node(head, "p", "为已激活的需求选择执行、负责人和排期。", "page-sub");
  if (!allowed) {
    notice(
      panel,
      "当前职责不能创建常规任务。仅设计主管、设计人员与研发主管可按自身范围创建。",
      "warn",
    );
    return;
  }
  const prefilled = Number.isSafeInteger(storyId) && storyId > 0;
  const lookupHost = node(panel, "div");
  const storyHost = node(panel, "div");
  const receiptHost = node(panel, "div");
  let currentStoryId = prefilled ? storyId : undefined;
  let request = 0;

  function current() {
    return ctx.current?.() !== false && container.isConnected;
  }

  function renderStoryPicker() {
    lookupHost.replaceChildren();
    const card = node(lookupHost, "section", undefined, "panel-card");
    node(card, "h3", "选择需求");
    node(
      card,
      "p",
      "从当前职责可创建任务的已激活需求中搜索选择；服务端会再次核对职责、产品、执行与团队。",
      "page-sub",
    );
    if (typeof ctx.lifecycle !== "function") {
      notice(card, "当前入口无法读取授权需求目录。", "danger");
      return;
    }
    const picker = createDirectoryPicker({
      make: (tag, text, className) => {
        const element = container.ownerDocument.createElement(tag);
        if (text !== undefined) element.textContent = String(text);
        if (className) element.className = className;
        return element;
      },
      spec: { name: "storyId", label: "需求", required: true },
      multiple: false,
      labelOf: (item) => `#${text(item.id)}`,
      shortLabel: (item) => `#${text(item.id)}`,
      idOf: (item) => String(item.id),
      describe: (item) =>
        [
          `#${text(item.id)} ${text(item.title, "需求")}`,
          storyStatus[item.status] ?? item.status,
          item.product !== undefined && `产品 #${item.product}`,
          item.module !== undefined &&
            item.module !== null &&
            `模块 #${item.module}`,
        ]
          .filter(Boolean)
          .join(" · "),
      searchLabel: "搜索可创建任务的需求",
      searchPlaceholder: "输入需求标题或编号搜索",
      emptyHint: "请选择要创建任务的需求。",
      noResultsHint: "没有找到当前职责可创建任务的已激活需求。",
      requiredHint: "请从授权目录选择需求。",
      load: ({ query }) =>
        ctx.lifecycle("task", "create-candidates", {
          kind: "story",
          query,
          limit: 40,
        }),
    });
    card.append(picker.wrapper);
    void picker.load("");
    picker.control.addEventListener("change", () => {
      if (!picker.verified()) return;
      const id = Number(picker.value());
      if (!Number.isSafeInteger(id) || id <= 0) return;
      void resolve(id);
    });
  }

  async function resolve(id) {
    const pending = ++request;
    ctx.unbindForm?.();
    currentStoryId = id;
    receiptHost.replaceChildren();
    storyHost.replaceChildren();
    const loading = node(
      storyHost,
      "p",
      "正在读取需求与可创建范围…",
      "page-sub",
    );
    let options;
    try {
      options = await ctx.lifecycle("task", "create-options", { storyId: id });
    } catch (error) {
      if (!current() || pending !== request) return;
      loading.remove();
      const card = node(storyHost, "section", undefined, "panel-card");
      notice(card, describe(error), "danger");
      const code = errorCode(error);
      if (code) node(card, "p", `错误码 ${code}`, "page-sub mono");
      button(
        card,
        "重试读取需求",
        () => {
          if (!current() || currentStoryId !== id) return;
          void resolve(id);
        },
        "btn-primary",
      );
      return;
    }
    if (!current() || pending !== request) return;
    loading.remove();
    renderOptions(options);
  }

  function renderOptions(options) {
    const action = options?.actions?.[0];
    if (action?.enabled !== true) {
      const card = node(storyHost, "section", undefined, "panel-card");
      renderStoryHead(card, options?.story);
      notice(card, action?.reason || "当前需求不能创建常规任务。", "warn");
      if (action?.code)
        node(card, "p", `错误码 ${action.code}`, "page-sub mono");
      node(
        card,
        "p",
        "请在禅道执行页按原业务流程手工创建任务；工作台不会把未开放的动作当作已执行。",
        "page-sub",
      );
      return;
    }
    const summary = node(storyHost, "section", undefined, "panel-card");
    renderStoryHead(summary, options?.story);
    const assistantHost = node(storyHost, "div");
    const formHost = node(storyHost, "div");
    const targetId = currentStoryId;
    // renderWrite also uses its tool key to recover receipts for the same source story.
    const tool = `task_create_${targetId}`;
    const call = (name, input) =>
      name === tool
        ? ctx.lifecycle("task", "create", input)
        : ctx.call(name, input);
    renderWrite(
      formHost,
      tool,
      call,
      ctx.role.id,
      ctx.account,
      {},
      {
        signal: ctx.signal,
        instanceId: ctx.instanceId,
        inModal: true,
        friendlyPreview: true,
        customForm: ({ make }) =>
          createTaskForm({
            make,
            ctx,
            storyId: targetId,
            options,
          }),
        onDraftBridge: (bridge) =>
          ctx.bindForm?.(bridge, { inModal: true, assistantHost }),
        onReceipt: (receipt) => {
          if (receipt?.status !== "confirmed") return;
          receiptHost.replaceChildren();
          ctx.toast?.("常规任务已创建", "success");
          const created = receipt.created?.find(
            (item) => item?.type === "task",
          );
          const actions = node(receiptHost, "div", undefined, "filter-actions");
          if (typeof created?.id === "number")
            button(actions, "打开任务详情", () => ctx.openTask?.(created.id));
          button(actions, "返回需求维护", () =>
            ctx.openStory?.(targetId, "maint"),
          );
        },
      },
    );
  }

  function renderStoryHead(parent, story) {
    const head = node(parent, "div", undefined, "drawer-title-block");
    node(
      head,
      "h3",
      `需求 #${text(story?.id, currentStoryId)} ${text(story?.title, "")}`.trim(),
    );
    const meta = node(head, "p", undefined, "drawer-sub-meta");
    meta.textContent = storySummary(story);
    const marks = node(head, "div", undefined, "daily-story-meta");
    const status = node(
      marks,
      "span",
      storyStatus[story?.status] ?? text(story?.status, "状态未知"),
      "bzt-badge",
    );
    status.className =
      story?.status === "active"
        ? "bzt-badge tone-success"
        : "bzt-badge tone-muted";
  }

  if (currentStoryId) await resolve(currentStoryId);
  else renderStoryPicker();
}

function createTaskForm({ make, ctx, storyId, options }) {
  const form = make("form", "", "write-form");
  form.noValidate = true;
  const fieldset = make("fieldset", "", "write-fieldset");
  const grid = make("div", "", "form-grid");
  const note = make(
    "p",
    "服务端会再核对需求状态、执行归属、日期范围与负责人团队；任务名自动补阶段前缀并写入可见阶段标记。未手动修改的日期默认取执行起止（预检标注 default），手改日期按人工填写保留。若上游未保存预计开始或预估工时，回执会标记待核对，不会显示已确认。",
    "form-footer-note",
  );
  const hint = make("p", "", "page-sub lifecycle-reason");
  const peopleStatus = make("p", "", "page-sub");
  peopleStatus.setAttribute("aria-live", "polite");
  fieldset.append(grid);
  form.append(fieldset);

  const entries = new Map();
  const subscribers = new Set();
  const manual = new Set();
  const aiFilled = new Set();
  let undoStack = [];
  let revision = 0;
  const stageOptions = Array.isArray(options?.stages) ? options.stages : [];
  const executions = Array.isArray(options?.executions)
    ? options.executions
    : [];
  let selectedPerson = "";
  let people = [];
  let incomplete = false;
  let locked = false;
  let peopleToken = 0;

  function field(name, label, control, wide = false) {
    const wrapper = make("label", "", "bzt-field" + (wide ? " is-full" : ""));
    wrapper.append(make("span", label), control);
    grid.append(wrapper);
    entries.set(name, { wrapper, control, spec: { name, label } });
    return control;
  }

  function input(name, label, type = "text") {
    const control = make("input", "", "bzt-input");
    control.type = type;
    control.name = name;
    return field(name, label, control, name === "name");
  }

  function select(name, label, placeholder) {
    const control = make("select", "", "bzt-input");
    control.name = name;
    const empty = make("option", placeholder);
    empty.value = "";
    control.append(empty);
    return field(name, label, control);
  }

  const stage = select("stage", "阶段", "请选择阶段");
  for (const item of stageOptions) {
    const option = make(
      "option",
      item.name ? `${item.name}（${item.id}）` : text(item.id),
    );
    option.value = String(item.id);
    stage.append(option);
  }

  const execution = select("execution", "执行迭代", "请选择执行迭代");
  for (const item of executions) {
    const option = make("option", executionLabel(item));
    option.value = String(item.id);
    execution.append(option);
  }

  const name = input("name", "任务标题");
  name.placeholder = "填写自定义标题，不需要自带阶段前缀";

  const person = select("assignedTo", "负责人", "请先选择执行迭代");
  person.disabled = true;

  const search = make("input", "", "bzt-input");
  search.type = "search";
  search.name = "personSearch";
  search.placeholder = "按中文姓名或账号查找";
  const searchField = make("label", "", "bzt-field");
  searchField.append(make("span", "查找负责人"), search);
  grid.append(searchField);
  const searchActions = make("div", "", "filter-actions");
  const searchButton = make("button", "查找", "btn-ghost btn-sm");
  searchButton.type = "button";
  const retry = make("button", "重试负责人目录", "btn-ghost btn-sm");
  retry.type = "button";
  retry.hidden = true;
  searchActions.append(searchButton, retry);
  grid.append(searchActions);

  const estStarted = input("estStarted", "预计开始", "date");
  const deadline = input("deadline", "截止日期", "date");
  const estimate = input(
    "estimate",
    "预估工时（可选，禅道未保存将待核对）",
    "number",
  );
  estimate.min = "0";
  estimate.step = "any";

  const dateStatus = make("p", "", "page-sub lifecycle-reason");
  const dateActions = make("div", "", "filter-actions");
  const dateReset = make("button", "恢复执行默认日期", "btn-ghost btn-sm");
  dateReset.type = "button";
  dateReset.hidden = true;
  dateActions.append(dateReset);
  grid.append(dateStatus, dateActions, hint);
  const footer = make("div", "", "filter-actions");
  const submit = make("button", "预览并提交", "btn-primary");
  submit.type = "submit";
  footer.append(submit);
  form.append(peopleStatus, note, footer);

  function executionId() {
    const id = Number(readValue(execution));
    return Number.isSafeInteger(id) && id > 0 ? id : undefined;
  }

  function chosenExecution() {
    return executions.find((item) => String(item.id) === readValue(execution));
  }

  function clearFieldError(name) {
    const item = entries.get(name);
    item?.wrapper.classList?.remove("is-invalid");
    item?.control.removeAttribute?.("aria-invalid");
  }

  function updateHint() {
    const stageId = readValue(stage);
    const info = stageOptions.find((item) => String(item.id) === stageId);
    const title = readValue(name);
    hint.textContent =
      info && title
        ? `将创建：${text(info.prefix, "")}${title}`
        : "任务名称会按阶段自动补前缀，并写入可见阶段标记。";
  }

  function setPeopleStatus(message, tone = "") {
    peopleStatus.textContent = message;
    peopleStatus.className = tone
      ? `page-sub lifecycle-reason tone-${tone}`
      : "page-sub";
  }

  function fillPeople(items) {
    const previous = selectedPerson;
    person.replaceChildren();
    const empty = make("option", "请选择负责人");
    empty.value = "";
    person.append(empty);
    for (const item of items) {
      const option = make("option", personLabel(item));
      option.value = String(item.account);
      person.append(option);
    }
    selectedPerson = items.some((item) => String(item.account) === previous)
      ? previous
      : "";
    person.value = selectedPerson;
    person.disabled = locked || !items.length;
  }

  async function loadPeople(query = "") {
    const id = executionId();
    const token = ++peopleToken;
    people = [];
    incomplete = false;
    selectedPerson = "";
    fillPeople([]);
    retry.hidden = true;
    if (id === undefined) {
      setPeopleStatus("请选择执行迭代后读取负责人。");
      return;
    }
    if (typeof ctx.lifecycle !== "function") {
      setPeopleStatus("当前入口无法读取负责人目录。", "danger");
      retry.hidden = false;
      return;
    }
    setPeopleStatus("正在读取执行团队负责人…");
    try {
      const result = await ctx.lifecycle("task", "create-candidates", {
        storyId,
        kind: "person",
        execution: id,
        ...(query ? { query } : {}),
        limit: 50,
      });
      if (token !== peopleToken || locked) return;
      if (result?.ok !== true)
        throw new Error(result?.reason || "未取得授权候选");
      people = Array.isArray(result.items) ? result.items : [];
      incomplete =
        result.completeness !== "complete" || result.truncated === true;
      fillPeople(people);
      retry.hidden = !incomplete;
      setPeopleStatus(
        incomplete
          ? "候选人目录不完整，请重试或缩小查找范围。"
          : people.length
            ? `${people.length} 位可选负责人`
            : "当前执行团队没有可指派负责人。",
        incomplete ? "warn" : "",
      );
    } catch (error) {
      if (token !== peopleToken || locked) return;
      people = [];
      incomplete = true;
      fillPeople([]);
      retry.hidden = false;
      setPeopleStatus(`无法读取负责人目录：${describe(error)}`, "danger");
    }
  }

  function dateIssue() {
    const item = chosenExecution();
    if (!item?.begin || !item.end) return undefined;
    const start = readValue(estStarted);
    const end = readValue(deadline);
    if (!start || !end) return undefined;
    if (start > end)
      return { field: "deadline", reason: "截止日期不能早于预计开始日期。" };
    if (start < item.begin || start > item.end)
      return {
        field: "estStarted",
        reason: `预计开始需落在执行 #${item.id} 的 ${item.begin} ~ ${item.end} 内；请调整日期或恢复执行默认日期。`,
      };
    if (end < item.begin || end > item.end)
      return {
        field: "deadline",
        reason: `截止日期需落在执行 #${item.id} 的 ${item.begin} ~ ${item.end} 内；请调整日期或恢复执行默认日期。`,
      };
    return undefined;
  }

  function refreshDateState() {
    const issue = dateIssue();
    dateStatus.textContent = issue?.reason ?? "";
    dateStatus.className = issue
      ? "page-sub lifecycle-reason tone-danger"
      : "page-sub";
    dateReset.hidden =
      !chosenExecution() ||
      (!manual.has("estStarted") &&
        !aiFilled.has("estStarted") &&
        !manual.has("deadline") &&
        !aiFilled.has("deadline"));
  }

  function applyExecution() {
    const item = chosenExecution();
    const rewritten = [];
    if (item) {
      if (!manual.has("estStarted") && !aiFilled.has("estStarted")) {
        estStarted.value = text(item.begin, "");
        rewritten.push("estStarted");
      }
      if (!manual.has("deadline") && !aiFilled.has("deadline")) {
        deadline.value = text(item.end, "");
        rewritten.push("deadline");
      }
    }
    refreshDateState();
    updateHint();
    void loadPeople(readValue(search));
    return rewritten;
  }

  function notify(field) {
    revision += 1;
    updateHint();
    for (const listener of subscribers) listener(undefined, field);
  }

  function forgetAiChanges(fields) {
    for (const field of fields) aiFilled.delete(field);
    undoStack = undoStack
      .map(({ records }) => ({
        records: records.filter(({ field }) => !fields.includes(field)),
      }))
      .filter(({ records }) => records.length);
  }

  stage.addEventListener("change", () => {
    clearFieldError("stage");
    bridge.invalidateAiSuggestions();
    notify();
  });
  execution.addEventListener("change", () => {
    clearFieldError("execution");
    const rewritten = applyExecution();
    forgetAiChanges(rewritten);
    bridge.invalidateAiSuggestions();
    notify();
  });
  person.addEventListener("change", () => {
    clearFieldError("assignedTo");
    selectedPerson = readValue(person);
    bridge.invalidateAiSuggestions();
    notify();
  });
  search.addEventListener("change", () => void loadPeople(readValue(search)));
  searchButton.addEventListener("click", () => loadPeople(readValue(search)));
  retry.addEventListener("click", () => loadPeople(readValue(search)));
  for (const control of [name, estStarted, deadline, estimate]) {
    const edit = () => {
      clearFieldError(control.name);
      manual.add(control.name);
      forgetAiChanges([control.name]);
      bridge.invalidateAiSuggestions(control.name);
      notify(control.name);
      if (control.name === "estStarted" || control.name === "deadline")
        refreshDateState();
    };
    control.addEventListener("input", edit);
    control.addEventListener("change", edit);
  }
  dateReset.addEventListener("click", () => {
    const item = chosenExecution();
    if (!item) return;
    manual.delete("estStarted");
    manual.delete("deadline");
    aiFilled.delete("estStarted");
    aiFilled.delete("deadline");
    forgetAiChanges(["estStarted", "deadline"]);
    estStarted.value = text(item.begin, "");
    deadline.value = text(item.end, "");
    clearFieldError("estStarted");
    clearFieldError("deadline");
    bridge.invalidateAiSuggestions();
    refreshDateState();
    notify();
  });

  function values() {
    return {
      storyId,
      execution: readValue(execution),
      stage: readValue(stage),
      name: readValue(name),
      assignedTo: readValue(person),
      estStarted: readValue(estStarted),
      deadline: readValue(deadline),
      estimate: readValue(estimate),
    };
  }

  function markInvalid(name) {
    const item = entries.get(name);
    if (!item) return;
    item.wrapper.classList?.add("is-invalid");
    item.control.setAttribute?.("aria-invalid", "true");
    item.control.focus?.();
  }

  function clearInvalid() {
    for (const item of entries.values()) {
      item.wrapper.classList?.remove("is-invalid");
      item.control.removeAttribute?.("aria-invalid");
    }
  }

  function prepareForm() {
    clearInvalid();
    if (executionId() === undefined)
      throw fieldError("请选择执行迭代。", "execution");
    if (!readValue(stage)) throw fieldError("请选择阶段。", "stage");
    if (!readValue(name)) throw fieldError("请填写任务标题。", "name");
    if (!readValue(person)) throw fieldError("请选择负责人。", "assignedTo");
    if (incomplete && !people.length)
      throw fieldError("负责人目录不完整，请重试后再提交。", "assignedTo");
    if (!readValue(estStarted))
      throw fieldError("请填写预计开始日期。", "estStarted");
    if (!readValue(deadline)) throw fieldError("请填写截止日期。", "deadline");
    const issue = dateIssue();
    if (issue) throw fieldError(issue.reason, issue.field);
    const estimateValue = readValue(estimate);
    if (estimateValue !== "") {
      const parsed = Number(estimateValue);
      if (!Number.isFinite(parsed) || parsed < 0)
        throw fieldError("预估工时需为非负数。", "estimate");
    }
    return true;
  }

  function payload() {
    const current = values();
    const dates = {};
    for (const [field, control] of [
      ["estStarted", estStarted],
      ["deadline", deadline],
    ])
      if (manual.has(field) || aiFilled.has(field))
        dates[field] = readValue(control);
    return {
      storyId,
      execution: Number(current.execution),
      stage: current.stage,
      name: current.name,
      assignedTo: current.assignedTo,
      ...dates,
      ...(current.estimate === ""
        ? {}
        : { estimate: Number(current.estimate) }),
    };
  }

  function setLocked(value) {
    locked = value;
    if (value) {
      bridge.invalidateAiSuggestions();
      notify();
    }
    fieldset.disabled = value;
    submit.disabled = value;
    searchButton.disabled = value;
    retry.disabled = value;
    person.disabled = value || !people.length;
  }

  function resetForm() {
    stage.value = "";
    execution.value = "";
    name.value = "";
    person.value = "";
    estStarted.value = "";
    deadline.value = "";
    estimate.value = "";
    search.value = "";
    selectedPerson = "";
    people = [];
    incomplete = false;
    peopleToken += 1;
    fillPeople([]);
    retry.hidden = true;
    setPeopleStatus("请选择执行迭代后读取负责人。");
    clearInvalid();
    manual.clear();
    aiFilled.clear();
    undoStack = [];
    bridge.invalidateAiSuggestions();
    refreshDateState();
    notify();
  }

  function prefill(input) {
    if (!input || typeof input !== "object") return false;
    for (const [name, value] of Object.entries(input)) {
      const item = entries.get(name);
      if (!item || value === undefined || value === null) continue;
      item.control.value = String(value);
    }
    bridge.invalidateAiSuggestions();
    undoStack = [];
    refreshDateState();
    notify();
    return true;
  }

  const bridge = createDraftBridge({
    tool: "task_create",
    targetId: storyId,
    formId: `task_create:${storyId}:${++draftSequence}`,
    fields: planFields.filter((field) =>
      options.actions?.[0]?.fields?.includes(field),
    ),
    read: () => ({
      storyId: String(storyId),
      execution: readValue(execution),
      ...Object.fromEntries(
        planFields.map((field) => [
          field,
          readValue(entries.get(field).control),
        ]),
      ),
    }),
    entry: (name) => entries.get(name),
    manual,
    aiFilled,
    candidates: [],
    notify,
    subscribers,
    form,
    getRevision: () => revision,
    getUndo: () => undoStack,
    setUndo: (stack) => (undoStack = stack),
    guard: {
      isCurrent: () =>
        !locked &&
        form.isConnected &&
        !ctx.signal?.aborted &&
        ctx.current?.() !== false,
      canApply(field, value) {
        if (typeof value !== "string" || !value.trim()) return false;
        if (field === "name")
          return !/(?:\[|&#(?:0*91|x0*5b);|&lbrack;)bzt:/iu.test(
            value.normalize("NFKC"),
          );
        if (field === "estimate")
          return (
            /^\d+(?:\.\d+)?$/u.test(value) && Number.isFinite(Number(value))
          );
        const selected = chosenExecution();
        if (
          !selected?.begin ||
          !selected.end ||
          !/^\d{4}-\d{2}-\d{2}$/u.test(value) ||
          value < selected.begin ||
          value > selected.end
        )
          return false;
        return field === "estStarted"
          ? !deadline.value || value <= deadline.value
          : !estStarted.value || value >= estStarted.value;
      },
    },
  });

  updateHint();
  setPeopleStatus("请选择执行迭代后读取负责人。");

  return {
    form,
    payload,
    readDraft: values,
    prefill,
    resetForm,
    setLocked,
    prepareForm,
    clearInvalid,
    markInvalid,
    draftBridge: bridge,
    wizard: undefined,
    wizardMode: false,
    fieldLabels: [
      { name: "execution", label: "执行迭代" },
      { name: "stage", label: "阶段" },
      { name: "name", label: "任务标题" },
      { name: "assignedTo", label: "负责人" },
      { name: "estStarted", label: "预计开始" },
      { name: "deadline", label: "截止日期" },
      { name: "estimate", label: "预估工时" },
    ],
    selectIntakeMode: () => false,
  };
}
