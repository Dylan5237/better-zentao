const labels = {
  ready: "已连接",
  unconfigured: "未配置",
  recovering: "正在认证",
  suspended: "已挂起",
  auth_failed: "认证失败",
  revoked: "已撤销",
  matched: "已匹配",
  ambiguous: "有歧义",
  duplicate_wecom_user: "企微 ID 重复",
  missing: "缺失",
  disabled: "已停用",
  pending: "待处理",
  approved: "已批准",
  unrouted: "未路由",
  mapping_missing: "缺少映射",
  unauthorized: "未获授权",
  failed: "失败",
  unknown: "回执未知",
  accepted: "已接收",
  sending: "发送中",
  cancelled: "已取消",
  simulated: "已模拟",
};
const types = {
  product: "产品",
  product_module: "产品与模块",
  project_or_execution: "项目或执行",
  employees: "指定员工",
  team_or_department: "团队或部门",
};
const date = (value) =>
  value == null
    ? "—"
    : new Intl.DateTimeFormat("zh-CN", {
        dateStyle: "short",
        timeStyle: "short",
        timeZone: "Asia/Shanghai",
      }).format(value);

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function button(label, run, primary = false) {
  const element = node(
    "button",
    label,
    primary ? "btn-primary" : "btn-secondary",
  );
  element.type = "button";
  element.addEventListener("click", run);
  return element;
}

function field(label, control) {
  const wrapper = node("label", null, "notification-admin-field");
  wrapper.append(node("span", label), control);
  return wrapper;
}

function input(type, value = "") {
  const element = node("input", null, "bzt-input");
  element.type = type;
  if (type === "checkbox") element.checked = Boolean(value);
  else element.value = value;
  return element;
}

function dropdown(options, selected) {
  const element = node("select", null, "bzt-input");
  for (const [value, title] of Object.entries(options)) {
    const option = node("option", title);
    option.value = value;
    element.append(option);
  }
  element.value = selected;
  return element;
}

function grid() {
  return node("div", null, "notification-admin-fields");
}

function itemList(parent, items, empty = "暂无记录") {
  const list = node("ul", null, "notification-admin-list");
  for (const item of items) list.append(node("li", item));
  parent.append(
    items.length ? list : node("p", empty, "notification-admin-muted"),
  );
}

function table(headings, rows, empty = "暂无记录") {
  if (!rows.length) return node("p", empty, "notification-admin-muted");
  const area = node("div", null, "notification-admin-table");
  const element = node("table");
  const head = node("thead");
  const header = node("tr");
  for (const title of headings) {
    const th = node("th", title);
    th.scope = "col";
    header.append(th);
  }
  head.append(header);
  const items = node("tbody");
  for (const row of rows) {
    const tr = node("tr");
    for (const item of row) {
      const cell = node("td");
      if (typeof item === "object" && item !== null) cell.append(item);
      else cell.textContent = item ?? "—";
      tr.append(cell);
    }
    items.append(tr);
  }
  element.append(head, items);
  area.append(element);
  return area;
}

function status(value) {
  const element = node(
    "span",
    labels[value] ?? value,
    "notification-admin-badge",
  );
  element.dataset.state = value;
  return element;
}

function summary(values) {
  return Object.entries(values)
    .map(([name, n]) => (labels[name] ?? name) + " " + n)
    .join(" · ");
}

function json(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(label + "不是有效 JSON。");
  }
}

function upload(label, target) {
  const file = input("file");
  file.accept = ".json,application/json";
  file.addEventListener("change", async () => {
    const selected = file.files?.[0];
    if (selected && selected.size <= 64_000)
      target.value = await selected.text();
    else if (selected) window.alert("请选择 64 KB 以内的 JSON 文件。");
    file.value = "";
  });
  return field(label, file);
}

const csv = (value) =>
  value
    .split(/[,，]/u)
    .map((part) => part.trim())
    .filter(Boolean);
const ids = (value) =>
  csv(value).map((part) => {
    const value = Number(part);
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new Error("编号须为正整数。");
    return value;
  });
const optionalId = (control) =>
  control.value ? ids(control.value)[0] : undefined;

function scopeForm(initial, supported = types) {
  const body = grid();
  const type = dropdown(supported, initial?.type ?? "product");
  const fields = grid();
  const definitions = {
    product: [["productId", "产品编号", "id"]],
    product_module: [
      ["productId", "产品编号", "id"],
      ["moduleId", "模块编号", "id"],
    ],
    project_or_execution: [
      ["projectId", "项目编号", "optional"],
      ["executionId", "执行编号", "optional"],
    ],
    employees: [["accounts", "禅道员工账号（逗号分隔）", "csv"]],
    team_or_department: [
      ["teamKeys", "团队键（逗号分隔）", "csv"],
      ["deptIds", "部门编号（逗号分隔）", "ids"],
    ],
  };
  let rendered;
  function draw() {
    rendered = definitions[type.value].map(([key, title, kind]) => {
      const element = input(
        ["id", "optional"].includes(kind) ? "number" : "text",
        initial?.[key] ?? "",
      );
      return { key, kind, element, field: field(title, element) };
    });
    fields.replaceChildren(...rendered.map((entry) => entry.field));
  }
  draw();
  type.addEventListener("change", draw);
  body.append(field("范围类型", type), fields);
  return {
    body,
    value() {
      const scope = { type: type.value };
      for (const { key, kind, element } of rendered) {
        if (kind === "id" && !element.value)
          throw new Error("请填写必填编号。");
        if (!element.value) continue;
        scope[key] =
          kind === "csv"
            ? csv(element.value)
            : kind === "ids"
              ? ids(element.value)
              : optionalId(element);
      }
      return scope;
    },
  };
}

function overview(panel, state, act, refresh) {
  panel.append(node("h2", "后台采集与总览"), status(state.collector.state));
  const { scope } = state.collector;
  const display = (values) => (values.length ? values.join("、") : "未配置");
  panel.append(
    node(
      "p",
      "产品 " + display(scope.products) + " · 项目 " + display(scope.projects),
    ),
    node(
      "p",
      "最近认证 " +
        date(state.collector.lastAuthenticatedAt) +
        (state.collector.errorCode ? " · " + state.collector.errorCode : ""),
    ),
    node(
      "p",
      "运维通过 systemd LoadCredential 托管专用只读凭据。页面只显示采集状态。",
    ),
    node("h3", "当前实例出箱"),
    node("p", summary(state.outbox)),
  );
  const result = node("div", null, "notification-admin-result");
  result.setAttribute("aria-live", "polite");
  panel.append(
    button(
      "执行一轮安全模拟试跑",
      act(async () => {
        const simulated = await act.request("simulate", {});
        result.replaceChildren(
          node("h3", "本轮模拟回执"),
          node(
            "p",
            "只读任务 " +
              simulated.tasks +
              " · 已授权接收人 " +
              simulated.recipients +
              " · " +
              summary(simulated.outbox),
          ),
          node(
            "p",
            simulated.bugs?.baselineEstablished
              ? "已在独立账本建立模拟 Bug 基线。"
              : "本轮未建立新 Bug 基线。",
          ),
        );
        itemList(
          result,
          [...simulated.taskGaps, ...(simulated.bugs?.gaps ?? [])].map(
            (gap) => gap.source + " · " + gap.reasonCode,
          ),
          "本轮没有读取缺口",
        );
      }),
      true,
    ),
  );
  if (scope.products.length) {
    panel.append(
      button(
        "轮换并重新连接",
        act(async () => {
          await act.request("collector/rotate", {});
          await refresh();
        }),
      ),
      button(
        "撤销采集会话",
        act(async () => {
          await act.request("collector/revoke", {});
          await refresh();
        }),
      ),
    );
  }
  panel.append(result, node("h3", "最近缺口"));
  itemList(
    panel,
    state.gaps.map((gap) => gap.source + " · " + gap.reasonCode),
  );
  panel.append(node("h3", "运维与管理审计"));
  itemList(panel, [
    ...state.recentCollectorEvents
      .slice()
      .reverse()
      .map(
        (event) =>
          (labels[event.state] ?? event.state) +
          (event.errorCode ? " · " + event.errorCode : ""),
      ),
    ...state.audit.map(
      (event) =>
        date(event.createdAt) +
        " · " +
        event.actorAccount +
        " · " +
        event.action +
        " · " +
        event.targetKey,
    ),
  ]);
}

function recipients(panel, state, act, refresh) {
  const candidates = node("textarea", null, "bzt-input");
  candidates.placeholder =
    '[{"userId":"wx-example","account":"example","realname":"示例"}]';
  const directory = node("textarea", null, "bzt-input");
  directory.placeholder =
    '[{"account":"example","realname":"示例","deleted":false}]';
  const staging = node("div");
  const source = () => ({
    candidates: json(candidates.value, "企微成员清单"),
    directory: directory.value.trim()
      ? json(directory.value, "禅道目录")
      : undefined,
  });
  panel.append(
    node("h2", "人员匹配与接收授权"),
    node(
      "p",
      "按精确账号或唯一实名匹配。确认前请核对人员身份和接收范围。禅道目录留空时读取当前实例目录。",
    ),
    field("企微成员候选 JSON", candidates),
    upload("导入企微候选文件", candidates),
    field("禅道目录 JSON（可选）", directory),
    upload("导入禅道目录文件", directory),
    button(
      "批量匹配",
      act(async () => {
        const data = source();
        const { matches } = await act.request("recipients/match", data);
        const rows = [];
        const choices = [];
        const existing = new Map(
          state.grants.map((grant) => [grant.account, grant]),
        );
        for (const match of matches) {
          if (match.matchState !== "matched") {
            rows.push([
              match.account,
              status(match.reason ?? match.matchState),
              "—",
              "—",
            ]);
            continue;
          }
          const grant = existing.get(match.account);
          const selected = input("checkbox", false);
          const controls = grid();
          const rights = {
            taskNotifyAuthorized: "任务提醒",
            bugNotifyAuthorized: "Bug 受理",
            bugMinimalDisclosureApproved: "Bug 最小披露",
            managerNotifyAuthorized: "管理者通知",
          };
          const inputs = Object.entries(rights).map(([key, label]) => {
            const element = input("checkbox", grant?.[key] === true);
            controls.append(field(label, element));
            return [key, element];
          });
          const products = input("text", grant?.allowedProducts ?? "");
          controls.append(field("允许产品（编号逗号分隔或 *）", products));
          choices.push({ match, selected, products, inputs });
          rows.push([
            field(match.account, selected),
            status("matched"),
            match.wecomUserId,
            controls,
          ]);
        }
        staging.replaceChildren(
          table(["接收人", "匹配", "企微 ID", "授权"], rows),
          button(
            "确认选中授权",
            act(async () => {
              const confirmations = choices
                .filter(({ selected }) => selected.checked)
                .map(({ match, products, inputs }) => ({
                  account: match.account,
                  wecomUserId: match.wecomUserId,
                  allowedProducts:
                    products.value.trim() === "*" ? "*" : ids(products.value),
                  ...Object.fromEntries(
                    inputs.map(([key, element]) => [key, element.checked]),
                  ),
                }));
              if (!confirmations.length)
                throw new Error("请选择需要确认的接收者。");
              await act.request("recipients/confirm", {
                ...data,
                confirmations,
              });
              await refresh();
            }),
            true,
          ),
        );
      }),
      true,
    ),
    staging,
    node("h3", "已有授权"),
  );
  panel.append(
    table(
      ["账号", "映射", "场景", "产品范围", "操作"],
      state.grants.map((grant) => [
        grant.account,
        status(grant.mappingStatus),
        [
          grant.taskNotifyAuthorized && "任务",
          grant.bugNotifyAuthorized && "Bug",
          grant.bugMinimalDisclosureApproved && "最小披露",
          grant.managerNotifyAuthorized && "管理者",
        ]
          .filter(Boolean)
          .join(" / ") || "—",
        Array.isArray(grant.allowedProducts)
          ? grant.allowedProducts.join("、")
          : grant.allowedProducts,
        grant.mappingStatus === "revoked"
          ? "已停止"
          : button(
              "立即撤销",
              act(async () => {
                await act.request("recipients/revoke", {
                  account: grant.account,
                });
                await refresh();
              }),
            ),
      ]),
    ),
  );
}

function managers(panel, state, act, refresh) {
  const editor = node("div");
  const edit = (rule) => {
    const id = input("text", rule?.id ?? "");
    id.readOnly = rule !== undefined;
    const name = input("text", rule?.managerAccount ?? "");
    const label = input("text", rule?.label ?? "");
    const enabled = input("checkbox", rule?.enabled ?? true);
    const selected = scopeForm(rule?.scope);
    const row = grid();
    row.append(
      field("规则编号", id),
      field("管理者禅道账号", name),
      field("备注（可选）", label),
      field("启用", enabled),
    );
    editor.replaceChildren(
      row,
      selected.body,
      button(
        "保存规则",
        act(async () => {
          await act.request("manager-scopes", {
            rules: [
              {
                id: id.value,
                instanceId: state.instanceId,
                managerAccount: name.value,
                scope: selected.value(),
                enabled: enabled.checked,
                label: label.value || undefined,
              },
            ],
          });
          await refresh();
        }),
        true,
      ),
    );
  };
  edit();
  panel.append(
    node("h2", "管理者范围与改期补救"),
    button("新增管理范围", () => edit()),
    editor,
    table(
      ["规则", "管理者", "范围", "状态", "操作"],
      state.managerScopes.map((rule) => {
        const controls = node("div", null, "notification-admin-actions");
        controls.append(button("编辑", () => edit(rule)));
        if (rule.enabled)
          controls.append(
            button(
              "停用",
              act(async () => {
                await act.request("manager-scopes", { revokeRuleId: rule.id });
                await refresh();
              }),
            ),
          );
        return [
          rule.id + (rule.label ? " · " + rule.label : ""),
          rule.managerAccount,
          types[rule.scope.type] +
            " · " +
            Object.values(rule.scope).slice(1).join(" / "),
          rule.enabled ? "启用" : "停用",
          controls,
        ];
      }),
    ),
  );
  const sample = grid();
  const taskFields = [
    ["taskId", "从禅道读取的样例任务编号（可选）", "id"],
    ["product", "产品编号", "id"],
    ["module", "模块编号", "id"],
    ["project", "项目编号", "id"],
    ["execution", "执行编号", "id"],
    ["assignedTo", "负责账号", "text"],
    ["teamKeys", "团队键（逗号分隔）", "csv"],
    ["deptIds", "部门编号（逗号分隔）", "ids"],
  ].map(([key, label, kind]) => {
    const element = input(kind === "id" ? "number" : "text");
    sample.append(field(label, element));
    return { key, kind, element };
  });
  const routed = node("div");
  panel.append(
    node("h3", "命中预览"),
    sample,
    button(
      "预览管理者",
      act(async () => {
        const payload = {};
        for (const { key, kind, element } of taskFields) {
          if (!element.value) continue;
          payload[key] =
            kind === "id"
              ? optionalId(element)
              : kind === "csv"
                ? csv(element.value)
                : kind === "ids"
                  ? ids(element.value)
                  : element.value;
        }
        const preview = await act.request("manager-scopes/preview", payload);
        routed.replaceChildren(
          table(
            ["命中管理者", "匹配规则"],
            preview.managers.map((item) => [
              item.managerAccount,
              item.matchedRuleIds.join("、"),
            ]),
            "没有命中的管理者",
          ),
        );
      }),
    ),
    routed,
    node("h3", "待补救改期通知"),
  );
  panel.append(
    table(
      ["改期编号", "任务", "管理者", "状态", "原因", "操作"],
      state.deadlineRemediation.map((row) => [
        row.requestId,
        "#" + row.taskId,
        row.managerAccount,
        status(row.state),
        row.reasonCode,
        row.state === "unknown"
          ? "仅人工核对"
          : button(
              "安全补发",
              act(async () => {
                await act.request("deadline-remediate", {
                  requestId: row.requestId,
                });
                await refresh();
              }),
            ),
      ]),
    ),
  );
}

function policyTab(panel, state, act, refresh) {
  const policy = state.policy;
  const value = policy.global;
  const global = grid();
  const settings = [
    ["workdaysOnly", "仅工作日汇总", input("checkbox", value.workdaysOnly)],
    ["digestRunAt", "汇总时间", input("time", value.digestRunAt)],
    ["dueSoonWorkdays", "临期工作日数", input("number", value.dueSoonWorkdays)],
    [
      "emptyDigestBehavior",
      "空汇总",
      dropdown({ skip: "跳过", send: "发送" }, value.emptyDigestBehavior),
    ],
    [
      "ongoingOverdueMode",
      "持续逾期",
      dropdown(
        { digest_only: "仅汇总", every_n_workdays: "每 N 个工作日提醒" },
        value.ongoingOverdueMode,
      ),
    ],
    [
      "overdueEveryNWorkdays",
      "逾期间隔工作日",
      input("number", value.overdueEveryNWorkdays),
    ],
    [
      "quietHoursPolicy",
      "静默策略",
      dropdown(
        { defer: "结束后复核发送", skip: "跳过" },
        value.quietHoursPolicy,
      ),
    ],
  ];
  const enabled = input("checkbox", policy.enabled);
  const quietStart = input("time", value.quietHours[0]);
  const quietEnd = input("time", value.quietHours[1]);
  const events = [
    ["firstOverdue", "首次逾期"],
    ["dueToday", "今日到期"],
    ["taskAssigned", "新任务指派"],
  ].map(([key, title]) => [
    key,
    title,
    input("checkbox", value.keyEvents[key]),
  ]);
  global.append(
    field("启用统一任务策略", enabled),
    ...settings.map(([, title, element]) => field(title, element)),
    field("静默开始", quietStart),
    field("静默结束", quietEnd),
    ...events.map(([, title, element]) => field(title, element)),
  );
  const draft = policy.scopedOverrides.slice();
  const list = node("div");
  const editor = node("div");
  const response = node("div", null, "notification-admin-result");
  response.setAttribute("aria-live", "polite");
  const policyScopes = {
    product: types.product,
    project_or_execution: types.project_or_execution,
    team_or_department: types.team_or_department,
  };
  function edit(index) {
    const row = draft[index];
    const id = input("text", row?.id ?? "");
    const selected = scopeForm(row?.scope, policyScopes);
    const patch = node("textarea", null, "bzt-input");
    patch.value = JSON.stringify(row?.policy ?? {}, null, 2);
    patch.placeholder = '{"dueSoonWorkdays":2}';
    editor.replaceChildren(
      field("覆盖规则编号", id),
      selected.body,
      field("要覆盖的策略字段 JSON（只填写差异）", patch),
      button(
        "应用到草稿",
        act(async () => {
          const rule = {
            id: id.value,
            instanceId: state.instanceId,
            scope: selected.value(),
            policy: json(patch.value, "覆盖字段"),
          };
          if (index < 0) draft.push(rule);
          else draft[index] = rule;
          editor.replaceChildren();
          draw();
        }),
      ),
    );
  }
  function draw() {
    list.replaceChildren(
      table(
        ["规则", "范围", "覆盖字段", "操作"],
        draft.map((rule, i) => {
          const operations = node("div", null, "notification-admin-actions");
          operations.append(
            button("编辑", () => edit(i)),
            button("移除", () => {
              draft.splice(i, 1);
              editor.replaceChildren();
              draw();
            }),
          );
          return [
            rule.id,
            types[rule.scope.type],
            Object.keys(rule.policy).join("、"),
            operations,
          ];
        }),
      ),
    );
  }
  function payload() {
    return {
      policy: {
        enabled: enabled.checked,
        scopedOverrides: draft,
        global: {
          ...Object.fromEntries(
            settings.map(([key, , element]) => [
              key,
              element.type === "checkbox"
                ? element.checked
                : element.type === "number"
                  ? Number(element.value)
                  : element.value,
            ]),
          ),
          quietHours: [quietStart.value, quietEnd.value],
          keyEvents: Object.fromEntries(
            events.map(([key, , element]) => [key, element.checked]),
          ),
        },
      },
    };
  }
  function conflicts(result) {
    response.replaceChildren();
    if (
      result.conflicts.length ||
      result.incomplete ||
      result.departmentUnavailable
    ) {
      const details = node("div", null, "notification-admin-conflict");
      details.append(
        node(
          "p",
          result.blocked || result.saved === false
            ? "当前草稿无法启用。"
            : "存在待核对项。",
        ),
      );
      if (result.incomplete) details.append(node("p", "任务归属证据不完整。"));
      if (result.departmentUnavailable)
        details.append(node("p", "部门目录不可用。"));
      itemList(
        details,
        result.conflicts.map(
          ({ ruleIds, field }) => ruleIds.join(" / ") + " · " + field,
        ),
      );
      response.append(details);
    }
  }
  draw();
  conflicts({ conflicts: state.conflicts });
  panel.append(
    node("h2", "统一任务通知策略"),
    global,
    node("h3", "范围覆盖"),
    button("新增覆盖", () => edit(-1)),
    editor,
    list,
    button(
      "预览个人汇总与关键节点",
      act(async () => {
        const result = await act.request("policy/preview", payload());
        conflicts(result);
        response.append(
          table(
            ["账号", "汇总时间", "逾期 / 今日 / 临期", "关键节点", "静默"],
            result.digest.map((row) => [
              row.account,
              row.digestRunAt,
              [
                row.segments.overdue,
                row.segments.due_today,
                row.segments.due_soon,
              ]
                .map((group) => group.map((id) => "#" + id).join("、") || "—")
                .join(" / "),
              Object.entries(row.keyEvents)
                .filter(([, on]) => on)
                .map(
                  ([key]) =>
                    events.find(([value]) => value === key)?.[1] ?? key,
                )
                .join("、"),
              row.quietHours.join("–") +
                (row.quietHoursPolicy === "defer"
                  ? " · 结束后复核"
                  : " · 跳过"),
            ]),
          ),
        );
      }),
    ),
    button(
      "保存策略",
      act(async () => {
        const result = await act.request("policy", payload());
        conflicts(result);
        if (result.saved) await refresh();
      }),
      true,
    ),
    response,
  );
}

function bugs(panel, state) {
  panel.append(
    node("h2", "Bug 反馈与 D1 调研状态"),
    node(
      "p",
      "D1 发布事实来源待现场核实（O-12）。release.read 尚未验证，自动发布通知已暂停。",
      "notification-admin-conflict",
    ),
    table(
      ["产品作用域", "启用时间", "基线完成", "最大历史编号", "永久静默"],
      state.bugLaunches.map((row) => [
        row.scopeKey,
        date(row.enabledAt),
        date(row.baselineCompletedAt),
        row.maxHistoricalBugId,
        row.historicalCount,
      ]),
    ),
    node("h3", "反馈人填写约定"),
    node(
      "p",
      "用半角逗号分隔禅道账号，无空格，建议不超过 5 人。字段最多 100 个字符。",
    ),
    node(
      "p",
      "例如 alice,bob。超长、可能截断、含 HTML 实体或存在同名歧义的部分进入待确认。",
    ),
    node("h3", "受理文案示例"),
    node("pre", state.bugSample.replace(/\*\*|<\/?font\b[^>]*>/giu, "")),
  );
}

export async function renderNotificationAdmin(container, scope) {
  const tabs = [
    ["后台采集与总览", overview],
    ["人员匹配与接收授权", recipients],
    ["管理者范围与改期补救", managers],
    ["统一任务通知策略", policyTab],
    ["Bug 反馈与 D1", bugs],
  ];
  const tablist = node("div", null, "notification-admin-tabs");
  tablist.setAttribute("role", "tablist");
  tablist.setAttribute("aria-label", "通知配置");
  const live = node("p", "正在读取配置…", "notification-admin-status");
  live.setAttribute("role", "status");
  const panel = node("section");
  panel.id = "notification-admin-panel";
  panel.tabIndex = 0;
  panel.setAttribute("role", "tabpanel");
  let active = 0;
  let state;
  let busy = false;
  const act = (run) => async () => {
    if (busy || !scope.current()) return;
    busy = true;
    live.textContent = "处理中…";
    try {
      await run();
      if (scope.current()) live.textContent = "操作完成";
    } catch (error) {
      if (scope.current()) live.textContent = error.message || "操作失败。";
    } finally {
      busy = false;
    }
  };
  act.request = scope.request;
  function draw() {
    if (!scope.current() || !state) return;
    panel.replaceChildren();
    buttons.forEach((tab, index) => {
      tab.tabIndex = index === active ? 0 : -1;
      tab.setAttribute("aria-selected", String(index === active));
    });
    panel.setAttribute("aria-labelledby", buttons[active].id);
    tabs[active][1](panel, state, act, refresh);
  }
  async function refresh() {
    state = await scope.request("state");
    draw();
  }
  const buttons = tabs.map(([name], index) => {
    const tab = button(name, () => {
      active = index;
      draw();
    });
    tab.id = "notification-admin-tab-" + index;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", panel.id);
    tab.addEventListener("keydown", (event) => {
      const keys = {
        ArrowRight: (index + 1) % tabs.length,
        ArrowLeft: (index + tabs.length - 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      };
      if (Object.hasOwn(keys, event.key)) {
        event.preventDefault();
        active = keys[event.key];
        draw();
        buttons[active].focus();
      }
    });
    tablist.append(tab);
    return tab;
  });
  container.replaceChildren(node("h1", "通知配置管理"), tablist, live, panel);
  await refresh();
  if (scope.current()) live.textContent = "";
}
