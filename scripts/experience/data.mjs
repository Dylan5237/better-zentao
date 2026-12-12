// 仅合成数据。按启动时的上海日期冻结一次，便于对账。
export const roles = ["pm", "rd", "qa", "ds", "rm", "fb", "dm", "pj"];
// CFG-03/04 逐一验证配置中的产品和模块。个人体验包只包含设计组实际可见的配置，
// 研发主管能访问的其他产品仍留在集中服务中，禁止把它们交给设计人员或放宽原生 ACL。
export function designAgentTeam({ team, visibleProducts }) {
  const permitted = new Set(visibleProducts("ds"));
  const subset = (items) =>
    Object.fromEntries(
      Object.entries(items).filter(([key]) =>
        permitted.has(Number(key.split(":")[0])),
      ),
    );
  return {
    ...team,
    products: subset(team.products),
    modules: subset(team.modules),
    pairs: team.pairs.filter(
      (pair) => permitted.has(pair.design) && permitted.has(pair.runtime),
    ),
  };
}
export function dataset() {
  const now = Date.now();
  const day = (n) =>
    new Date(now + 28800000 + n * 86400000).toISOString().slice(0, 10);
  const today = day(0),
    month = today.slice(0, 7),
    begin = month + "-01";
  const end = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 0))
    .toISOString()
    .slice(0, 10);
  const openedDate = day(-8) + " 09:30:00",
    assignedDate = day(-3) + " 10:00:00";
  const users = roles.map((account, i) => ({
    id: i + 1,
    account,
    dept: 1,
    deleted: false,
    realname: ["何舟", "程明", "唐可", "林乔", "周林", "小安", "叶青", "朱云"][
      i
    ],
    role: ["po", "dev", "qa", "ui", "pm", "others", "pm", "pm"][i],
  }));
  const products = ["天宫协作空间", "天宫报表"].map((name, i) => ({
    id: 29 + i,
    name,
    status: "normal",
    deleted: false,
  }));
  const projects = products.map(({ name }, i) => ({
    id: 107 + i,
    name: name + "项目",
    status: "doing",
    model: "scrum",
  }));
  const executions = ["研发", "研发", "设计", "研发"].map((kind, i) => ({
    id: 7 + i,
    project: i === 1 ? 108 : 107,
    type: "sprint",
    status: i === 3 ? "closed" : "doing",
    deleted: false,
    name:
      "【" +
      products[+(i === 1)].name +
      "】【" +
      kind +
      "】" +
      month.replace("-", "年") +
      "月迭代" +
      (i === 3 ? "（已关闭）" : ""),
    begin: day(-25),
    end: day(30),
  }));
  const team = {
    cache: { taskMinutes: 0 },
    teams: {
      dev: { name: "研发组", lead: "rm", members: ["rd", "qa", "rm"] },
      design: { name: "设计组", lead: "dm", members: ["ds", "dm"] },
    },
    roles: Object.fromEntries(roles.map((a) => [a.toUpperCase(), [a]])),

    products: Object.fromEntries(
      products.map(({ id, name }, i) => [
        id,
        { name, state: i ? "runtime" : "design", projects: [107 + i] },
      ]),
    ),
    pairs: [{ design: 29, runtime: 30 }],
    modules: Object.fromEntries(
      ["29:4", "29:5", "30:6"].map((k, i) => [
        k,
        {
          name: ["检索", "协作", "概览"][i],
          devLead: "rm",
          designLead: "dm",
          testLead: "qa",
        },
      ]),
    ),
  };
  const plans = ["工作台体验升级", "检索与筛选", "协作与提醒"].map(
    (title, i) => ({
      id: 21 + i,
      product: 29,
      parent: i ? 21 : -1,
      title: i ? month + " " + title : title,
      begin,
      end,
      status: "doing",
      deleted: false,
    }),
  );
  plans[0].children = plans.slice(1);
  const stories = [],
    tasks = [];
  // 各行依次给出阶段、责任人、状态、相对截止日。父任务不计入叶子工时。
  const done = ["研发", "rd", "done", -3],
    tested = ["测试", "qa", "done", -2],
    accepted = ["验收", "pm", "done", -1];
  function add(id, title, assignedTo, stages, extra = {}) {
    const product = id === 201 ? 30 : 29,
      execution =
        id === 201 ? 8 : extra.category === "design" ? 9 : id === 107 ? 10 : 7;
    const row = {
      id,
      title,
      type: "story",
      category: "feature",
      status: "active",
      product,
      branch: 0,
      module: product === 30 ? 6 : id < 108 ? 4 : 5,
      plan: product === 30 ? "" : id < 108 ? "22" : "23",
      parent: 0,
      isParent: false,
      assignedTo,
      openedBy: "pm",
      assignedDate,
      openedDate,
      lastEditedDate: assignedDate,
      pri: 2,
      deleted: false,
      spec:
        "<h3>本次实现范围</h3><p>" +
        title +
        "。保留当前筛选条件和已选记录。</p><h3>设计文档</h3><p>协作空间交互稿，第 2 节。</p>",
      verify: "刷新后保留选择，空结果可恢复。",
      executions: stages.length ? [executions[execution - 7]] : [],
      tasks: [],
      actions: [],
      bugs: [],
      ...extra,
    };
    stories.push(row);
    stages.forEach(
      ([stage, owner, status, offset, parent = 0, isParent = false], i) => {
        const finished = status === "done";
        const task = {
          id: id * 10 + i + 1,
          name: "【" + stage + "】" + title + (parent ? " · 子项" : ""),
          parent,
          isParent,
          type:
            stage === "测试"
              ? "test"
              : stage === "设计"
                ? "design"
                : stage === "评审"
                  ? "discuss"
                  : stage === "传递"
                    ? "affair"
                    : "devel",
          mode: "",
          project: executions[execution - 7].project,
          execution,
          product,
          story: id,
          storyTitle: title,
          module: row.module,
          assignedTo: owner,
          openedBy: "rm",
          status,
          estStarted: day(-4),
          deadline: day(offset),
          openedDate,
          assignedDate,
          estimate: 4,
          consumed: finished ? 4 : status === "doing" ? 1 : 0,
          left: finished ? 0 : status === "doing" ? 3 : 4,
          ...(finished
            ? { finishedBy: owner, finishedDate: day(offset) + " 15:00:00" }
            : {}),
          ...(finished || status === "doing"
            ? { realStarted: day(-4) + " 10:00:00" }
            : {}),
          deleted: false,
          actions: [],
          team: [],
        };
        tasks.push(task);
        row.tasks.push(task);
      },
    );
  }
  add(100, "检索体验优化", "pm", [], { isParent: true, parent: -1 });
  add(
    101,
    "保留筛选条件",
    "rd",
    [
      ["研发", "rd", "doing", -1, 0, true],
      ["研发", "rd", "doing", -1, 1011],
      ["研发", "rd", "wait", 0, 1011],
      ["测试", "qa", "wait", 2],
    ],
    { parent: 100, plan: "22,23" },
  );
  add(102, "导出检索结果", "rm", [], {
    parent: 100,
    openedBy: "fb",
    feedbackBy: "fb",
    source: "user",
  });
  add(103, "搜索历史脱敏", "dm", [], {
    status: "reviewing",
    reviewer: ["dm", "pm"],
    openedBy: "ds",
  });
  add(104, "显示匹配数量", "pm", [done, tested, accepted]);
  add(105, "快捷搜索开关", "", [["研发", "", "wait", -2]]);
  add(106, "旧版筛选入口", "", [], {
    status: "closed",
    closedReason: "cancel",
    closedDate: assignedDate,
  });
  add(107, "保存常用视图", "pm", [done, tested, accepted], {
    status: "closed",
    closedReason: "done",
    closedDate: day(-1) + " 17:00:00",
  });
  add(108, "批量提醒去重", "qa", [done]);
  add(109, "查看协作记录", "qa", [done, ["测试", "qa", "wait", 0]]);
  const followed = {
    openedBy: "ds",
    spec: "<h3>本次实现范围</h3><p>分清已读和未读，预览提醒对象。</p><p>[bzt:v1 maintainer=ds;receiver=rm]</p>",
  };
  add(
    110,
    "标记未读消息",
    "qa",
    [done, ["测试", "qa", "doing", -1], ["验收", "ds", "wait", 2]],
    followed,
  );
  add(
    111,
    "提醒规则预览",
    "ds",
    [done, tested, ["验收", "ds", "wait", 0]],
    followed,
  );
  add(112, "成员分组提示", "rd", [["研发", "rd", "wait", 2]], {
    openedBy: "fb",
    feedbackBy: "fb",
  });
  add(113, "跨组协作摘要", "pj", [
    ["研发", "rm", "doing", 0],
    ["交付", "pj", "wait", 2],
  ]);
  const design = { category: "design", openedBy: "ds" };
  const reviewed = [
    ["设计", "ds", "done", -4],
    ["评审", "dm", "done", -3],
    ["传递", "ds", "done", -2],
  ];
  add(
    114,
    "空列表的下一步引导",
    "ds",
    [
      ["设计", "ds", "doing", 0],
      ["评审", "dm", "wait", 1],
      ["传递", "ds", "wait", 2],
    ],
    design,
  );
  add(115, "消息分类草稿", "pm", [], { status: "draft" });
  add(116, "批量导出时保留筛选条件", "ds", reviewed, {
    ...design,
    spec: "<h3>背景与问题</h3><p>每次导出都要重新选一遍范围。</p><h3>本次实现范围</h3><p>导出当前筛选结果，仅包含本人可见的字段和行。</p><h3>设计文档</h3><p>导出面板交互稿，章节：3.2，版本：V1.0。</p>",
    verify: "选择两个筛选条件后，导出行数与列表一致，文件中没有隐藏字段。",
  });
  add(117, "未读提醒的交互与角标", "ds", reviewed, design);
  add(
    118,
    "筛选面板键盘操作",
    "ds",
    [
      ["设计", "rd", "done", -4],
      ["评审", "ds", "wait", -1],
      ["传递", "rd", "wait", 2],
    ],
    { ...design, openedBy: "dm" },
  );
  add(
    119,
    "申请加入协作空间",
    "dm",
    [
      ["设计", "ds", "done", -2],
      ["评审", "dm", "wait", 1],
      ["传递", "ds", "wait", 3],
    ],
    design,
  );
  add(120, "让新成员快速找到常用视图", "ds", [], {
    type: "requirement",
    source: "user",
    openedBy: "fb",
    feedbackBy: "fb",
    plan: "",
  });
  add(121, "导出失败时保留选择", "ds", [], design);
  add(201, "报表维度汇总", "rm", [["研发", "rm", "doing", 1]]);
  const bugs = [
    {
      id: 81,
      story: 110,
      product: 29,
      project: 107,
      execution: 7,
      severity: 2,
      pri: 2,
      status: "active",
      title: "未读数刷新后未同步",
      openedBy: "fb",
      feedbackBy: "fb",
      assignedTo: "rd",
      openedDate,
      assignedDate,
      deadline: today,
      deleted: false,
    },
  ];
  const visibleProducts = (account) =>
    ["pm", "pj", "rm"].includes(account) ? [29, 30] : [29];
  return {
    visibleProducts,
    team,
    users,
    products,
    projects,
    executions,
    plans,
    stories,
    tasks,
    bugs,
    month,
    links: [[117, 110]],
  };
}
