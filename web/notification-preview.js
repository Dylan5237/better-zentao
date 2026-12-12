import {
  badge,
  collectorStateLabel,
  deliveryStateMeta,
  el,
  formatDateTime,
  renderWecomMessagePreview,
} from "./notification-admin-shared.js";
import {
  deadlineManagerHint,
  deadlineReceiptMessage,
  deadlineTiming,
} from "./task-deadline.js";

const policyFields = {
  digestRunAt: "汇总时间",
  workdaysOnly: "仅工作日",
  dueSoonWorkdays: "临期范围",
  quietHours: "静默时段",
  quietHoursPolicy: "静默期间处理",
  emptyDigestBehavior: "空汇总",
  firstOverdue: "首次逾期",
  dueToday: "今日到期",
  taskAssigned: "任务指派",
};

const muted = { class: "task-deadline-muted" };

function section(title, ...content) {
  return el(
    "section",
    { class: "notification-preview-card" },
    el("h2", {}, title),
    ...content,
  );
}

function stats(values) {
  return el(
    "dl",
    { class: "notification-preview-stats" },
    values.map(([label, value]) =>
      el("div", {}, el("dt", {}, label), el("dd", {}, value)),
    ),
  );
}

function status(message, tone = "warning") {
  return el("p", { class: "task-deadline-status", "data-tone": tone }, message);
}

function gaps(value) {
  if (value.completeness !== "partial") return;
  return el(
    "div",
    {},
    status("读取不完整，以下仅展示已核对的范围。"),
    value.gaps?.length
      ? el(
          "ul",
          {},
          value.gaps.map(({ reason }) => el("li", {}, reason)),
        )
      : null,
  );
}

function policyValue(value, labels = ["是", "否"]) {
  if (typeof value === "boolean") return labels[value ? 0 : 1];
  if (Array.isArray(value))
    return value.map((item) => policyValue(item)).join(" – ");
  if (value && typeof value === "object") {
    if ("digestRunAt" in value && "quietHours" in value)
      return (
        "汇总 " +
        policyValue(value.digestRunAt) +
        " · 静默 " +
        policyValue(value.quietHours)
      );
    return Object.entries(value)
      .map(
        ([key, item]) => (policyFields[key] ?? key) + " " + policyValue(item),
      )
      .join(" · ");
  }
  if (value === "defer") return "静默结束后发送";
  if (value === "skip") return "跳过";
  if (value === "send") return "发送";
  return value ?? "未设置";
}

function effectivePolicy(policy, deadline) {
  const card = section("我的任务通知策略");
  if (!policy) {
    card.append(el("p", muted, "当前没有可展示的个人策略。"));
    return card;
  }
  if (policy.grantStatus === "revoked") {
    card.append(
      status("你的企微通知接收授权已被管理员撤销，当前不会推送通知", "danger"),
    );
  } else if (["pending", "missing"].includes(policy.grantStatus)) {
    card.append(status("尚未完成企微接收授权"));
  } else if (policy.grantStatus === "approved") {
    card.append(badge("接收授权已审批", "success"));
  }

  if (policy.conflicted === true) {
    card.append(
      status(
        "你的个人任务通知策略存在冲突，当前已安全暂停投递，请联系管理员统一",
        "danger",
      ),
    );
    if (policy.conflictReasons?.length)
      card.append(
        el(
          "ul",
          {},
          policy.conflictReasons.map((reason) => el("li", {}, reason)),
        ),
      );
    for (const { field, values } of policy.conflictValues ?? []) {
      const label = policyFields[field.replace(/^keyEvents\./u, "")] ?? field;
      card.append(
        el(
          "p",
          muted,
          label +
            " · " +
            Object.values(values)
              .map((value) => policyValue(value))
              .join(" / "),
        ),
      );
    }
  } else {
    card.append(
      el(
        "p",
        muted,
        policy.enabled ? "任务通知策略已启用" : "任务通知策略未启用",
      ),
      stats([
        ["汇总时间", policyValue(policy.digestRunAt)],
        ["仅工作日", policyValue(policy.workdaysOnly)],
        [
          "临期范围",
          policy.dueSoonWorkdays == null
            ? "未设置"
            : policy.dueSoonWorkdays + " 个工作日",
        ],
        ["静默时段", policyValue(policy.quietHours)],
        ["静默期间处理", policyValue(policy.quietHoursPolicy)],
        ["空汇总", policyValue(policy.emptyDigestBehavior)],
      ]),
      el("h3", {}, "即时提醒"),
      stats(
        ["firstOverdue", "dueToday", "taskAssigned"].map((key) => [
          policyFields[key],
          policyValue(policy.keyEvents?.[key], ["启用", "停用"]),
        ]),
      ),
    );
  }
  if (policy.scenarioGrants) {
    const grants = [
      ["任务到期", "taskNotifyAuthorized"],
      ["Bug 受理", "bugNotifyAuthorized"],
      ["Bug 最小披露", "bugMinimalDisclosureApproved"],
      ["主管改期通知", "managerNotifyAuthorized"],
      ["改期专项授权", "taskDeadlineAdjustAuthorized"],
    ];
    card.append(
      el("h3", {}, "场景授权"),
      el(
        "p",
        muted,
        deadline?.writeAvailable
          ? "当前账号可在工作台申请改期，具体以每项任务的权限和状态为准。"
          : "当前账号无法在工作台改期。",
      ),
      stats(
        grants.map(([label, key]) => [
          label,
          policyValue(policy.scenarioGrants[key], ["已授权", "未授权"]),
        ]),
      ),
    );
  }
  return card;
}

function outboxCounts(counts) {
  const values = [
    "pending",
    "sending",
    "simulated",
    "accepted",
    "failed",
    "unknown",
    "cancelled",
  ]
    .filter((state) => typeof counts?.[state] === "number")
    .map((state) => [
      state === "sending" ? "发送中" : deliveryStateMeta(state).label,
      counts[state],
    ]);
  return values.length ? stats(values) : el("p", muted, "暂无投递统计。");
}

function personalSummary(summary) {
  const rows = summary?.ownDeadlineChanges ?? [];
  return section(
    "我的通知记录",
    el("h3", {}, "发送给我的通知"),
    outboxCounts(summary?.personalOutboxCounts),
    el("h3", {}, "我提交的改期"),
    rows.length
      ? el(
          "ul",
          { class: "task-deadline-history" },
          rows.map((row) =>
            el(
              "li",
              {},
              el(
                "strong",
                {},
                "#" +
                  row.taskId +
                  " · " +
                  (row.oldDeadline || "未设置") +
                  " → " +
                  row.newDeadline,
              ),
              el("div", muted, formatDateTime(row.changedAt)),
              el(
                "div",
                {},
                deadlineReceiptMessage({
                  writeState: row.writeState,
                  notifyState: row.notifyState,
                }),
              ),
            ),
          ),
        )
      : el("p", muted, "暂无本人改期记录。"),
  );
}

function taskPreview(value, scope) {
  if (value.statusNote)
    return section("我的任务到期提醒", el("p", muted, value.statusNote));
  const { summary, items } = value;
  const order = {
    overdue: 0,
    due_today: 1,
    due_soon: 2,
    unscheduled: 3,
    normal: 4,
  };
  const sorted = [...items].sort(
    (a, b) =>
      (order[a.timeState] ?? 5) - (order[b.timeState] ?? 5) ||
      (a.deadline ?? "").localeCompare(b.deadline ?? "") ||
      a.id - b.id,
  );
  const digestMessage = value.digest?.message ?? value.digest?.previewMessage;
  return section(
    "我的任务到期提醒",
    value.mode === "dry-run"
      ? el("p", muted, "模拟预览，不会发送企微任务提醒。")
      : value.mode === "off"
        ? el("p", muted, "任务提醒未开启，以下仅供核对。")
        : el("p", muted, "按当前由你负责的任务展示。提醒以实际投递记录为准。"),
    gaps(value),
    stats([
      ["已逾期", summary.overdue],
      ["今日到期", summary.dueToday],
      ["即将到期", summary.dueSoon],
      ["排期正常", summary.normal],
      ["未排期", summary.unscheduled],
    ]),
    digestMessage &&
      el(
        "details",
        {},
        el("summary", {}, "每日汇总预览"),
        renderWecomMessagePreview(digestMessage),
      ),
    items.length
      ? el(
          "ul",
          { class: "notification-preview-list" },
          sorted.map((task) => {
            const timing = el(
              "span",
              {
                class: "task-deadline-badge",
                "data-tone": task.timeState,
              },
              deadlineTiming[task.timeState] ?? "状态待核对",
            );
            return el(
              "li",
              {},
              el(
                "div",
                { class: "task-deadline-title" },
                el("strong", {}, "#" + task.id + " " + task.name),
                timing,
              ),
              el(
                "p",
                muted,
                "产品 " +
                  (task.productName ??
                    (task.product != null
                      ? "产品 #" + task.product
                      : "未指定")) +
                  " · 模块 " +
                  (task.moduleName ??
                    (task.module != null ? "模块 #" + task.module : "未指定")) +
                  " · 截止 " +
                  (task.deadline || "未设置"),
              ),
              task.canAdjust && value.writeAvailable && scope.openDeadline
                ? el(
                    "button",
                    {
                      type: "button",
                      class: "btn-secondary btn-sm",
                      "aria-label": "调整截止日期 #" + task.id,
                      onclick: () => {
                        if (scope.current()) scope.openDeadline(task.id);
                      },
                    },
                    "调整截止日期",
                  )
                : null,
              task.previewMessage || deadlineManagerHint(task)
                ? el(
                    "details",
                    {},
                    el(
                      "summary",
                      {},
                      task.previewMessage ? "查看企微文案" : "查看主管通知范围",
                    ),
                    task.previewMessage &&
                      renderWecomMessagePreview(task.previewMessage),
                    deadlineManagerHint(task) &&
                      el("p", muted, deadlineManagerHint(task)),
                  )
                : null,
            );
          }),
        )
      : el("p", muted, "当前没有可预览的本人任务。"),
  );
}

function bugPreview(value, admin) {
  const card = section("Bug 受理通知");
  if (value.statusNote) {
    card.append(el("p", muted, value.statusNote));
  } else if (Array.isArray(value.items)) {
    card.append(gaps(value) ?? "");
    if (!value.items.length)
      card.append(el("p", muted, "暂无可预览的本人 Bug 受理通知。"));
    for (const item of value.items)
      card.append(
        el(
          "details",
          {},
          el("summary", {}, "Bug #" + item.bugId + " · 受理通知"),
          renderWecomMessagePreview(item.previewMessage),
        ),
      );
  } else if (admin && Array.isArray(value.productsPreview)) {
    card.append(gaps(value) ?? "");
    for (const product of value.productsPreview)
      card.append(
        el(
          "details",
          {},
          el(
            "summary",
            {},
            product.productName ?? "产品 #" + product.productId,
          ),
          stats([
            ["Bug 总数", product.totalBugs],
            ["已确认反馈人", product.structuredResolvedCount],
            ["缺少反馈人", product.missingFeedbackCount],
          ]),
          product.sampleAcceptedMessage
            ? renderWecomMessagePreview({
                type: "markdown",
                content: product.sampleAcceptedMessage,
              })
            : null,
          product.sampleReleasedMessage
            ? renderWecomMessagePreview({
                type: "markdown",
                content: product.sampleReleasedMessage,
              })
            : null,
        ),
      );
  }
  return card;
}

export async function renderNotificationPreview(container, scope) {
  const loading = el(
    "p",
    { ...muted, role: "status" },
    "正在读取个人通知预览…",
  );
  container.replaceChildren(loading);
  try {
    const result = await scope.preview();
    if (!scope.current()) return;
    const admin =
      scope.notificationAdmin === true &&
      Boolean(result.collector && result.taskPolicy);
    container.replaceChildren(
      ...(result.effectivePolicy?.conflicted
        ? [status("任务提醒策略冲突，投递已暂停。请联系管理员。", "danger")]
        : []),
      taskPreview(result.taskDeadline, scope),
      bugPreview(result.bugLifecycle, admin),
      personalSummary(result.personalSummary),
      effectivePolicy(result.effectivePolicy, result.taskDeadline),
      el("p", muted, result.sessionBoundaryNote),
      ...(admin
        ? [
            section(
              "管理员通知概况",
              el(
                "p",
                muted,
                "后台采集 " + collectorStateLabel(result.collector.state),
              ),
              el(
                "p",
                muted,
                result.taskPolicy.enabled
                  ? "全局汇总时间 " + policyValue(result.taskPolicy.digestRunAt)
                  : "全局任务策略已停用",
              ),
              el("h3", {}, "当前实例投递统计"),
              outboxCounts(result.recentOutbox),
            ),
          ]
        : []),
    );
  } finally {
    loading.remove();
  }
}
