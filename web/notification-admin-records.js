import {
  badge,
  createFilterToolbar,
  createMemberNameResolver,
  deliveryStateMeta,
  el,
  formatDateTime,
  openConfirmModal,
  openDrawer,
  reasonCodeLabel,
} from "./notification-admin-shared.js";

const limit = 20;
const filters = [
  { value: "all", label: "全部" },
  { value: "simulated", label: "模拟" },
  { value: "pending", label: "待发送" },
  { value: "accepted", label: "接口已接受" },
  { value: "confirmed", label: "实际收件确认" },
  { value: "failed", label: "失败" },
  { value: "unknown", label: "结果未知" },
  { value: "cancelled", label: "已取消" },
];
const explanations = {
  simulated: "由沙箱生成，没有实际投递。",
  pending: "记录已排队，等待发送。",
  accepted: "企微接口已受理，尚无人工收件确认。",
  confirmed: "管理员依据人工核对结果登记了实际收件。",
  failed: "记录有明确的失败结果，改期通知可按接收人判断是否允许补救。",
  unknown: "无法确认接口处理结果，禁止自动重发。",
  cancelled: "该条发送已取消。",
};
const scenarios = {
  task_due_soon: "任务即将到期",
  task_due_today: "任务今日到期",
  task_overdue: "任务已逾期",
  task_deadline_changed: "任务改期",
  task_daily_digest: "任务每日汇总",
  task_assigned: "任务指派",
  bug_accepted: "BUG 受理",
  bug_released: "BUG 发布",
};
const auditLabels = {
  confirm: "确认接收授权",
  revoke: "撤销接收授权",
  manager_save: "保存主管规则",
  manager_revoke: "撤销主管规则",
  policy_save: "保存通知策略",
  pilot_save: "保存试点范围",
  deadline_remediate: "补救改期通知",
  deadline_review_resolve: "改期核对结案",
  collector_rotate: "轮换采集凭据",
  collector_revoke: "撤销采集凭据",
  receipt_confirm: "登记实际收件",
  unknown_ack: "登记人工核对结论",
};
const remediable = new Set([
  "failed",
  "unrouted",
  "unauthorized",
  "mapping_missing",
]);
const button = (label, onclick) =>
  el(
    "button",
    { type: "button", class: "btn-secondary btn-sm", onclick },
    label,
  );
const cell = (value, cls) => el("td", { class: cls }, value ?? "—");

function table(headings, body) {
  return el(
    "div",
    { class: "na-table-wrap" },
    el(
      "table",
      { class: "na-table" },
      el(
        "thead",
        null,
        el(
          "tr",
          null,
          headings.map((heading) => el("th", { scope: "col" }, heading)),
        ),
      ),
      body,
    ),
  );
}

function fillRows(body, columns, rows, empty) {
  body.replaceChildren(
    ...(rows.length
      ? rows
      : [el("tr", null, el("td", { colspan: columns }, empty))]),
  );
}

function statusMeta(row) {
  return row.state === "sending"
    ? { label: "发送处理中", tone: "info" }
    : deliveryStateMeta(row.state, row.receiptConfirmed);
}

function statusBadge(row) {
  const { label, tone } = statusMeta(row);
  return badge(label, tone);
}

async function loadOutbox(ctx, { chip, query, scenario }, offset, isCurrent) {
  const receiptFiltered = chip === "accepted" || chip === "confirmed";
  const state = receiptFiltered ? "accepted" : chip === "all" ? null : chip;
  const body = {
    ...(state ? { state } : {}),
    ...(scenario ? { scenario } : {}),
    ...(query ? { query } : {}),
    limit,
  };
  if (!receiptFiltered) return ctx.request("outbox", { ...body, offset });

  // The API stores receipt confirmations alongside accepted items. Page the
  // accepted stream before slicing the selected receipt status.
  const items = [];
  let matchCount = 0;
  let serverOffset = 0;
  let total;
  do {
    if (!isCurrent()) return null;
    const page = await ctx.request("outbox", { ...body, offset: serverOffset });
    for (const row of page.items) {
      if ((row.receiptConfirmed === true) !== (chip === "confirmed")) continue;
      if (matchCount >= offset) items.push(row);
      matchCount += 1;
    }
    serverOffset += page.items.length;
    if (!page.items.length || serverOffset >= page.total) {
      total = matchCount;
      break;
    }
  } while (items.length <= limit);
  return { items: items.slice(0, limit), total, hasMore: items.length > limit };
}

export async function renderRecordsPage(container, ctx) {
  let currentTab = "outbox";
  let offset = 0;
  let revision = 0;
  let searchDelay;
  const resolveName = createMemberNameResolver(ctx.catalog.users);
  const nameOf = (account, fallback = "—") =>
    account ? resolveName(account, fallback) : fallback;
  function auditTargetLabel(row) {
    const key = row.targetKey;
    if (!key) return "—";
    if (key === "policy") return "统一任务通知策略";
    if (key === "collector") return "后台采集会话";
    if (key === "batch") return "批量成员授权";
    const rule = (ctx.state.managerScopes ?? []).find(
      (entry) => String(entry.id) === String(key),
    );
    if (rule) return rule.label || "管理范围规则";
    if (row.action === "confirm" || row.action === "revoke")
      return nameOf(key, key);
    if (row.action === "receipt_confirm" || row.action === "unknown_ack")
      return "发送流水 #" + key;
    return nameOf(key, key);
  }
  const feedback = el("p", { class: "na-muted", role: "status" });
  const outboxBody = el("tbody");
  const remediationBody = el("tbody");
  const auditBody = el("tbody");
  const pageStatus = el("p", { role: "status" });
  const prev = button("上一页", () => {
    offset -= limit;
    void refreshOutbox();
  });
  const next = button("下一页", () => {
    offset += limit;
    void refreshOutbox();
  });
  const retry = button("重试读取", () => void refreshOutbox());
  retry.hidden = true;
  const scenario = el(
    "select",
    { class: "bzt-input", "aria-label": "通知类型", onchange: filterChanged },
    el("option", { value: "" }, "全部通知类型"),
    Object.entries(scenarios).map(([value, label]) =>
      el("option", { value }, label),
    ),
  );
  const toolbar = createFilterToolbar({
    placeholder: "搜索接收人、任务或 BUG 编号",
    chips: filters,
    onFilterChange: filterChanged,
  });
  const panels = {
    outbox: el(
      "section",
      { class: "na-card" },
      el(
        "details",
        null,
        el("summary", null, "发送状态说明"),
        el(
          "ul",
          null,
          filters
            .slice(1)
            .map(({ value, label }) =>
              el(
                "li",
                null,
                el("strong", null, label),
                " · ",
                explanations[value],
              ),
            ),
        ),
      ),
      el(
        "div",
        { class: "na-actions" },
        scenario,
        button("刷新流水", () => void refreshOutbox()),
      ),
      toolbar.element,
      table(
        ["生成时间", "通知类型", "关联对象", "接收人", "状态", "操作"],
        outboxBody,
      ),
      el("div", { class: "na-actions" }, prev, next, pageStatus, retry),
    ),
    remediation: el(
      "section",
      { class: "na-card" },
      el(
        "p",
        { class: "na-muted" },
        "每位主管一条记录，可分别核对通知和补救结果。",
      ),
      table(
        ["任务", "主管", "命中规则", "状态", "更新时间", "操作"],
        remediationBody,
      ),
    ),
    audit: el(
      "section",
      { class: "na-card" },
      table(["时间", "操作者", "操作", "关联记录"], auditBody),
    ),
  };
  const tabs = [
    ["outbox", "通知发送流水"],
    ["remediation", "待补救改期通知"],
    ["audit", "管理员操作审计"],
  ];
  const tabButtons = tabs.map(([id, label], index) =>
    el(
      "button",
      {
        type: "button",
        class: "btn-secondary btn-sm",
        role: "tab",
        id: "na-records-tab-" + id,
        "aria-controls": "na-records-panel-" + id,
        onclick: () => void selectTab(id),
        onkeydown: (event) => {
          const positions = {
            ArrowLeft: (index + tabs.length - 1) % tabs.length,
            ArrowRight: (index + 1) % tabs.length,
            Home: 0,
            End: tabs.length - 1,
          };
          if (!Object.hasOwn(positions, event.key)) return;
          event.preventDefault();
          const target = positions[event.key];
          void selectTab(tabs[target][0]);
          tabButtons[target].focus();
        },
      },
      label,
    ),
  );
  for (const [id] of tabs) {
    panels[id].id = "na-records-panel-" + id;
    panels[id].setAttribute("role", "tabpanel");
    panels[id].setAttribute("aria-labelledby", "na-records-tab-" + id);
  }
  // Result and pagination updates leave the search input mounted.
  const panelSlot = el("div");
  container.replaceChildren(
    el(
      "div",
      { class: "na-page" },
      el("header", { class: "na-head" }, el("h1", null, "通知记录")),
      el(
        "div",
        {
          class: "na-filter-chips",
          role: "tablist",
          "aria-label": "通知记录分类",
        },
        tabButtons,
      ),
      feedback,
      panelSlot,
    ),
  );

  async function selectTab(id) {
    currentTab = id;
    revision += 1;
    clearTimeout(searchDelay);
    for (const [index, [key]] of tabs.entries()) {
      const active = key === id;
      tabButtons[index].setAttribute("aria-selected", String(active));
      tabButtons[index].setAttribute("aria-pressed", String(active));
      tabButtons[index].tabIndex = active ? 0 : -1;
    }
    panelSlot.replaceChildren(panels[id]);
    if (id === "outbox") await refreshOutbox();
    else drawStateTabs();
  }

  function filterChanged() {
    offset = 0;
    revision += 1;
    prev.disabled = next.disabled = true;
    retry.hidden = true;
    fillRows(outboxBody, 6, [], "正在筛选流水…");
    clearTimeout(searchDelay);
    searchDelay = setTimeout(() => void refreshOutbox(), 180);
  }

  function objectText(row) {
    const summary =
      row.objectSummary ?? (row.objectId == null ? "—" : "#" + row.objectId);
    return row.objectType === "bug"
      ? summary.replace(
          /^(#\d+ · )\w+( · 已确认 \d+ 人)$/u,
          "$1" + statusMeta(row).label + "$2",
        )
      : summary;
  }

  async function refreshOutbox() {
    clearTimeout(searchDelay);
    if (!ctx.current() || currentTab !== "outbox") return;
    const requestRevision = ++revision;
    const isCurrent = () =>
      ctx.current() && requestRevision === revision && currentTab === "outbox";
    prev.disabled = next.disabled = true;
    retry.hidden = true;
    pageStatus.textContent = "正在读取流水…";
    fillRows(outboxBody, 6, [], "正在读取流水…");
    try {
      const data = await loadOutbox(
        ctx,
        { ...toolbar.getFilters(), scenario: scenario.value },
        offset,
        isCurrent,
      );
      if (!isCurrent() || !data) return;
      if (offset && !data.items.length) {
        offset = Math.max(0, offset - limit);
        return refreshOutbox();
      }
      fillRows(
        outboxBody,
        6,
        data.items.map((row) =>
          el(
            "tr",
            null,
            cell(formatDateTime(row.createdAt)),
            cell(scenarios[row.scenario] ?? "通知"),
            cell(objectText(row), "na-cell-wrap"),
            cell(nameOf(row.recipientAccount)),
            cell(statusBadge(row)),
            cell(button("详情", () => showDetails(row))),
          ),
        ),
        "没有符合条件的发送流水。",
      );
      prev.disabled = offset === 0;
      next.disabled = !(
        data.hasMore ?? offset + data.items.length < data.total
      );
      pageStatus.textContent = data.items.length
        ? "第 " +
          (offset + 1) +
          "–" +
          (offset + data.items.length) +
          " 条" +
          (data.total == null ? "" : "，共 " + data.total + " 条")
        : "共 0 条";
    } catch (error) {
      if (!isCurrent()) return;
      fillRows(outboxBody, 6, [], "暂时无法读取发送流水。");
      pageStatus.textContent = error.message || "读取失败。";
      retry.hidden = false;
    }
  }

  function drawStateTabs() {
    fillRows(
      remediationBody,
      6,
      (ctx.state.deadlineRemediation ?? []).map((row) =>
        el(
          "tr",
          null,
          cell("#" + row.taskId),
          cell(nameOf(row.managerAccount, "尚未确定主管")),
          cell(
            (row.matchedRules ?? []).map((rule) => rule.label).join("、") ||
              "—",
            "na-cell-wrap",
          ),
          cell(statusBadge(row)),
          cell(formatDateTime(row.updatedAt)),
          cell(
            row.reasonCode === "ambiguous_bzt_action_link"
              ? row.deliveryMode === "send"
                ? button("核对并结案", () => confirmDeadlineReview(row))
                : "试运行记录"
              : row.deliveryMode === "send" &&
                  remediable.has(row.state) &&
                  row.requestId
                ? button("安全补救", () => confirmRemediation(row))
                : row.state === "unknown"
                  ? "请在发送流水中人工核对"
                  : "—",
          ),
        ),
      ),
      "暂无待补救改期通知。",
    );
    fillRows(
      auditBody,
      4,
      (ctx.state.audit ?? []).map((row) =>
        el(
          "tr",
          null,
          cell(formatDateTime(row.createdAt)),
          cell(nameOf(row.actorAccount)),
          cell(auditLabels[row.action] ?? row.action),
          cell(auditTargetLabel(row), "na-cell-wrap"),
        ),
      ),
      "暂无管理员操作审计。",
    );
  }

  function showDetails(row) {
    const values = [
      ["通知类型", scenarios[row.scenario] ?? "通知"],
      ["关联对象", objectText(row)],
      ["接收人", nameOf(row.recipientAccount)],
      ["发送状态", statusBadge(row)],
      ["状态说明", row.reasonCode ? reasonCodeLabel(row.reasonCode) : "—"],
      ["生成时间", formatDateTime(row.createdAt)],
      ["发送时间", formatDateTime(row.sentAt)],
      ["发送尝试", row.attemptCount + " / " + row.maxAttempts],
      [
        "下次尝试时间",
        row.state === "pending" || row.state === "sending"
          ? formatDateTime(row.nextAttemptAt)
          : "—",
      ],
    ];
    const technicalValues = [
      ["流水编号", row.outboxId ?? row.id],
      ["改期请求编号", row.requestId],
      ["接收人标识", row.recipientKey],
      ["企微成员标识", row.wecomUserId],
      ["原因码", row.reasonCode],
    ];
    if (row.receiptConfirmed)
      values.push(
        ["确认人", nameOf(row.receiptConfirmedBy)],
        ["确认时间", formatDateTime(row.receiptConfirmedAt)],
        ["收件依据", row.receiptConfirmNote],
      );
    if (row.unknownAcked) {
      values.push(["人工核对结论", row.unknownAckNote]);
      const entry = (ctx.state.audit ?? []).find(
        ({ action, targetKey }) =>
          action === "unknown_ack" &&
          String(targetKey) === String(row.outboxId ?? row.id),
      );
      if (entry)
        values.push(
          ["核对人", nameOf(entry.actorAccount)],
          ["核对时间", formatDateTime(entry.createdAt)],
        );
    }
    const detailList = (rows) =>
      el(
        "dl",
        { class: "na-form" },
        rows.map(([label, value]) =>
          el(
            "div",
            null,
            el("dt", { class: "na-muted" }, label),
            el("dd", null, value ?? "—"),
          ),
        ),
      );
    openDrawer({
      title: "发送流水详情",
      subtitle: statusMeta(row).description,
      buildContent: () =>
        el(
          "div",
          { class: "na-form" },
          detailList(values),
          el(
            "details",
            null,
            el("summary", null, "技术追踪编号"),
            detailList(technicalValues),
          ),
        ),
      buildFooter: (footer, drawer) => {
        footer.append(button("关闭", drawer.close));
        if (row.state === "accepted" && row.canConfirmReceipt === true) {
          footer.append(
            button("登记实际收件", () => confirmReview(row, drawer, true)),
          );
        }
        if (row.state === "unknown" && row.canAckUnknown === true) {
          footer.append(
            button("人工核对结论", () => confirmReview(row, drawer, false)),
          );
        }
        if (
          row.state !== "unknown" &&
          row.canRemediate === true &&
          row.requestId
        ) {
          footer.append(
            button("安全补救", () => confirmRemediation(row, drawer)),
          );
        }
      },
    });
  }

  async function refreshAfterAction(message) {
    if (!ctx.current()) return;
    feedback.textContent = message;
    ctx.toast?.(message, "success");
    if (currentTab === "outbox") await refreshOutbox();
    try {
      await ctx.refresh({ render: false });
      if (ctx.current()) drawStateTabs();
    } catch {
      if (ctx.current())
        feedback.textContent += " 管理状态读取失败，请刷新页面核对。";
    }
  }

  function confirmReview(row, drawer, receipt) {
    const title = receipt ? "登记实际收件" : "人工核对结论";
    const note = el("textarea", {
      class: "bzt-input",
      required: true,
      rows: 4,
    });
    openConfirmModal({
      title,
      description: receipt
        ? "请填写能够证明接收人实际收到通知的人工核对依据。"
        : "结果未知禁止自动重发，仅记录人工核对备注。",
      confirmLabel: "确认登记",
      buildContent: () =>
        el(
          "label",
          { class: "na-field" },
          "核对备注（2–200 字符）",
          note,
          el(
            "small",
            { class: "na-muted" },
            "换行会自动折叠为空格。可以填写日期（如 2026-12-07 电话核对）。请勿填写电话号码、身份证号或患者信息。",
          ),
        ),
      async onConfirm() {
        const text = note.value.replace(/[\r\n]+/gu, " ").trim();
        const length = [...text].length;
        if (length < 2 || length > 200)
          throw new Error("请输入 2–200 字符的核对备注。");
        const response = await ctx.request(
          receipt ? "outbox/confirm-receipt" : "outbox/acknowledge-unknown",
          {
            outboxId: row.outboxId ?? row.id,
            note: text,
          },
        );
        if (response.saved !== true) throw new Error("服务端未确认登记。");
        drawer.close();
        if (receipt && toolbar.getFilters().chip === "accepted")
          toolbar.setChip("confirmed");
        await refreshAfterAction(
          receipt ? "实际收件已登记。" : "人工核对结论已登记。",
        );
      },
    });
  }

  function confirmRemediation(row, drawer) {
    if (row.state === "unknown") return;
    const { requestId, recipientKey } = row;
    const recipient = nameOf(
      row.managerAccount ?? row.recipientAccount,
      "当前未路由记录",
    );
    openConfirmModal({
      title: "安全补救改期通知",
      description: "仅补发当前主管的通知，不重复修改禅道截止日期。",
      confirmLabel: "确认补救",
      buildContent: () => el("p", null, "主管范围 ", recipient),
      async onConfirm() {
        await ctx.request("deadline-remediate", {
          requestId,
          ...(recipientKey ? { recipientKey } : {}),
        });
        drawer?.close();
        await refreshAfterAction("已处理补救请求，请核对更新后的发送状态。");
      },
    });
  }

  function confirmDeadlineReview(row) {
    const resolution = el(
      "select",
      null,
      el("option", { value: "link_workbench" }, "关联已确认的工作台回执"),
      el("option", { value: "confirm_native" }, "确认独立的禅道改期"),
    );
    const workbenchId = el("input", { type: "text", maxLength: 100 });
    const workbenchField = el("label", null, "工作台请求编号", workbenchId);
    resolution.addEventListener("change", () => {
      workbenchField.hidden = resolution.value !== "link_workbench";
    });
    openConfirmModal({
      title: "改期核对结案",
      description:
        "请先在禅道核对任务、操作人和日期。确认独立改期后，系统按现行授权处理主管通知。",
      confirmLabel: "确认结案",
      buildContent: () =>
        el(
          "div",
          null,
          el("p", null, "任务 #" + row.taskId),
          el("label", null, "结案方式", resolution),
          workbenchField,
        ),
      async onConfirm() {
        const request = {
          requestId: row.requestId,
          resolution: resolution.value,
        };
        if (resolution.value === "link_workbench") {
          const id = workbenchId.value.trim();
          if (!/^[A-Za-z0-9_-]{8,100}$/u.test(id))
            throw new Error("请输入有效的工作台请求编号。");
          request.workbenchRequestId = id;
        }
        await ctx.request("deadline-review/resolve", request);
        await refreshAfterAction("已登记改期结案。");
      },
    });
  }

  if (ctx.initial?.state) toolbar.setChip(ctx.initial.state);
  await selectTab("outbox");
}
