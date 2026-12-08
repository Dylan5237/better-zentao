import {
  badge,
  createSearchablePicker,
  el,
  openConfirmModal,
  openDrawer,
  renderWecomMessagePreview,
  scopeSummaryText,
} from "./notification-admin-shared.js";

const groups = [
  [
    "工作日与汇总",
    [
      ["workdaysOnly", "仅工作日发送", "boolean"],
      ["digestRunAt", "每日汇总时间", "time"],
      ["dueSoonWorkdays", "临期工作日数", "number", 0],
      [
        "emptyDigestBehavior",
        "无待提醒任务时",
        [
          ["skip", "跳过汇总"],
          ["send", "发送空汇总"],
        ],
      ],
    ],
  ],
  [
    "关键节点提醒",
    [
      ["keyEvents.firstOverdue", "首次逾期", "boolean"],
      ["keyEvents.dueToday", "今日到期", "boolean"],
      ["keyEvents.taskAssigned", "任务指派", "boolean"],
      [
        "ongoingOverdueMode",
        "持续逾期提醒",
        [
          ["digest_only", "仅纳入汇总"],
          ["every_n_workdays", "每隔若干工作日提醒"],
        ],
      ],
      ["overdueEveryNWorkdays", "提醒间隔（工作日）", "number", 1],
    ],
  ],
  [
    "免打扰与静默窗口",
    [
      ["quietHours", "静默时段", "range"],
      [
        "quietHoursPolicy",
        "静默期间的提醒",
        [
          ["defer", "延后发送"],
          ["skip", "跳过"],
        ],
      ],
    ],
  ],
];
const fields = new Map(
  groups.flatMap(([, entries]) => entries.map((entry) => [entry[0], entry])),
);
function equal(left, right) {
  if (left === right) return true;
  if (
    left == null ||
    right == null ||
    typeof left !== "object" ||
    typeof right !== "object"
  )
    return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) => Object.hasOwn(right, key) && equal(left[key], right[key]),
    )
  );
}
const button = (label, onclick, primary = false) =>
  el(
    "button",
    {
      type: "button",
      class: primary ? "btn-primary" : "btn-secondary",
      onclick,
    },
    label,
  );

function getValue(policy, field) {
  const [key, nested] = field.split(".");
  return nested ? policy[key]?.[nested] : policy[key];
}

function setValue(policy, field, value) {
  const [key, nested] = field.split(".");
  if (nested) {
    const children = { ...policy[key] };
    if (value === undefined) delete children[nested];
    else children[nested] = value;
    value = Object.keys(children).length ? children : undefined;
  }
  if (value === undefined) delete policy[key];
  else policy[key] = structuredClone(value);
}

function fieldName(field) {
  return (
    fields.get(field)?.[1] ??
    (field === "digestRunAt_quiet_hours" ? "汇总时间与静默时段" : field)
  );
}

function valueText(field, value) {
  if (value === undefined) return "沿用全局";
  if (value === null) return "—";
  if (field === "digestRunAt_quiet_hours") {
    return (
      "汇总 " +
      valueText("digestRunAt", value.digestRunAt) +
      "，静默 " +
      valueText("quietHours", value.quietHours)
    );
  }
  if (Array.isArray(value)) return value.join(" – ");
  if (typeof value === "boolean") return value ? "开启" : "关闭";
  const options = fields.get(field)?.[2];
  return Array.isArray(options)
    ? (options.find(([key]) => key === value)?.[1] ?? value)
    : String(value);
}

function controlsFor(policy, global, onChange) {
  const refresh = [];
  const isOverride = Boolean(global);
  const effective = (field) =>
    getValue(policy, field) ??
    (isOverride ? getValue(global, field) : undefined);
  const groupNodes = groups.map(([title, entries]) => {
    const rows = entries.map(([field, label, kind, min]) => {
      const custom = isOverride
        ? el(
            "select",
            {
              class: "bzt-input",
              "aria-label": label + "的取值方式",
            },
            el("option", { value: "inherit" }, "沿用全局"),
            el("option", { value: "custom" }, "自定义覆盖"),
          )
        : null;
      const value = effective(field);
      const inputs =
        kind === "range"
          ? ["开始", "结束"].map((edge, i) =>
              el("input", {
                type: "time",
                class: "bzt-input",
                required: true,
                value: value[i],
                "aria-label": label + edge,
              }),
            )
          : [
              Array.isArray(kind)
                ? el(
                    "select",
                    { class: "bzt-input", "aria-label": label },
                    kind.map(([key, text]) =>
                      el(
                        "option",
                        { value: key, selected: value === key },
                        text,
                      ),
                    ),
                  )
                : el("input", {
                    type: kind === "boolean" ? "checkbox" : kind,
                    class: kind === "boolean" ? undefined : "bzt-input",
                    checked: kind === "boolean" && value,
                    value: kind === "boolean" ? undefined : value,
                    required: kind !== "boolean",
                    min,
                    max:
                      kind === "number" ? Number.MAX_SAFE_INTEGER : undefined,
                    step: kind === "number" ? 1 : undefined,
                    "aria-label": label,
                  }),
            ];
      const [input] = inputs;
      const row = el(
        "div",
        { class: "na-field" },
        el("span", null, label),
        custom,
        el("div", { class: "na-actions" }, inputs),
      );
      if (custom)
        custom.value =
          getValue(policy, field) === undefined ? "inherit" : "custom";
      function sync() {
        const inactiveInterval =
          field === "overdueEveryNWorkdays" &&
          effective("ongoingOverdueMode") !== "every_n_workdays";
        row.hidden = !isOverride && inactiveInterval;
        for (const control of inputs) {
          control.disabled =
            custom?.value === "inherit" || (!isOverride && inactiveInterval);
        }
      }
      refresh.push(sync);
      function update() {
        const next =
          custom?.value === "inherit"
            ? undefined
            : kind === "range"
              ? inputs.map((control) => control.value)
              : kind === "boolean"
                ? input.checked
                : kind === "number"
                  ? input.valueAsNumber
                  : input.value;
        if (
          kind !== "number" ||
          custom?.value === "inherit" ||
          input.validity.valid
        )
          setValue(policy, field, next);
        refresh.forEach((syncRow) => syncRow());
        onChange?.();
      }
      for (const control of inputs) control.addEventListener("input", update);
      custom?.addEventListener("change", () => {
        if (custom.value === "inherit") {
          const inherited = getValue(global, field);
          if (kind === "range")
            inputs.forEach((control, index) => {
              control.value = inherited[index];
            });
          else if (kind === "boolean") input.checked = inherited;
          else input.value = inherited;
        }
        update();
      });
      return row;
    });
    return el(
      "fieldset",
      { class: "na-card" },
      el("legend", null, title),
      rows,
    );
  });
  refresh.forEach((syncRow) => syncRow());
  return groupNodes;
}

function scopeEditor(catalog, current) {
  const types = [
    ["product", "产品"],
    ["project_or_execution", "项目或执行"],
    ["team_or_department", "团队或部门"],
  ];
  const type = el(
    "select",
    { class: "bzt-input", "aria-label": "覆盖范围类型" },
    types.map(([value, label]) =>
      el("option", { value, selected: value === current?.type }, label),
    ),
  );
  const panel = el("div", { class: "na-form" });
  let readScope;
  function draw(initial) {
    const selected = type.value;
    const pick = (label, items, value, multiple = false) => {
      const options = items.map((item) => ({
        value: item.id ?? item.key,
        label: item.name,
        description: item.projectId
          ? catalog.projects?.find((project) => project.id === item.projectId)
              ?.name
          : undefined,
      }));
      // Keep saved scope selections editable when a directory read is incomplete.
      for (const key of multiple ? (value ?? []) : [value]) {
        if (key != null && !options.some((item) => item.value === key)) {
          options.push({ value: key, label: label + "名称未读取" });
        }
      }
      const picker = createSearchablePicker({
        label,
        items: options,
        value,
        multiple,
      });
      panel.append(picker.element);
      return picker.getValue;
    };
    panel.replaceChildren();
    if (selected === "product") {
      const product = pick("产品", catalog.products ?? [], initial?.productId);
      readScope = () =>
        product() == null ? null : { type: selected, productId: product() };
    } else if (selected === "project_or_execution") {
      const project = pick("项目", catalog.projects ?? [], initial?.projectId);
      const execution = pick(
        "执行",
        catalog.executions ?? [],
        initial?.executionId,
      );
      readScope = () => {
        const projectId = project();
        const executionId = execution();
        if (projectId == null && executionId == null) return null;
        return {
          type: selected,
          ...(projectId == null ? {} : { projectId }),
          ...(executionId == null ? {} : { executionId }),
        };
      };
    } else {
      const teams = pick("团队", catalog.teams ?? [], initial?.teamKeys, true);
      const departments = pick(
        "部门",
        catalog.departments ?? [],
        initial?.deptIds,
        true,
      );
      readScope = () => {
        const teamKeys = teams();
        const deptIds = departments();
        if (!teamKeys.length && !deptIds.length) return null;
        return {
          type: selected,
          ...(teamKeys.length ? { teamKeys } : {}),
          ...(deptIds.length ? { deptIds } : {}),
        };
      };
    }
  }
  type.addEventListener("change", () => draw());
  draw(current);
  return {
    element: el(
      "div",
      { class: "na-form" },
      el("label", { class: "na-field" }, "范围类型", type),
      panel,
    ),
    read: () => readScope(),
  };
}

function fieldPolicy(config, id) {
  return id === "global"
    ? config.global
    : config.scopedOverrides.find((rule) => rule.id === id)?.policy;
}

function outsideQuietHours(time, [start, end]) {
  return start <= end
    ? time < start || time >= end
    : time < start && time >= end;
}

function proposalFor(config, conflict) {
  const { ruleIds, field, values } = conflict;
  const proposed = structuredClone(config);
  const changedField =
    field === "digestRunAt_quiet_hours" ? "digestRunAt" : field;
  if (!fields.has(changedField)) return null;
  let next =
    values.global ??
    ruleIds.map((id) => values[id]).find((value) => value !== undefined);
  if (field === "digestRunAt_quiet_hours") {
    const windows = ruleIds.map(
      (id) => fieldPolicy(config, id)?.quietHours ?? config.global.quietHours,
    );
    for (const value of Object.values(values)) {
      if (value?.quietHours) windows.push(value.quietHours);
    }
    // Quiet windows are inclusive at the start and exclusive at the end.
    next = windows
      .map(([, end]) => end)
      .sort()
      .find((time) =>
        windows.every((window) => outsideQuietHours(time, window)),
      );
  }
  if (next === undefined) return null;
  const changes = [];
  for (const id of ruleIds) {
    const policy = fieldPolicy(proposed, id);
    if (!policy) continue;
    const previous = getValue(policy, changedField);
    if (equal(next, previous ?? getValue(config.global, changedField)))
      continue;
    if (id !== "global" && previous === undefined && ruleIds.includes("global"))
      continue;
    changes.push({ id, previous, next });
    setValue(policy, changedField, next);
  }
  return changes.length ? { proposed, changedField, changes, next } : null;
}

function policyChanges(saved, proposed, labelFor) {
  const rows = [];
  if (saved.enabled !== proposed.enabled)
    rows.push(
      "启用通知：" +
        valueText("", saved.enabled) +
        " → " +
        valueText("", proposed.enabled),
    );
  const before = new Map(saved.scopedOverrides.map((rule) => [rule.id, rule]));
  const after = new Map(
    proposed.scopedOverrides.map((rule) => [rule.id, rule]),
  );
  for (const id of new Set(["global", ...before.keys(), ...after.keys()])) {
    const previous = before.get(id);
    const next = after.get(id);
    const name = labelFor(id, next ? proposed : saved);
    if (id !== "global" && !next) {
      rows.push("移除范围覆盖：" + name);
      continue;
    }
    if (id !== "global" && (!previous || !equal(previous.scope, next.scope))) {
      rows.push(
        previous
          ? "覆盖范围：" + labelFor(id, saved) + " → " + name
          : "新增范围覆盖：" + name,
      );
    }
    for (const field of fields.keys()) {
      const oldValue = getValue(fieldPolicy(saved, id) ?? {}, field);
      const newValue = getValue(fieldPolicy(proposed, id) ?? {}, field);
      if (!equal(oldValue, newValue)) {
        rows.push(
          name +
            " · " +
            fieldName(field) +
            "：" +
            valueText(field, oldValue) +
            " → " +
            valueText(field, newValue),
        );
      }
    }
  }
  return rows;
}

export async function renderPolicyPage(container, ctx) {
  let saved = structuredClone(ctx.state.policy);
  let draftPolicy = structuredClone(saved);
  let savedConflicts = ctx.state.conflicts ?? [];
  let result = { conflicts: savedConflicts };
  let preview = null;
  let blocked = false;
  let busy = false;
  const users = new Map(
    (ctx.catalog.users ?? []).map((user) => [user.account, user]),
  );
  const nameOf = (account) =>
    users.get(account)?.realname
      ? users.get(account).realname + "（" + account + "）"
      : account;
  const labelFor = (id, config = draftPolicy) => {
    if (id === "global") return "全局默认";
    const index = config.scopedOverrides.findIndex((rule) => rule.id === id);
    return index < 0
      ? "范围覆盖（未读取）"
      : scopeSummaryText(config.scopedOverrides[index], ctx.catalog) +
          "（覆盖 " +
          (index + 1) +
          "）";
  };
  const status = el("p", { class: "na-muted", role: "status" });
  const errors = el("p", {
    class: "na-form-error",
    role: "alert",
    hidden: true,
  });
  const dirtyBadge = badge("已保存", "success");
  const globalCard = el("form", {
    class: "na-card",
    onsubmit: (event) => event.preventDefault(),
  });
  const scopes = el("section", { class: "na-card" });
  const issues = el("section", { class: "na-card", hidden: true });
  const previews = el("section", { class: "na-card" });
  const reset = button("还原为当前生效配置", () => {
    draftPolicy = structuredClone(saved);
    result = { conflicts: savedConflicts };
    preview = null;
    blocked = false;
    status.textContent = "已还原为当前生效配置。";
    errors.hidden = true;
    drawGlobal();
    drawScopes();
    drawResults();
    syncActions();
  });
  const previewButton = button("预览生效结果", () =>
    run(async () => {
      const response = await ctx.request("policy/preview", {
        policy: draftPolicy,
      });
      if (!ctx.current()) return;
      preview = result = response;
      blocked = false;
      drawResults();
      status.textContent = "已更新预览。";
    }),
  );
  const saveButton = button(
    "保存并启用",
    () => run(() => save(draftPolicy), true),
    true,
  );
  const page = el(
    "div",
    { class: "na-page" },
    el("header", { class: "na-head" }, el("h1", null, "通知策略"), dirtyBadge),
    el("div", { class: "na-actions" }, reset, previewButton, saveButton),
    status,
    errors,
    issues,
    globalCard,
    scopes,
    previews,
  );
  container.replaceChildren(page);

  function syncActions() {
    const dirty = !equal(draftPolicy, saved);
    dirtyBadge.textContent = dirty ? "有未保存草稿" : "已保存";
    dirtyBadge.dataset.tone = dirty ? "warn" : "success";
    reset.disabled = busy || !dirty;
    previewButton.disabled = saveButton.disabled = busy;
    saveButton.textContent = draftPolicy.enabled ? "保存并启用" : "保存并停用";
  }

  function edited() {
    result = preview = null;
    blocked = false;
    status.textContent = "";
    errors.hidden = true;
    drawResults();
    syncActions();
  }

  function drawGlobal() {
    const enabled = el("input", {
      type: "checkbox",
      checked: draftPolicy.enabled,
      oninput: (event) => {
        draftPolicy.enabled = event.target.checked;
        edited();
      },
    });
    globalCard.replaceChildren(
      el(
        "div",
        { class: "na-head" },
        el("h2", null, "全局默认"),
        el("label", null, enabled, " 启用任务通知"),
      ),
      ...controlsFor(draftPolicy.global, null, edited),
    );
  }

  function editOverride(existing) {
    const patch = structuredClone(existing?.policy ?? {});
    const scope = scopeEditor(ctx.catalog, existing?.scope);
    const form = el(
      "form",
      { class: "na-form", onsubmit: (event) => event.preventDefault() },
      scope.element,
      controlsFor(patch, draftPolicy.global),
    );
    openDrawer({
      title: existing ? "编辑范围覆盖" : "添加范围覆盖",
      buildContent: () => form,
      buildFooter: (footer, drawer) => {
        footer.append(
          button("取消", drawer.close),
          button(
            "应用到草稿",
            () =>
              drawer.run(
                () => {
                  if (!form.reportValidity()) return false;
                  const selected = scope.read();
                  if (!selected) throw new Error("请选择至少一个对应范围。");
                  const rule = {
                    id:
                      existing?.id ??
                      "rule-" +
                        Date.now()
                          .toString(36)
                          .replace(/[0-9]/gu, (digit) =>
                            String.fromCharCode(97 + Number(digit)),
                          ) +
                        "-" +
                        Array.from(
                          crypto.getRandomValues(new Uint8Array(6)),
                          (byte) => String.fromCharCode(97 + (byte % 26)),
                        ).join(""),
                    instanceId: ctx.state.instanceId,
                    scope: selected,
                    policy: patch,
                  };
                  if (existing) {
                    draftPolicy.scopedOverrides =
                      draftPolicy.scopedOverrides.map((row) =>
                        row.id === rule.id ? rule : row,
                      );
                  } else draftPolicy.scopedOverrides.push(rule);
                  drawScopes();
                  edited();
                },
                { closeOnSuccess: true },
              ),
            true,
          ),
        );
      },
    });
  }

  function drawScopes() {
    scopes.replaceChildren(
      el(
        "div",
        { class: "na-head" },
        el("h2", null, "范围覆盖"),
        button("添加覆盖", () => editOverride()),
      ),
      draftPolicy.scopedOverrides.length
        ? el(
            "div",
            { class: "na-card-grid" },
            draftPolicy.scopedOverrides.map((rule) => {
              const overrides = [...fields.keys()].filter(
                (field) => getValue(rule.policy, field) !== undefined,
              );
              return el(
                "article",
                { class: "na-card" },
                el("h3", null, labelFor(rule.id)),
                el(
                  "p",
                  { class: "na-muted" },
                  overrides.length
                    ? overrides
                        .map(
                          (field) =>
                            fieldName(field) +
                            "：" +
                            valueText(field, getValue(rule.policy, field)),
                        )
                        .join(" · ")
                    : "全部沿用全局",
                ),
                el(
                  "div",
                  { class: "na-actions" },
                  button("编辑", () => editOverride(rule)),
                  button("移除", () => {
                    draftPolicy.scopedOverrides =
                      draftPolicy.scopedOverrides.filter(
                        ({ id }) => id !== rule.id,
                      );
                    drawScopes();
                    edited();
                  }),
                ),
              );
            }),
          )
        : el("p", { class: "na-muted" }, "当前没有范围覆盖。"),
    );
  }

  function conflictValues(field, values) {
    return el(
      "ul",
      null,
      Object.entries(values ?? {}).map(([id, value]) =>
        el(
          "li",
          null,
          labelFor(id),
          " · ",
          fieldName(field),
          "：",
          valueText(field, value),
        ),
      ),
    );
  }

  function drawResults() {
    const conflicts = result?.conflicts ?? [];
    issues.hidden = !(
      blocked ||
      result?.incomplete ||
      result?.departmentUnavailable ||
      conflicts.length
    );
    issues.replaceChildren(
      ...[
        el("h2", null, blocked ? "策略保存被拦截" : "策略校验"),
        blocked
          ? el(
              "p",
              { role: "alert" },
              "先前已保存的有效策略保持不变。草稿已保留，可继续编辑。",
            )
          : null,
        result?.incomplete
          ? el(
              "p",
              null,
              "任务或人员数据读取不完整，服务端无法完成覆盖校验（incomplete）。",
            )
          : null,
        result?.departmentUnavailable
          ? el(
              "p",
              null,
              "部门目录不可用或读取不完整，服务端无法核对部门覆盖（departmentUnavailable）。",
            )
          : null,
        conflicts.map((conflict) => {
          const proposal = proposalFor(draftPolicy, conflict);
          const label =
            conflict.field === "digestRunAt_quiet_hours"
              ? "调整汇总时间避开静默窗口"
              : "一键统一为 " + valueText(conflict.field, proposal?.next);
          return el(
            "article",
            { class: "na-card" },
            el(
              "h3",
              null,
              badge(fieldName(conflict.field), "danger"),
              " ",
              conflict.reason,
            ),
            el(
              "p",
              null,
              "受冲突影响：",
              conflict.accounts?.map(nameOf).join("、") || "服务端未列出人员",
            ),
            conflictValues(
              conflict.field,
              Object.fromEntries(
                conflict.ruleIds.map((id) => [id, conflict.values?.[id]]),
              ),
            ),
            proposal
              ? button(label, () =>
                  run(() => confirmResolution(conflict, proposal), true),
                )
              : null,
          );
        }),
      ]
        .flat()
        .filter(Boolean),
    );
    previews.replaceChildren(
      ...[
        el("h2", null, "员工生效预览"),
        !preview
          ? el(
              "p",
              { class: "na-muted" },
              "点击「预览生效结果」，核对草稿对每位员工的汇总安排。",
            )
          : null,
        preview && !draftPolicy.enabled
          ? el("p", null, "草稿当前停用通知，以下为配置与消息模板预览。")
          : null,
        preview && !preview.digest?.length
          ? el("p", { class: "na-muted" }, "服务端未返回员工预览。")
          : null,
        el(
          "div",
          { class: "na-card-grid" },
          (preview?.digest ?? []).map((row) => {
            const counts = row.segments ?? {};
            return el(
              "article",
              { class: "na-card" },
              el("h3", null, nameOf(row.account)),
              row.conflicted === true
                ? el(
                    "div",
                    { role: "alert" },
                    badge("策略冲突 · 该员工通知已隔离", "danger"),
                    el(
                      "ul",
                      null,
                      (row.conflictReasons ?? []).map((reason) =>
                        el("li", null, reason),
                      ),
                    ),
                    (row.conflictValues ?? []).map(({ field, values }) =>
                      conflictValues(field, values),
                    ),
                  )
                : [
                    el(
                      "p",
                      null,
                      "汇总 ",
                      row.digestRunAt ?? "—",
                      " · 静默 ",
                      valueText("quietHours", row.quietHours),
                    ),
                    el(
                      "p",
                      { class: "na-chip-list" },
                      [
                        ["已逾期", counts.overdue],
                        ["今日到期", counts.due_today],
                        ["即将到期", counts.due_soon],
                      ].map(([label, count]) =>
                        badge(
                          label +
                            " " +
                            (Array.isArray(count)
                              ? count.length
                              : (count ?? "—")),
                        ),
                      ),
                    ),
                    renderWecomMessagePreview(
                      row.message ?? row.previewMessage,
                    ),
                  ],
            );
          }),
        ),
      ].filter(Boolean),
    );
  }

  async function run(action, saving = false) {
    if (busy || !ctx.current() || !globalCard.reportValidity()) return;
    busy = true;
    errors.hidden = true;
    status.textContent = saving ? "正在校验策略…" : "正在预览…";
    const controls = [
      ...page.querySelectorAll("input:enabled, select:enabled, button:enabled"),
    ];
    controls.forEach((control) => {
      control.disabled = true;
    });
    syncActions();
    try {
      await action();
    } catch (error) {
      if (ctx.current()) {
        errors.textContent = error.message || "策略操作失败。";
        errors.hidden = false;
        status.textContent = "";
      }
    } finally {
      busy = false;
      controls.forEach((control) => {
        control.disabled = false;
      });
      syncActions();
    }
  }

  async function save(candidate) {
    const response = await ctx.request("policy", { policy: candidate });
    if (!ctx.current()) return;
    if (response.saved !== true) {
      if (!response.blocked) throw new Error("服务端未确认策略已保存。");
      if (!equal(draftPolicy, candidate)) preview = null;
      draftPolicy = structuredClone(candidate);
      result = response;
      blocked = true;
      status.textContent = "";
      drawGlobal();
      drawScopes();
      drawResults();
      syncActions();
      ctx.toast?.("存在策略冲突，已保留上次生效配置", "warning");
      return;
    }
    saved = structuredClone(candidate);
    draftPolicy = structuredClone(saved);
    savedConflicts = response.conflicts ?? [];
    result = response;
    blocked = false;
    preview = null;
    status.textContent = draftPolicy.enabled
      ? "策略已保存并启用。"
      : "策略已保存，任务通知已停用。";
    drawGlobal();
    drawScopes();
    drawResults();
    syncActions();
    ctx.toast?.(
      draftPolicy.enabled
        ? "通知策略已保存并启用"
        : "通知策略已保存，任务通知已停用",
      "success",
    );
    try {
      const latest = await ctx.refresh({ render: false });
      if (latest?.state) savedConflicts = latest.state.conflicts ?? [];
    } catch {
      if (ctx.current()) status.textContent += " 管理员侧栏状态暂未刷新。";
    }
  }

  async function confirmResolution(
    conflict,
    { proposed, changedField, changes },
  ) {
    const beforeRequest = preview
      ? Promise.resolve(preview)
      : ctx.request("policy/preview", { policy: draftPolicy });
    const [before, after, live] = await Promise.all([
      beforeRequest,
      ctx.request("policy/preview", { policy: proposed }),
      equal(saved, draftPolicy)
        ? beforeRequest
        : ctx.request("policy/preview", { policy: saved }),
    ]);
    if (!ctx.current()) return;
    status.textContent = "";
    if (
      [before, after, live].some(
        (row) =>
          row.incomplete ||
          row.departmentUnavailable ||
          !Array.isArray(row.digest),
      )
    ) {
      throw new Error(
        "服务端预览数据不完整，暂时无法核对一键修改会影响哪些员工。",
      );
    }
    const affected = new Set(conflict.accounts ?? []);
    const afterByAccount = new Map(
      after.digest.map((row) => [row.account, row]),
    );
    for (const comparison of [
      { preview: before, policy: draftPolicy },
      { preview: live, policy: saved },
    ]) {
      const previousByAccount = new Map(
        comparison.preview.digest.map((row) => [row.account, row]),
      );
      for (const account of new Set([
        ...previousByAccount.keys(),
        ...afterByAccount.keys(),
      ])) {
        if (
          comparison.policy.enabled !== proposed.enabled ||
          !equal(previousByAccount.get(account), afterByAccount.get(account))
        ) {
          affected.add(account);
        }
      }
    }
    const pendingChanges = equal(saved, draftPolicy)
      ? []
      : policyChanges(saved, proposed, labelFor);
    openConfirmModal({
      title: "确认调整通知策略",
      description: "确认后会提交以下策略。是否生效以服务端校验为准。",
      confirmLabel: "确认并保存",
      buildContent: () =>
        el(
          "div",
          { class: "na-form" },
          el(
            "ul",
            null,
            changes.map(({ id, previous, next }) =>
              el(
                "li",
                null,
                labelFor(id),
                " · ",
                fieldName(changedField),
                "：",
                previous === undefined
                  ? "沿用全局（" +
                      valueText(
                        changedField,
                        getValue(draftPolicy.global, changedField),
                      ) +
                      "）"
                  : valueText(changedField, previous),
                " → ",
                valueText(changedField, next),
              ),
            ),
          ),
          pendingChanges.length
            ? el(
                "details",
                { open: "" },
                el("summary", null, "相对当前生效配置的全部保存变更"),
                el(
                  "ul",
                  null,
                  pendingChanges.map((change) => el("li", null, change)),
                ),
              )
            : null,
          el("p", null, "服务端预览确认受影响员工（", affected.size, " 位）"),
          affected.size
            ? el(
                "ul",
                null,
                [...affected]
                  .sort()
                  .map((account) => el("li", null, nameOf(account))),
              )
            : el("p", null, "当前未发现受影响员工。"),
        ),
      onConfirm: () => save(proposed),
    });
  }

  drawGlobal();
  drawScopes();
  drawResults();
  syncActions();
}
