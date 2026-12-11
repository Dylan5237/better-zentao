import { renderBugsPage } from "./notification-admin-bugs.js";
import { renderOverviewPage } from "./notification-admin-overview.js";
import { renderPeoplePage } from "./notification-admin-people.js";
import { renderPolicyPage } from "./notification-admin-policy.js";
import { renderRecordsPage } from "./notification-admin-records.js";
import { renderScopesPage } from "./notification-admin-scopes.js";
import { el } from "./notification-admin-shared.js";

const pages = new Map([
  ["notify-overview", renderOverviewPage],
  ["notify-people", renderPeoplePage],
  ["notify-scopes", renderScopesPage],
  ["notify-policy", renderPolicyPage],
  ["notify-bugs", renderBugsPage],
  ["notify-records", renderRecordsPage],
]);
const mounts = new WeakMap();

function sidebarBadges(state, catalog) {
  const approved = new Set(
    (state.grants ?? [])
      .filter((grant) => grant.mappingStatus === "approved")
      .map((grant) => grant.account),
  );
  const unapprovedCount = (catalog.users ?? []).filter(
    (user) =>
      !user.deleted && user.enabled !== false && !approved.has(user.account),
  ).length;
  const conflictCount = state.conflicts?.length ?? 0;
  const remediationOnly = (state.deadlineRemediation ?? []).filter(
    (row) => !row.outboxId || !["failed", "unknown"].includes(row.state),
  ).length;
  const attentionCount =
    (state.outbox?.failed ?? 0) +
    (state.outbox?.unknown ?? 0) +
    remediationOnly;
  return {
    "notify-people": unapprovedCount,
    "notify-policy": conflictCount,
    "notify-records": attentionCount,
  };
}

export async function renderNotificationAdminPage(
  container,
  scope,
  pageId,
  initial = {},
  helpers = {},
) {
  if (!scope.current()) return;
  const render = pages.get(pageId) ?? renderOverviewPage;
  const mount = {};
  mounts.set(container, mount);
  const current = () => mounts.get(container) === mount && scope.current();
  let state;
  let catalog;
  let unifiedPeople = false;
  let loads = 0;
  const ctx = {
    scope,
    pageId,
    initial,
    helpers,
    current,
    get state() {
      return state;
    },
    get catalog() {
      return catalog;
    },
    get unifiedPeople() {
      return unifiedPeople;
    },
    async request(action, body) {
      if (!current()) throw new Error("通知管理页面已切换。");
      if (
        unifiedPeople &&
        ["people/roles", "people/roles/save"].includes(action)
      ) {
        if (state.canManagePeople !== true)
          throw new Error("当前账号无权维护人员授权。");
        return scope.requestRoles(action.slice("people/".length), body);
      }
      return body === undefined
        ? scope.request(action)
        : scope.request(action, body);
    },
    refresh,
    toast(message, tone = "info") {
      if (current()) helpers?.toast?.(message, tone);
    },
    navigatePage(nextPage, nextInitial = {}) {
      if (!current()) return;
      const navigate = helpers?.navigatePage ?? helpers?.navigate;
      return navigate
        ? navigate(nextPage, nextInitial)
        : renderNotificationAdminPage(
            container,
            scope,
            nextPage,
            nextInitial,
            helpers,
          );
    },
  };

  async function refresh({ render: redraw = true } = {}) {
    if (!current()) return;
    const load = ++loads;
    let directory;
    if (pageId === "notify-people" && scope.peopleDirectory) {
      try {
        directory = await scope.peopleDirectory();
      } catch (error) {
        if (error?.status !== 404 || error.code !== "NOT_FOUND") throw error;
        if (scope.canManageNotifications !== true)
          throw new Error("此 Server 版本尚未开放独立人员管理入口。");
      }
    }
    if (!current() || load !== loads) return;
    const canManageNotifications = directory
      ? directory.canManageNotifications === true &&
        scope.canManageNotifications === true
      : true;
    const [nextState, nextCatalog] = canManageNotifications
      ? await Promise.all([scope.request("state"), scope.request("catalog")])
      : [{}, {}];
    if (!current() || load !== loads) return;
    unifiedPeople = Boolean(directory);
    state = directory
      ? { ...nextState, ...directory, canManageNotifications }
      : nextState;
    catalog = nextCatalog;
    if (canManageNotifications)
      helpers?.updateNotifyBadges?.(sidebarBadges(state, catalog));
    if (redraw && current()) await render(container, ctx);
    return { state, catalog };
  }

  async function mountPage() {
    if (!current()) return;
    container.replaceChildren(
      el(
        "p",
        { class: "na-muted", role: "status" },
        pageId === "notify-people"
          ? "正在读取人员与授权…"
          : "正在读取通知管理配置…",
      ),
    );
    try {
      await refresh();
    } catch (error) {
      if (!current()) return;
      container.replaceChildren(
        el(
          "div",
          { class: "na-card" },
          el("p", { role: "alert" }, error.message || "无法读取通知管理配置。"),
          el(
            "div",
            { class: "na-actions" },
            el(
              "button",
              {
                type: "button",
                class: "btn-secondary",
                onclick: () => void mountPage(),
              },
              "重试",
            ),
          ),
        ),
      );
    }
  }

  await mountPage();
}

export async function renderNotificationAdmin(
  container,
  scope,
  initial = {},
  helpers = {},
) {
  return renderNotificationAdminPage(
    container,
    scope,
    "notify-overview",
    initial,
    helpers,
  );
}
