import {
  badge,
  checkRosterPayload,
  createFilterToolbar,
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

function approvalDrawer(ctx, options) {
  const { catalog, request, refresh, toast } = ctx;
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
      "本次设置覆盖所列成员的场景和产品授权。未勾选的场景不授予权限。",
    ),
    ...flags.map(([, { element }]) => element),
    el("h3", null, "产品范围"),
    allProducts.element,
    products.element,
    el(
      "p",
      { class: "na-muted" },
      "全部纳管产品关掉后，以指定产品为准。留空时不授予产品范围。",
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
  const { catalog, request, refresh, toast } = ctx;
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
        el("h3", null, "产品范围"),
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

const personScenarios = [
  ["task", "任务提醒与汇总"],
  ["bug", "Bug 受理"],
  ["bugMinimalDisclosure", "Bug 最小披露"],
  ["manager", "主管改期通知"],
  ["deadlineAdjust", "任务改期权限"],
];
const roleScope = {
  FB: "本人反馈",
  PM: "本人月度计划/发布",
  PJ: "团队迭代与承诺",
  DM: "设计评审范围",
  DS: "本人维护的设计需求",
  RM: "研发团队范围",
  RD: "本人任务与研发需求",
  QA: "测试与验收范围",
};

async function openRoleEditor(ctx, person) {
  const view = await ctx.request("people/roles", {
    account: person.zentaoAccount,
  });
  const roleInputs = view.choices.map(({ id, label }) => {
    const locked = (view.locked ?? []).includes(id);
    const input = el("input", {
      type: "checkbox",
      checked: view.roles.includes(id),
      disabled: locked,
    });
    input.value = id;
    return {
      id,
      input,
      element: el(
        "label",
        { class: "na-actions" },
        input,
        label + (locked ? "（测试主管保留）" : ""),
      ),
    };
  });
  const aliases = el(
    "textarea",
    { class: "bzt-input", rows: 4 },
    (view.aliases ?? []).join("\n"),
  );
  const result = el("div", { class: "na-muted" });
  let submitted = false;
  openDrawer({
    title: "维护角色与别名",
    buildContent: () =>
      el(
        "div",
        { class: "na-form" },
        el(
          "p",
          { class: "na-muted" },
          "只更新该成员在团队配置中的角色与反馈别名；通知授权仍在下方单独维护。",
        ),
        ...roleInputs.map(({ element }) => element),
        el("h3", null, "反馈别名"),
        el(
          "p",
          { class: "na-muted" },
          "每行一个别名，用于 Bug 反馈者匹配；别名不能与其他成员重复。",
        ),
        aliases,
        result,
      ),
    buildFooter: (_, drawer) => {
      const save = button(
        "保存",
        async () => {
          if (submitted) return;
          await drawer.run(async () => {
            const roles = roleInputs
              .filter(({ input }) => input.checked)
              .map(({ id }) => id);
            const aliasList = aliases.value
              .split(/\n/u)
              .map((value) => value.trim())
              .filter(Boolean);
            await ctx.request("people/roles/save", {
              account: person.zentaoAccount,
              roles,
              aliases: aliasList,
              revision: view.revision,
            });
            submitted = true;
            ctx.toast?.("角色与别名已保存", "success");
            await ctx.refresh();
            drawer.close();
          });
          if (submitted) save.disabled = true;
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

function peopleProfilePanel(state, catalog, ctx) {
  const profile = table([
    "人员",
    "身份",
    "业务角色（功能）",
    "业务数据范围（按职责）",
    "通知接收授权",
    "通知产品范围",
  ]);
  const rows = state.people ?? [];
  if (!rows.length) profile.body.append(emptyRow("暂无人员档案。", 6));
  else
    profile.body.append(
      ...rows.map((person) => {
        const identity =
          person.kind === "wecom_only"
            ? "企微 " + (person.wecomUserId ?? "—")
            : [
                person.zentaoAccount,
                person.wecomUserId ? "企微 " + person.wecomUserId : "",
              ]
                .filter(Boolean)
                .join(" / ");
        const roles = person.roles.length
          ? person.roles.map(({ label }) => label).join("、")
          : "无禅道角色";
        const businessScope = person.roles.length
          ? [
              ...new Set(
                person.roles.map(({ id }) => roleScope[id]).filter(Boolean),
              ),
            ].join("、")
          : "无";
        const notification = person.notification;
        const status = notification
          ? badge(...(grants[notification.mappingStatus] ?? grants.pending))
          : badge("未配置", "muted");
        const enabled = notification
          ? personScenarios
              .filter(([key]) => notification.scenarios[key])
              .map(([, label]) => label)
          : [];
        const products = notification
          ? notification.products === "*"
            ? productNameOf("*", catalog)
            : notification.products
                .map((id) => productNameOf(id, catalog))
                .join("、") || "未授权产品"
          : "—";
        return el(
          "tr",
          null,
          el(
            "td",
            null,
            person.displayName,
            person.aliases.length
              ? el("div", { class: "na-muted" }, person.aliases.join("、"))
              : null,
          ),
          el("td", null, identity),
          el(
            "td",
            null,
            roles,
            person.kind === "zentao" && state.canManagePeople === true
              ? button(
                  "维护",
                  () => {
                    void openRoleEditor(ctx, person).catch((error) => {
                      ctx.toast?.(
                        error?.message || "无法读取角色配置。",
                        "warning",
                      );
                    });
                  },
                  { class: "btn-secondary btn-sm" },
                )
              : null,
          ),
          el("td", null, businessScope),
          el(
            "td",
            null,
            status,
            el(
              "div",
              { class: "na-muted" },
              enabled.join("、") || "未授权任何场景",
            ),
          ),
          el("td", null, products),
        );
      }),
    );
  return el(
    "section",
    { class: "panel-card na-card" },
    el(
      "div",
      { class: "na-head" },
      el("h2", null, "统一人员档案"),
      el(
        "p",
        { class: "na-muted" },
        "业务角色来自团队配置，通知接收授权来自接收授权表；两者独立，通知授权不改变禅道业务权限，业务角色也不自动授予通知接收。",
      ),
      state.canManagePeople === true
        ? null
        : el(
            "p",
            { class: "na-muted" },
            "当前账号不是人员管理员，角色与别名只读；通知授权仍按通知管理员权限维护。",
          ),
    ),
    profile.element,
  );
}

export async function renderPeoplePage(container, ctx) {
  const { scope, state, catalog, refresh, request, toast } = ctx;
  const teams = new Map(
    (catalog.teams ?? []).map(({ key, name }) => [key, name]),
  );
  const directory = new Map(
    (catalog.users ?? []).map((user) => [user.account, user]),
  );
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
    approvalDrawer(ctx, {
      title: "确认匹配并配置授权",
      rows,
      candidates: roster.candidates,
    });
  }

  function resolveHomonym(match) {
    approvalDrawer(ctx, {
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
    approvalDrawer(ctx, {
      title: rows.length === 1 ? "配置授权" : "批量配置授权",
      rows,
      candidates,
      existing,
    });
  }

  function revoke(row) {
    openConfirmModal({
      title: "撤销授权",
      description:
        "撤销 " +
        (row.realname || row.account) +
        "（" +
        row.account +
        "）的接收授权后，该成员尚待发送的出箱记录将立即取消。",
      confirmLabel: "撤销授权",
      tone: "danger",
      onConfirm: async () => {
        await request("recipients/revoke", { account: row.account });
        await refresh();
        toast?.(
          "已撤销 " + (row.realname || row.account) + " 的接收授权",
          "success",
        );
      },
    });
  }

  const externalTable = table([
    "姓名 / 企微账号",
    "反馈别名",
    "授权状态",
    "已授权场景",
    "产品范围",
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
  const managedAuthorization =
    state.capabilities?.managedAuthorization === true;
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
      if (candidates.length) wecomOnlyDrawer(ctx, candidates);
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
                      if (member) wecomOnlyDrawer(ctx, [member], grant);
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
        syncNotice,
        el("h3", null, "匹配预览（" + stagedRows.size + "）"),
        filter.element,
        count,
        detail.element,
        confirm,
      );
      selectionChanged();
      drawMatches(filter.getFilters());
    }
    if (roster) showPreview();
    openDrawer({
      title: "上传企微通讯录 (CSV/JSON)",
      subtitle:
        "请选择 UTF-8 通讯录。企微账号和姓名为必填列，可附禅道账号和启用状态。",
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
                drawExternal();
              });
              if (roster) selectionChanged();
            },
            { class: "btn-primary" },
          ),
        ),
    });
  }

  const people = table([
    "选择",
    "姓名 / 账号",
    "部门 / 团队",
    "企微匹配",
    "授权状态",
    "已授权场景",
    "产品范围",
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
    people.body.replaceChildren(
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
  const onlineSyncAvailable =
    state.capabilities?.wecomDirectorySyncAvailable === true ||
    catalog.capabilities?.wecomDirectorySyncAvailable === true;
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
  const options = el(
    "div",
    { class: "na-actions" },
    syncButton,
    button("上传企微通讯录 (CSV/JSON)", openRoster, {
      class: syncButton ? "btn-secondary" : "btn-primary",
    }),
    button("批量匹配目录", openRoster),
  );
  const directoryGaps = (catalog.gaps ?? []).filter(
    ({ source }) => source === "users" || source === "departments",
  );
  draw(filterBar.getFilters());
  drawExternal();
  container.replaceChildren(
    el(
      "section",
      { class: "na-page" },
      el("header", { class: "na-head" }, el("h1", null, "人员与授权"), options),
      peopleProfilePanel(state, catalog, ctx),
      !onlineSyncAvailable &&
        (state.capabilities?.wecomDirectorySyncAvailable === false ||
          catalog.capabilities?.wecomDirectorySyncAvailable === false)
        ? el(
            "div",
            { class: "panel-card na-card", role: "status" },
            el(
              "p",
              null,
              "当前未提供企微通讯录在线同步。请上传企微通讯录文件进行匹配。",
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
      el(
        "div",
        { class: "na-kpi-grid" },
        [
          ["目录中的成员", directory.size],
          [
            "已授权",
            [...grantsByAccount.values()].filter(
              (grant) => grant.mappingStatus === "approved",
            ).length,
          ],
          [
            "已撤销",
            [...grantsByAccount.values()].filter(
              (grant) => grant.mappingStatus === "revoked",
            ).length,
          ],
        ].map(([label, value]) =>
          el(
            "article",
            { class: "panel-card na-card" },
            el("h2", null, label),
            el("strong", { class: "na-kpi" }, value),
          ),
        ),
      ),
      el(
        "section",
        { class: "panel-card na-card" },
        filterBar.element,
        el("div", { class: "na-actions" }, batch, selectedCount),
        people.element,
      ),
      el(
        "section",
        { class: "panel-card na-card" },
        el(
          "div",
          { class: "na-head" },
          el("h2", null, "纯企微反馈者（仅 Bug 通知，无禅道访问）"),
          addExternal,
        ),
        externalTable.element,
      ),
    ),
  );
}
