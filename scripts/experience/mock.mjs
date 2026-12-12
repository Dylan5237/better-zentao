import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { applyFixtureWrite } from "./writes.mjs";

export function mock(data, port, latency, run) {
  const sessions = new Map(),
    stats = { run, count: 0, totalMs: 0, categories: {} };
  const { users, plans } = data;
  return createServer(async (req, res) => {
    const send = (body, status = 200) =>
      res
        .writeHead(status, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        })
        .end(JSON.stringify(body));
    const reject = (status) => send({ status: "fail" }, status);
    if (
      req.headers.host !== "127.0.0.1:" + port ||
      req.socket.remoteAddress !== "127.0.0.1" ||
      !/^\/(?!\/)/.test(req.url)
    )
      return reject(403);
    if (req.method === "GET" && req.url === "/stats") return send(stats);
    const start = performance.now();
    let key = "unmatched";
    res.once("finish", () => {
      const ms = Math.round(performance.now() - start);
      const row = (stats.categories[key] ??= {
        count: 0,
        totalMs: 0,
        errors: 0,
      });
      row.count++;
      row.totalMs += ms;
      if (res.statusCode >= 400) row.errors++;
      stats.count++;
      stats.totalMs += ms;
    });
    try {
      const { pathname: path, searchParams: q } = new URL(
        req.url,
        "http://127.0.0.1",
      );
      const p = path.replace(/^\/api\.php\//, "");
      await delay(latency);
      if (req.method === "POST" && p === "v1/tokens") {
        key = "authentication";
        let body = "";
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 4096) return reject(413);
        }
        const { account, password } = JSON.parse(body);
        if (!users.some((u) => u.account === account) || password !== "demo123")
          return reject(401);
        const token = randomUUID();
        sessions.set(token, account);
        return send({ token }, 201);
      }
      const reply = (category, value) => {
        key = category;
        return value === undefined ? reject(404) : send(value);
      };
      if (
        req.method === "GET" &&
        path === "/index.php" &&
        q.get("mode") === "getconfig"
      )
        return reply("config", {
          version: "22.6",
          URAndSR: true,
          requestType: "PATH_INFO",
        });
      if (
        /^\/(story|task|bug|productplan|execution)-view-\d+.*\.html$/.test(path)
      ) {
        key = "native";
        return res
          .writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "content-security-policy":
              "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
          })
          .end(
            '<!doctype html><html lang="zh-CN"><meta charset=utf-8><title>原生链接演示 · better-zentao</title><meta name=viewport content="width=device-width,initial-scale=1"><style>body{color:#192d34;background:#f5f8f8;font:17px/1.8 system-ui;margin:16vh auto;padding:1.5rem;max-width:32rem}b{color:#057763;letter-spacing:.09em}h1{font-size:1.7rem}</style><b>better-zentao　/　本机演示</b><h1>这里会打开禅道原始记录</h1><p>演示版只使用合成数据，原始记录没有真实地址。请关闭此页，回工作台继续查看。</p><p>正式使用时，禅道会按你当前的账号权限决定是否展示内容。</p></html>',
          );
      }
      const account = sessions.get(req.headers.token);
      if (!account) {
        key = "unauthorized";
        return reject(401);
      }
      const ids = data.visibleProducts(account);
      const products = data.products.filter((x) => ids.includes(x.id));
      const projects = data.projects.filter((x) => ids.includes(x.id - 78));
      const executions = data.executions.filter((e) =>
        projects.some((x) => x.id === e.project),
      );
      const [stories, tasks, bugs] = [data.stories, data.tasks, data.bugs].map(
        (rows) => rows.filter((x) => ids.includes(x.product)),
      );
      if (req.method !== "GET") {
        key = "writes";
        if (
          !["PUT", "POST"].includes(req.method) ||
          !path.startsWith("/api.php/") ||
          req.headers.origin
        )
          return reject(405);
        let body = "";
        req.setEncoding("utf8");
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 128000) return reject(413);
        }
        return applyFixtureWrite(
          {
            data,
            ids,
            stories,
            tasks,
            executions,
            account,
            method: req.method,
            path: p,
            q,
            send,
            reject,
          },
          JSON.parse(body),
        );
      }
      const pageID = Number(q.get("pageID") || q.get("page") || 1),
        recPerPage = Number(q.get("recPerPage") || q.get("limit") || 100);
      const slice = (rows) =>
        rows.slice((pageID - 1) * recPerPage, pageID * recPerPage);
      const pager = (rows) => ({ pageID, recPerPage, recTotal: rows.length });
      const list = (category, name, rows, extra = {}) =>
        reply(category, {
          [name]: slice(rows),
          page: pageID,
          limit: recPerPage,
          total: rows.length,
          pager: pager(rows),
          ...extra,
        });
      if (p === "v1/user")
        return reply("profile", {
          profile: users.find((u) => u.account === account),
        });
      if (p === "v2/users" || p === "v2/company/browse")
        return list("directory", "users", users);
      if (p === "v1/departments")
        return reply("directory", [
          { id: 1, name: "演示团队", parent: 0, items: [] },
        ]);
      if (p === "v1/products") return list("products", "products", products);
      if (p === "v1/projects") return list("projects", "projects", projects);
      if (p === "v1/executions" || p === "v2/executions")
        return list(
          "executions",
          "executions",
          executions.filter(
            (e) => p === "v1/executions" || e.status !== "closed",
          ),
        );
      if (p === "v1/requiredFields")
        return reply("metadata", {
          story: {
            create: {
              method: "create",
              fields: ["title", "product", "module", "spec", "verify"],
            },
          },
          task: {
            create: {
              method: "create",
              fields: ["name", "story", "execution", "assignedTo"],
            },
          },
        });
      if (p === "v2/project/view") {
        const project = projects.find(
          (x) => x.id === Number(q.get("projectID")),
        );
        return reply(
          "projectView",
          project && {
            project: { ...project, multiple: true, deleted: false },
            products: [project.id - 78],
          },
        );
      }
      if (p === "v2/task/view") {
        const task = tasks.find((x) => x.id === Number(q.get("taskID")));
        return reply("taskView", task && { task, actions: task.actions });
      }
      if (p === "v2/story/create")
        return reply("metadata", {
          forceReview: false,
          needReview: false,
          needNotReview: true,
          fields: {
            source: { required: false, options: { user: "用户", po: "产品" } },
            category: {
              required: true,
              options: { feature: "研发", design: "设计" },
            },
          },
        });
      if (p === "v2/my/work" || p === "v2/my/contribute") {
        const mode = q.get("mode"),
          browse = q.get("browseType") || "assignedTo";
        const name =
          mode === "task" ? "tasks" : mode === "bug" ? "bugs" : "stories";
        const active = (x) => !["closed", "done", "cancel"].includes(x.status);
        const mine = (x) => x.assignedTo === account && active(x);
        const selected = { tasks, bugs, stories }[name].filter(
          (x) =>
            (name !== "stories" || x.type === mode) &&
            (browse === "reviewBy"
              ? x.reviewer?.includes(account)
              : browse === "assignedTo"
                ? mine(x)
                : ["openedBy", "finishedBy", "reviewedBy"].includes(browse) &&
                  x[browse] === account),
        );
        return list(
          p.endsWith("work") ? "work" : "contribute",
          name,
          selected,
          {
            todoCount: {
              task: tasks.filter(mine).length,
              story: stories.filter(mine).length,
              bug: bugs.filter(mine).length,
              requirement: 0,
              epic: 0,
            },
          },
        );
      }
      if (p === "v2/productplan/view") {
        const plan = plans.find(
          (x) => x.id === +q.get("planID") && ids.includes(x.product),
        );
        if (!plan) return reject(404);
        const rows = stories.filter((x) =>
          x.plan.split(",").includes(String(plan.id)),
        );
        return reply("planDetail", {
          plan,
          product: products[0],
          planStories: slice(rows),
          storyPager: pager(rows),
          childrenPlans: plan.children ?? [],
          modulePairs: { 4: "检索", 5: "协作" },
        });
      }
      if (p === "v2/product/browse")
        return list(
          "search",
          "stories",
          stories.filter(
            (x) =>
              x.product === +q.get("productID") &&
              x.type === (q.get("storyType") || "story"),
          ),
        );
      if (p === "v2/story/view" || p === "v2/requirement/view") {
        const story = stories.find(
          (x) => x.id === +q.get("storyID") && x.type === p.split("/")[1],
        );
        const linked = story
          ? data.links.flatMap(([a, b]) =>
              a === story.id ? [b] : b === story.id ? [a] : [],
            )
          : [];
        return reply(
          "storyView",
          story && {
            story,
            actions: story.actions,
            bugs: bugs.filter((b) => b.story === story.id),
            relations: {
              story: stories
                .filter((x) => linked.includes(x.id))
                .map(({ id }) => ({ id, type: "story" })),
            },
          },
        );
      }
      const match =
        /^v1\/(products|projects|executions|stories|tasks|bugs)\/(\d+)(?:\/([a-z]+))?$/.exec(
          p,
        );
      if (!match) return reject(404);
      const [, kind, n, sub] = match,
        id = +n;
      const row = { products, projects, executions, stories, tasks, bugs }[
        kind
      ].find((x) => x.id === id);
      if (!row) return reject(404);
      if (!sub) {
        if (kind === "executions")
          return reply("executionDetail", {
            ...row,
            teamMembers: users
              .filter((u) =>
                data.visibleProducts(u.account).includes(row.project - 78),
              )
              .map((x) => x.account),
          });
        if (kind === "products")
          return reply("productDetail", {
            ...row,
            moduleOptionMenu:
              id === 29
                ? [
                    { id: 4, name: "检索" },
                    { id: 5, name: "协作" },
                  ]
                : [{ id: 6, name: "概览" }],
          });
        const actions = row.actions?.map((a) => ({
          ...a,
          actor: users.find((u) => u.account === a.actor)?.realname ?? a.actor,
        }));
        if (kind === "tasks")
          return reply("taskDetail", {
            ...row,
            actions,
            children: tasks.filter((x) => x.parent === id),
          });
        if (kind === "stories")
          return reply("storyDetail", {
            ...row,
            actions,
            children: stories
              .filter((x) => x.parent === id)
              .map(({ id, title, type }) => ({ id, title, type })),
            bugs: bugs.filter((x) => x.story === id),
          });
        return reply(kind + "Detail", row);
      }
      if (sub === "team" || sub === "members") {
        const product =
          kind === "products"
            ? id
            : kind === "projects"
              ? id - 78
              : row.project - 78;
        return list(
          "members",
          sub,
          users.filter((u) =>
            data.visibleProducts(u.account).includes(product),
          ),
        );
      }
      if (kind === "products") {
        if (sub === "plans")
          return list(
            "plans",
            "plans",
            plans.filter((x) => x.product === id && x.parent === -1),
            {
              total: id === 29 ? 3 : 0,
              pager: { pageID, recPerPage, recTotal: id === 29 ? 3 : 0 },
            },
          );
        if (sub === "stories")
          return list(
            "stories",
            "stories",
            stories.filter(
              (x) =>
                x.product === id &&
                (q.get("status") !== "unclosed" || x.status !== "closed"),
            ),
          );
        if (sub === "projects")
          return list(
            "projects",
            "projects",
            projects.filter((x) => x.id === id + 78),
          );
        if (sub === "releases") return list("releases", "releases", []);
      }
      if (sub === "bugs" && ["products", "projects"].includes(kind))
        return list(
          "bugs",
          "bugs",
          bugs.filter((x) => x[kind.slice(0, -1)] === id),
        );
      if (kind === "executions" && sub === "tasks")
        return list(
          "tasks",
          "tasks",
          tasks.filter((x) => x.execution === id),
        );
      return reject(404);
    } catch {
      return reject(400);
    }
  });
}
