const states = {
  off: "关闭",
  "dry-run": "模拟",
  send: "真实发送",
  approved: "已审批",
  pending: "待处理",
  missing: "未登记",
  revoked: "已撤销",
  ambiguous: "有冲突",
  simulated: "模拟完成",
  accepted: "企微已接收",
  failed: "失败",
  unknown: "回执不明",
  overdue: "逾期",
  due_today: "今日到期",
  due_soon: "临期",
  normal: "正常",
  unscheduled: "未排期",
  active: "未关闭",
  resolved: "已解决",
  closed: "已关闭",
  manager_not_configured: "未配置主管",
  manager_ambiguous: "主管配置冲突",
  manager_mapping_missing: "主管映射待审批",
  manager_authorization_unverified: "提交时核对主管权限",
};

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function plainNotificationText(text) {
  return text
    .replace(/\*\*|<\/?font\b[^>]*>/giu, "")
    .replace(/<\/div>\s*<div\b[^>]*>/giu, "\n")
    .replace(/<\/?div\b[^>]*>/giu, "");
}

function stats(values) {
  const group = node("dl", undefined, "notification-preview-stats");
  for (const [label, value] of values) {
    const item = node("div");
    item.append(node("dt", label), node("dd", String(value)));
    group.append(item);
  }
  return group;
}

function table(labels, rows, description) {
  const region = node("div", undefined, "notification-preview-table");
  region.tabIndex = 0;
  region.setAttribute("role", "region");
  region.setAttribute("aria-label", description);
  const grid = node("table");
  const thead = node("thead");
  const header = node("tr");
  for (const label of labels) {
    const th = node("th", label);
    th.scope = "col";
    header.append(th);
  }
  thead.append(header);
  const tbody = node("tbody");
  for (const values of rows) {
    const row = node("tr");
    for (const value of values) {
      const cell = node("td");
      if (typeof value === "string") cell.textContent = value;
      else cell.append(value);
      row.append(cell);
    }
    tbody.append(row);
  }
  grid.append(thead, tbody);
  region.append(grid);
  return region;
}

function gaps(section, value) {
  if (value.completeness !== "partial") return;
  const list = node("ul", undefined, "task-deadline-status");
  list.dataset.tone = "warning";
  for (const { source, reason } of value.gaps)
    list.append(node("li", `${source} · ${reason}`));
  section.append(node("p", "读取不完整，统计仅包含已核对范围。"), list);
}

function taskPreview(value) {
  const section = node("section");
  section.append(
    node("h2", "本人任务到期风险"),
    node(
      "p",
      `提醒模式 ${states[value.mode]} · 本人企微映射 ${states[value.mappingStatus]}`,
      "task-deadline-muted",
    ),
    node(
      "p",
      value.writeAvailable
        ? "预览不提交改期。改期入口会另行复核任务、主管权限和企微可见性。"
        : value.adjustEnabled
          ? "改期写入已锁定，请核对通知模式与写入能力。"
          : "当前账号的自助改期入口未启用。",
    ),
    stats([
      ["任务", value.summary.total],
      ["逾期", value.summary.overdue],
      ["今日到期", value.summary.dueToday],
      ["临期", value.summary.dueSoon],
      ["正常", value.summary.normal],
      ["未排期", value.summary.unscheduled],
    ]),
  );
  gaps(section, value);
  if (!value.items.length) {
    section.append(node("p", "当前权限范围内暂无可预览的任务。"));
    return section;
  }
  const rows = value.items.map((task) => {
    const status = node("span", states[task.timeState], "task-deadline-badge");
    status.dataset.tone = task.timeState;
    const message = task.previewMessage;
    let body = "当前无到期文案";
    if (message) {
      body = node("details");
      const text =
        message.type === "textcard"
          ? `${message.title}\n${message.description}`
          : message.content;
      body.append(
        node("summary", "查看文案"),
        node("p", plainNotificationText(text), "notification-preview-message"),
      );
    }
    return [
      `#${task.id} ${task.name}${task.isMultiPerson ? " · 多人" : ""}`,
      [task.product, task.module]
        .map((id) => (id ? `#${id}` : "—"))
        .join(" / "),
      task.deadline || "—",
      status,
      [
        task.managers?.map(({ managerAccount }) => managerAccount).join("、") ||
          task.managerAccount,
        states[task.managerReasonCode],
      ]
        .filter(Boolean)
        .join(" · ") || "—",
      body,
    ];
  });
  section.append(
    table(
      ["任务", "产品 / 模块", "截止日期", "风险", "主管路由", "企微提醒"],
      rows,
      "本人任务到期风险",
    ),
  );
  return section;
}

function bugPreview(value) {
  const section = node("section");
  section.append(
    node("h2", "Bug 反馈与发布验收"),
    node(
      "p",
      `通知模式 ${states[value.mode]} · 本人企微映射 ${states[value.mappingStatus]}${value.mode !== "off" && !value.scannerAllowed ? " · 当前账号仅可预览" : ""}`,
      "task-deadline-muted",
    ),
  );
  gaps(section, value);
  if (value.mode === "off")
    section.append(node("p", "管理员尚未启用 Bug 生命周期通知。"));
  for (const product of value.productsPreview) {
    const panel = node("section", undefined, "notification-preview-product");
    panel.append(
      node(
        "h3",
        product.productName
          ? `${product.productName} · 产品 #${product.productId}`
          : `产品 #${product.productId}`,
      ),
      stats([
        ["Bug", product.totalBugs],
        ["未关闭", product.activeBugs],
        ["已解决", product.resolvedBugs],
        ["已关闭", product.closedBugs],
        ["已填反馈人", product.structuredFeedbackCount],
        ["已匹配账号", product.structuredResolvedCount],
        ["标题线索", product.titleHintCount],
        ["未填反馈人", product.missingFeedbackCount],
        [
          "正式发布",
          `${product.normalReleaseCount} / ${product.totalReleases}`,
        ],
      ]),
    );
    if (product.sampleAcceptedMessage || product.sampleReleasedMessage) {
      const messages = node("div", undefined, "notification-preview-samples");
      messages.append(
        node("h4", "通知文案示例"),
        node(
          "p",
          plainNotificationText(product.sampleAcceptedMessage ?? ""),
          "notification-preview-message",
        ),
        node(
          "p",
          plainNotificationText(product.sampleReleasedMessage ?? ""),
          "notification-preview-message",
        ),
      );
      panel.append(messages);
    }
    if (product.manualConfirmHints.length) {
      panel.append(
        node("p", "请人工核对下列线索，再到禅道手动填写 feedbackBy。"),
        table(
          ["Bug", "状态", "已填反馈人", "待核对线索", "已匹配账号", "企微映射"],
          product.manualConfirmHints.map((hint) => [
            `#${hint.bugId}`,
            states[hint.status] || "其他",
            hint.hasStructuredFeedback ? "是" : "否",
            hint.hintCandidate || "—",
            hint.feedbackAccount || "—",
            states[hint.mappingStatus] || "—",
          ]),
          "Bug 反馈人核对清单",
        ),
      );
    }
    section.append(panel);
  }
  return section;
}

export async function renderNotificationPreview(container, scope) {
  const title = node("h1", "通知预览", "task-deadline-heading");
  const loading = node(
    "p",
    "正在读取本人可见的任务和 Bug…",
    "task-deadline-muted",
  );
  loading.setAttribute("role", "status");
  container.replaceChildren(title, loading);
  const result = await scope.preview();
  if (!scope.current()) return;
  const ledger = node("section");
  ledger.append(
    node("h2", "通知账本摘要"),
    stats(
      ["simulated", "pending", "accepted", "failed", "unknown"].map((state) => [
        states[state],
        result.recentOutbox[state],
      ]),
    ),
  );
  container.replaceChildren(
    title,
    node("p", result.sessionBoundaryNote, "task-deadline-muted"),
    ...(result.collector && result.taskPolicy
      ? [
          node(
            "p",
            "后台采集 " +
              result.collector.state +
              " · 统一策略 " +
              (result.taskPolicy.enabled
                ? "每日 " + result.taskPolicy.digestRunAt
                : "关闭"),
            "task-deadline-muted",
          ),
        ]
      : []),
    ledger,
    taskPreview(result.taskDeadline),
    bugPreview(result.bugLifecycle),
  );
}
