import { formatDateTime } from "./notification-admin-shared.js";

export const deadlineTiming = {
  overdue: "已逾期",
  due_today: "今日到期",
  due_soon: "即将到期",
  normal: "排期正常",
  unscheduled: "未排期",
};

const managerWarnings = {
  manager_not_configured: "未配置任务主管，请联系管理员。",
  manager_ambiguous: "主管配置存在冲突，请联系管理员。",
  manager_mapping_missing: "有主管的企微账号映射尚未审批。",
  notification_disabled: "主管通知未启用。",
  manager_notify_not_live: "主管通知处于试运行，当前仅模拟。",
  manager_acl_denied: "主管在禅道无权查看该任务。",
  manager_authorization_unverified: "主管的任务查看权限须在发送前核验。",
  manager_authorization_unavailable: "暂时无法核验主管在禅道的任务权限。",
  not_visible: "主管不在企微应用可见范围内。",
  invalid_user: "主管的企微成员状态不可用。",
};

export function taskLocationLabel(task) {
  return (
    "产品 " +
    (task.productName ??
      (task.product != null ? "#" + task.product : "未指定")) +
    " · 模块 " +
    (task.moduleName ?? (task.module != null ? "#" + task.module : "未指定"))
  );
}

export function deadlineManagerHint(task) {
  const names =
    task.managers
      ?.map(({ managerName, managerAccount }) => managerName || managerAccount)
      .join("、") ||
    task.managerName ||
    task.managerAccount;
  return [
    names && "匹配主管 " + names,
    task.managerReasonCode
      ? (managerWarnings[task.managerReasonCode] ?? "主管通知条件待核验。")
      : names && "发送前将核验主管权限。",
  ]
    .filter(Boolean)
    .join(" · ");
}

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
  if (receipt.writeState === "failed") return "禅道拒绝了本次修改。";
  if (receipt.writeState !== "confirmed")
    return (
      "禅道结果待核对，请使用同一次提交核对，避免重复改期。" +
      (receipt.requestId ? " 提交编号 " + receipt.requestId : "")
    );
  const notification =
    {
      accepted: "企微已接受主管通知请求，实际收件待确认。",
      pending: "主管通知正在等待发送。",
      unknown: "主管通知结果待人工核对。",
      failed: "部分或全部主管通知待管理员处理。",
      cancelled: "主管通知已取消。",
      simulated: "主管通知已完成模拟，实际投递为零。",
      skipped: "主管通知未发送。",
    }[receipt.notifyState] ?? "主管通知状态待核对。";
  const comment =
    {
      confirmed: "改期原因已写入禅道历史。",
      skipped: "改期原因尚未写入禅道历史，可在近期记录中补写一次。",
      failed: "改期原因写入禅道历史失败，不影响已确认的截止日期。",
      unknown: "改期原因写入结果待核对，不影响已确认的截止日期。",
    }[receipt.commentState] ?? "";
  return "禅道截止日期已更新。" + notification + comment;
}

const needsCommentReplay = (row) =>
  row.writeState === "confirmed" &&
  row.commentState === "skipped" &&
  Boolean(row.requestId);

export async function renderTaskDeadline(
  root,
  scope,
  preferredTaskId,
  options = {},
) {
  const heading = add(root, "div", undefined, "task-deadline-title");
  add(heading, "h1", "调整任务截止日期", "task-deadline-heading");
  if (options.onClose) {
    const close = add(heading, "button", "关闭", "btn-secondary");
    close.type = "button";
    close.addEventListener("click", options.onClose);
  }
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
    if (
      receipt.writeState === "confirmed" &&
      receipt.commentState !== "skipped" &&
      options.onAdjusted
    ) {
      options.onAdjusted(receipt);
      return;
    }
    if (!terminalWriteState(receipt.writeState)) {
      announce(message, "warning");
      return;
    }
    if (submitted?.requestId === requestId) submitted = undefined;
    await load(requestId).catch(() => {});
    if (scope.current())
      announce(
        message,
        receipt.writeState === "failed"
          ? "danger"
          : receipt.commentState !== "skipped" &&
              ["accepted", "simulated"].includes(receipt.notifyState)
            ? "success"
            : "warning",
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
    announce(
      message + (terminal ? "" : " 提交编号 " + requestId),
      terminal ? "danger" : "warning",
    );
  }

  function addReplayAction(line, row, label, pendingText) {
    const check = add(line, "button", label, "btn-secondary");
    check.type = "button";
    check.addEventListener("click", async () => {
      if (check.disabled || !scope.current()) return;
      check.disabled = true;
      announce(pendingText);
      try {
        const receipt = await scope.submit({
          requestId: row.requestId,
          taskId: row.taskId,
          expectedOldDeadline: row.oldDeadline || null,
          newDeadline: row.newDeadline,
          reason: row.reason,
        });
        if (scope.current()) await showReceipt(receipt, row.requestId);
      } catch (error) {
        if (scope.current()) showSubmitError(error, row.requestId);
      } finally {
        if (scope.current()) check.disabled = false;
      }
    });
  }

  async function load(announcedId) {
    const data = await scope.candidates();
    if (!scope.current()) return;
    const recent = data.recent.filter(
      ({ taskId }) => preferredTaskId == null || taskId === preferredTaskId,
    );
    const resolved =
      submitted &&
      recent.find(
        (row) =>
          row.requestId === submitted.requestId &&
          terminalWriteState(row.writeState),
      );
    if (resolved) {
      submitted = undefined;
      if (
        resolved.writeState === "confirmed" &&
        resolved.commentState !== "skipped" &&
        options.onAdjusted
      ) {
        options.onAdjusted(resolved);
        return;
      }
    }

    const preferredTask = data.tasks.find(({ id }) => id === preferredTaskId);
    const seenConfirmedTasks = new Set();
    const replayableIds = new Set();
    for (const row of recent) {
      const isLatestConfirmedForTask =
        row.writeState === "confirmed" && !seenConfirmedTasks.has(row.taskId);
      if (row.writeState === "confirmed") seenConfirmedTasks.add(row.taskId);
      const matchedTask = data.tasks.find((t) => t.id === row.taskId);
      if (
        needsCommentReplay(row) &&
        isLatestConfirmedForTask &&
        Boolean(
          matchedTask &&
          !matchedTask.blockedReason &&
          matchedTask.deadline === row.newDeadline,
        ) &&
        row.requestId
      ) {
        replayableIds.add(row.requestId);
      }
    }
    const canOfferCommentReplay = (row) =>
      Boolean(row?.requestId && replayableIds.has(row.requestId));

    content.replaceChildren();
    announce(
      [
        data.completeness === "partial" &&
          "部分执行暂不可读，以下仅展示已核对的任务。",
        preferredTaskId != null &&
          !preferredTask &&
          "该任务不在当前可调整的本人任务范围内。",
        canOfferCommentReplay(resolved) &&
          "本次截止日期已确认，请在近期改期中点击“补写禅道备注”记录原因。",
      ]
        .filter(Boolean)
        .join(" "),
      "warning",
    );
    const formAvailable =
      preferredTask || (preferredTaskId == null && data.tasks.length);
    if (formAvailable) renderForm(data, preferredTask);
    else if (preferredTaskId == null)
      add(content, "p", "当前没有可调整的本人任务。", "task-deadline-muted");

    if (recent.length) {
      add(content, "h2", "近期改期");
      const history = add(content, "ul", undefined, "task-deadline-history");
      for (const row of recent) {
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
        if (row.changedAt != null)
          add(
            line,
            "div",
            formatDateTime(row.changedAt),
            "task-deadline-muted",
          );
        if (!announcedId || row.requestId !== announcedId)
          add(line, "div", deadlineReceiptMessage(row), "task-deadline-muted");
        add(line, "div", row.reason, "task-deadline-muted");
        if (
          row.writeState === "unknown" &&
          row.requestId &&
          (!formAvailable || row.requestId !== submitted?.requestId)
        ) {
          addReplayAction(
            line,
            row,
            "核对状态",
            "正在反查禅道… 提交编号 " + row.requestId,
          );
        } else if (canOfferCommentReplay(row)) {
          addReplayAction(
            line,
            row,
            "补写禅道备注",
            "正在补写禅道历史备注… 提交编号 " + row.requestId,
          );
        }
      }
    }
  }

  function renderForm(data, preferredTask) {
    const form = add(content, "form", undefined, "task-deadline-form");
    form.noValidate = true;
    let picker;
    if (!preferredTask) {
      picker = add(add(form, "label", "任务"), "select");
      for (const task of data.tasks) {
        const option = add(picker, "option", "#" + task.id + " " + task.name);
        option.value = String(task.id);
      }
      if (submitted) picker.value = String(submitted.taskId);
    }
    const taskInfo = add(form, "div", undefined, "task-deadline-info");
    const taskHead = add(taskInfo, "div", undefined, "task-deadline-title");
    const taskName = add(taskHead, "strong");
    const timeBadge = add(taskHead, "span", undefined, "task-deadline-badge");
    const meta = add(taskInfo, "p", undefined, "task-deadline-muted");
    const dates = add(taskInfo, "p");
    const routing = add(taskInfo, "p", undefined, "task-deadline-muted");
    const warning = add(form, "p", undefined, "task-deadline-muted");
    const dateLabel = add(form, "label", "新的截止日期");
    const date = add(dateLabel, "input");
    date.type = "date";
    date.required = true;
    const dateHint = add(dateLabel, "span", undefined, "task-deadline-muted");
    dateHint.id = "task-deadline-date-hint";
    date.setAttribute("aria-describedby", dateHint.id);
    const reasonLabel = add(form, "label", "调整原因（2–500 字）");
    const reason = add(reasonLabel, "textarea");
    reason.rows = 3;
    reason.required = true;
    const counter = add(
      reasonLabel,
      "span",
      "0 / 500",
      "task-deadline-counter",
    );
    counter.id = "task-deadline-reason-count";
    const validation = add(form, "p", undefined, "task-deadline-validation");
    validation.id = "task-deadline-validation";
    validation.setAttribute("role", "alert");
    validation.hidden = true;
    const actions = add(form, "div", undefined, "task-deadline-actions");
    const submit = add(actions, "button", "提交调整", "btn-primary");
    const refresh = add(actions, "button", "刷新任务", "btn-secondary");
    refresh.type = "button";
    const selected = () =>
      preferredTask ??
      data.tasks.find(({ id }) => id === Number(picker?.value));

    function clearError() {
      validation.hidden = true;
      date.setAttribute("aria-invalid", "false");
      reason.setAttribute("aria-invalid", "false");
      date.setAttribute("aria-describedby", dateHint.id);
      reason.setAttribute("aria-describedby", counter.id);
    }

    function showError(field, message) {
      validation.textContent = message;
      validation.hidden = false;
      field.setAttribute("aria-invalid", "true");
      field.setAttribute(
        "aria-describedby",
        (field === date ? dateHint.id : counter.id) + " " + validation.id,
      );
      field.focus();
    }

    function countReason() {
      const length = [...reason.value.trim()].length;
      counter.textContent = length + " / 500";
      counter.dataset.overLimit = String(length > 500);
    }

    function setControls(busy) {
      const locked = busy || Boolean(submitted);
      if (picker) picker.disabled = locked;
      date.disabled = locked;
      reason.disabled = locked;
      refresh.disabled = busy;
      const task = selected();
      submit.disabled =
        busy ||
        (!submitted && (!task || task.blockedReason || !data.writeAvailable));
      submit.textContent = submitted && !busy ? "核对本次提交" : "提交调整";
    }

    function describe() {
      clearError();
      const task = selected();
      setControls(false);
      if (!task) return;
      taskName.textContent = "#" + task.id + " " + task.name;
      timeBadge.textContent = deadlineTiming[task.timeState] ?? task.status;
      timeBadge.dataset.tone = task.timeState;
      meta.textContent = taskLocationLabel(task);
      dates.textContent =
        (task.estStarted ? "预计开始 " + task.estStarted + " · " : "") +
        "当前截止 " +
        (task.deadline || "未设置");
      routing.textContent = deadlineManagerHint(task);
      routing.hidden = !routing.textContent;
      const blockedMessages = {
        multi_person_blocked: "多人任务请在禅道页面调整。",
        parent_task_blocked: "父任务请在禅道页面调整。",
      };
      warning.textContent =
        task.blockedMessage ||
        (task.blockedReason &&
          (blockedMessages[task.blockedReason] ??
            "当前任务暂不支持自助改期。")) ||
        (!data.writeAvailable ? "当前改期写入不可用。" : "");
      warning.hidden = !warning.textContent;
      date.value = submitted?.newDeadline ?? "";
      date.min = task.estStarted || "";
      dateHint.textContent = task.estStarted
        ? "最早可选日期为 " + task.estStarted + "。"
        : "";
      dateHint.hidden = !task.estStarted;
      if (submitted) reason.value = submitted.reason;
      countReason();
    }

    picker?.addEventListener("change", describe);
    date.addEventListener("input", clearError);
    reason.addEventListener("input", () => {
      clearError();
      countReason();
    });
    refresh.addEventListener("click", async () => {
      setControls(true);
      try {
        await load();
      } catch {
        if (scope.current()) {
          announce("刷新失败，请稍后重试。", "danger");
          setControls(false);
        }
      }
    });
    describe();

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (submit.disabled || !scope.current()) return;
      if (!submitted) {
        const task = selected();
        if (!task) return;
        const newDeadline = date.value;
        const trimmed = reason.value.trim();
        const reasonLength = [...trimmed].length;
        if (!newDeadline) return showError(date, "请选择新的截止日期。");
        if (newDeadline === task.deadline)
          return showError(date, "新截止日期须与原日期不同。");
        if (task.estStarted && newDeadline < task.estStarted)
          return showError(
            date,
            "新截止日期不得早于预计开始日期（" + task.estStarted + "）。",
          );
        if (
          reasonLength < 2 ||
          reasonLength > 500 ||
          /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(trimmed)
        )
          return showError(
            reason,
            "请输入 2 到 500 字的调整原因，避免使用控制字符。",
          );
        submitted = {
          taskId: task.id,
          expectedOldDeadline: task.deadline,
          expectedLastEditedDate: task.lastEditedDate,
          newDeadline,
          reason: trimmed,
          requestId: newRequestId(),
        };
      }
      const { requestId } = submitted;
      clearError();
      setControls(true);
      announce("正在提交并回读禅道…");
      try {
        const receipt = await scope.submit(submitted);
        if (scope.current()) await showReceipt(receipt, requestId);
      } catch (error) {
        if (scope.current()) showSubmitError(error, requestId);
      } finally {
        if (scope.current()) setControls(false);
      }
    });
  }

  await load();
}
