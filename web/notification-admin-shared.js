import { icon } from "./meridian-icons.js";

const isDomNode = (value) =>
  typeof value === "object" &&
  value !== null &&
  (typeof Node !== "undefined"
    ? value instanceof Node
    : typeof value.append === "function");

/** Create an element with attributes and DOM nodes or literal text. */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value == null) continue;
    if (key.startsWith("on")) {
      if (typeof value === "function")
        node.addEventListener(key.slice(2).toLowerCase(), value);
      continue;
    }
    const attribute = key === "className" ? "class" : key;
    if (
      [
        "hidden",
        "disabled",
        "checked",
        "multiple",
        "required",
        "selected",
        "autofocus",
      ].includes(attribute)
    ) {
      if (typeof node.toggleAttribute === "function")
        node.toggleAttribute(attribute, Boolean(value));
      else if (Boolean(value)) node.setAttribute(attribute, "");
    } else {
      node.setAttribute(attribute, String(value));
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child != null && typeof child !== "boolean") {
      node.append(
        isDomNode(child)
          ? child
          : typeof document.createTextNode === "function"
            ? document.createTextNode(String(child))
            : String(child),
      );
    }
  }
  return node;
}

const deliveryStates = {
  pending: ["待发送", "info"],
  simulated: ["模拟", "purple", "沙箱模拟，无实际投递。"],
  accepted: ["接口已接受", "info", "接口已接受请求，收件和已读情况仍需确认。"],
  failed: ["失败", "danger"],
  unknown: ["结果未知", "warn", "禁止自动重发，请人工核对。"],
  cancelled: ["已取消", "muted"],
  unrouted: ["未路由", "warn"],
  mapping_missing: ["缺少企微映射", "warn"],
  unauthorized: ["未授权", "warn"],
  remediated: ["已补救", "success", "补救已记录，实际收件情况以流水回执为准。"],
};

/** Return the status label, color and optional explanatory copy. */
export function deliveryStateMeta(state, receiptConfirmed = false) {
  const [label, tone, description] =
    state === "accepted" && receiptConfirmed === true
      ? ["实际收件确认", "success", "已人工确认收件。"]
      : Object.hasOwn(deliveryStates, state)
        ? deliveryStates[state]
        : ["状态未识别", "muted"];
  return { label, tone, description };
}

const collectorStateLabels = {
  ready: "连接正常",
  recovering: "正在恢复连接",
  auth_failed: "认证失败",
  suspended: "认证已暂停",
  revoked: "会话已撤销",
  unconfigured: "尚未建立会话",
  unavailable: "暂不可用",
};

/** Return concise Chinese text for collector runtime states. */
export function collectorStateLabel(state) {
  if (!state) return "—";
  return Object.hasOwn(collectorStateLabels, state)
    ? collectorStateLabels[state]
    : "状态待核对";
}

const reasonCodeLabels = {
  recipient_scenario_denied: "接收人未获该场景通知授权",
  recipient_not_approved: "接收人企微映射尚未审批",
  recipient_product_denied: "接收人未获该产品通知授权",
  recipient_minimal_disclosure_denied: "接收人未获 BUG 最小披露授权",
  manager_not_configured: "未配置匹配的主管规则",
  ambiguous_bzt_action_link: "禅道动作可能对应一笔工作台改期，待人工核对",
  manager_ambiguous: "主管规则存在冲突",
  manager_mapping_missing: "主管企微映射尚未审批",
  manager_notify_not_live: "当前为试运行模式，未执行真实外发",
  manager_acl_denied: "主管在禅道无权查看该任务",
  manager_authorization_unverified: "发送前将核验主管禅道权限",
  manager_authorization_unavailable: "暂无法核验主管禅道权限",
  notification_disabled: "通知开关未启用",
  not_visible: "接收人不在企微应用可见范围内",
  invalid_user: "企微成员状态不可用",
  tag_scope_not_expanded: "部分应用可见标签未展开，仅同步部门与显式成员",
  simplelist_fallback: "当前应用未获部门成员详情权限，仅同步精简成员列表",
  invalid_candidate_filtered: "部分企微成员姓名为空或超长，已自动过滤",
  rollback_pending_review: "数据回滚后状态待人工核对，已暂停自动重发",
  app_config_missing: "尚未配置企微应用参数或应用密钥",
  app_auth_failed: "企微应用鉴权失败，请检查应用配置与密钥",
  invalid_agent: "无法核对企微应用可见范围，请检查 AgentId",
  invalid_directory_receipt: "企微目录回执结构异常，请稍后重试",
  rate_limited: "企微接口触发限流，请稍后重试",
  upstream_unavailable: "企微接口暂不可用，请稍后重试",
  timeout: "企微目录同步超时，请稍后重试",
  aborted: "目录同步已取消",
  duplicate_wecom_user: "企微账号与已有成员重复",
  task_policy_conflict: "个人任务通知策略存在冲突，已安全隔离",
  credential_missing: "未配置采集凭据",
  credential_invalid: "采集凭据格式不合法",
  unrouted: "尚未匹配到可通知的主管",
  PERMISSION_DENIED: "当前账号无权读取该范围",
  ZENTAO_AUTH_EXPIRED: "禅道会话已过期，需重新认证",
  ZENTAO_UNAVAILABLE: "禅道服务暂不可用",
};

/** Translate internal reason codes into business-facing Chinese explanations. */
export function reasonCodeLabel(code) {
  if (!code) return "—";
  return Object.hasOwn(reasonCodeLabels, code)
    ? reasonCodeLabels[code]
    : "待进一步核对";
}

/** Resolve member names cleanly while keeping duplicate realnames disambiguated. */
export function createMemberNameResolver(users = []) {
  const byAccount = new Map();
  const realnameCounts = new Map();
  for (const user of users) {
    if (!user?.account) continue;
    byAccount.set(user.account, user.realname);
    if (user.realname) {
      realnameCounts.set(
        user.realname,
        (realnameCounts.get(user.realname) ?? 0) + 1,
      );
    }
  }
  return (account, fallback) => {
    if (!account) return fallback ?? "—";
    const realname = byAccount.get(account);
    if (!realname) return account;
    return (realnameCounts.get(realname) ?? 0) > 1
      ? realname + "（" + account + "）"
      : realname;
  };
}

export function badge(label, tone = "muted") {
  return el("span", { class: "na-badge", "data-tone": tone }, label);
}

function button(label, attrs = {}) {
  return el("button", { type: "button", ...attrs }, label);
}

function bindSearch(input, onInput, onKeyDown) {
  let isComposing = false;
  input.addEventListener("compositionstart", () => {
    isComposing = true;
  });
  input.addEventListener("compositionend", () => {
    isComposing = false;
    onInput();
  });
  input.addEventListener("input", (event) => {
    if (!isComposing && !event.isComposing) onInput();
  });
  input.addEventListener("keydown", (event) => {
    if (!isComposing && !event.isComposing && event.keyCode !== 229)
      onKeyDown(event);
  });
}

/**
 * Mount element once above the table. onFilterChange({ query, chip }) should
 * replace only the results. Chips are single-select { value, label } options.
 */
export function createFilterToolbar({
  onFilterChange,
  placeholder = "搜索",
  chips = [],
}) {
  const input = el("input", {
    class: "bzt-input na-search-input",
    type: "search",
    placeholder,
    "aria-label": placeholder,
    autocomplete: "off",
  });
  const element = el("div", { class: "na-filter-bar" }, input);
  let chip =
    chips.find((option) => option.selected)?.value ?? chips[0]?.value ?? null;
  const getFilters = () => ({ query: input.value.trim(), chip });
  let last = getFilters();
  function notify() {
    const next = getFilters();
    if (last.query === next.query && last.chip === next.chip) return;
    last = next;
    onFilterChange?.(next);
  }
  const chipButtons = new Map();
  function setChip(value) {
    if (!chipButtons.has(value)) return;
    chip = value;
    for (const [key, control] of chipButtons) {
      control.setAttribute("aria-pressed", String(key === value));
    }
    notify();
  }
  function setQuery(value) {
    if (input.value !== value) input.value = value;
    notify();
  }
  if (chips.length) {
    const group = el("div", {
      class: "na-filter-chips",
      role: "group",
      "aria-label": "筛选",
    });
    for (const option of chips) {
      const control = button(option.label, {
        class: "btn-secondary btn-sm",
        "aria-pressed": String(chip === option.value),
        onclick: () => setChip(option.value),
      });
      chipButtons.set(option.value, control);
      group.append(control);
    }
    element.append(group);
  }
  bindSearch(input, notify, (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      notify();
    } else if (event.key === "Escape" && input.value) {
      event.preventDefault();
      event.stopPropagation();
      setQuery("");
    }
  });
  return { element, input, getFilters, setQuery, setChip };
}

/** Normalize a string for case-insensitive literal search. */
export function escapeSearch(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .trim()
    .toLowerCase();
}

let componentId = 0;

/**
 * Items are { value, label, description?, keywords?, disabled? }. Values use
 * their original types. For cascading fields, use the parent's onChange to
 * update the child's setItems; unavailable selections are cleared.
 */
export function createSearchablePicker({
  label,
  placeholder = "搜索并选择",
  multiple = false,
  items = [],
  value,
  onChange,
  emptyText = "没有匹配的选项",
}) {
  const id = "na-picker-" + ++componentId;
  const list = el("div", {
    id: id + "-list",
    class: "na-picker-dropdown",
    role: "listbox",
    hidden: true,
    "aria-label": label ?? placeholder,
    "aria-multiselectable": multiple || undefined,
  });
  const input = el("input", {
    id,
    class: "bzt-input na-search-input",
    type: "text",
    placeholder,
    role: "combobox",
    autocomplete: "off",
    "aria-autocomplete": "list",
    "aria-label": label ?? placeholder,
    "aria-controls": list.id,
    "aria-expanded": "false",
  });
  const selectedChips = el("div", { class: "na-chip-list" });
  const element = el(
    "div",
    { class: "na-picker" },
    label ? el("label", { for: id }, label) : null,
    selectedChips,
    input,
    list,
  );
  let options = items;
  let selection = new Set();
  let visibleOptions = [];
  let cursor = -1;

  const getValue = () =>
    multiple ? [...selection] : (selection.values().next().value ?? null);
  function close() {
    list.hidden = true;
    cursor = -1;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  }
  function setValue(next) {
    const values = multiple ? (next ?? []) : next == null ? [] : [next];
    selection = new Set(
      values.filter((item) => options.some((option) => option.value === item)),
    );
    selectedChips.replaceChildren(
      ...options
        .filter((item) => selection.has(item.value))
        .map((item) => {
          const remove = button("×", {
            class: "na-chip-remove",
            "aria-label": "移除" + item.label,
            onclick: () => {
              selection.delete(item.value);
              setValue(getValue());
              input.focus();
              onChange?.(getValue());
            },
          });
          return el("span", { class: "na-chip" }, item.label, remove);
        }),
    );
    selectedChips.hidden = !selection.size;
    if (!list.hidden) draw();
  }
  function setItems(next) {
    const previousSize = selection.size;
    options = next;
    setValue(getValue());
    if (selection.size !== previousSize) onChange?.(getValue());
  }
  function select(item) {
    if (item.disabled) return;
    const next = multiple
      ? selection.has(item.value)
        ? [...selection].filter((value) => value !== item.value)
        : [...selection, item.value]
      : item.value;
    input.value = "";
    if (!multiple) close();
    setValue(next);
    onChange?.(getValue());
  }
  function draw() {
    const query = escapeSearch(input.value);
    cursor = -1;
    input.removeAttribute("aria-activedescendant");
    visibleOptions = options.filter((item) =>
      escapeSearch(
        [item.label, item.description, item.keywords].join(" "),
      ).includes(query),
    );
    const children = visibleOptions.map((item, index) =>
      el(
        "div",
        {
          id: id + "-option-" + index,
          class: "na-picker-option",
          role: "option",
          "aria-selected": String(selection.has(item.value)),
          "aria-disabled": item.disabled ? "true" : undefined,
          onpointerdown: (event) => event.preventDefault(),
          onclick: () => select(item),
        },
        item.label,
        item.description ? el("small", null, item.description) : null,
      ),
    );
    list.replaceChildren(
      ...(children.length
        ? children
        : [el("p", { class: "na-picker-empty", role: "status" }, emptyText)]),
    );
    list.hidden = false;
    input.setAttribute("aria-expanded", "true");
  }
  function onPickerKey(event) {
    if (event.key === "Escape" && !list.hidden) {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === "Enter" && !list.hidden && cursor >= 0) {
      event.preventDefault();
      select(visibleOptions[cursor]);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    if (list.hidden) draw();
    const enabled = visibleOptions.flatMap((item, index) =>
      item.disabled ? [] : [index],
    );
    if (!enabled.length) return;
    const step = event.key === "ArrowDown" ? 1 : -1;
    const current = enabled.indexOf(cursor);
    cursor =
      enabled[
        current < 0
          ? step === 1
            ? 0
            : enabled.length - 1
          : (current + step + enabled.length) % enabled.length
      ];
    const active = list.children[cursor];
    list.querySelector(".is-active")?.classList.remove("is-active");
    active.classList.add("is-active");
    input.setAttribute("aria-activedescendant", active.id);
    active.scrollIntoView({ block: "nearest" });
  }
  input.addEventListener("focus", draw);
  input.addEventListener("click", () => {
    if (list.hidden) draw();
  });
  element.addEventListener("focusout", (event) => {
    if (!element.contains(event.relatedTarget)) close();
  });
  bindSearch(input, draw, onPickerKey);
  setValue(value);
  return { element, input, getValue, setValue, setItems };
}

const rosterHeaders = {
  userId: ["userid", "user_id", "企微账号", "企微userid"],
  realname: ["name", "realname", "姓名", "成员名称"],
  account: ["account", "禅道账号", "zentaoaccount"],
  enabled: ["enabled"],
  status: ["status", "状态"],
};

function delimitedRows(source) {
  const header = source.split(/\r\n|\n|\r/u, 1)[0];
  const separators =
    header.replace(/"(?:[^"]|"")*"/gu, "").match(/[,\t;]/gu) ?? [];
  const counts = new Map(
    [",", "\t", ";"].map((separator) => [
      separator,
      separators.filter((token) => token === separator).length,
    ]),
  );
  const delimiter = [...counts].sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [],
    field = "",
    quoted = false,
    closedQuote = false;
  function addField() {
    row.push(field.trim());
    field = "";
    closedQuote = false;
  }
  function addRow() {
    addField();
    rows.push(row);
    row = [];
  }
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char !== '"') field += char;
      else if (source[index + 1] === '"') {
        field += '"';
        index += 1;
      } else {
        quoted = false;
        closedQuote = true;
      }
    } else if (char === delimiter) addField();
    else if (char === "\n" || char === "\r") {
      addRow();
      if (char === "\r" && source[index + 1] === "\n") index += 1;
    } else if (char === '"' && !field && !closedQuote) quoted = true;
    else if (char === '"' || (closedQuote && char !== " ")) {
      throw new Error("通讯录第 " + (rows.length + 1) + " 行的引号格式有误。");
    } else if (!closedQuote) field += char;
  }
  if (quoted) throw new Error("通讯录最后一个带引号的字段没有闭合。");
  addRow();
  return rows;
}

function rosterEntries(source) {
  const rows = delimitedRows(source);
  const header = rows.shift().map(escapeSearch);
  const columns = Object.entries(rosterHeaders).map(([key, aliases]) => {
    const indices = header.flatMap((text, index) =>
      aliases.includes(text) ? [index] : [],
    );
    if (indices.length > 1)
      throw new Error("通讯录表头包含重复的 " + key + " 列。");
    return [key, indices[0] ?? -1];
  });
  if (columns.slice(0, 2).some(([, index]) => index < 0)) {
    throw new Error("通讯录表头必须包含企微账号和姓名。");
  }
  return rows.flatMap((row, index) => {
    if (!row.some(Boolean)) return [];
    if (row.length !== header.length) {
      throw new Error("通讯录第 " + (index + 2) + " 行的列数与表头不一致。");
    }
    return [
      [
        Object.fromEntries(columns.map(([key, column]) => [key, row[column]])),
        index + 2,
      ],
    ];
  });
}

function rosterState(value) {
  const text = escapeSearch(value);
  if (
    [
      "true",
      "1",
      "enabled",
      "active",
      "启用",
      "正常",
      "已激活",
      "在职",
    ].includes(text)
  )
    return true;
  if (
    [
      "false",
      "0",
      "disabled",
      "inactive",
      "停用",
      "禁用",
      "未激活",
      "离职",
    ].includes(text)
  )
    return false;
  return undefined;
}

function rosterCandidate(row, number) {
  const error = (message) => new Error("通讯录第 " + number + " 行" + message);
  const clean = (key) => {
    if (row[key] == null) return "";
    if (typeof row[key] !== "string")
      throw error("的 " + key + " 必须为文本。");
    return row[key].trim();
  };
  if (!row || typeof row !== "object" || Array.isArray(row))
    throw error("必须是成员对象。");
  const userId = clean("userId");
  const realname = clean("realname");
  const account = clean("account");
  if (!userId || !realname) throw error("缺少企微账号或姓名。");
  if (
    userId.length > 256 ||
    /[\s\p{Cc}\p{Cf}|]/u.test(userId) ||
    /^@?all$/iu.test(userId)
  ) {
    throw error("的企微账号必须对应单一成员。");
  }
  const candidate = { userId, realname };
  if (account) candidate.account = account;
  if (row.enabled != null && row.enabled !== "") {
    const enabled = rosterState(row.enabled);
    if (enabled === undefined) throw error("的启用状态无法识别。");
    candidate.enabled = enabled;
  }
  if (row.status != null && row.status !== "") {
    if (
      /^\d+$/u.test(String(row.status)) &&
      Number.isSafeInteger(Number(row.status))
    ) {
      candidate.status = Number(row.status);
    } else {
      const enabled = rosterState(row.status);
      if (enabled === undefined) throw error("的成员状态无法识别。");
      candidate.enabled = (candidate.enabled ?? true) && enabled;
    }
  }
  return candidate;
}

export function checkRosterPayload(payload) {
  if (new TextEncoder().encode(JSON.stringify(payload)).length > 115 * 1024)
    throw new Error("通讯录请求超过 115 KB，请将 CSV 拆成更小的批次后重试。");
  return payload;
}

/** Read a UTF-8 roster file and return the candidate objects accepted by the matching endpoint. */
export async function parseWecomRosterFile(file) {
  const extension = file?.name.split(".").pop()?.toLowerCase();
  if (!["csv", "tsv", "txt", "json"].includes(extension)) {
    throw new Error("请选择 CSV、TSV、TXT 或 JSON 通讯录文件。");
  }
  let source;
  try {
    source = (await file.text()).replace(/^\uFEFF/u, "").trimStart();
  } catch {
    throw new Error("无法读取通讯录文件，请重新选择文件。");
  }
  if (!source.trim() || source.includes("\uFFFD")) {
    throw new Error("通讯录为空或编码无法识别，请使用 UTF-8 文件。");
  }
  let entries;
  if (extension === "json" || source.startsWith("[")) {
    let data;
    try {
      data = JSON.parse(source);
    } catch {
      throw new Error("通讯录 JSON 格式有误，请检查文件后重试。");
    }
    if (!Array.isArray(data)) throw new Error("通讯录 JSON 必须为成员数组。");
    entries = data.map((row, index) => [row, index + 1]);
  } else {
    entries = rosterEntries(source);
  }
  if (!entries.length) throw new Error("通讯录没有可导入的成员。");
  if (entries.length > 10_000)
    throw new Error("每次最多导入 10000 位成员，请拆分文件后重试。");
  return entries.map(([row, number]) => rosterCandidate(row, number));
}

function overlay(kind, title, subtitle) {
  const titleId = "na-overlay-" + ++componentId;
  const opener = document.activeElement;
  const dialog = el("dialog", {
    class: "na-" + kind + "-backdrop",
    "data-na-overlay": "",
    "aria-labelledby": titleId,
    "aria-describedby": subtitle ? titleId + "-description" : undefined,
  });
  const heading = el("h2", { id: titleId }, title);
  const dismiss = button(icon("X", 16), {
    class: "icon-btn-subtle",
    "aria-label": "关闭",
    onclick: () => close(),
  });
  const head = el(
    "header",
    { class: "na-" + kind + "-head" },
    heading,
    dismiss,
  );
  const body = el(
    "div",
    { class: "na-" + kind + "-body" },
    subtitle
      ? el("p", { id: titleId + "-description", class: "na-muted" }, subtitle)
      : null,
  );
  const error = el("p", {
    class: "na-form-error",
    role: "alert",
    hidden: true,
  });
  const actions = el("div", { class: "na-actions" });
  const footer = el(
    "footer",
    { class: "na-" + kind + "-foot" },
    error,
    actions,
  );
  const panel = el("section", { class: "na-" + kind }, head, body, footer);
  dialog.append(panel);
  let busy = false;
  let disabled = [];
  function setBusy(next) {
    if (busy === next) return;
    busy = next;
    panel.setAttribute("aria-busy", String(next));
    if (next) {
      disabled = [...panel.querySelectorAll("button:enabled")];
      for (const control of disabled) control.disabled = true;
    } else {
      for (const control of disabled) control.disabled = false;
      disabled = [];
    }
  }
  function close() {
    if (!busy && dialog.open) dialog.close();
  }
  async function run(action, { closeOnSuccess = false } = {}) {
    if (busy || !dialog.open) return;
    error.hidden = true;
    const control = document.activeElement;
    setBusy(true);
    let shouldClose = false;
    try {
      const result = await action();
      shouldClose = closeOnSuccess && result !== false;
      return result;
    } catch (failure) {
      error.textContent =
        failure instanceof Error ? failure.message : "操作失败，请重试。";
      error.hidden = false;
    } finally {
      setBusy(false);
      if (shouldClose) close();
      else if (panel.contains(control)) control.focus({ preventScroll: true });
    }
  }
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  let backdropPressed = false;
  dialog.addEventListener("pointerdown", (event) => {
    backdropPressed = event.target === dialog;
  });
  dialog.addEventListener("click", (event) => {
    if (backdropPressed && event.target === dialog) close();
    backdropPressed = false;
  });
  dialog.addEventListener(
    "close",
    () => {
      dialog.remove();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    },
    { once: true },
  );
  function show() {
    (document.getElementById("portal-shell") ?? document.body).append(dialog);
    dialog.showModal();
  }
  return { dialog, panel, body, actions, close, setBusy, run, show };
}

/**
 * Builders receive (container, controller) and may append nodes or return a
 * node. Use controller.run(asyncAction, { closeOnSuccess: true }) for saves.
 */
export function openDrawer({
  title,
  subtitle,
  width,
  buildContent,
  buildFooter,
}) {
  const drawer = overlay("drawer", title, subtitle);
  if (width != null)
    drawer.panel.style.width = typeof width === "number" ? width + "px" : width;
  const content = buildContent?.(drawer.body, drawer);
  if (content instanceof Node && !drawer.body.contains(content))
    drawer.body.append(content);
  const footer = buildFooter?.(drawer.actions, drawer);
  if (footer instanceof Node && !drawer.actions.contains(footer))
    drawer.actions.append(footer);
  if (!drawer.actions.childElementCount) {
    drawer.actions.append(
      button("关闭", { class: "btn-secondary", onclick: drawer.close }),
    );
  }
  drawer.show();
  return drawer;
}

/** Async confirmation closes on success. Returning false keeps the modal open. */
export function openConfirmModal({
  title,
  description,
  confirmLabel = "确认",
  tone,
  buildContent,
  onConfirm,
}) {
  const modal = overlay("modal", title, description);
  const content = buildContent?.(modal.body, modal);
  if (content instanceof Node && !modal.body.contains(content))
    modal.body.append(content);
  const cancel = button("取消", {
    class: "btn-secondary",
    autofocus: true,
    onclick: modal.close,
  });
  const confirm = button(confirmLabel, {
    class: tone === "danger" ? "btn-secondary na-danger-button" : "btn-primary",
    onclick: () =>
      void modal.run(() => onConfirm?.(modal), { closeOnSuccess: true }),
  });
  modal.actions.append(cancel, confirm);
  modal.show();
  return modal;
}

function appendMessageInline(parent, text, markdown) {
  const pattern =
    /\\([\\\x60*_[\]~()<>!|&])|<font\s+color=["']?(info|warning|comment)["']?\s*>(.*?)<\/font>|\*\*([^*\n]+)\*\*/giu;
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    parent.append(text.slice(offset, match.index));
    if (match[1] && markdown) parent.append(match[1]);
    else if (match[2]) {
      const color = el("span", { "data-wecom-color": match[2].toLowerCase() });
      appendMessageInline(color, match[3], markdown);
      parent.append(color);
    } else if (match[4] && markdown)
      parent.append(el("strong", null, match[4]));
    else parent.append(match[0]);
    offset = match.index + match[0].length;
  }
  parent.append(text.slice(offset));
}

/** Render NotificationMessage or the equivalent WeCom wire message as inert DOM. */
export function renderWecomMessagePreview(message) {
  const type = message?.type ?? message?.msgtype ?? "text";
  const data = message?.[type] ?? message;
  const bubble = el("div", { class: "na-wecom-bubble" });
  if (type === "textcard")
    bubble.append(el("strong", { class: "na-wecom-title" }, data.title));
  const content =
    typeof data === "string" ? data : (data?.description ?? data?.content);
  if (!content) {
    bubble.append(el("p", { class: "na-muted" }, "暂无消息预览"));
    return bubble;
  }
  if (type === "text") {
    bubble.append(el("p", { class: "na-wecom-text" }, content));
    return bubble;
  }
  const entities = { lt: "<", gt: ">", amp: "&", quot: '"' };
  const decode = (value) =>
    value.replace(/&(lt|gt|amp|quot);/gu, (_, key) => entities[key]);
  const cardColors = { gray: "comment", highlight: "warning" };
  const lines = (
    type === "textcard"
      ? String(content)
          .replace(
            /<div(?: class=["'](normal|gray|highlight)["'])?>(.*?)<\/div>/giu,
            (_, color, text) => {
              const tone = cardColors[color?.toLowerCase()];
              return (
                (tone
                  ? '<font color="' + tone + '">' + text + "</font>"
                  : text) + "\n"
              );
            },
          )
          .replace(/<br\s*\/?>/giu, "\n")
      : String(content)
  )
    .trimEnd()
    .split(/\r?\n/u);
  for (const line of lines) {
    const quote = type === "markdown" ? /^>\s?(.*)$/u.exec(line) : null;
    const row = el(quote ? "blockquote" : "p");
    appendMessageInline(row, quote ? quote[1] : line, type === "markdown");
    if (type === "textcard") {
      for (const child of row.childNodes ?? row.children ?? []) {
        child.textContent = decode(child.textContent);
      }
    }
    if (!line) row.classList?.add("na-wecom-spacer");
    bubble.append(row);
  }
  if (type === "textcard")
    bubble.append(
      el("span", { class: "na-wecom-action" }, data.btntxt ?? "详情"),
    );
  return bubble;
}

const dateTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function formatDateTime(value) {
  if (value == null || value === "") return "—";
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(value))
    return value;
  const time = typeof value === "string" ? Date.parse(value) : Number(value);
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15
    ? dateTime.format(time)
    : "—";
}

function catalogName(items, id, fallback) {
  return (
    items?.find((item) => String(item.id ?? item.key) === String(id))?.name ||
    fallback
  );
}

export function productNameOf(productId, catalog = {}) {
  return productId === "*"
    ? "全部纳管产品"
    : catalogName(catalog.products, productId, "产品名称未读取");
}

/** Summarize a manager rule or policy override using the readable catalog names. */
export function scopeSummaryText(rule, catalog = {}) {
  const scope = rule?.scope ?? rule;
  switch (scope?.type) {
    case "product":
      return productNameOf(scope.productId, catalog);
    case "product_module":
      return [
        productNameOf(scope.productId, catalog),
        catalogName(
          catalog.modules?.filter(
            (module) => String(module.productId) === String(scope.productId),
          ),
          scope.moduleId,
          "模块名称未读取",
        ),
      ].join(" / ");
    case "project_or_execution":
      return [
        scope.projectId == null
          ? ""
          : catalogName(catalog.projects, scope.projectId, "项目名称未读取"),
        scope.executionId == null
          ? ""
          : catalogName(
              catalog.executions,
              scope.executionId,
              "执行名称未读取",
            ),
      ]
        .filter(Boolean)
        .join(" / ");
    case "team_or_department":
      return [
        ...(scope.deptIds ?? []).map((id) =>
          catalogName(catalog.departments, id, "部门名称未读取"),
        ),
        ...(scope.teamKeys ?? []).map((key) =>
          catalogName(catalog.teams, key, "团队名称未读取"),
        ),
      ].join("、");
    case "employees":
      return (scope.accounts ?? [])
        .map(
          (account) =>
            catalog.users?.find((user) => user.account === account)?.realname ||
            account,
        )
        .join("、");
    default:
      return "范围未读取";
  }
}
