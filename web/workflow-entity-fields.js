import { createDirectoryPicker } from "./story-batch-fields.js";

function ids(value) {
  return [
    ...new Set(
      value
        .split(/[\s,，、]+/u)
        .map(Number)
        .filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  ];
}

const labelPerson = (item) =>
  `${item.realname}（${item.account}）${item.ambiguous ? " · 重名请核对账号" : ""}`;
const labelStory = (item) => `#${item.id} ${item.title ?? ""}`.trim();

export function buildLegacyWorkflowFields({
  make,
  tool,
  role,
  initial = {},
  options,
  mode,
  template,
}) {
  const handoff = tool === "handoff_story";
  if (!handoff && tool !== "decompose_stories") return;
  if (typeof options?.lifecycleCandidates !== "function") return;

  const fields = new Map();
  const value = (name) => fields.get(name)?.control.value.trim() ?? "";
  const storyIds = () => ids(value("storyIds"));
  const storyId = () => Number(value("storyId"));
  const execution = () => Number(value("execution"));
  const destination = () => ({
    ...(Number(value("feature.product")) > 0
      ? { product: Number(value("feature.product")) }
      : {}),
    ...(Number(value("feature.module")) > 0
      ? { module: Number(value("feature.module")) }
      : {}),
  });
  const subtaskMode = () => !handoff && template?.() === "subtasks";
  let locked = false;

  function request(kind, query, params) {
    return options.lifecycleCandidates("story", {
      operation: tool,
      ...(handoff
        ? { mode: mode?.() || "from_design" }
        : { template: template?.() || "design" }),
      kind,
      query,
      limit: 40,
      ...params,
    });
  }

  function pick(spec, kind, params, extras = {}) {
    const lookup = (item) => item.path ?? item.name ?? item.title ?? item.id;
    const picker = createDirectoryPicker({
      make,
      spec,
      labelOf:
        kind === "person"
          ? labelPerson
          : kind === "story"
            ? labelStory
            : lookup,
      idOf: (item) => String(kind === "person" ? item.account : item.id),
      searchPlaceholder:
        kind === "person" ? "按姓名或账号搜索" : "按名称或编号搜索",
      signature: () =>
        JSON.stringify([handoff ? mode?.() : template?.(), params()]),
      load: ({ query }) => request(kind, query, params()),
      ...extras,
    });
    fields.set(spec.name, picker);
    return picker;
  }

  function control(spec) {
    if (fields.has(spec.name)) return fields.get(spec.name);
    if (handoff) {
      switch (spec.name) {
        case "storyId":
          return pick({ ...spec, label: "待移交需求" }, "story", () => ({}));
        case "receiver":
          return pick(
            { ...spec, label: "研发接收人" },
            "person",
            () => ({
              storyId: storyId(),
              ...(mode?.() === "from_design" ? destination() : {}),
            }),
            {
              when: () => storyId() > 0,
              emptyHint:
                "默认使用目标模块的研发主管。需要调整时从授权目录选择。",
            },
          );
        case "feature.product":
          return pick(spec, "product", () => ({ storyId: storyId() }), {
            when: () => storyId() > 0 && mode?.() === "from_design",
            emptyHint: "默认沿用原需求产品。",
          });
        case "feature.module":
          return pick(
            spec,
            "module",
            () => ({
              storyId: storyId(),
              ...(destination().product === undefined
                ? {}
                : { product: destination().product }),
            }),
            {
              when: () => storyId() > 0 && mode?.() === "from_design",
              emptyHint: "同产品沿用原需求模块。改选产品后请选择目标模块。",
            },
          );
      }
    } else if (spec.name === "storyIds") {
      return pick({ ...spec, label: "待拆解需求" }, "story", () => ({}), {
        multiple: true,
      });
    } else if (spec.name === "execution") {
      return pick(
        { ...spec, label: "所属执行" },
        "execution",
        () => ({ storyIds: storyIds() }),
        {
          when: () => storyIds().length > 0,
          emptyHint: "留空时按协作规则匹配执行。",
        },
      );
    } else if (spec.name.startsWith("assignees.")) {
      return pick(
        spec,
        "person",
        () => ({ storyIds: storyIds(), execution: execution() }),
        {
          when: () => storyIds().length > 0 && execution() > 0,
          emptyHint: "使用默认负责人。若需改选，请先选择执行。",
        },
      );
    } else if (spec.name === "taskId" && role === "RM") {
      const wrapper = make("div", "", "bzt-field is-full");
      const hidden = make("input");
      hidden.type = "hidden";
      hidden.name = spec.name;
      const button = make(
        "button",
        initial.taskId ? "打开父任务详情" : "到工作台选择父任务",
        "btn-secondary",
      );
      button.type = "button";
      button.addEventListener("click", () => {
        if (!locked)
          options.openWorkflowParent?.(Number(hidden.value) || initial.taskId);
      });
      wrapper.append(
        make("span", "在父任务详情选择创建子任务"),
        make("p", "可用性及具体原因以所选父任务详情为准。", "page-sub"),
        hidden,
        button,
      );
      const entry = {
        control: hidden,
        wrapper,
        setLocked: (value) => {
          button.disabled = value;
        },
      };
      fields.set(spec.name, entry);
      return entry;
    }
  }

  return {
    control,
    refresh() {
      for (const picker of fields.values()) picker.refresh?.();
    },
    setLocked(next) {
      locked = next;
      for (const picker of fields.values()) picker.setLocked?.(next);
    },
    reset() {
      for (const picker of fields.values()) picker.reset?.();
    },
    issue() {
      if (subtaskMode())
        return Object.assign(new Error("请在父任务详情查看子任务操作。"), {
          fieldName: "taskId",
        });
      for (const [name, picker] of fields) {
        if (picker.wrapper.hidden || !picker.issue) continue;
        const issue = picker.issue();
        if (issue) return issue;
        if (name !== "storyIds" && picker.value?.() && !picker.verified?.())
          return Object.assign(new Error("请从当前授权目录选择有效对象。"), {
            fieldName: name,
          });
      }
    },
    subtaskMode,
  };
}
