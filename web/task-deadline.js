const timing = {
  overdue: "已逾期",
  due_today: "今日到期",
  due_soon: "即将到期",
  normal: "排期正常",
  unscheduled: "截止日期未设置",
};

const managerWarnings = {
  manager_not_configured: "未配置任务主管，请联系管理员。",
  manager_mapping_missing: "主管的企微账号映射尚未审批。",
  notification_disabled: "主管通知未启用。",
  manager_notify_not_live: "当前通知处于试运行，主管不会收到企微消息。",
  manager_acl_denied: "主管在禅道无权查看该任务，通知未发送。",
  manager_authorization_unverified:
    "主管当前未登录工作台且缺少该产品的管理员显式授权，无法核验通知权限。",
  manager_authorization_unavailable:
    "暂时无法核验主管在禅道的任务权限，请稍后重试。",
  not_visible: "主管不在企微应用可见范围内。",
  invalid_user: "主管的企微成员状态不可用。",
};

const terminalHttpStatuses = new Set([400, 403, 404, 409, 422]);
const terminalWriteState = (state) =>
  state === "failed" || state === "confirmed";

function add(parent, tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  parent.append(node);
  return node;
}

function newRequestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export function deadlineReceiptMessage(receipt) {
  if (receipt.writeState === "unknown" || receipt.writeState === "pending")
    return (
      "禅道结果待核对。请保留本次提交编号并核对结果，避免重复改期。" +
      (receipt.requestId ? " 提交编号 " + receipt.requestId : "")
    );
  if (receipt.writeState === "failed") return "禅道拒绝了本次修改。";
  const notification =
    {
      accepted: "企微已接受主管通知。",
      pending: "主管通知正在等待发送。",
      unknown: "主管通知结果待核对。",
      failed: "部分或全部主管通知待管理员处理。",
      cancelled: "主管通知已取消。",
      simulated: "主管通知已完成模拟。",
      skipped: "主管通知未发送，可由管理员后续处理。",
    }[receipt.notifyState] ?? "主管通知状态待核对。";
  return "禅道截止日期已更新。" + notification;
}

export async function renderTaskDeadline(root, scope, preferredTaskId) {
  add(root, "h1", "调整任务截止日期", "task-deadline-heading");
  add(
    root,
    "p",
    "无需审批，提交后更新禅道。主管通知结果会单独显示。",
    "task-deadline-muted",
  );
  const status = add(root, "p", "正在读取本人任务…", "task-deadline-status");
  status.setAttribute("role", "status");
  const content = add(root, "div");
  let submitted;

  function announce(message, tone = "info") {
    status.textContent = message;
    status.dataset.tone = tone;
    status.hidden = !message;
  }

  async function showReceipt(receipt, requestId) {
    const message = deadlineReceiptMessage({
      ...receipt,
      requestId: receipt.requestId ?? requestId,
    });
    if (!terminalWriteState(receipt.writeState)) {
      announce(message, "warning");
      return;
    }
    if (submitted?.requestId === requestId) submitted = undefined;
    await load().catch(() => {});
    if (scope.current())
      announce(
        message,
        receipt.writeState === "confirmed" ? "success" : "danger",
      );
  }

  function showSubmitError(error, requestId) {
    const terminal = terminalHttpStatuses.has(error.status);
    if (terminal && submitted?.requestId === requestId) submitted = undefined;
    const message =
      error.code === "PLAN_STALE"
        ? "任务已变化，请刷新后重新提交。"
        : error.status
          ? error.message
          : "本次请求结果待核对，请使用同一次提交重试核对。";
    announce(message + (terminal ? "" : " 提交编号 " + requestId), "danger");
  }

  function addStatusCheck(line, row) {
    const check = add(line, "button", "核对状态", "btn-secondary");
    check.type = "button";
    check.addEventListener("click", () => {
      if (check.disabled || !scope.current()) return;
      check.disabled = true;
      announce("正在反查禅道… 提交编号 " + row.requestId);
      void scope
        .submit({
          requestId: row.requestId,
          taskId: row.taskId,
          expectedOldDeadline: row.oldDeadline || null,
          newDeadline: row.newDeadline,
          reason: row.reason,
        })
        .then((receipt) => {
          if (scope.current()) return showReceipt(receipt, row.requestId);
        })
        .catch((error) => {
          if (scope.current()) showSubmitError(error, row.requestId);
        })
        .finally(() => {
          if (scope.current()) check.disabled = false;
        });
    });
  }

  async function load() {
    const data = await scope.candidates();
    if (!scope.current()) return;
    if (
      submitted &&
      data.recent.some(
        (row) =>
          row.requestId === submitted.requestId &&
          terminalWriteState(row.writeState),
      )
    )
      submitted = undefined;
    content.replaceChildren();
    announce(
      data.completeness === "partial"
        ? "部分执行暂不可读，以下仅展示已核对的任务。"
        : preferredTaskId &&
            !data.tasks.some(({ id }) => id === preferredTaskId)
          ? "该任务不可调整或当前账号无权查看。"
          : "",
      "warning",
    );
    if (data.tasks.length > 0) renderForm(data);
    else add(content, "p", "当前没有可查看的本人任务。", "task-deadline-muted");
    if (data.recent.length) {
      add(content, "h2", "近期改期");
      const history = add(content, "ul", undefined, "task-deadline-history");
      for (const row of data.recent) {
        const line = add(history, "li");
        add(
          line,
          "strong",
          "任务 #" +
            row.taskId +
            " · " +
            (row.oldDeadline || "未设置") +
            " → " +
            row.newDeadline,
        );
        add(line, "div", deadlineReceiptMessage(row), "task-deadline-muted");
        add(line, "div", row.reason, "task-deadline-muted");
        if (row.writeState === "unknown" && row.requestId)
          addStatusCheck(line, row);
      }
    }
  }

  function renderForm(data) {
    const form = add(content, "form", undefined, "task-deadline-form");
    const picker = add(add(form, "label", "任务"), "select");
    for (const task of data.tasks) {
      const option = add(picker, "option", "#" + task.id + " " + task.name);
      option.value = String(task.id);
    }
    if (data.tasks.some(({ id }) => id === preferredTaskId))
      picker.value = String(preferredTaskId);
    const taskInfo = add(form, "div", undefined, "task-deadline-info");
    const meta = add(taskInfo, "span");
    const badge = add(taskInfo, "strong", undefined, "task-deadline-badge");
    const warning = add(form, "p", undefined, "task-deadline-muted");
    const date = add(add(form, "label", "新的截止日期"), "input");
    date.type = "date";
    date.required = true;
    const reason = add(add(form, "label", "调整原因"), "textarea");
    reason.rows = 3;
    reason.maxLength = 1000;
    reason.required = true;
    const actions = add(form, "div", undefined, "task-deadline-actions");
    const submit = add(actions, "button", "提交调整", "btn-primary");
    const refresh = add(actions, "button", "刷新任务", "btn-secondary");
    refresh.type = "button";
    const selected = () =>
      data.tasks.find(({ id }) => id === Number(picker.value));

    function describe() {
      const task = selected();
      if (!task) return;
      meta.textContent =
        "任务 #" +
        task.id +
        " · 产品 " +
        (task.product ?? "未指定") +
        " · 模块 " +
        (task.module ?? "未指定") +
        " · 当前截止 " +
        (task.deadline || "未设置");
      badge.textContent = timing[task.timeState] ?? task.status;
      badge.dataset.tone = task.timeState;
      warning.textContent =
        task.blockedReason === "multi_person_blocked"
          ? "多人任务的团队记录保留尚未验证，请在禅道页面调整。"
          : task.managerReasonCode
            ? managerWarnings[task.managerReasonCode] ||
              "暂时无法核验主管通知条件。"
            : !data.writeAvailable
              ? "调期写入能力尚未通过 #29 验证。"
              : task.managers?.length
                ? "通知主管 " +
                  task.managers
                    .map(({ managerAccount }) => managerAccount)
                    .join("、")
                : "";
      date.value = task.deadline ?? "";
      date.min = task.estStarted || "";
      submit.disabled = Boolean(task.blockedReason || !data.writeAvailable);
      submit.textContent = "提交调整";
    }
    picker.addEventListener("change", describe);
    refresh.addEventListener("click", () => {
      void load().catch(() => {
        if (scope.current()) announce("刷新失败，请稍后重试。", "danger");
      });
    });
    describe();

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const task = selected();
      if (!task || submit.disabled || !scope.current()) return;
      const fields = {
        taskId: task.id,
        expectedOldDeadline: task.deadline,
        expectedLastEditedDate: task.lastEditedDate,
        newDeadline: date.value,
        reason: reason.value.trim(),
      };
      const reasonLength = [...fields.reason].length;
      if (
        fields.reason.length < 2 ||
        reasonLength > 500 ||
        /[\p{Cc}\p{Cf}]/u.test(fields.reason) ||
        fields.newDeadline === fields.expectedOldDeadline
      ) {
        announce("请填写不同的截止日期与 2 到 500 字的调整原因。", "warning");
        return;
      }
      const fingerprint = JSON.stringify(fields);
      if (submitted?.fingerprint !== fingerprint)
        submitted = { fingerprint, requestId: newRequestId() };
      const { requestId } = submitted;
      submit.disabled = true;
      picker.disabled = true;
      date.disabled = true;
      reason.disabled = true;
      refresh.disabled = true;
      announce("正在提交并回读禅道…");
      void scope
        .submit({ ...fields, requestId })
        .then(async (receipt) => {
          if (!scope.current()) return;
          await showReceipt(receipt, requestId);
          if (scope.current() && !terminalWriteState(receipt.writeState))
            submit.textContent = "核对本次提交";
        })
        .catch((error) => {
          if (!scope.current()) return;
          showSubmitError(error, requestId);
          submit.textContent = terminalHttpStatuses.has(error.status)
            ? "提交调整"
            : "核对本次提交";
        })
        .finally(() => {
          if (!scope.current()) return;
          submit.disabled = false;
          picker.disabled = false;
          date.disabled = false;
          reason.disabled = false;
          refresh.disabled = false;
        });
    });
  }

  await load();
}
