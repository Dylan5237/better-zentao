import {
  badge,
  checkRosterPayload,
  createFilterToolbar,
  createMemberNameResolver,
  createSearchablePicker,
  el,
  escapeSearch,
  openConfirmModal,
  openDrawer,
  parseWecomRosterFile,
  productNameOf,
  reasonCodeLabel,
} from "./notification-admin-shared.js";

const rosterByScope = new WeakMap();
const activeTabByScope = new WeakMap();
const showUnconfiguredByScope = new WeakMap();
const lastSaveByScope = new WeakMap();

const scenarios = [
  ["taskNotifyAuthorized", "任务提醒与汇总"],
  ["bugNotifyAuthorized", "Bug 受理"],
  ["bugMinimalDisclosureApproved", "Bug 最小披露"],
  ["managerNotifyAuthorized", "主管改期通知"],
  ["taskDeadlineAdjustAuthorized", "任务改期权限"],
];

const matches = {
  matched: ["已匹配", "success"],
  ambiguous: ["同名或身份待核对", "warn"],
  duplicate_wecom_user: ["企微账号重复", "danger"],
  missing: ["未匹配", "muted"],
  disabled: ["已停用", "muted"],
};

const grants = {
  approved: ["已授权", "success"],
  pending: ["待授权", "warn"],
  revoked: ["已撤销", "muted"],
};

const failures = {
  duplicate_wecom_user: "同一个企微账号只能绑定一个接收身份。",
  invalid_grant_payload: "授权字段不符合要求，请检查别名和产品范围。",
  recipient_identity_unconfirmed:
    "企微身份尚未确认，或账号已停用，请重新核对通讯录。",
};

const maxBatchSize = 200;
const rosterKey = (value) => value?.trim().toLowerCase();

const personScenarios = [
  ["task", "任务提醒与汇总"],
  ["bug", "Bug 受理"],
  ["bugMinimalDisclosure", "Bug 最小披露"],
  ["manager", "主管改期通知"],
  ["deadlineAdjust", "任务改期权限"],
];

const roleScope = {
  FB: "本人反馈的业务诉求与进度",
  PM: "本人月度计划与版本发布",
  PJ: "团队迭代、月度承诺与风险",
  DM: "设计团队与评审管理范围",
  DS: "本人维护的设计需求",
  RM: "研发团队队列、拆解与排期",
  RD: "本人任务与研发需求范围",
  QA: "可开测与测试验收范围",
};

function button(label, onclick, options = {}) {
  return el(
    "button",
    { type: "button", class: "btn-secondary btn-sm", onclick, ...options },
    label,
  );
}

function table(headers) {
  const body = el("tbody");
  const element = el(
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
          headers.map((label) => el("th", { scope: "col" }, label)),
        ),
      ),
      body,
    ),
  );
  return { body, element };
}

function emptyRow(message, columns) {
  return el(
    "tr",
    null,
    el("td", { colspan: columns, class: "na-muted" }, message),
  );
}

function check(label, checked = false) {
  const input = el("input", { type: "checkbox", checked });
  return { input, element: el("label", { class: "na-actions" }, input, label) };
}

function matchStatus(row) {
  const key =
    row.reason === "duplicate_wecom_user" ? row.reason : row.matchState;
  return badge(...(matches[key] ?? matches.missing));
}

function resultContent({ summary, results }) {
  const detail = table(["禅道账号", "结果", "说明"]);
  detail.body.append(
    ...results.map(({ account, status, reasonCode }) =>
      el(
        "tr",
        null,
        el("td", null, account),
        el(
          "td",
          null,
          status === "succeeded"
            ? badge("成功", "success")
            : status === "skipped"
              ? badge("跳过")
              : badge("失败", "danger"),
        ),
        el(
          "td",
          { class: "na-cell-wrap" },
          failures[reasonCode] ?? reasonCode ?? "—",
        ),
      ),
    ),
  );
  return [
    el(
      "strong",
      null,
      "共 " +
        summary.total +
        " 项 · 成功 " +
        summary.succeeded +
        " · 失败 " +
        summary.failed +
        " · 跳过 " +
        summary.skipped,
    ),
    detail.element,
  ];
}

function productScopeFields(catalog, existing) {
  const allProducts = check(
    "全部纳管产品 (*)",
    existing?.allowedProducts === "*",
  );
  const productItems = (catalog.products ?? []).map(({ id, name }) => ({
    value: id,
    label: name,
  }));
  const previousProducts = Array.isArray(existing?.allowedProducts)
    ? existing.allowedProducts
    : [];
  for (const id of previousProducts) {
    if (!productItems.some((item) => item.value === id))
      productItems.push({ value: id, label: productNameOf(id, catalog) });
  }
  const products = createSearchablePicker({
    label: "指定产品",
    placeholder: "搜索产品名称",
    multiple: true,
    items: productItems,
    value: previousProducts,
    emptyText: "当前没有可选产品。请检查产品目录读取情况。",
  });
  products.element.hidden = allProducts.input.checked;
  allProducts.input.addEventListener("change", () => {
    products.element.hidden = allProducts.input.checked;
  });
  return {
    allProducts,
    products,
    getValue: () => (allProducts.input.checked ? "*" : products.getValue()),
  };
}

function businessProductName(id, catalog) {
  const name = productNameOf(id, catalog);
  return name === "产品名称未读取" ? `产品 #${id}` : name;
}

function describeSingleScope(roleLabel, defaultDesc, productIds, catalog) {
  if (productIds === "native") {
    return {
      roleLabel,
      state: "default",
      tone: "muted",
      summary: "禅道原生范围",
      note: "按职责和禅道本人权限生效",
    };
  }
  if (productIds === undefined || productIds === null) {
    return {
      roleLabel,
      state: "default",
      tone: "muted",
      summary: defaultDesc || "按职责语义与禅道本人权限生效",
      note: "未单独限定产品（保持既有范围）",
    };
  }
  if (Array.isArray(productIds)) {
    if (!productIds.length) {
      return {
        roleLabel,
        state: "empty",
        tone: "warn",
        summary: "未分配任何业务产品",
        note: "该职责暂无可见业务产品",
      };
    }
    const names = productIds
      .map((id) => businessProductName(id, catalog))
      .join("、");
    return {
      roleLabel,
      state: "scoped",
      tone: "info",
      summary: names,
      note: "限定 " + productIds.length + " 个业务产品",
    };
  }
  return {
    roleLabel,
    state: "default",
    tone: "muted",
    summary: defaultDesc || "按职责语义生效",
    note: "受禅道本人权限约束",
  };
}

/**
 * Resolve per-role business data scope explanations.
 * Never infers wider access and never uses notification product scope as business scope.
 */
function describeRoleScopes(person, catalog) {
  if (person.kind === "wecom_only") {
    return [
      {
        roleLabel: "纯企微反馈主体",
        state: "none",
        tone: "muted",
        summary: "无业务数据范围",
        note: "不授予禅道登录与工作台权限",
      },
    ];
  }
  const roles = person.roles ?? [];
  if (!roles.length) {
    return [
      {
        roleLabel: "未配置职责",
        state: "none",
        tone: "muted",
        summary: "无工作台职责数据范围",
        note: "可由人员管理员在团队配置中分配职责",
      },
    ];
  }
  const explicit = new Map();
  for (const entry of person.scopes ?? []) {
    if (entry?.role && !explicit.has(entry.role)) {
      explicit.set(entry.role, entry.productIds);
    }
  }
  return roles.map((role) =>
    describeSingleScope(
      role.label,
      roleScope[role.id],
      role.products ?? explicit.get(role.id),
      catalog,
    ),
  );
}

function formatNotificationProducts(notification, catalog) {
  if (!notification) return "未配置";
  if (notification.products === "*") return productNameOf("*", catalog);
  const list = (notification.products ?? []).map((id) =>
    productNameOf(id, catalog),
  );
  return list.length ? list.join("、") : "未授权产品";
}

function approvalDrawer(ctx, options) {
  const { catalog, request, refresh, toast, recordSave } = ctx;
  const { rows, candidates, title, existing, homonyms = [] } = options;
  const result = el("div", { class: "na-form", role: "status", hidden: true });
  const flags = scenarios.map(([field, label]) => [
    field,
    check(label, existing?.[field] === true),
  ]);
  const { allProducts, products, getValue } = productScopeFields(
    catalog,
    existing,
  );

  const candidateOptions = homonyms.map((candidate) => {
    const input = el("input", {
      type: "radio",
      name: "wecom-candidate",
      value: candidate.userId,
      checked: candidate.userId === existing?.wecomUserId,
    });
    return {
      input,
      element: el(
        "label",
        { class: "na-card" },
        input,
        el("strong", null, candidate.realname),
        el("span", null, "企微账号 " + candidate.userId),
        candidate.account
          ? el("small", { class: "na-muted" }, "禅道账号 " + candidate.account)
          : null,
      ),
    };
  });
  const fields = el(
    "div",
    { class: "na-form" },
    el("h3", null, "本次涉及成员（" + rows.length + "）"),
    el(
      "ul",
      null,
      rows.map((row) =>
        el(
          "li",
          null,
          (row.realname || row.account) +
            "（" +
            row.account +
            "）" +
            (row.wecomUserId ? " · " + row.wecomUserId : ""),
        ),
      ),
    ),
    candidateOptions.length
      ? el(
          "section",
          { class: "na-form" },
          el("h3", null, "选择已人工核实的企微成员"),
          el(
            "div",
            { class: "na-homonym-grid" },
            candidateOptions.map(({ element }) => element),
          ),
        )
      : null,
    el("h3", null, "通知场景"),
    el(
      "p",
      { class: "na-muted" },
      "本次设置只影响通知接收授权与通知产品范围，不改变禅道业务职责或业务数据范围。",
    ),
    ...flags.map(([, { element }]) => element),
    el("h3", null, "通知产品范围"),
    allProducts.element,
    products.element,
    el(
      "p",
      { class: "na-muted" },
      "全部纳管产品关掉后，以指定产品为准。留空时不授予通知产品范围。",
    ),
  );
  let submitted = false;
  openDrawer({
    title,
    buildContent: () => el("div", { class: "na-form" }, fields, result),
    buildFooter: (_, drawer) => {
      const save = button(
        "确认授权",
        async () => {
          if (submitted) return;
          await drawer.run(async () => {
            if (rows.length > maxBatchSize)
              throw new Error("一次最多确认 200 位成员，请减少选择。");
            const selectedId = candidateOptions.find(
              ({ input }) => input.checked,
            )?.input.value;
            if (candidateOptions.length && !selectedId)
              throw new Error("请先选择已人工核实的企微成员。");
            const allowedProducts = getValue();
            if (allowedProducts.length > 500)
              throw new Error("一次最多选择 500 个产品。");
            const authorization = Object.fromEntries(
              flags.map(([field, { input }]) => [field, input.checked]),
            );
            const confirmations = rows.map(
              ({ account, wecomUserId, existingCandidate }) => ({
                account,
                wecomUserId: selectedId ?? wecomUserId,
                ...(selectedId || existingCandidate
                  ? { resolutionMode: "explicit_homonym" }
                  : {}),
                ...authorization,
                allowedProducts,
              }),
            );
            const accounts = new Set(
              confirmations.map(({ account }) => rosterKey(account)),
            );
            const names = new Set(
              rows.map(({ realname }) => rosterKey(realname)).filter(Boolean),
            );
            const userIds = new Set(
              confirmations.map(({ wecomUserId }) => rosterKey(wecomUserId)),
            );
            // Duplicate IDs can make a matching name or account ambiguous.
            for (const candidate of candidates) {
              if (
                accounts.has(
                  rosterKey(candidate.account ?? candidate.userId),
                ) ||
                names.has(rosterKey(candidate.realname))
              )
                userIds.add(rosterKey(candidate.userId));
            }
            const relevantCandidates = candidates.filter(({ userId }) =>
              userIds.has(rosterKey(userId)),
            );
            const receipt = await request(
              "recipients/confirm",
              checkRosterPayload({
                candidates: relevantCandidates,
                confirmations,
              }),
            );
            submitted = true;
            fields.hidden = true;
            result.hidden = false;
            result.replaceChildren(...resultContent(receipt));
            if (receipt.saved) {
              const summary = receipt.summary ?? {};
              const hasIssue =
                (summary.failed ?? 0) > 0 || (summary.skipped ?? 0) > 0;
              recordSave?.({
                kind: "notification",
                targetLabel:
                  rows.length === 1
                    ? (rows[0].realname || rows[0].account) +
                      "（" +
                      rows[0].account +
                      "）"
                    : rows.length + " 位成员",
                detail:
                  "已更新通知接收授权（仅影响企微外发与通知范围，不影响业务职责）。",
              });
              toast?.(
                hasIssue
                  ? `批量确认已提交：成功 ${summary.succeeded ?? 0} · 失败 ${summary.failed ?? 0} · 跳过 ${summary.skipped ?? 0}`
                  : `已确认 ${summary.succeeded ?? confirmations.length} 位成员的接收授权`,
                hasIssue ? "warning" : "success",
              );
              try {
                await refresh();
              } catch {
                result.append(
                  el(
                    "p",
                    { class: "na-muted" },
                    "授权回执已收到，页面刷新失败。请重新进入页面核对。",
                  ),
                );
              }
            } else {
              toast?.("授权确认未保存，请核对回执详情", "warning");
            }
          });
          if (submitted) save.disabled = true;
        },
        { class: "btn-primary" },
      );
      return el(
        "div",
        { class: "na-actions" },
        button("关闭", drawer.close),
        save,
      );
    },
  });
}

function wecomOnlyDrawer(ctx, candidates, existing) {
  const { catalog, request, refresh, toast, recordSave } = ctx;
  const picker = createSearchablePicker({
    label: "企微成员",
    placeholder: "搜索姓名或企微账号",
    items: candidates.map(({ userId, realname }) => ({
      value: userId,
      label: realname + "（" + userId + "）",
    })),
    value: existing?.wecomUserId,
  });
  const aliases = el(
    "textarea",
    { class: "bzt-input", rows: 4 },
    (existing?.feedbackAliases ?? []).join("\n"),
  );
  const bug = check("Bug 受理", existing?.bugNotifyAuthorized);
  const minimal = check("Bug 最小披露", existing?.bugMinimalDisclosureApproved);
  const { allProducts, products, getValue } = productScopeFields(
    catalog,
    existing,
  );
  const result = el("div", { class: "na-form", role: "status" });
  let saved = false;
  openDrawer({
    title: existing ? "编辑纯企微反馈者" : "添加纯企微反馈者",
    subtitle: "纯企微反馈者仅接收 Bug 通知，不获得禅道登录或业务数据访问权限。",
    buildContent: () =>
      el(
        "div",
        { class: "na-form" },
        existing
          ? el(
              "p",
              null,
              candidates[0].realname + "（" + existing.wecomUserId + "）",
            )
          : picker.element,
        el(
          "label",
          { class: "na-form" },
          "反馈别名（每行一个，最多 20 个）",
          aliases,
        ),
        bug.element,
        minimal.element,
        el("h3", null, "通知产品范围"),
        allProducts.element,
        products.element,
        result,
      ),
    buildFooter: (_, drawer) => {
      const save = button(
        "确认授权",
        () =>
          drawer
            .run(async () => {
              if (saved) return;
              const member = candidates.find(
                ({ userId }) => userId === picker.getValue(),
              );
              if (!member) throw new Error("请先选择企微成员。");
              const feedbackAliases = aliases.value
                .split(/\r?\n/u)
                .map((alias) => alias.normalize("NFC").trim())
                .filter(Boolean);
              if (
                new Set(feedbackAliases).size > 20 ||
                feedbackAliases.some(
                  (alias) =>
                    [...alias].length > 64 || /[,，、;；/]/u.test(alias),
                )
              )
                throw new Error(
                  "反馈别名最多 20 个，每个最多 64 字，不能包含反馈人分隔符。",
                );
              const allowedProducts = getValue();
              if (allowedProducts.length > 500)
                throw new Error("一次最多选择 500 个产品。");
              const receipt = await request("recipients/wecom-only/confirm", {
                candidates: [member],
                confirmations: [
                  {
                    wecomUserId: member.userId,
                    displayName: member.realname,
                    feedbackAliases,
                    bugNotifyAuthorized: bug.input.checked,
                    bugMinimalDisclosureApproved: minimal.input.checked,
                    allowedProducts,
                  },
                ],
              });
              if (!receipt.saved) {
                const reason = receipt.results?.[0]?.reasonCode;
                throw new Error(failures[reason] ?? "授权保存失败，请重试。");
              }
              saved = true;
              recordSave?.({
                kind: "wecom_only",
                targetLabel: member.realname + "（纯企微反馈者）",
                detail: "已保存纯企微通知授权（无禅道工作台或业务权限）。",
              });
              result.replaceChildren(
                el("strong", null, "已保存接收授权"),
                ...(receipt.collisions ?? []).map(({ token, candidates }) =>
                  el(
                    "p",
                    null,
                    `「${token}」同时匹配 ${candidates.join("、")}。请在 Bug 反馈人字段填写唯一别名。`,
                  ),
                ),
              );
              await refresh();
              toast?.("已保存纯企微反馈者授权", "success");
            })
            .finally(() => {
              if (saved) save.disabled = true;
            }),
        { class: "btn-primary" },
      );
      return el(
        "div",
        { class: "na-actions" },
        button("关闭", drawer.close),
        save,
      );
    },
  });
}

async function openRoleEditor(ctx, person, initialView) {
  let view =
    initialView ??
    (await ctx.request("people/roles", {
      account: person.zentaoAccount,
    }));
  const configReadOnly = ctx.state?.peopleConfig?.writable === false;
  const readOnlyReason =
    ctx.state?.peopleConfig?.readOnlyReason ||
    "服务端当前对团队配置文件无写权限，暂仅支持查看。";
  const canEditScopes = ctx.unifiedPeople && Array.isArray(view.scopes);
  const effect = canEditScopes ? "保存后生效" : "下一次会话生效";

  const formHost = el("div", { class: "na-form" });
  const alertBox = el("div", { class: "na-form", hidden: true });
  const diffBox = el("div", { class: "na-diff-box" });
  let roleInputs = [];
  let productFields = [];
  let aliasesField;
  let submitted = false;

  function readProductFields() {
    return productFields
      .filter(({ roleInput }) => roleInput.checked)
      .map(({ role, label, input }) => {
        const value = input.value.trim();
        const parts = value.split(/[\s,，、]+/u).filter(Boolean);
        const ids = parts.map(Number);
        const valid =
          !value ||
          (parts.length > 0 &&
            parts.every(
              (part, index) =>
                /^\d+$/u.test(part) &&
                Number.isSafeInteger(ids[index]) &&
                ids[index] > 0,
            ));
        const productIds = [...new Set(ids)].sort(
          (first, second) => first - second,
        );
        const previous =
          view.scopes.find((entry) => entry.role === role)?.productIds ?? [];
        return {
          role,
          label,
          productIds,
          valid,
          changed: productIds.join(",") !== previous.join(","),
        };
      });
  }

  function renderDiff() {
    const selected = roleInputs
      .filter(({ input }) => input.checked)
      .map(({ id }) => id);
    const labelMap = new Map(view.choices.map(({ id, label }) => [id, label]));
    const added = selected.filter((id) => !view.roles.includes(id));
    const removed = view.roles.filter((id) => !selected.includes(id));
    const nextAliases = (aliasesField?.value ?? "")
      .split(/\r?\n/u)
      .map((value) => value.trim())
      .filter(Boolean);
    const aliasChanged =
      JSON.stringify(nextAliases) !== JSON.stringify(view.aliases ?? []);
    for (const { element, input, roleInput } of productFields) {
      element.hidden = !roleInput.checked;
      input.disabled = configReadOnly || !roleInput.checked;
    }
    const changedScopes = readProductFields().filter(
      ({ valid, changed }) => !valid || changed,
    );

    if (
      !added.length &&
      !removed.length &&
      !aliasChanged &&
      !changedScopes.length
    ) {
      diffBox.replaceChildren(
        el("strong", null, "变更预览"),
        el(
          "p",
          { class: "na-muted" },
          canEditScopes
            ? "当前未改动职责、别名或产品范围。"
            : "当前未改动职责或反馈别名。",
        ),
      );
      return;
    }
    const items = [];
    if (added.length) {
      items.push(
        el(
          "p",
          null,
          "拟新增职责：" + added.map((id) => labelMap.get(id) ?? id).join("、"),
        ),
      );
    }
    if (removed.length) {
      items.push(
        el(
          "p",
          null,
          "拟移除职责：" +
            removed.map((id) => labelMap.get(id) ?? id).join("、") +
            "（" +
            effect +
            "）",
        ),
      );
    }
    if (aliasChanged) {
      items.push(
        el(
          "p",
          null,
          nextAliases.length
            ? "反馈别名将更新为：" + nextAliases.join("、")
            : "反馈别名将清空",
        ),
      );
    }
    for (const scope of changedScopes) {
      const summary = scope.valid
        ? scope.productIds
            .map((id) => businessProductName(id, ctx.catalog))
            .join("、") || "禅道原生范围"
        : "请输入正整数产品编号";
      items.push(el("p", null, scope.label + "产品范围：" + summary));
    }
    diffBox.replaceChildren(el("strong", null, "保存前核对变更"), ...items);
  }

  function renderForm() {
    roleInputs = view.choices.map(({ id, label }) => {
      const locked =
        (view.locked ?? []).includes(id) ||
        (person.lockedRoles ?? []).includes(id);
      const input = el("input", {
        type: "checkbox",
        checked: view.roles.includes(id),
        disabled: locked || configReadOnly,
        onchange: renderDiff,
      });
      input.value = id;
      return {
        id,
        label,
        input,
        element: el(
          "label",
          { class: "na-role-choice" },
          input,
          el(
            "div",
            { class: "na-form" },
            el(
              "div",
              { class: "na-actions" },
              el("strong", null, label),
              locked ? badge("测试主管保留（锁定）", "info") : null,
            ),
            el(
              "small",
              { class: "na-muted" },
              "业务范围：" + (roleScope[id] ?? "按职责与禅道权限生效"),
            ),
          ),
        ),
      };
    });

    aliasesField = el(
      "textarea",
      {
        class: "bzt-input",
        rows: 4,
        disabled: configReadOnly,
        oninput: renderDiff,
      },
      (view.aliases ?? []).join("\n"),
    );

    productFields = canEditScopes
      ? roleInputs.map(({ id, label, input: roleInput }) => {
          const input = el("input", {
            type: "text",
            class: "bzt-input",
            "data-role-products": id,
            oninput: renderDiff,
          });
          input.value =
            view.scopes
              .find((entry) => entry.role === id)
              ?.productIds?.join(", ") ?? "";
          const element = el(
            "label",
            { class: "na-form" },
            label + "的业务产品编号",
            input,
          );
          return { role: id, label, roleInput, input, element };
        })
      : [];
    const existingScopes = Array.isArray(view.scopes)
      ? view.scopes
      : Array.isArray(person.scopes)
        ? person.scopes
        : null;
    const scopeCard = el(
      "section",
      { class: "na-scope-note" },
      el("strong", null, "按职责业务数据范围（独立于通知产品范围）"),
      el(
        "p",
        { class: "na-muted" },
        canEditScopes
          ? "按职责填写产品编号，用逗号或空格分隔。留空会恢复该职责的禅道原生范围。"
          : existingScopes
            ? "当前已按职责读取业务产品范围；本次保存保持既有范围配置，仅更新职责与别名。"
            : "业务数据范围当前按所选职责语义与禅道本人 ACL 生效；不会受下方通知产品范围影响。",
      ),
      canEditScopes
        ? el(
            "div",
            { class: "na-form" },
            productFields.map(({ element }) => element),
          )
        : existingScopes
          ? el(
              "div",
              { class: "na-scope-list" },
              existingScopes.map((entry) => {
                const roleLabel =
                  view.choices.find((choice) => choice.id === entry.role)
                    ?.label ?? entry.role;
                const info = describeSingleScope(
                  roleLabel,
                  roleScope[entry.role],
                  entry.productIds,
                  ctx.catalog,
                );
                return el(
                  "div",
                  { class: "na-scope-item" },
                  el("strong", null, info.roleLabel + "："),
                  el("span", null, info.summary),
                );
              }),
            )
          : null,
    );

    formHost.replaceChildren(
      ...[
        el(
          "div",
          { class: "na-scope-note" },
          el(
            "strong",
            null,
            (person.displayName || person.zentaoAccount) +
              "（" +
              person.zentaoAccount +
              "）",
          ),
          el(
            "p",
            { class: "na-muted" },
            "保存后更新团队配置并记录审计日志。职责与范围变更" + effect + "。",
          ),
        ),
        configReadOnly
          ? el(
              "div",
              { class: "na-inline-alert", "data-tone": "warn", role: "status" },
              el("strong", null, "当前配置为只读状态"),
              el("p", null, readOnlyReason),
            )
          : null,
        alertBox,
        el("h3", null, "工作台业务职责"),
        el(
          "div",
          { class: "na-role-choice-grid" },
          roleInputs.map(({ element }) => element),
        ),
        scopeCard,
        el("h3", null, "Bug 反馈别名"),
        el(
          "p",
          { class: "na-muted" },
          "每行一个别名，用于将 Bug 反馈人匹配到该成员；别名不能与其他成员重复。",
        ),
        aliasesField,
        diffBox,
      ].filter(Boolean),
    );
    renderDiff();
  }

  renderForm();

  openDrawer({
    title: canEditScopes ? "维护业务职责、别名与范围" : "维护业务职责与别名",
    subtitle: "修改团队配置中的业务授权。通知授权在人员档案中单独维护。",
    buildContent: () => formHost,
    buildFooter: (_, drawer) => {
      const guardedSave = button(
        canEditScopes ? "保存职责、别名与范围" : "保存职责与别名",
        async () => {
          if (submitted || configReadOnly) return;
          alertBox.hidden = true;
          alertBox.replaceChildren();
          const roles = roleInputs
            .filter(({ input }) => input.checked)
            .map(({ id }) => id);
          const aliasList = aliasesField.value
            .split(/\r?\n/u)
            .map((value) => value.trim())
            .filter(Boolean);
          await drawer.run(
            async () => {
              const nextScopes = readProductFields();
              if (nextScopes.some(({ valid }) => !valid))
                throw new Error(
                  "请填写正整数产品编号，或留空使用禅道原生范围。",
                );
              const scopes = nextScopes
                .filter(({ productIds }) => productIds.length)
                .map(({ role, productIds }) => ({ role, productIds }));
              try {
                await ctx.request("people/roles/save", {
                  account: person.zentaoAccount,
                  roles,
                  aliases: aliasList,
                  revision: view.revision,
                  ...(nextScopes.some(({ changed }) => changed)
                    ? { scopes }
                    : {}),
                });
              } catch (error) {
                const code = error?.code;
                const msg = error?.message || "无法保存团队角色配置。";
                if (
                  code === "PLAN_STALE" ||
                  (!canEditScopes && msg.includes("刷新"))
                ) {
                  alertBox.hidden = false;
                  alertBox.replaceChildren(
                    el(
                      "div",
                      {
                        class: "na-inline-alert",
                        "data-tone": "warn",
                        role: "alert",
                      },
                      el("strong", null, "团队配置版本已过期"),
                      el(
                        "p",
                        null,
                        "其他管理员已先一步更新了团队配置，本次未覆盖。",
                      ),
                      button("重新读取最新配置", async () => {
                        await drawer.run(async () => {
                          view = await ctx.request("people/roles", {
                            account: person.zentaoAccount,
                          });
                          alertBox.hidden = true;
                          alertBox.replaceChildren();
                          renderForm();
                        });
                      }),
                    ),
                  );
                } else if (code === "PERMISSION_DENIED") {
                  alertBox.hidden = false;
                  alertBox.replaceChildren(
                    el(
                      "div",
                      {
                        class: "na-inline-alert",
                        "data-tone": "danger",
                        role: "alert",
                      },
                      el("strong", null, "无权写入团队配置文件"),
                      el(
                        "p",
                        null,
                        msg +
                          " 请确认当前账号仍是人员管理员且服务进程对团队配置文件具备写权限。",
                      ),
                    ),
                  );
                }
                throw error;
              }
              submitted = true;
              ctx.recordSave?.({
                kind: "roles",
                targetLabel:
                  (person.displayName || person.zentaoAccount) +
                  "（" +
                  person.zentaoAccount +
                  "）",
                detail:
                  "已写入团队配置并记录审计。职责与范围变更" + effect + "。",
              });
              ctx.toast?.(
                canEditScopes
                  ? "职责、别名与范围已保存"
                  : "角色与别名已保存（下一次会话生效）",
                "success",
              );
              try {
                await ctx.refresh();
              } catch {
                ctx.toast?.(
                  "变更已保存。档案回读失败，请重新打开人员页。",
                  "warning",
                );
              }
            },
            { closeOnSuccess: true },
          );
          if (submitted) guardedSave.disabled = true;
        },
        { class: "btn-primary", disabled: configReadOnly },
      );

      return el(
        "div",
        { class: "na-actions" },
        button("取消", drawer.close),
        guardedSave,
      );
    },
  });
}

function openPersonDetailDrawer(ctx, row, actions) {
  const { person, org, scopes, notificationSummary, notificationProducts } =
    row;
  const { canManagePeople, configReadOnly, openRoles, openNotify } = actions;

  openDrawer({
    title: "人员档案详情 · " + person.displayName,
    subtitle: "区分业务职责/业务数据范围与企微通知授权/通知产品范围。",
    buildContent: () =>
      el(
        "div",
        { class: "na-form" },
        el(
          "section",
          { class: "na-detail-section" },
          el("h3", null, "1. 人员身份"),
          el(
            "dl",
            { class: "na-detail-kv" },
            el("dt", null, "主体类型"),
            el(
              "dd",
              null,
              person.kind === "wecom_only"
                ? "纯企微反馈主体（无禅道登录权限）"
                : "禅道成员" + (row.active === false ? "（目录已停用）" : ""),
            ),
            el("dt", null, "禅道账号"),
            el("dd", null, person.zentaoAccount ?? "无"),
            el("dt", null, "企微身份"),
            el("dd", null, person.wecomUserId ?? "未绑定企微账号"),
            el("dt", null, "部门 / 团队"),
            el("dd", null, org),
            el("dt", null, "反馈别名"),
            el("dd", null, person.aliases.join("、") || "—"),
          ),
        ),
        el(
          "section",
          { class: "na-detail-section" },
          el("h3", null, "2. 业务职责（工作台入口）"),
          person.kind === "wecom_only"
            ? el(
                "p",
                { class: "na-muted" },
                "纯企微反馈者不具备任何禅道业务职责。",
              )
            : person.roles.length
              ? el(
                  "div",
                  { class: "na-role-list" },
                  person.roles.map((role) =>
                    el("span", { class: "na-role-pill" }, role.label),
                  ),
                )
              : el(
                  "p",
                  { class: "na-muted" },
                  "当前尚未在团队配置中分配工作台职责。",
                ),
        ),
        el(
          "section",
          { class: "na-detail-section" },
          el("h3", null, "3. 业务数据范围（按职责生效）"),
          el(
            "div",
            { class: "na-scope-list" },
            scopes.map((item) =>
              el(
                "div",
                { class: "na-scope-item" },
                badge(item.roleLabel, item.tone),
                el("span", null, item.summary),
                el("small", { class: "na-muted" }, item.note),
              ),
            ),
          ),
          el(
            "p",
            { class: "na-muted" },
            "业务数据范围只随职责与禅道本人 ACL 约束，不受通知产品范围扩大或缩小。",
          ),
        ),
        el(
          "section",
          { class: "na-detail-section" },
          el("h3", null, "4. 通知接收授权与通知产品范围（仅企微外发）"),
          el(
            "dl",
            { class: "na-detail-kv" },
            el("dt", null, "接收授权状态"),
            el("dd", null, notificationSummary.statusLabel),
            el("dt", null, "已授权场景"),
            el("dd", null, notificationSummary.scenariosText),
            el("dt", null, "通知产品范围"),
            el("dd", null, notificationProducts),
          ),
        ),
        el(
          "section",
          { class: "na-detail-section" },
          el("h3", null, "5. 保存与生效状态"),
          el(
            "p",
            { class: "na-muted" },
            person.kind === "zentao"
              ? canManagePeople
                ? configReadOnly
                  ? "团队配置当前为只读（服务进程无写权限），暂不可保存职责改动。"
                  : ctx.unifiedPeople
                    ? "您可以维护此成员的职责、别名与产品范围。变更保存后生效并记录审计。"
                    : "您可以维护此成员的职责与别名。变更记录审计，并在目标账号下一次会话生效。"
                : "当前账号不是人员管理员，仅可只读查看职责与业务数据范围；通知授权仍按通知管理员权限维护。"
              : "纯企微反馈者通过通知授权接口独立维护，不写入团队角色配置。",
          ),
        ),
      ),
    buildFooter: (_, drawer) =>
      el(
        "div",
        { class: "na-actions" },
        openNotify
          ? button("配置通知授权", () => {
              drawer.close();
              openNotify();
            })
          : null,
        openRoles
          ? button(
              "维护业务职责",
              () => {
                drawer.close();
                openRoles();
              },
              { class: "btn-primary", disabled: configReadOnly },
            )
          : null,
        button("关闭", drawer.close),
      ),
  });
}

export async function renderPeoplePage(container, ctx) {
  const { scope, state, catalog, refresh, request, toast } = ctx;
  const teams = new Map(
    (catalog.teams ?? []).map(({ key, name }) => [key, name]),
  );
  const directory = new Map(
    (catalog.users ?? []).map((user) => [user.account, user]),
  );
  const nameOf = createMemberNameResolver(catalog.users ?? []);
  const grantsByAccount = new Map(
    (state.grants ?? [])
      .filter((grant) => grant.principalType !== "wecom_only")
      .map((grant) => [grant.account, grant]),
  );
  const externalGrants = (state.grants ?? []).filter(
    (grant) => grant.principalType === "wecom_only",
  );
  const selected = new Set();
  let roster = rosterByScope.get(scope);

  const recordSave = (entry) => {
    lastSaveByScope.set(scope, entry);
  };
  const pageCtx = { ...ctx, recordSave };

  function orgOf(user) {
    const names = [
      user?.deptName,
      ...(user?.teamKeys ?? []).map((key) => teams.get(key)),
    ].filter(Boolean);
    return [...new Set(names)].join("、") || "—";
  }

  function eligibleHomonyms(match) {
    if (
      match?.matchState !== "ambiguous" ||
      match.reason === "duplicate_wecom_user"
    )
      return [];
    return (match.candidateOptions ?? []).filter(
      (candidate) =>
        candidate.enabled !== false &&
        (candidate.status === undefined || candidate.status === 1) &&
        (candidate.account === undefined ||
          candidate.account === match.account) &&
        candidate.realname.trim().normalize("NFC") ===
          match.realname.trim().normalize("NFC"),
    );
  }

  function approveImported(rows) {
    approvalDrawer(pageCtx, {
      title: "确认匹配并配置授权",
      rows,
      candidates: roster.candidates,
    });
  }

  function resolveHomonym(match) {
    approvalDrawer(pageCtx, {
      title: "核对同名成员",
      rows: [match],
      candidates: roster.candidates,
      homonyms: eligibleHomonyms(match),
      existing: grantsByAccount.get(match.account),
    });
  }

  function editGrants(rows) {
    const candidates = [...(roster?.candidates ?? [])];
    for (const { existingCandidate } of rows) {
      if (
        existingCandidate &&
        !candidates.some(
          ({ userId }) =>
            userId.toLowerCase() === existingCandidate.userId.toLowerCase(),
        )
      )
        candidates.push(existingCandidate);
    }
    const member = rows.length === 1 ? rows[0] : null;
    const existing =
      member?.grant?.mappingStatus === "approved" &&
      member.grant.wecomUserId === member.wecomUserId
        ? member.grant
        : undefined;
    approvalDrawer(pageCtx, {
      title: rows.length === 1 ? "配置通知授权" : "批量配置通知授权",
      rows,
      candidates,
      existing,
    });
  }

  function revoke(row) {
    openConfirmModal({
      title: "撤销通知接收授权",
      description:
        "撤销 " +
        (row.realname || row.account) +
        "（" +
        row.account +
        "）的通知接收授权后，该成员尚待发送的出箱记录将立即取消；业务职责与数据范围不受影响。",
      confirmLabel: "撤销授权",
      tone: "danger",
      onConfirm: async () => {
        await request("recipients/revoke", { account: row.account });
        recordSave({
          kind: "revoke",
          targetLabel:
            (row.realname || row.account) + "（" + row.account + "）",
          detail: "已撤销企微通知接收授权（业务职责与业务访问不受影响）。",
        });
        await refresh();
        toast?.(
          "已撤销 " + (row.realname || row.account) + " 的接收授权",
          "success",
        );
      },
    });
  }

  // ---- Build unified directory rows (read-only enrichment for display only; never widens permissions) ----
  const existingAccounts = new Set(
    (state.people ?? [])
      .filter((person) => person.kind === "zentao" && person.zentaoAccount)
      .map((person) => person.zentaoAccount),
  );
  const unconfiguredUsers = (catalog.users ?? []).filter(
    (user) =>
      user?.account &&
      !user.deleted &&
      user.enabled !== false &&
      !existingAccounts.has(user.account),
  );

  function toProfileRow(person, isUnconfigured = false) {
    const dirUser =
      person.kind === "zentao" && person.zentaoAccount
        ? directory.get(person.zentaoAccount)
        : undefined;
    const active =
      person.kind === "wecom_only"
        ? true
        : dirUser
          ? !dirUser.deleted && dirUser.enabled !== false
          : true;
    const displayName =
      person.realname ||
      dirUser?.realname ||
      (person.kind === "zentao" && person.zentaoAccount
        ? nameOf(person.zentaoAccount, person.displayName)
        : person.displayName);
    const enrichedPerson = { ...person, displayName };
    const org =
      person.kind === "wecom_only"
        ? "外部反馈主体"
        : person.deptName || orgOf(dirUser);
    const scopes = describeRoleScopes(enrichedPerson, catalog);
    const notification = enrichedPerson.notification;
    const enabledScenarios = notification
      ? personScenarios
          .filter(([key]) => notification.scenarios?.[key])
          .map(([, label]) => label)
      : [];
    const statusMeta = notification
      ? (grants[notification.mappingStatus] ?? grants.pending)
      : ["未配置", "muted"];
    const needsAttention =
      isUnconfigured ||
      (person.kind === "zentao" && !(person.roles?.length > 0)) ||
      !notification ||
      notification.mappingStatus !== "approved" ||
      (notification.matchState && notification.matchState !== "matched");
    const notificationProducts = formatNotificationProducts(
      notification,
      catalog,
    );

    return {
      person: enrichedPerson,
      isUnconfigured,
      active,
      org,
      scopes,
      needsAttention,
      notificationSummary: {
        statusLabel: statusMeta[0],
        statusTone: statusMeta[1],
        scenariosText: notification
          ? enabledScenarios.join("、") || "未授权任何场景"
          : "未配置通知接收",
      },
      notificationProducts,
    };
  }

  const configuredRows = (state.people ?? []).map((p) =>
    toProfileRow(p, false),
  );
  const unconfiguredRows = unconfiguredUsers.map((user) =>
    toProfileRow(
      {
        key: "zentao:" + user.account,
        displayName: user.realname || user.account,
        kind: "zentao",
        zentaoAccount: user.account,
        roles: [],
        aliases: [],
        notification: null,
      },
      true,
    ),
  );

  // ---- Boundary & configuration state panel ----
  const canManagePeople = state.canManagePeople === true;
  const canManageNotifications = ctx.unifiedPeople
    ? state.canManageNotifications === true
    : true;
  const configReadOnly = state.peopleConfig?.writable === false;
  const configWritable = state.peopleConfig?.writable === true;
  const onlineSyncAvailable =
    state.capabilities?.wecomDirectorySyncAvailable === true ||
    catalog.capabilities?.wecomDirectorySyncAvailable === true;
  const managedAuthorization =
    state.capabilities?.managedAuthorization === true;
  const directoryGaps = (catalog.gaps ?? []).filter(
    ({ source }) => source === "users" || source === "departments",
  );

  const boundaryPanel = el(
    "section",
    { class: "na-boundary-grid" },
    el(
      "article",
      { class: "panel-card na-card na-boundary-card" },
      el(
        "div",
        { class: "na-head" },
        el("h2", null, "业务职责与数据范围（团队配置）"),
        canManagePeople
          ? badge("人员管理员 · 可维护", "success")
          : badge("非人员管理员 · 只读", "muted"),
      ),
      el(
        "div",
        { class: "na-status-row" },
        configReadOnly
          ? badge("团队配置只读", "warn")
          : configWritable
            ? badge("团队配置可写", "success")
            : badge("保存时校验配置写权限", "info"),
        badge(ctx.unifiedPeople ? "保存后生效" : "下一次会话生效", "muted"),
      ),
      el(
        "p",
        { class: "na-muted" },
        configReadOnly
          ? state.peopleConfig?.readOnlyReason ||
              "服务进程对团队配置文件无写权限，暂仅支持只读查看。"
          : "业务职责决定工作台入口，业务数据范围按具体职责与禅道本人 ACL 独立生效，与通知范围互不影响。",
      ),
    ),
    el(
      "article",
      { class: "panel-card na-card na-boundary-card" },
      el(
        "div",
        { class: "na-head" },
        el("h2", null, "企微通知授权与产品范围（接收授权）"),
        canManageNotifications
          ? badge("通知管理员 · 可维护", "success")
          : badge("非通知管理员 · 只读", "muted"),
      ),
      canManageNotifications
        ? el(
            "div",
            { class: "na-status-row" },
            badge(
              onlineSyncAvailable ? "企微在线同步可用" : "文件导入匹配模式",
              onlineSyncAvailable ? "success" : "muted",
            ),
            badge(
              managedAuthorization ? "支持纯企微反馈者" : "纯企微需托管采集",
              managedAuthorization ? "info" : "muted",
            ),
            directoryGaps.length ? badge("人员目录存在缺口", "warn") : null,
          )
        : null,
      el(
        "p",
        { class: "na-muted" },
        "通知接收授权与通知产品范围仅控制企微外发与任务改期通知，不授予也不扩大禅道登录或业务数据权限。",
      ),
    ),
  );

  // ---- Recent save receipt banner ----
  const saveHost = el("div");
  function drawSaveBanner() {
    const receipt = lastSaveByScope.get(scope);
    saveHost.replaceChildren();
    if (!receipt) return;
    saveHost.append(
      el(
        "div",
        { class: "na-save-banner", role: "status" },
        el(
          "div",
          { class: "na-form" },
          el("strong", null, "已保存：" + receipt.targetLabel),
          el("span", { class: "na-muted" }, receipt.detail),
        ),
        button("知道了", () => {
          lastSaveByScope.delete(scope);
          drawSaveBanner();
        }),
      ),
    );
  }
  drawSaveBanner();

  // ---- KPI overview ----
  const zentaoCount = configuredRows.filter(
    ({ person }) => person.kind === "zentao",
  ).length;
  const wecomOnlyCount = configuredRows.filter(
    ({ person }) => person.kind === "wecom_only",
  ).length;
  const withRoleCount = configuredRows.filter(
    ({ person }) => (person.roles?.length ?? 0) > 0,
  ).length;
  const approvedNotifyCount = configuredRows.filter(
    ({ person }) => person.notification?.mappingStatus === "approved",
  ).length;
  const attentionCount = configuredRows.filter(
    ({ needsAttention }) => needsAttention,
  ).length;

  const kpiStrip = el(
    "div",
    { class: "na-kpi-grid" },
    [
      [
        "统一档案人数",
        configuredRows.length,
        "禅道成员 " + zentaoCount + " · 纯企微 " + wecomOnlyCount,
      ],
      ["已配置业务职责", withRoleCount, "按职责决定工作台入口与业务范围"],
      [
        "已授权通知接收",
        approvedNotifyCount,
        "仅限企微提醒、Bug 受理与改期通知",
      ],
      [
        "待完善 / 待核对",
        attentionCount,
        unconfiguredRows.length
          ? "另有目录未配置成员 " + unconfiguredRows.length + " 人"
          : "缺少职责、待授权或匹配待核对",
      ],
    ].map(([label, value, note]) =>
      el(
        "article",
        { class: "panel-card na-card" },
        el("h2", null, label),
        el("strong", { class: "na-kpi" }, value),
        el("span", { class: "na-muted" }, note),
      ),
    ),
  );

  // ---- Tab 1: Unified People Directory ----
  const profileTable = table([
    "人员与身份",
    "业务职责（工作台）",
    "业务数据范围（按职责）",
    "通知接收授权（企微）",
    "通知产品范围（仅外发）",
    "状态与操作",
  ]);

  let showUnconfigured = showUnconfiguredByScope.get(scope) === true;

  const profileFilter = createFilterToolbar({
    placeholder: "搜索姓名、账号、企微、部门、角色或别名",
    chips: [
      { value: "all", label: "全部" },
      { value: "zentao", label: "禅道成员" },
      { value: "wecom_only", label: "纯企微反馈者" },
      { value: "with_role", label: "已配职责" },
      { value: "approved_notify", label: "已授通知" },
      { value: "attention", label: "待完善 / 待核对" },
    ],
    onFilterChange: drawProfiles,
  });

  const unconfiguredToggle = check(
    "显示目录中未配置成员 (" + unconfiguredRows.length + ")",
    showUnconfigured,
  );
  unconfiguredToggle.input.addEventListener("change", () => {
    showUnconfigured = unconfiguredToggle.input.checked;
    showUnconfiguredByScope.set(scope, showUnconfigured);
    drawProfiles(profileFilter.getFilters());
  });

  // ---- Tab 2: Roster Matching & Batch Notification Grants ----
  const peopleTable = table([
    "选择",
    "姓名 / 账号",
    "部门 / 团队",
    "企微匹配",
    "授权状态",
    "已授权场景",
    "通知产品范围",
    "操作",
  ]);
  let currentRows = new Map();
  const batch = button(
    "批量配置授权",
    () => editGrants([...selected].map((account) => currentRows.get(account))),
    { disabled: true },
  );
  const selectedCount = el("span", { class: "na-muted", role: "status" });

  function updateSelection() {
    batch.disabled = !selected.size || selected.size > maxBatchSize;
    selectedCount.textContent =
      "已选择 " +
      selected.size +
      " 位成员" +
      (selected.size > maxBatchSize ? "，一次最多确认 200 位。" : "");
  }

  function findMatchRow(account) {
    return currentRows.get(account);
  }

  function drawProfiles({ query, chip }) {
    const source = showUnconfigured
      ? [...configuredRows, ...unconfiguredRows]
      : configuredRows;
    const needle = escapeSearch(query);
    const visible = source.filter((row) => {
      const { person, needsAttention } = row;
      if (chip === "zentao" && person.kind !== "zentao") return false;
      if (chip === "wecom_only" && person.kind !== "wecom_only") return false;
      if (chip === "with_role" && !(person.roles?.length > 0)) return false;
      if (
        chip === "approved_notify" &&
        person.notification?.mappingStatus !== "approved"
      )
        return false;
      if (chip === "attention" && !needsAttention) return false;
      if (!needle) return true;
      return escapeSearch(
        [
          person.displayName,
          person.zentaoAccount,
          person.wecomUserId,
          row.org,
          ...(person.aliases ?? []),
          ...(person.roles ?? []).map((r) => r.label),
          ...row.scopes.map((s) => s.summary),
        ].join(" "),
      ).includes(needle);
    });

    if (!visible.length) {
      profileTable.body.replaceChildren(
        emptyRow("没有符合条件的人员档案。", 6),
      );
      return;
    }

    profileTable.body.replaceChildren(
      ...visible.map((row) => {
        const {
          person,
          isUnconfigured,
          active,
          org,
          scopes,
          needsAttention,
          notificationSummary,
          notificationProducts,
        } = row;
        const matchRow =
          person.kind === "zentao" && person.zentaoAccount
            ? findMatchRow(person.zentaoAccount)
            : undefined;
        const openRoles =
          person.kind === "zentao" && canManagePeople
            ? () => {
                void openRoleEditor(pageCtx, person).catch((error) => {
                  toast?.(error?.message || "无法读取角色配置。", "warning");
                });
              }
            : undefined;
        const openNotify = !canManageNotifications
          ? undefined
          : person.kind === "zentao" && matchRow?.wecomUserId
            ? () => editGrants([matchRow])
            : person.kind === "wecom_only" && managedAuthorization
              ? () => {
                  const candidate = activeUniqueRoster().find(
                    ({ userId }) => userId === person.wecomUserId,
                  );
                  const existingGrant = externalGrants.find(
                    (grant) => grant.wecomUserId === person.wecomUserId,
                  );
                  if (candidate && existingGrant) {
                    wecomOnlyDrawer(pageCtx, [candidate], existingGrant);
                  } else {
                    toast?.(
                      "请先同步或上传包含该成员的有效企微通讯录。",
                      "warning",
                    );
                  }
                }
              : undefined;

        const identityBadges = el(
          "div",
          { class: "na-actions" },
          el("strong", null, person.displayName),
          person.kind === "wecom_only"
            ? badge("纯企微反馈者", "purple")
            : badge("禅道成员", "info"),
          !active ? badge("已停用", "muted") : null,
        );
        const identityMeta = [
          person.zentaoAccount ? "账号：" + person.zentaoAccount : "",
          person.wecomUserId ? "企微：" + person.wecomUserId : "企微未绑定",
          org !== "—" ? org : "",
        ]
          .filter(Boolean)
          .join(" · ");

        const roleCell =
          person.kind === "wecom_only"
            ? el("span", { class: "na-muted" }, "无禅道访问")
            : person.roles?.length
              ? el(
                  "div",
                  { class: "na-role-list" },
                  person.roles.map(({ label }) =>
                    el("span", { class: "na-role-pill" }, label),
                  ),
                )
              : badge("未配置职责", "muted");

        const scopeCell = el(
          "div",
          { class: "na-scope-list" },
          scopes.map((item) =>
            el(
              "div",
              { class: "na-scope-item" },
              person.roles?.length > 1
                ? el("strong", null, item.roleLabel + "：")
                : null,
              el("span", null, item.summary),
              item.tone === "warn" ? badge("未分配产品", "warn") : null,
            ),
          ),
        );

        const matchWarning =
          person.notification?.matchState &&
          person.notification.matchState !== "matched"
            ? badge(
                ...(matches[person.notification.matchState] ?? matches.missing),
              )
            : null;

        const configStatus = isUnconfigured
          ? badge("待配置", "muted")
          : needsAttention
            ? badge("待完善", "warn")
            : badge("已就绪", "success");

        const actionButtons = el(
          "div",
          { class: "na-actions" },
          button("详情", () =>
            openPersonDetailDrawer(pageCtx, row, {
              canManagePeople,
              configReadOnly,
              openRoles,
              openNotify,
            }),
          ),
          openRoles
            ? button("维护职责", openRoles, { disabled: configReadOnly })
            : null,
          openNotify
            ? button(
                person.notification?.mappingStatus === "approved"
                  ? "编辑通知"
                  : "配置通知",
                openNotify,
              )
            : null,
        );

        return el(
          "tr",
          null,
          el(
            "td",
            { class: "na-cell-wrap" },
            identityBadges,
            el("div", { class: "na-muted" }, identityMeta),
            person.aliases?.length
              ? el(
                  "div",
                  { class: "na-muted" },
                  "别名：" + person.aliases.join("、"),
                )
              : null,
          ),
          el("td", { class: "na-cell-wrap" }, roleCell),
          el("td", { class: "na-cell-wrap" }, scopeCell),
          el(
            "td",
            { class: "na-cell-wrap" },
            el(
              "div",
              { class: "na-actions" },
              badge(
                notificationSummary.statusLabel,
                notificationSummary.statusTone,
              ),
              matchWarning,
            ),
            el("div", { class: "na-muted" }, notificationSummary.scenariosText),
          ),
          el(
            "td",
            { class: "na-cell-wrap" },
            el("div", null, notificationProducts),
            person.notification
              ? el("div", { class: "na-muted" }, "仅限企微通知")
              : null,
          ),
          el(
            "td",
            null,
            el("div", { class: "na-form" }, configStatus, actionButtons),
          ),
        );
      }),
    );
  }

  function draw({ query, chip }) {
    const latest = new Map(
      (roster?.matches ?? []).map((match) => [match.account, match]),
    );
    const accounts = new Set([
      ...directory.keys(),
      ...latest.keys(),
      ...grantsByAccount.keys(),
    ]);
    currentRows = new Map(
      [...accounts].map((account) => {
        const user = latest.get(account) ?? directory.get(account);
        const org = orgOf(directory.get(account) ?? user);
        const grant = grantsByAccount.get(account);
        const stagedMatch = latest.get(account);
        const active = Boolean(user && !user.deleted && user.enabled !== false);
        const existingCandidate =
          active &&
          grant?.mappingStatus === "approved" &&
          grant.matchState === "matched" &&
          grant.wecomUserId &&
          user.realname
            ? {
                userId: grant.wecomUserId,
                account,
                realname: user.realname,
                enabled: true,
              }
            : null;
        const match = active
          ? (stagedMatch ?? grant ?? { matchState: "missing" })
          : {
              matchState: user ? "disabled" : (grant?.matchState ?? "missing"),
              wecomUserId: grant?.wecomUserId,
            };
        const wecomUserId =
          existingCandidate?.userId ??
          (active && stagedMatch?.matchState === "matched"
            ? stagedMatch.wecomUserId
            : undefined);
        return [
          account,
          {
            account,
            org,
            active,
            realname: user?.realname,
            grant,
            match,
            stagedMatch,
            wecomUserId,
            existingCandidate,
          },
        ];
      }),
    );
    for (const account of selected)
      if (!currentRows.get(account)?.wecomUserId) selected.delete(account);
    updateSelection();
    const needle = escapeSearch(query);
    const rows = [...currentRows.values()].filter(
      (row) =>
        (chip === "all" || chip === (row.grant?.mappingStatus ?? "pending")) &&
        escapeSearch(
          [row.account, row.realname, row.org, row.wecomUserId].join(" "),
        ).includes(needle),
    );
    peopleTable.body.replaceChildren(
      ...(rows.length
        ? rows.map((row) => {
            const {
              account,
              realname,
              org,
              grant,
              match,
              stagedMatch,
              wecomUserId,
            } = row;
            const approved = grant?.mappingStatus === "approved";
            const allowed = approved
              ? scenarios
                  .filter(([field]) => grant[field])
                  .map(([, label]) => label)
                  .join("、")
              : "";
            const productScope =
              approved &&
              (grant.allowedProducts === "*"
                ? productNameOf("*", catalog)
                : (grant.allowedProducts ?? [])
                    .map((id) => productNameOf(id, catalog))
                    .join("、"));
            return el(
              "tr",
              null,
              el(
                "td",
                null,
                el("input", {
                  type: "checkbox",
                  disabled: !wecomUserId,
                  checked: selected.has(account),
                  "aria-label": "选择 " + account,
                  onchange: (event) => {
                    if (event.target.checked) selected.add(account);
                    else selected.delete(account);
                    updateSelection();
                  },
                }),
              ),
              el("td", null, realname ? realname + " / " + account : account),
              el("td", { class: "na-cell-wrap" }, org),
              el(
                "td",
                null,
                matchStatus(match),
                match.wecomUserId ? el("div", null, match.wecomUserId) : null,
                approved &&
                  grant.wecomUserId &&
                  grant.wecomUserId !== match.wecomUserId
                  ? el(
                      "div",
                      { class: "na-muted" },
                      "当前绑定 " + grant.wecomUserId,
                    )
                  : null,
              ),
              el(
                "td",
                null,
                badge(...(grants[grant?.mappingStatus] ?? grants.pending)),
              ),
              el("td", { class: "na-cell-wrap" }, allowed || "未授权场景"),
              el("td", { class: "na-cell-wrap" }, productScope || "—"),
              el(
                "td",
                null,
                el(
                  "div",
                  { class: "na-actions" },
                  wecomUserId
                    ? button(approved ? "编辑授权" : "配置授权", () =>
                        editGrants([row]),
                      )
                    : null,
                  row.active && eligibleHomonyms(stagedMatch).length
                    ? button("核对同名", () => resolveHomonym(stagedMatch))
                    : null,
                  approved ? button("撤销授权", () => revoke(row)) : null,
                ),
              ),
            );
          })
        : [emptyRow("没有符合条件的成员。", 8)]),
    );
  }

  const filterBar = createFilterToolbar({
    placeholder: "搜索姓名、账号、部门或团队",
    chips: [
      { value: "all", label: "全部" },
      ...Object.entries(grants).map(([value, [label]]) => ({ value, label })),
    ],
    onFilterChange: draw,
  });

  // ---- Tab 3: WeCom-only External Feedback Principals ----
  const externalTable = table([
    "姓名 / 企微账号",
    "反馈别名",
    "授权状态",
    "已授权场景",
    "通知产品范围",
    "操作",
  ]);

  function activeUniqueRoster() {
    const members = roster?.candidates ?? [];
    const counts = new Map();
    for (const { userId } of members) {
      const key = rosterKey(userId);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return members.filter(
      ({ userId, enabled, status }) =>
        counts.get(rosterKey(userId)) === 1 &&
        enabled !== false &&
        (status === undefined || status === 1),
    );
  }

  const addExternal = button(
    "添加纯企微反馈者",
    () => {
      const approvedIds = new Set(
        (state.grants ?? [])
          .filter(({ mappingStatus }) => mappingStatus === "approved")
          .map(({ wecomUserId }) => rosterKey(wecomUserId)),
      );
      const candidates = activeUniqueRoster().filter(
        ({ userId }) => !approvedIds.has(rosterKey(userId)),
      );
      if (candidates.length) wecomOnlyDrawer(pageCtx, candidates);
      else
        toast?.("请先同步或上传包含未绑定、在职成员的企微通讯录。", "warning");
    },
    { disabled: !managedAuthorization },
  );

  function drawExternal() {
    const rosterById = new Map(
      activeUniqueRoster().map((member) => [member.userId, member]),
    );
    externalTable.body.replaceChildren(
      ...(externalGrants.length
        ? externalGrants.map((grant) => {
            const member = rosterById.get(grant.wecomUserId);
            const approved = grant.mappingStatus === "approved";
            return el(
              "tr",
              null,
              el(
                "td",
                null,
                el("strong", null, grant.displayName),
                el("div", { class: "na-muted" }, grant.wecomUserId),
              ),
              el(
                "td",
                { class: "na-cell-wrap" },
                grant.feedbackAliases.join("、") || "—",
              ),
              el(
                "td",
                null,
                badge(...(grants[grant.mappingStatus] ?? grants.pending)),
              ),
              el(
                "td",
                null,
                [
                  grant.bugNotifyAuthorized && "Bug 受理",
                  grant.bugMinimalDisclosureApproved && "Bug 最小披露",
                ]
                  .filter(Boolean)
                  .join("、") || "—",
              ),
              el(
                "td",
                { class: "na-cell-wrap" },
                grant.allowedProducts === "*"
                  ? "全部纳管产品"
                  : grant.allowedProducts
                      .map((id) => productNameOf(id, catalog))
                      .join("、") || "—",
              ),
              el(
                "td",
                null,
                el(
                  "div",
                  { class: "na-actions" },
                  button(
                    "编辑授权",
                    () => {
                      if (member) wecomOnlyDrawer(pageCtx, [member], grant);
                      else
                        toast?.(
                          "请先同步或上传包含该成员的有效企微通讯录。",
                          "warning",
                        );
                    },
                    { disabled: !managedAuthorization },
                  ),
                  approved
                    ? button("撤销授权", () =>
                        revoke({
                          account: grant.account,
                          realname: grant.displayName,
                        }),
                      )
                    : null,
                ),
              ),
            );
          })
        : [emptyRow("还没有纯企微反馈者。", 6)]),
    );
  }

  function openRoster() {
    const file = el("input", {
      type: "file",
      accept: ".csv,.tsv,.txt,.json",
      "aria-label": "选择企微通讯录文件",
    });
    const preview = el("section", { class: "na-form" });
    const picked = new Set();
    let stagedRows = new Map();
    const detail = table([
      "选择",
      "姓名 / 账号",
      "部门",
      "企微匹配",
      "企微候选",
      "操作",
    ]);
    const confirm = button(
      "为已选成员配置授权",
      () => {
        if (picked.size && picked.size <= maxBatchSize)
          approveImported(
            [...picked].map((account) => stagedRows.get(account)),
          );
      },
      { class: "btn-primary", disabled: true },
    );
    const count = el("p", { role: "status", class: "na-muted" });
    function selectionChanged() {
      count.textContent = "已选择 " + picked.size + " 位成员";
      confirm.disabled = !picked.size || picked.size > maxBatchSize;
      if (picked.size > maxBatchSize) count.append("，一次最多确认 200 位。");
    }
    function drawMatches({ query, chip }) {
      const needle = escapeSearch(query);
      const filtered = [...stagedRows.values()].filter(
        (match) =>
          (chip === "all" || chip === (match.reason ?? match.matchState)) &&
          escapeSearch(
            [
              match.account,
              match.realname,
              match.wecomUserId,
              ...(match.candidateOptions ?? []).map(({ userId }) => userId),
            ].join(" "),
          ).includes(needle),
      );
      detail.body.replaceChildren(
        ...(filtered.length
          ? filtered.map((match) => {
              const selectable =
                !match.deleted &&
                match.enabled !== false &&
                match.matchState === "matched" &&
                Boolean(match.wecomUserId);
              const input = el("input", {
                type: "checkbox",
                checked: picked.has(match.account),
                disabled: !selectable,
                "aria-label": "选择 " + match.account,
                onchange: (event) => {
                  if (event.target.checked) picked.add(match.account);
                  else picked.delete(match.account);
                  selectionChanged();
                },
              });
              const candidateLabels = (match.candidateOptions ?? []).map(
                ({ userId, realname }) => realname + "（" + userId + "）",
              );
              return el(
                "tr",
                null,
                el("td", null, input),
                el("td", null, match.realname, " / ", match.account),
                el("td", null, match.deptName ?? "—"),
                el("td", null, matchStatus(match)),
                el(
                  "td",
                  { class: "na-cell-wrap" },
                  candidateLabels.join("、") || match.wecomUserId || "—",
                ),
                el(
                  "td",
                  null,
                  eligibleHomonyms(match).length
                    ? button("核对同名", () => resolveHomonym(match))
                    : "—",
                ),
              );
            })
          : [emptyRow("没有符合条件的匹配结果。", 6)]),
      );
    }
    const filter = createFilterToolbar({
      placeholder: "搜索姓名、禅道账号或企微账号",
      chips: [
        { value: "all", label: "全部" },
        ...Object.entries(matches).map(([value, [label]]) => ({
          value,
          label,
        })),
      ],
      onFilterChange: drawMatches,
    });
    function showPreview() {
      picked.clear();
      stagedRows = new Map(
        roster.matches.map((match) => [match.account, match]),
      );
      const syncNotice =
        roster.completeness === "partial" || roster.gaps?.length
          ? el(
              "div",
              { class: "panel-card na-card", role: "status" },
              el(
                "p",
                null,
                "目录同步仅部分完成，请人工核对匹配结果后再确认授权。",
              ),
              ...(roster.gaps ?? []).map((gap) =>
                el("p", { class: "na-muted" }, reasonCodeLabel(gap.reasonCode)),
              ),
            )
          : null;
      preview.replaceChildren(
        ...[
          syncNotice,
          el("h3", null, "匹配预览（" + stagedRows.size + "）"),
          filter.element,
          count,
          detail.element,
          confirm,
        ].filter(Boolean),
      );
      selectionChanged();
      drawMatches(filter.getFilters());
    }
    if (roster) showPreview();
    openDrawer({
      title: "导入企微通讯录并匹配",
      subtitle:
        "请选择 UTF-8 CSV/TSV/JSON 通讯录。企微账号和姓名为必填列，可附禅道账号和启用状态。",
      buildContent: () =>
        el(
          "div",
          { class: "na-form" },
          el("div", { class: "na-file-box" }, file),
          preview,
        ),
      buildFooter: (_, drawer) =>
        el(
          "div",
          { class: "na-actions" },
          button("关闭", drawer.close),
          button(
            "批量匹配目录",
            async () => {
              await drawer.run(async () => {
                const chosen = file.files[0];
                if (!chosen) throw new Error("请先选择企微通讯录文件。");
                const candidates = await parseWecomRosterFile(chosen);
                const response = await request(
                  "recipients/match",
                  checkRosterPayload({
                    candidates,
                  }),
                );
                roster = { candidates, matches: response.matches };
                rosterByScope.set(scope, roster);
                showPreview();
                draw(filterBar.getFilters());
                drawProfiles(profileFilter.getFilters());
                drawExternal();
              });
              if (roster) selectionChanged();
            },
            { class: "btn-primary" },
          ),
        ),
    });
  }

  const syncButton = onlineSyncAvailable
    ? button(
        "从企微同步目录",
        async () => {
          syncButton.disabled = true;
          try {
            const response = await request("recipients/wecom-sync", {});
            if (!response?.ok) {
              toast?.(
                "企微目录同步失败：" + reasonCodeLabel(response?.reasonCode),
                "warning",
              );
              return;
            }
            roster = {
              candidates: response.candidates ?? [],
              matches: response.matches ?? [],
              completeness: response.completeness,
              gaps: response.gaps ?? [],
            };
            rosterByScope.set(scope, roster);
            draw(filterBar.getFilters());
            drawProfiles(profileFilter.getFilters());
            drawExternal();
            toast?.(
              response.completeness === "partial"
                ? "已同步企微可见目录（部分范围未展开或降级），请人工核对后确认授权"
                : "已从企微同步可见目录，请核对后确认授权",
              response.completeness === "partial" ? "warning" : "success",
            );
            openRoster();
          } catch (error) {
            toast?.(
              error.message || "企微目录同步失败，请稍后重试。",
              "warning",
            );
          } finally {
            syncButton.disabled = false;
          }
        },
        { class: "btn-primary" },
      )
    : null;

  const headerOptions = el(
    "div",
    { class: "na-actions" },
    syncButton,
    button(roster ? "查看匹配预览" : "导入通讯录并匹配", openRoster, {
      class: syncButton ? "btn-secondary" : "btn-primary",
    }),
  );

  function openAccountEditor() {
    const accountInput = el("input", {
      type: "text",
      class: "bzt-input",
      maxlength: 128,
    });
    openDrawer({
      title: "按禅道账号维护",
      buildContent: () =>
        el("label", { class: "na-form" }, "禅道账号", accountInput),
      buildFooter: (_, drawer) =>
        button(
          "读取职责",
          async () => {
            const account = accountInput.value.trim();
            const view = await drawer.run(
              async () => {
                if (!account) throw new Error("请输入禅道账号。");
                return request("people/roles", { account });
              },
              { closeOnSuccess: true },
            );
            if (view)
              await openRoleEditor(pageCtx, { zentaoAccount: account }, view);
          },
          { class: "btn-primary" },
        ),
    });
  }

  // ---- Tabs orchestration ----
  const tabs = [
    ["profiles", "统一人员档案（" + configuredRows.length + "）"],
    ["grants", "通讯录匹配与批量授权（" + directory.size + "）"],
    ["external", "纯企微反馈者（" + externalGrants.length + "）"],
  ].filter(([id]) => id === "profiles" || canManageNotifications);
  let currentTab = activeTabByScope.get(scope) ?? "profiles";
  if (!tabs.some(([id]) => id === currentTab)) currentTab = "profiles";

  const profilePanel = el(
    "section",
    { class: "panel-card na-card" },
    el(
      "div",
      { class: "na-toolbar-row" },
      profileFilter.element,
      unconfiguredRows.length ? unconfiguredToggle.element : null,
    ),
    profileTable.element,
  );
  const grantsPanel = el(
    "section",
    { class: "panel-card na-card" },
    el(
      "p",
      { class: "na-muted" },
      "用于将禅道目录与企微成员批量匹配并授予企微通知权限；业务职责仍在「统一人员档案」中单独维护。",
    ),
    filterBar.element,
    el("div", { class: "na-actions" }, batch, selectedCount),
    peopleTable.element,
  );
  const externalPanel = el(
    "section",
    { class: "panel-card na-card" },
    el(
      "div",
      { class: "na-head" },
      el(
        "div",
        { class: "na-form" },
        el("h2", null, "纯企微反馈者（仅 Bug 通知，无禅道访问）"),
        el(
          "p",
          { class: "na-muted" },
          "用于向无禅道账号的企微反馈人回传 Bug 受理通知；该主体不具有工作台入口或禅道业务数据范围。",
        ),
      ),
      addExternal,
    ),
    externalTable.element,
  );

  const panels = {
    profiles: profilePanel,
    grants: grantsPanel,
    external: externalPanel,
  };
  const tabButtons = new Map();
  const tabBar = el(
    "div",
    {
      class: "segmented-tabs na-tabs-bar",
      role: "tablist",
      "aria-label": "人员与授权视图",
    },
    tabs.map(([id, label]) => {
      const btn = el(
        "button",
        {
          type: "button",
          role: "tab",
          class: "seg-tab" + (id === currentTab ? " is-active" : ""),
          "aria-selected": String(id === currentTab),
          onclick: () => switchTab(id),
        },
        label,
      );
      tabButtons.set(id, btn);
      return btn;
    }),
  );

  function switchTab(nextTab) {
    currentTab = nextTab;
    activeTabByScope.set(scope, nextTab);
    for (const [id, btn] of tabButtons) {
      const active = id === nextTab;
      btn.className = "seg-tab" + (active ? " is-active" : "");
      btn.setAttribute("aria-selected", String(active));
    }
    for (const [id, panel] of Object.entries(panels)) {
      panel.hidden = id !== nextTab;
    }
  }

  if (canManageNotifications) draw(filterBar.getFilters());
  drawProfiles(profileFilter.getFilters());
  if (canManageNotifications) drawExternal();
  switchTab(currentTab);

  container.replaceChildren(
    el(
      "section",
      { class: "na-page" },
      el(
        "header",
        { class: "na-head" },
        el(
          "div",
          { class: "na-form" },
          el("h1", null, "人员与授权"),
          el(
            "p",
            { class: "na-muted" },
            "统一查看人员身份、工作台职责、业务数据范围与企微通知授权；两条权限链路相互独立。",
          ),
        ),
        canManageNotifications ? headerOptions : null,
        ctx.unifiedPeople && canManagePeople && !canManageNotifications
          ? button("按禅道账号维护", openAccountEditor, {
              disabled: configReadOnly,
            })
          : null,
      ),
      saveHost,
      boundaryPanel,
      canManageNotifications &&
        !onlineSyncAvailable &&
        (state.capabilities?.wecomDirectorySyncAvailable === false ||
          catalog.capabilities?.wecomDirectorySyncAvailable === false)
        ? el(
            "div",
            { class: "panel-card na-card", role: "status" },
            el(
              "p",
              null,
              "当前未提供企微通讯录在线同步。请点击右上角「导入通讯录并匹配」上传 UTF-8 通讯录文件。",
            ),
          )
        : null,
      directoryGaps.length
        ? el(
            "div",
            { class: "panel-card na-card", role: "status" },
            directoryGaps.map((gap) =>
              el("p", null, gap.reason || "人员目录读取不完整。"),
            ),
          )
        : null,
      kpiStrip,
      canManageNotifications ? tabBar : null,
      profilePanel,
      canManageNotifications ? grantsPanel : null,
      canManageNotifications ? externalPanel : null,
    ),
  );
}
