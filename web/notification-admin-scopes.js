import {
  badge,
  createFilterToolbar,
  createMemberNameResolver,
  createSearchablePicker,
  el,
  escapeSearch,
  formatDateTime,
  openConfirmModal,
  openDrawer,
  productNameOf,
  scopeSummaryText,
} from "./notification-admin-shared.js";

const scopeTypes = {
  product: "按产品",
  product_module: "按产品与模块",
  project_or_execution: "按项目或执行",
  team_or_department: "按团队或部门",
  employees: "按指定人员",
};

function button(label, onclick, options = {}) {
  return el(
    "button",
    { type: "button", class: "btn-secondary btn-sm", onclick, ...options },
    label,
  );
}

function namedItems(entries = [], key = "id") {
  return entries.map((entry) => ({ value: entry[key], label: entry.name }));
}

function memberItems(users = []) {
  return users
    .filter(({ deleted, enabled }) => !deleted && enabled !== false)
    .map(({ account, realname, deptName }) => ({
      value: account,
      label: realname || account,
      description: [account, deptName].filter(Boolean).join(" · "),
    }));
}

function withCurrent(items, current, label) {
  const existing = Array.isArray(current)
    ? current
    : current == null
      ? []
      : [current];
  return [
    ...items,
    ...existing
      .filter((value) => !items.some((item) => item.value === value))
      .map((value) => ({ value, label })),
  ];
}

function scopeStatus(rule) {
  return rule.enabled && !rule.revokedAt
    ? badge("已启用", "success")
    : badge("已停用");
}

function scopeFields(catalog, type, current = {}) {
  const field = el("div", { class: "na-form" });
  let read;
  if (type === "product" || type === "product_module") {
    const moduleItems = (id) =>
      namedItems(
        (catalog.modules ?? []).filter((module) => module.productId === id),
      );
    const module =
      type === "product_module"
        ? createSearchablePicker({
            label: "模块",
            items: withCurrent(
              moduleItems(current.productId),
              current.moduleId,
              "当前模块（目录中未读取）",
            ),
            value: current.moduleId,
            emptyText: "请先选择有可见模块的产品。",
          })
        : null;
    const product = createSearchablePicker({
      label: "产品",
      items: withCurrent(
        namedItems(catalog.products),
        current.productId,
        "当前产品（目录中未读取）",
      ),
      value: current.productId,
      onChange: (id) => {
        module?.setValue(null);
        module?.setItems(moduleItems(id));
      },
    });
    field.append(product.element);
    if (module) field.append(module.element);
    read = () => {
      const productId = product.getValue();
      const moduleId = module?.getValue();
      if (!productId || (module && !moduleId))
        throw new Error(module ? "请选择产品和模块。" : "请选择产品。");
      return module ? { type, productId, moduleId } : { type, productId };
    };
  } else if (type === "project_or_execution") {
    const executions = catalog.executions ?? [];
    const initialProject =
      current.projectId ??
      executions.find(({ id }) => id === current.executionId)?.projectId;
    const executionItems = (id) =>
      namedItems(
        executions.filter(
          (execution) => id == null || execution.projectId === id,
        ),
      );
    const includeProject = el("input", {
      type: "checkbox",
      checked: Boolean(current.projectId && current.executionId),
    });
    const broadScope = el(
      "label",
      { class: "na-actions", hidden: !current.executionId || !initialProject },
      includeProject,
      "同时纳入整个项目",
    );
    const execution = createSearchablePicker({
      label: "执行（可选）",
      items: withCurrent(
        executionItems(initialProject),
        current.executionId,
        "当前执行（请核对目录归属）",
      ),
      value: current.executionId,
      onChange: (id) => {
        broadScope.hidden = !id || !project.getValue();
        if (!id) includeProject.checked = false;
      },
    });
    const project = createSearchablePicker({
      label: "项目",
      placeholder: "搜索项目，可按项目筛选执行",
      items: withCurrent(
        namedItems(catalog.projects),
        initialProject,
        "当前项目（目录中未读取）",
      ),
      value: initialProject,
      onChange: (id) => {
        includeProject.checked = false;
        broadScope.hidden = true;
        execution.setValue(null);
        execution.setItems(executionItems(id));
      },
    });
    field.append(
      project.element,
      execution.element,
      broadScope,
      el(
        "p",
        { class: "na-muted" },
        "仅选项目时匹配整个项目。选定执行时，默认仅匹配该执行。",
      ),
    );
    read = () => {
      const projectId = project.getValue();
      const executionId = execution.getValue();
      if (!projectId && !executionId) throw new Error("请选择项目或执行。");
      return {
        type,
        ...((!executionId || includeProject.checked) && projectId
          ? { projectId }
          : {}),
        ...(executionId ? { executionId } : {}),
      };
    };
  } else if (type === "team_or_department") {
    const teams = createSearchablePicker({
      label: "团队",
      multiple: true,
      items: withCurrent(
        namedItems(catalog.teams, "key"),
        current.teamKeys,
        "当前团队（目录中未读取）",
      ),
      value: current.teamKeys,
    });
    const departments = createSearchablePicker({
      label: "部门",
      multiple: true,
      items: withCurrent(
        namedItems(catalog.departments),
        current.deptIds,
        "当前部门（目录中未读取）",
      ),
      value: current.deptIds,
    });
    field.append(teams.element, departments.element);
    read = () => {
      const teamKeys = teams.getValue();
      const deptIds = departments.getValue();
      if (!teamKeys.length && !deptIds.length)
        throw new Error("请至少选择一个团队或部门。");
      return {
        type,
        ...(teamKeys.length ? { teamKeys } : {}),
        ...(deptIds.length ? { deptIds } : {}),
      };
    };
  } else {
    const members = memberItems(catalog.users);
    const employees = createSearchablePicker({
      label: "人员",
      placeholder: "搜索姓名、账号或部门",
      multiple: true,
      items: withCurrent(
        members,
        current.accounts,
        "当前人员（目录中未读取或已停用）",
      ),
      value: current.accounts,
    });
    field.append(employees.element);
    read = () => {
      const accounts = employees.getValue();
      if (!accounts.length) throw new Error("请至少选择一位人员。");
      return { type, accounts };
    };
  }
  return { field, read };
}

function editRule(ctx, rule) {
  const { catalog, state, refresh, request, toast } = ctx;
  const managers = createSearchablePicker({
    label: "主管",
    placeholder: "搜索姓名、账号或部门",
    items: memberItems(catalog.users),
    value: rule?.managerAccount,
    emptyText: "当前没有可选择的在职成员。",
  });
  const label = el("input", {
    type: "text",
    class: "bzt-input",
    value: rule?.label ?? "",
    required: true,
  });
  const enabled = el("input", {
    type: "checkbox",
    role: "switch",
    checked: rule?.enabled ?? true,
  });
  const dimension = el(
    "select",
    { class: "bzt-input" },
    Object.entries(scopeTypes).map(([value, name]) =>
      el(
        "option",
        { value, selected: value === (rule?.scope.type ?? "product") },
        name,
      ),
    ),
  );
  const fields = el("div", { class: "na-form" });
  const drafts = new Map();
  function showDimension() {
    const type = dimension.value;
    if (!drafts.has(type))
      drafts.set(
        type,
        scopeFields(
          catalog,
          type,
          rule?.scope.type === type ? rule.scope : undefined,
        ),
      );
    fields.replaceChildren(drafts.get(type).field);
  }
  dimension.addEventListener("change", showDimension);
  showDimension();
  let saved = false;
  openDrawer({
    title: rule ? "编辑管理规则" : "新增管理规则",
    buildContent: () =>
      el(
        "div",
        { class: "na-form" },
        managers.element,
        el("label", { class: "na-field" }, "规则名称", label),
        el("label", { class: "na-field" }, "范围类型", dimension),
        fields,
        el("label", { class: "na-actions" }, enabled, "启用规则"),
      ),
    buildFooter: (_, drawer) => {
      const save = button(
        "保存规则",
        async () => {
          if (saved) return;
          await drawer.run(
            async () => {
              const managerAccount = managers.getValue();
              if (!managerAccount) throw new Error("请选择在职主管。");
              const name = label.value.trim();
              if (!name) throw new Error("请输入便于识别的规则名称。");
              const scope = drafts.get(dimension.value).read();
              await request("manager-scopes", {
                rules: [
                  {
                    id:
                      rule?.id ??
                      "scope_" +
                        Date.now().toString(36) +
                        "_" +
                        crypto
                          .getRandomValues(new Uint32Array(1))[0]
                          .toString(36),
                    instanceId: state.instanceId,
                    managerAccount,
                    scope,
                    enabled: enabled.checked,
                    label: name,
                  },
                ],
              });
              saved = true;
              await refresh();
              toast?.("管理范围规则已保存", "success");
            },
            { closeOnSuccess: true },
          );
          if (saved) save.disabled = true;
        },
        { class: "btn-primary" },
      );
      return el(
        "div",
        { class: "na-actions" },
        button("取消", drawer.close),
        save,
      );
    },
  });
}

function tabular(headers, body, label) {
  return el(
    "div",
    { class: "na-table-wrap" },
    el(
      "table",
      { class: "na-table", "aria-label": label },
      el(
        "thead",
        null,
        el(
          "tr",
          null,
          headers.map((header) => el("th", { scope: "col" }, header)),
        ),
      ),
      body,
    ),
  );
}

function simulator(ctx, rulesById, managerName) {
  const { catalog, request } = ctx;
  const output = el("div", { class: "na-form", role: "status" });
  let revision = 0;
  function clearResult() {
    revision++;
    output.replaceChildren();
  }
  const tasks = (catalog.sampleTasks ?? []).map((task) => ({
    value: task.id,
    label: task.name || "任务 #" + task.id,
    description:
      "#" +
      task.id +
      (task.product ? " · " + productNameOf(task.product, catalog) : ""),
  }));
  const task = createSearchablePicker({
    label: "样例任务",
    placeholder: "搜索真实任务名称或编号",
    items: tasks,
    emptyText: "当前没有可见的样例任务，可按属性试算。",
    onChange: clearResult,
  });
  const mode = el(
    "select",
    { class: "bzt-input" },
    el(
      "option",
      { value: "task", selected: Boolean(tasks.length) },
      "选择真实任务",
    ),
    el(
      "option",
      { value: "attributes", selected: !tasks.length },
      "按任务属性试算",
    ),
  );
  const modules = (product) =>
    namedItems(
      (catalog.modules ?? []).filter((item) => item.productId === product),
    );
  const executions = (project) =>
    namedItems(
      (catalog.executions ?? []).filter(
        (item) => project == null || item.projectId === project,
      ),
    );
  const module = createSearchablePicker({
    label: "模块",
    emptyText: "请先选择有可见模块的产品。",
    onChange: clearResult,
  });
  const product = createSearchablePicker({
    label: "产品",
    items: namedItems(catalog.products),
    onChange: (id) => {
      module.setValue(null);
      module.setItems(modules(id));
      clearResult();
    },
  });
  const execution = createSearchablePicker({
    label: "执行",
    items: executions(null),
    onChange: clearResult,
  });
  const project = createSearchablePicker({
    label: "项目",
    items: namedItems(catalog.projects),
    onChange: (id) => {
      execution.setValue(null);
      execution.setItems(executions(id));
      clearResult();
    },
  });
  const assignee = createSearchablePicker({
    label: "任务负责人",
    items: memberItems(catalog.users),
    onChange: clearResult,
  });
  const attributes = el(
    "div",
    { class: "na-form" },
    product.element,
    module.element,
    project.element,
    execution.element,
    assignee.element,
  );
  function showInputs() {
    task.element.hidden = mode.value !== "task";
    attributes.hidden = mode.value !== "attributes";
    clearResult();
  }
  mode.addEventListener("change", showInputs);
  showInputs();
  const preview = button(
    "模拟规则命中",
    async () => {
      const account = assignee.getValue();
      const user = (catalog.users ?? []).find(
        (entry) => entry.account === account,
      );
      const selectedExecution = (catalog.executions ?? []).find(
        (entry) => entry.id === execution.getValue(),
      );
      const payload =
        mode.value === "task"
          ? { taskId: task.getValue() }
          : {
              product: product.getValue(),
              module: module.getValue(),
              project: project.getValue() ?? selectedExecution?.projectId,
              execution: execution.getValue(),
              assignedTo: account,
              teamKeys: user?.teamKeys,
              deptIds: user?.deptId ? [user.deptId] : undefined,
            };
      const input = Object.fromEntries(
        Object.entries(payload).filter(([, value]) => value != null),
      );
      if (!Object.keys(input).length) {
        output.textContent =
          mode.value === "task"
            ? "请选择一项真实任务。"
            : "请至少选择一项任务属性。";
        return;
      }
      const requestedRevision = revision;
      preview.disabled = true;
      output.textContent = "正在试算管理规则…";
      try {
        const result = await request("manager-scopes/preview", input);
        if (requestedRevision !== revision) return;
        const routed = new Map();
        for (const route of result.managers) {
          const entry = routed.get(route.managerAccount) ?? {
            ...route,
            labels: new Map(),
          };
          for (const hit of route.matchedRules ?? []) {
            const rule = rulesById.get(hit.id);
            entry.labels.set(
              hit.id,
              rule?.label ||
                (hit.label !== hit.id ? hit.label : "") ||
                (rule ? scopeSummaryText(rule, catalog) : "未命名规则"),
            );
          }
          routed.set(route.managerAccount, entry);
        }
        if (!routed.size) {
          output.textContent = "所选任务未命中主管管理规则。";
          return;
        }
        const grantLabels = {
          approved: "已授权",
          pending: "待授权",
          revoked: "已撤销",
          missing: "无授权记录",
        };
        const body = el(
          "tbody",
          null,
          [...routed.values()].map((entry) =>
            el(
              "tr",
              null,
              el("td", null, managerName(entry.managerAccount)),
              el(
                "td",
                { class: "na-cell-wrap" },
                [...entry.labels.values()].join("、") || "—",
              ),
              el(
                "td",
                null,
                badge(
                  grantLabels[entry.grantStatus] ?? "授权状态未读取",
                  entry.grantStatus === "approved" ? "success" : "warn",
                ),
              ),
              el(
                "td",
                null,
                entry.scenarioAuthorized
                  ? badge("已授权", "success")
                  : badge("缺少主管通知授权", "warn"),
              ),
              el(
                "td",
                null,
                entry.productAllowed
                  ? badge("已覆盖", "success")
                  : badge("未覆盖或任务产品未知", "warn"),
              ),
            ),
          ),
        );
        output.replaceChildren(
          el("strong", null, "命中 " + routed.size + " 位主管"),
          tabular(
            ["主管", "命中规则", "授权状态", "主管通知", "产品权限"],
            body,
            "规则命中结果",
          ),
        );
      } catch (error) {
        if (requestedRevision === revision)
          output.textContent =
            error instanceof Error ? error.message : "规则试算失败，请重试。";
      } finally {
        preview.disabled = false;
      }
    },
    { class: "btn-primary" },
  );
  return el(
    "section",
    { class: "panel-card na-card" },
    el("h2", null, "规则命中模拟"),
    el(
      "p",
      { class: "na-muted" },
      "试算将展示命中的主管、规则及接收条件。此操作只读。",
    ),
    el("label", { class: "na-field" }, "试算方式", mode),
    task.element,
    attributes,
    el("div", { class: "na-actions" }, preview),
    output,
  );
}

function pilotScopeCard(ctx) {
  const { catalog, state, refresh, request, toast } = ctx;
  const current = state.pilotScope ?? {
    enabled: false,
    accounts: [],
    products: [],
    includeParentTasks: false,
  };
  const enabled = el("input", {
    type: "checkbox",
    role: "switch",
    checked: Boolean(current.enabled),
  });
  const includeParentTasks = el("input", {
    type: "checkbox",
    role: "switch",
    checked: Boolean(current.includeParentTasks),
  });
  const maxSendCount = el("input", {
    type: "number",
    min: "0",
    max: "1000",
    step: "1",
    placeholder: "留空不限（仅约束真实发送）",
    value:
      typeof current.maxSendCount === "number"
        ? String(current.maxSendCount)
        : "",
  });
  const accounts = createSearchablePicker({
    label: "指定试点人员",
    placeholder: "搜索姓名、账号或部门",
    multiple: true,
    items: withCurrent(
      [
        ...memberItems(catalog.users),
        ...(state.grants ?? [])
          .filter(
            ({ principalType, mappingStatus }) =>
              principalType === "wecom_only" && mappingStatus === "approved",
          )
          .map(({ account, displayName }) => ({
            value: account,
            label: displayName + "（纯企微反馈者 · " + account + "）",
          })),
      ],
      current.accounts ?? [],
      "当前试点人员（目录中未读取或已停用）",
    ),
    value: current.accounts ?? [],
    emptyText: "当前没有可选成员。",
  });
  const products = createSearchablePicker({
    label: "指定试点产品",
    placeholder: "搜索产品名称",
    multiple: true,
    items: withCurrent(
      namedItems(catalog.products),
      current.products ?? [],
      "已配置产品",
    ),
    value: current.products ?? [],
    emptyText: "当前没有可选产品。",
  });
  const status = el("p", { class: "na-muted", role: "alert", hidden: true });
  const save = button(
    "保存试点范围",
    async () => {
      status.hidden = true;
      save.disabled = true;
      try {
        const rawCap = maxSendCount.value.trim();
        let parsedCap;
        if (rawCap !== "") {
          const cap = Number(rawCap);
          if (!Number.isInteger(cap) || cap < 0 || cap > 1000) {
            status.textContent =
              "累计真发上限必须为 0 到 1000 之间的整数，或留空表示不限。";
            status.hidden = false;
            return;
          }
          parsedCap = cap;
        }
        await request("pilot-scope", {
          pilotScope: {
            enabled: enabled.checked,
            accounts: accounts.getValue(),
            products: products.getValue(),
            includeParentTasks: includeParentTasks.checked,
            ...(parsedCap !== undefined ? { maxSendCount: parsedCap } : {}),
          },
        });
        await refresh();
        toast?.("试点范围已保存", "success");
      } catch (error) {
        status.textContent = error.message || "保存试点范围失败，请稍后重试。";
        status.hidden = false;
      } finally {
        save.disabled = false;
      }
    },
    { class: "btn-primary" },
  );
  return el(
    "section",
    { class: "panel-card na-card na-form" },
    el("h2", null, "首批试点范围"),
    el(
      "p",
      { class: "na-muted" },
      "启用后，仅试点名单内的员工与产品参与任务/Bug 通知与自助改期；未启用时沿用全局配置。",
    ),
    el("label", { class: "na-actions" }, enabled, "启用首批试点范围限制"),
    el(
      "label",
      { class: "na-actions" },
      includeParentTasks,
      "允许父任务纳入提醒（仅提醒，不开放自助改期）",
    ),
    el(
      "label",
      { class: "na-field" },
      "试点累计真发上限（留空不限）",
      maxSendCount,
    ),
    accounts.element,
    products.element,
    status,
    el("div", { class: "na-actions" }, save),
  );
}

export async function renderScopesPage(container, ctx) {
  const { state, catalog, request, refresh, toast } = ctx;
  const rules = state.managerScopes ?? [];
  const rulesById = new Map(rules.map((rule) => [rule.id, rule]));
  const managerName = createMemberNameResolver(catalog.users);
  const ruleName = (rule) =>
    rule.label || scopeSummaryText(rule, catalog) || "未命名规则";

  function details(rule) {
    openDrawer({
      title: "管理规则详情",
      buildContent: () =>
        el(
          "div",
          { class: "na-form" },
          el("h3", null, ruleName(rule)),
          scopeStatus(rule),
          el("p", null, "主管 " + managerName(rule.managerAccount)),
          el("p", null, "范围 " + scopeSummaryText(rule, catalog)),
          el(
            "p",
            null,
            "最近更新 " +
              formatDateTime(rule.updatedAt ? Number(rule.updatedAt) : null),
          ),
          rule.revokedAt
            ? el(
                "p",
                null,
                "停用时间 " + formatDateTime(Number(rule.revokedAt)),
              )
            : null,
          el(
            "details",
            null,
            el("summary", null, "技术信息"),
            el("p", null, "规则编号 " + rule.id),
          ),
        ),
    });
  }
  function deactivate(rule) {
    openConfirmModal({
      title: "停用规则",
      description:
        "停用「" + ruleName(rule) + "」后，后续改期路由将跳过这条规则。",
      confirmLabel: "停用规则",
      tone: "danger",
      onConfirm: async () => {
        await request("manager-scopes", { revokeRuleId: rule.id });
        await refresh();
        toast?.("管理范围规则已停用", "success");
      },
    });
  }

  const list = el("div", { class: "na-form" });
  function ruleTable(rows, grouped) {
    const body = el(
      "tbody",
      null,
      rows.length
        ? rows.map((rule) =>
            el(
              "tr",
              null,
              el("td", { class: "na-cell-wrap" }, ruleName(rule)),
              grouped ? null : el("td", null, managerName(rule.managerAccount)),
              el("td", null, scopeTypes[rule.scope.type]),
              el(
                "td",
                { class: "na-cell-wrap" },
                scopeSummaryText(rule, catalog) || "范围未读取",
              ),
              el("td", null, scopeStatus(rule)),
              el(
                "td",
                null,
                el(
                  "div",
                  { class: "na-actions" },
                  button("详情", () => details(rule)),
                  button("编辑", () => editRule(ctx, rule)),
                  rule.enabled && !rule.revokedAt
                    ? button("停用规则", () => deactivate(rule))
                    : null,
                ),
              ),
            ),
          )
        : el(
            "tr",
            null,
            el(
              "td",
              { colspan: 6, class: "na-muted" },
              "没有符合条件的管理规则。",
            ),
          ),
    );
    return tabular(
      [
        "规则名称",
        ...(grouped ? [] : ["主管"]),
        "范围类型",
        "管理范围",
        "状态",
        "操作",
      ],
      body,
      "管理规则",
    );
  }
  function draw({ query, chip }) {
    const needle = escapeSearch(query);
    const filtered = rules.filter((rule) =>
      escapeSearch(
        [
          ruleName(rule),
          managerName(rule.managerAccount),
          rule.managerAccount,
          scopeTypes[rule.scope.type],
          scopeSummaryText(rule, catalog),
        ].join(" "),
      ).includes(needle),
    );
    if (chip !== "manager" || !filtered.length) {
      list.replaceChildren(ruleTable(filtered, false));
      return;
    }
    const groups = new Map();
    for (const rule of filtered) {
      if (!groups.has(rule.managerAccount)) groups.set(rule.managerAccount, []);
      groups.get(rule.managerAccount).push(rule);
    }
    list.replaceChildren(
      ...[...groups].map(([account, rows]) =>
        el(
          "section",
          { class: "na-form" },
          el("h3", null, managerName(account)),
          ruleTable(rows, true),
        ),
      ),
    );
  }

  const filter = createFilterToolbar({
    placeholder: "搜索规则、主管或管理范围",
    chips: [
      { value: "list", label: "按规则列表" },
      { value: "manager", label: "按主管分组" },
    ],
    onFilterChange: draw,
  });
  draw(filter.getFilters());
  const pilot = pilotScopeCard(ctx);
  container.replaceChildren(
    el(
      "section",
      { class: "na-page" },
      el(
        "header",
        { class: "na-head" },
        el("h1", null, "管理范围"),
        button("新增管理规则", () => editRule(ctx), { class: "btn-primary" }),
      ),
      pilot,
      el(
        "div",
        { class: "na-kpi-grid" },
        el(
          "article",
          { class: "panel-card na-card" },
          el("h2", null, "已启用规则"),
          el(
            "strong",
            { class: "na-kpi" },
            rules.filter((rule) => rule.enabled && !rule.revokedAt).length,
          ),
        ),
        el(
          "article",
          { class: "panel-card na-card" },
          el("h2", null, "已配置主管"),
          el(
            "strong",
            { class: "na-kpi" },
            new Set(
              rules
                .filter((rule) => rule.enabled && !rule.revokedAt)
                .map((rule) => rule.managerAccount),
            ).size,
          ),
        ),
      ),
      el("section", { class: "panel-card na-card" }, filter.element, list),
      simulator(ctx, rulesById, managerName),
    ),
  );
}
