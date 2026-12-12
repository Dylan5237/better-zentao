import {
  startup,
  identity,
  loginForm,
  groupSchema,
} from "../../contracts/colleague.ts";
import { createHash } from "node:crypto";
import { z } from "zod";
import { getMyWorkOutputSchema } from "../../contracts/tools/get_my_work.ts";
import type { TaskItem } from "../../contracts/tools/get_team_work.ts";
import type { StoryItem } from "../../contracts/tools/query_stories.ts";
import { authRecheckGapCode } from "../../services/read-gap.ts";

export interface PortalTarget {
  readonly origin: string;
  readonly instanceId: string;
  readonly baseHash: string;
}

export class PortalError extends Error {
  constructor(
    readonly code:
      | "INVALID_INPUT"
      | "AUTH_FAILED"
      | "PERMISSION_DENIED"
      | "ZENTAO_UNAVAILABLE"
      | "ZENTAO_TIMEOUT"
      | "ZENTAO_SCHEMA_MISMATCH"
      | "CONFIG_MISSING",
  ) {
    super(code);
  }
}

type Group = z.infer<typeof groupSchema>;
interface Session {
  cookie: string;
  csrf: string;
  account: string;
  month: string;
  role: string;
}
interface Item {
  id: number;
  kind: "task" | "story";
  group: string;
  title: string;
  untrusted: true;
  url?: string;
  deadline?: string;
  status: string;
  inferred?: boolean;
}

// Only project view links already attached to the object. Never assemble a new
// link out of a related object ID or forward an arbitrary upstream query string.
export function trustedView(
  baseHash: string,
  raw: string,
  kind: Item["kind"],
  id: number,
) {
  const link = URL.parse(raw);
  if (
    !link ||
    !["http:", "https:"].includes(link.protocol) ||
    link.username ||
    link.password ||
    link.hash
  )
    return;
  const base = new URL(".", link);
  if (createHash("sha256").update(base.href).digest("hex") !== baseHash) return;
  const file = link.pathname.slice(base.pathname.length);
  if (!link.search && file === kind + "-view-" + id + ".html") return link.href;
  const params = link.searchParams;
  if (
    file === "index.php" &&
    params.size === 3 &&
    params.get("m") === kind &&
    params.get("f") === "view" &&
    params.get(kind + "ID") === String(id)
  )
    return link.href;
}

function projectReport(
  raw: unknown,
  target: PortalTarget,
  session: Session,
  group: Group,
  month: string,
) {
  const result = getMyWorkOutputSchema.safeParse(raw);
  if (!result.success) throw new PortalError("ZENTAO_SCHEMA_MISMATCH");
  const { scope, data, gaps, completeness, truncated } = result.data;
  const { filters } = scope;
  if (
    filters.account !== session.account ||
    filters.month !== month ||
    filters.markSeen !== false ||
    !Array.isArray(filters.groups) ||
    filters.groups.length !== 1 ||
    filters.groups[0] !== group ||
    gaps.some(
      ({ reason, source }) =>
        source === "me" ||
        authRecheckGapCode(reason) ||
        /AUTH_FAILED|PERMISSION_DENIED|NOT_FOUND|没有该迭代的查看权限/u.test(
          reason,
        ),
    )
  )
    throw new PortalError("PERMISSION_DENIED");

  let partial = completeness === "partial" || !!truncated;
  const rows = new Map<string, Item>();
  const invalid = new Set<string>();
  function add(row: Item) {
    const key = row.kind + row.id;
    if (invalid.has(key)) return;
    const earlier = rows.get(key);
    if (earlier) {
      // A request can be awaiting both handoff and review. Keep both labels.
      if (
        row.kind === "story" &&
        earlier.title === row.title &&
        earlier.status === row.status &&
        earlier.url === row.url &&
        earlier.inferred === row.inferred &&
        earlier.group !== row.group
      ) {
        earlier.group = "reviewAndReceive";
        return;
      }
      partial = true;
      if (JSON.stringify(earlier) !== JSON.stringify(row)) {
        rows.delete(key);
        invalid.add(key);
      }
      return;
    }
    rows.set(key, row);
  }
  function addTask(
    task: TaskItem,
    section: string,
    expected?: TaskItem["timeState"],
  ) {
    if (
      task.assignedTo?.account !== session.account ||
      (section === "parent") !== task.isParent ||
      (expected && expected !== task.timeState)
    ) {
      partial = true;
      return;
    }
    add({
      id: task.id,
      kind: "task",
      group: section,
      title: task.name,
      status: task.status,
      untrusted: true,
      deadline: task.deadline,
      url: trustedView(target.baseHash, task.url, "task", task.id),
    });
  }
  function addStory(story: StoryItem, section: string) {
    add({
      id: story.id,
      kind: "story",
      group: section,
      title: story.title,
      untrusted: true,
      status: story.progress.value,
      inferred: story.progress.level === "inferred",
      url: trustedView(target.baseHash, story.url, "story", story.id),
    });
  }
  if (group === "raised") {
    for (const item of data.raised) addStory(item, "raised");
  } else {
    for (const [section, expected] of [
      ["overdue", "overdue"],
      ["dueToday", "due_today"],
      ["dueSoon", "due_soon"],
      ["unscheduled", "unscheduled"],
    ] as const) {
      for (const item of data.action[section]) addTask(item, section, expected);
    }
    for (const item of data.action.toReview) addStory(item, "toReview");
    for (const item of data.action.toReceive) addStory(item, "toReceive");
    for (const risk of data.parentRisks ?? []) addTask(risk.task, "parent");
  }
  return {
    asOf: scope.asOf,
    month,
    group,
    partial,
    items: [...rows.values()],
  };
}

export function createColleagueClient(destination: PortalTarget) {
  const target = { ...destination };
  const url = URL.parse(target.origin);
  if (
    !url ||
    url.origin !== target.origin ||
    url.protocol !== "https:" ||
    !/^[A-Za-z0-9_-]{1,64}$/u.test(target.instanceId) ||
    !/^[a-f0-9]{64}$/u.test(target.baseHash)
  )
    throw new PortalError("CONFIG_MISSING");
  let active: Session | undefined;
  let generation = 0;
  let opening = false;

  async function request(
    path: "startup" | "login" | "session" | "call" | "logout",
    body?: unknown,
    auth?: Pick<Session, "cookie" | "csrf">,
  ) {
    try {
      const result = await fetch(target.origin + "/api/" + path, {
        method: body ? "POST" : "GET",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(
          path === "call" ? 90000 : path === "logout" ? 5000 : 20000,
        ),
        headers: {
          ...(body
            ? { Origin: target.origin, "Content-Type": "application/json" }
            : {}),
          ...(auth
            ? {
                Cookie: auth.cookie,
                ...(body ? { "X-Bzt-Csrf": auth.csrf } : {}),
              }
            : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (result.status === 401) throw new PortalError("AUTH_FAILED");
      if (result.status === 403) throw new PortalError("PERMISSION_DENIED");
      if (!result.ok) throw new PortalError("ZENTAO_UNAVAILABLE");
      if (
        !result.headers
          .get("content-type")
          ?.toLowerCase()
          .startsWith("application/json")
      )
        throw new PortalError("ZENTAO_SCHEMA_MISMATCH");
      const value: unknown = await result.json();
      return { value, headers: result.headers };
    } catch (error) {
      if (error instanceof PortalError) throw error;
      throw new PortalError(
        error instanceof Error && error.name === "TimeoutError"
          ? "ZENTAO_TIMEOUT"
          : "ZENTAO_UNAVAILABLE",
      );
    }
  }
  async function end(auth: Pick<Session, "cookie" | "csrf">) {
    try {
      const result = await request("logout", {}, auth);
      return z.object({ ok: z.literal(true) }).safeParse(result.value).success;
    } catch {
      return false;
    }
  }
  async function logout() {
    const current = active;
    generation++;
    active = undefined;
    return current ? end(current) : true;
  }
  async function login(input: z.input<typeof loginForm>) {
    if (active || opening) throw new PortalError("PERMISSION_DENIED");
    const parsed = loginForm.safeParse(input);
    if (!parsed.success) throw new PortalError("INVALID_INPUT");
    const stamp = ++generation;
    opening = true;
    try {
      const info = startup.safeParse((await request("startup")).value);
      if (
        !info.success ||
        info.data.instances.filter((i) => i.id === target.instanceId).length !==
          1 ||
        stamp !== generation
      )
        throw new PortalError("CONFIG_MISSING");
      const { account, password } = parsed.data;
      const result = await request("login", {
        instanceId: target.instanceId,
        account,
        password,
      });
      const cookies = result.headers.getSetCookie();
      const cookie = cookies[0]?.split(";")[0];
      const csrf = z
        .object({ csrfToken: identity.shape.csrfToken })
        .safeParse(result.value);
      if (
        !cookie ||
        cookies.length !== 1 ||
        !/^__Host-bzt_session=[a-f0-9]{64}$/u.test(cookie) ||
        !csrf.success
      )
        throw new PortalError("ZENTAO_SCHEMA_MISMATCH");
      const auth = { cookie, csrf: csrf.data.csrfToken };
      const decoded = identity.safeParse(result.value);
      const person = decoded.data;
      const available = person?.roles.filter((item) =>
        item.actions.includes("get_my_work"),
      );
      const selected =
        available?.find((item) => item.id !== "FB") ?? available?.[0];
      if (
        !person ||
        person.account !== account ||
        person.instanceId !== target.instanceId ||
        !selected ||
        stamp !== generation
      ) {
        await end(auth);
        throw new PortalError("PERMISSION_DENIED");
      }
      active = { ...auth, account, month: person.dataMonth, role: selected.id };
      return {
        initial:
          selected.id === "FB" ? ("raised" as const) : ("action" as const),
        month: person.dataMonth,
      };
    } finally {
      opening = false;
    }
  }
  function guard(session: Session) {
    if (active !== session) throw new PortalError("AUTH_FAILED");
  }
  async function recheck(session: Session) {
    guard(session);
    const check = identity.safeParse(
      (await request("session", undefined, session)).value,
    );
    guard(session);
    const current = check.data;
    if (
      !current ||
      current.account !== session.account ||
      current.instanceId !== target.instanceId ||
      current.csrfToken !== session.csrf ||
      current.dataMonth !== session.month ||
      !current.roles.some(
        (item) =>
          item.id === session.role && item.actions.includes("get_my_work"),
      )
    )
      throw new PortalError("PERMISSION_DENIED");
  }
  async function read(group: Group, requestedMonth?: string) {
    const session = active;
    if (!session) throw new PortalError("AUTH_FAILED");
    const month = requestedMonth ?? session.month;
    if (!identity.shape.dataMonth.safeParse(month).success)
      throw new PortalError("INVALID_INPUT");
    if (
      !groupSchema.safeParse(group).success ||
      (session.role === "FB" && group !== "raised")
    )
      throw new PortalError("PERMISSION_DENIED");
    try {
      await recheck(session);
      guard(session);
      const { value } = await request(
        "call",
        {
          role: session.role,
          tool: "get_my_work",
          input: { groups: [group], markSeen: false },
          readMode: "sync",
          month,
        },
        session,
      );
      await recheck(session);
      guard(session);
      return projectReport(value, target, session, group, month);
    } catch (error) {
      if (active === session) await logout();
      throw error;
    }
  }
  return { login, read, logout };
}
