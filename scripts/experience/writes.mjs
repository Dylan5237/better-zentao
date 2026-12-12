// 仅作为 22.6 的内存测试替身，权限、规范、预览和确认继续走真实的工作台与 MCP。
// 不接受任何上游 URL，不提供透传、删除、任务完成、代签评审或真实消息端点。
const timestamp = () =>
  new Date(Date.now() + 28_800_000)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ");
const nextId = (rows) =>
  rows.reduce((last, row) => Math.max(last, row.id), 0) + 1;
const present = (value) => typeof value === "string" && !!value.trim();

export function applyFixtureWrite(
  {
    data,
    ids,
    stories,
    tasks,
    executions,
    account,
    method,
    path,
    q,
    send,
    reject,
  },
  body,
) {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return reject(400);
  const when = timestamp();
  const canManage = ["pm", "rm", "dm", "ds"].includes(account);
  const canAssign = (who) => data.users.some((u) => u.account === who);
  const action = (row, verb, comment = "", history = []) => {
    data.actionId = (data.actionId ?? 5000) + 1;
    row.actions.push({
      id: data.actionId,
      actor: account,
      action: verb,
      date: when,
      comment,
      history,
    });
    row.lastEditedDate = when;
    return data.actionId;
  };
  const post = method === "POST";
  const target = /^v1\/(tasks|stories)\/(\d+)(?:\/(assign|close))?$/u.exec(
    path,
  );
  if (post && path === "v2/action/comment") {
    const kind = q.get("objectType");
    const rows = kind === "task" ? tasks : kind === "story" ? stories : [];
    const row = rows.find((x) => x.id === Number(q.get("objectID")));
    if (
      !row ||
      (!canManage && row.assignedTo !== account) ||
      !present(body.comment)
    )
      return reject(403);
    return send({
      status: "success",
      data: action(row, "commented", body.comment),
    });
  }
  if (!post && target?.[1] === "tasks" && !target[3]) {
    const task = tasks.find((x) => x.id === Number(target[2]));
    if (
      !task ||
      task.assignedTo !== account ||
      task.isParent ||
      !["doing", "wait"].includes(task.status)
    )
      return reject(403);
    if (
      Object.keys(body).length !== 1 ||
      !/^\d{4}-\d{2}-\d{2}$/u.test(body.deadline)
    )
      return reject(400);
    action(task, "edited", "", [
      { field: "deadline", old: task.deadline, new: body.deadline },
    ]);
    task.deadline = body.deadline;
    return send({ id: task.id });
  }
  if (!canManage) return reject(403);
  if (post && path === "v2/stories") {
    const {
      product,
      module,
      title,
      category,
      assignedTo,
      verify,
      spec,
      status,
      keywords = "",
      pri = 3,
      feedbackBy = "",
      source = "",
    } = body;
    if (
      !ids.includes(product) ||
      product !== Number(q.get("productID")) ||
      !data.team.modules[product + ":" + module] ||
      !canAssign(assignedTo)
    )
      return reject(403);
    if (
      ![title, verify, spec].every(present) ||
      !["design", "feature"].includes(category) ||
      status !== "draft"
    )
      return reject(400);
    const story = {
      id: nextId(data.stories),
      type: "story",
      product,
      module,
      title,
      category,
      assignedTo,
      verify,
      spec,
      status,
      keywords,
      pri,
      feedbackBy,
      source,
      plan: "",
      branch: 0,
      parent: 0,
      isParent: false,
      deleted: false,
      openedBy: account,
      openedDate: when,
      assignedDate: when,
      actions: [],
      tasks: [],
      executions: [],
      bugs: [],
    };
    action(story, "opened");
    data.stories.push(story);
    return send({ id: story.id, status: "success" });
  }
  if (post && ["v2/story/linkStory", "v2/execution/linkStory"].includes(path)) {
    const to = stories.find((x) => x.id === body.stories?.[0]);
    if (!to || body.stories.length !== 1) return reject(403);
    if (path === "v2/story/linkStory") {
      const from = stories.find((x) => x.id === Number(q.get("storyID")));
      if (!from || from === to) return reject(403);
      if (
        !data.links.some(
          (pair) => pair.includes(from.id) && pair.includes(to.id),
        )
      )
        data.links.push([from.id, to.id]);
    } else {
      const execution = executions.find(
        (x) => x.id === Number(q.get("objectID")),
      );
      if (
        !execution ||
        execution.project !== to.product + 78 ||
        to.status !== "active" ||
        execution.status === "closed"
      )
        return reject(403);
      if (!to.executions.some((x) => x.id === execution.id))
        to.executions.push(execution);
    }
    return send({ status: "success" });
  }
  if (target?.[1] === "stories") {
    const story = stories.find((x) => x.id === Number(target[2]));
    if (!story || story.type !== "story") return reject(403);
    if (post && target[3] === "assign" && canAssign(body.assignedTo)) {
      story.assignedTo = body.assignedTo;
      story.assignedDate = when;
      action(story, "assigned", body.comment);
    } else if (
      post &&
      target[3] === "close" &&
      ["done", "cancel", "duplicate", "postponed", "willnotdo"].includes(
        body.closedReason,
      )
    ) {
      story.status = "closed";
      story.closedReason = body.closedReason;
      story.closedDate = when;
      story.closedBy = account;
      action(story, "closed", body.comment);
    } else if (
      !post &&
      !target[3] &&
      Object.keys(body).every((k) =>
        ["status", "keywords", "plan", "title"].includes(k),
      )
    ) {
      if (body.status !== undefined && body.status !== "active")
        return reject(400);
      if (
        body.plan !== undefined &&
        !data.plans.some(
          (x) => x.product === story.product && x.id === body.plan,
        )
      )
        return reject(403);
      if (body.plan !== undefined) story.plan = String(body.plan);
      if (typeof body.keywords === "string") story.keywords = body.keywords;
      if (body.status === "active") story.status = body.status;
      action(story, "edited");
    } else return reject(405);
    return send({ id: story.id });
  }
  const createTask = /^v1\/executions\/(\d+)\/tasks$/u.exec(path);
  if (post && createTask) {
    const story = stories.find((x) => x.id === body.story);
    const execution = story?.executions.find(
      (x) => x.id === Number(createTask[1]),
    );
    const {
      module,
      name,
      type,
      assignedTo,
      pri,
      deadline,
      estStarted,
      desc,
      estimate = 0,
    } = body;
    if (
      !execution ||
      execution.id !== body.execution ||
      story.status !== "active" ||
      !canAssign(assignedTo)
    )
      return reject(403);
    if (![name, desc, deadline, estStarted].every(present)) return reject(400);
    const task = {
      id: nextId(data.tasks),
      execution: execution.id,
      project: execution.project,
      story: story.id,
      storyTitle: story.title,
      product: story.product,
      module,
      name,
      type,
      assignedTo,
      pri,
      deadline,
      estStarted,
      desc,
      estimate,
      consumed: 0,
      left: estimate,
      parent: 0,
      isParent: false,
      mode: "",
      status: "wait",
      openedBy: account,
      openedDate: when,
      assignedDate: when,
      deleted: false,
      actions: [],
      team: [],
    };
    action(task, "opened");
    data.tasks.push(task);
    story.tasks.push(task);
    return send({ id: task.id }, 201);
  }
  return reject(405);
}
