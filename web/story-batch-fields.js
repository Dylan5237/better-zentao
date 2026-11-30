/**
 * Issue #12：需求批量指派与收尾的正式 Meridian 人工交互。
 *
 * 契约：POST /api/lifecycle/story/candidates（经 portal ctx.lifecycleCandidates）：
 * - input.operation = "assign_story" | "close_stories"；
 * - kind = story/person/team/execution，均支持 query 与 limit（1–100，默认 40）；
 * - 服务端只返回当前职责可操作、未关闭的对象；人员按所选需求求许可交集；
 * - 空选不得发起人员查询；需求改选后重新校验并保留仍合法的选择；
 * - 所有候选项文本均不可信，只按文本节点渲染；提交仍由原写入工具预检复检。
 *
 * 本模块只负责把选择器接进 write-views 的既有 fields 机制：
 * 隐藏控件仍名为 storyIds / to / cleanup.scope.team / cleanup.scope.execution，
 * 因此表单草稿、AI draftBridge、预检、W2 确认与回执全部沿用现有实现。
 */

const BATCH_TOOLS = new Set(["assign_story", "close_stories"]);
const MAX_IDS = 100;
const searchDelayMs = 200;
const separator = /[\s,，、;；]+/u;
const storyStatus = {
  draft: "草稿",
  reviewing: "评审中",
  review: "评审中",
  active: "激活",
  changing: "变更中",
  closed: "已关闭",
};
const recipientSourceLabels = {
  team: "模块绑定的团队负责人",
  "module-lead": "模块研发负责人",
  "sole-rm": "唯一授权研发主管",
};

function fieldFailure(message, fieldName) {
  return Object.assign(new Error(message), { fieldName });
}

function idsOf(value) {
  const parts = Array.isArray(value)
    ? value
    : String(value ?? "").split(separator);
  const ids = [];
  for (const part of parts) {
    const id = Number(String(part).trim());
    if (!Number.isSafeInteger(id) || id < 1) continue;
    if (!ids.includes(id)) ids.push(id);
    if (ids.length >= MAX_IDS) break;
  }
  return ids;
}

function idsText(ids) {
  return ids.join(", ");
}

function shorten(text, length = 18) {
  const value = String(text ?? "");
  return value.length > length ? value.slice(0, length) + "…" : value;
}

/**
 * 通用授权目录选择器。handoff_story / decompose_stories 等入口复用同一交互时，
 * 只需提供 load（适配既有 lifecycleCandidates 入参）、labelOf/idOf 与可选 signature。
 */
export function createDirectoryPicker({
  make,
  spec,
  multiple = false,
  presentation = "search",
  searchable = presentation === "search",
  labelOf,
  idOf,
  shortLabel = labelOf,
  describe = labelOf,
  searchLabel = spec.label,
  searchPlaceholder,
  emptyHint = "",
  noResultsHint = emptyHint,
  requiredHint = "",
  selectPlaceholder = "全部",
  defaultOf,
  emptyPolicy,
  emptyDirectoryError = "",
  multipleError = "",
  singleHint = "",
  signature,
  when,
  load: loadDirectory,
}) {
  const wrapper = make(
    "div",
    "",
    `bzt-field${spec.required ? " is-required" : ""} is-full intake-candidate-field story-batch-field`,
  );
  const label = make("span", spec.label);
  const control = make("input");
  control.type = "hidden";
  control.name = spec.name;
  control.focus = () => (search ?? picker)?.focus?.();
  const status = make("span", "", "intake-candidate-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const retry = make("button", "重试", "btn-ghost btn-xs");
  retry.type = "button";
  retry.hidden = true;
  const chips = make(
    "div",
    "",
    multiple
      ? "story-batch-selection row-actions"
      : "story-batch-selection-readonly",
  );
  chips.setAttribute("aria-label", multiple ? "已选需求" : "已选对象");
  wrapper.append(label, control, chips);

  const search =
    searchable || presentation === "search"
      ? make("input", "", "bzt-input intake-candidate-search")
      : undefined;
  if (search) {
    search.type = "search";
    search.name = spec.name + ".search";
    search.maxLength = 100;
    search.placeholder = searchPlaceholder ?? `搜索${spec.label}`;
    search.setAttribute("aria-label", searchLabel);
    wrapper.append(search);
  }

  const picker =
    presentation === "select"
      ? make("select", "", "bzt-input intake-candidate-select")
      : undefined;
  if (picker) {
    picker.name = spec.name + ".picker";
    picker.setAttribute("aria-label", spec.label);
    wrapper.append(picker);
  }

  const list =
    presentation === "search"
      ? make("ul", "", "intake-candidate-results")
      : undefined;
  if (list) {
    list.hidden = true;
    list.setAttribute("aria-label", searchLabel);
    if (multiple) list.setAttribute("aria-multiselectable", "true");
  }
  wrapper.append(status, retry);
  if (list) wrapper.append(list);

  let items = [];
  let known = new Map();
  let knownSignature;
  let selected = [];
  let external = "";
  let query = "";
  let busy = false;
  let error = "";
  let gaps = [];
  let truncated = false;
  let notice = "";
  let seq = 0;
  let loadedSignature;
  let locked = false;
  let timer;
  let lastEmitted = "";
  let verified = new Set();
  let verifying = false;
  let verifySeq = 0;
  let wasHidden = false;
  let defaultEntry;
  let baselineLoaded = false;
  let baselineComplete = false;
  let baselineCount = 0;

  const value = () => control.value.trim();
  const selectedId = () => (selected[0] ? idOf(selected[0]) : "");
  const currentSignature = () =>
    typeof signature === "function" ? String(signature() ?? "") : "";
  const ready = () => (typeof when === "function" ? when() : true);

  function resetBaseline() {
    defaultEntry = undefined;
    baselineLoaded = false;
    baselineComplete = false;
    baselineCount = 0;
  }

  function labelsOf(item) {
    return [item.account, item.realname, item.name, item.path, item.title]
      .filter((entry) => entry !== undefined && entry !== null && entry !== "")
      .map(String);
  }

  function selectedValues() {
    if (multiple) return idsOf(control.value).map(String);
    const current = value();
    return current ? [current] : [];
  }

  function matchVerified(entries, wanted) {
    const byId = entries.find((item) => idOf(item) === wanted);
    if (byId) return byId;
    const byLabel = entries.filter((item) => labelsOf(item).includes(wanted));
    return byLabel.length === 1 ? byLabel[0] : undefined;
  }

  // 预置或 AI 填入的 ID/账号可能不在当前搜索页；逐项精确查询服务端授权目录，
  // 只有完整回读且唯一命中的值才进入 verified，绝不按文本直接放行。
  async function verifySelection() {
    if (locked || !ready() || busy || error || gaps.length) return;
    const signatureNow = currentSignature();
    const wanted = selectedValues().filter((entry) => !verified.has(entry));
    if (!wanted.length) return;
    const run = ++verifySeq;
    verifying = true;
    render();
    try {
      for (const wantedValue of wanted) {
        if (run !== verifySeq || currentSignature() !== signatureNow) return;
        try {
          const result = await loadDirectory({
            query: wantedValue,
            signature: signatureNow,
          });
          if (run !== verifySeq || currentSignature() !== signatureNow) return;
          if (
            !result?.ok ||
            result.completeness !== "complete" ||
            (Array.isArray(result.gaps) && result.gaps.length)
          )
            continue;
          const match = matchVerified(
            Array.isArray(result.items) ? result.items : [],
            wantedValue,
          );
          if (!match) continue;
          const key = idOf(match);
          known.set(key, match);
          verified.add(key);
          if (!multiple) {
            selected = [match];
            external = "";
            if (value() !== key) {
              control.value = key;
              lastEmitted = key;
            }
          }
        } catch {
          // 保持未核验状态并阻止预检，等待重试或人工重新选择。
        }
      }
    } finally {
      if (run === verifySeq) {
        verifying = false;
        render();
      }
    }
  }

  function setStateFromValue() {
    if (multiple) {
      const ids = idsOf(control.value);
      selected = ids.map(
        (id) =>
          selected.find((item) => idOf(item) === String(id)) ??
          known.get(String(id)) ?? { id, title: "" },
      );
      external = "";
      return;
    }
    const next = value();
    if (next === lastEmitted) return;
    if (!next) {
      selected = [];
      external = "";
      return;
    }
    const match = known.get(next);
    if (match) {
      selected = [match];
      external = "";
      return;
    }
    const byLabel = [...known.values()].filter((item) =>
      [item.realname, item.name, item.path, item.title].includes(next),
    );
    if (byLabel.length === 1) {
      selected = [byLabel[0]];
      external = "";
      control.value = idOf(byLabel[0]);
      lastEmitted = control.value;
      return;
    }
    selected = [];
    external = next;
  }

  function announce() {
    if (typeof Event !== "function") return;
    control.dispatchEvent?.(new Event("change", { bubbles: true }));
  }
  function commit(next, item, source = "picker") {
    lastEmitted = next;
    control.value = next;
    notice = "";
    if (multiple) {
      selected = idsOf(next).map(
        (id) => known.get(String(id)) ?? { id, title: "" },
      );
    } else {
      selected = item ? [item] : [];
      external = next && !item ? next : "";
    }
    if (source === "picker") announce();
    render();
  }

  function toggle(item) {
    if (locked) return;
    const id = idOf(item);
    if (multiple) {
      const ids = idsOf(control.value);
      const selecting = !ids.includes(Number(id));
      const next = selecting
        ? [...ids, Number(id)]
        : ids.filter((entry) => String(entry) !== id);
      known.set(id, item);
      if (selecting && !error && !gaps.length) verified.add(id);
      commit(idsText(next));
    } else {
      if (!error && !gaps.length) verified.add(id);
      commit(id, item);
    }
  }

  async function load(nextQuery = query) {
    if (locked || !ready()) return;
    query = nextQuery;
    const run = ++seq;
    const signatureNow = currentSignature();
    busy = true;
    error = "";
    notice = "";
    render();
    let refreshAgain = false;
    try {
      const result = await loadDirectory({ query, signature: signatureNow });
      if (run !== seq) return;
      if (!result || result.ok !== true)
        throw new Error(result?.message || "未取得授权目录。");
      items = Array.isArray(result.items) ? result.items : [];
      truncated = Boolean(result.truncated);
      gaps = (Array.isArray(result.gaps) ? result.gaps : [])
        .map((gap) => gap?.reason || gap?.source)
        .filter(Boolean);
      if (currentSignature() !== signatureNow) {
        refreshAgain = true;
        return;
      }
      loadedSignature = signatureNow;
      if (knownSignature !== signatureNow) {
        known = new Map();
        verified = new Set();
        verifySeq += 1;
        verifying = false;
        knownSignature = signatureNow;
      }
      // 每次完整重读都以本次页面重新建立核验集合；搜索页不重置已确认项。
      if (query === "") verified = new Set();
      for (const item of items) {
        known.set(idOf(item), item);
        // 截断只是数量提示；只有没有 gaps 的完整来源才可作为核验依据。
        if (!error && !gaps.length) verified.add(idOf(item));
      }
      if (query === "") {
        baselineLoaded = true;
        baselineComplete = gaps.length === 0 && !truncated;
        baselineCount = items.length;
        defaultEntry =
          baselineComplete && typeof defaultOf === "function"
            ? defaultOf(result)
            : undefined;
      }
      reconcile();
    } catch (failure) {
      if (run !== seq) return;
      items = [];
      error = failure?.message || "候选目录暂不可用";
      gaps = [];
      if (currentSignature() !== signatureNow) refreshAgain = true;
      else loadedSignature = signatureNow;
    } finally {
      if (run === seq) {
        busy = false;
        render();
        if (refreshAgain) void load(query);
        else if (query === "" && !error && !gaps.length) void verifySelection();
      }
    }
  }

  function reconcile() {
    if (multiple) {
      selected = idsOf(control.value).map(
        (id) => known.get(String(id)) ?? { id, title: "" },
      );
      return;
    }
    const next = value();
    if (!next) {
      selected = [];
      external = "";
      return;
    }
    const match = known.get(next);
    if (match) {
      selected = [match];
      external = "";
      return;
    }
    const byLabel = [...known.values()].filter((item) =>
      [item.realname, item.name, item.path, item.title].includes(next),
    );
    if (byLabel.length === 1) {
      selected = byLabel;
      external = "";
      control.value = idOf(byLabel[0]);
      lastEmitted = control.value;
      return;
    }
    selected = [];
    external = next;
  }

  function refresh() {
    setStateFromValue();
    const signatureNow = currentSignature();
    if (knownSignature !== undefined && signatureNow !== knownSignature) {
      // 依赖变化：旧核验立即作废，但已选值保留；由精确查询重新核验或阻止预检。
      verified = new Set();
      verifySeq += 1;
      verifying = false;
      resetBaseline();
    }
    if (wrapper.hidden) {
      wasHidden = true;
      render();
      return;
    }
    if (wasHidden) {
      // 字段重新可见时重新读取目录，避免沿用切换前已过期的核验结果。
      wasHidden = false;
      loadedSignature = undefined;
      verified = new Set();
      verifySeq += 1;
      verifying = false;
      resetBaseline();
    }
    if (!ready()) {
      if (spec.required && (selected.length || external)) {
        selected = [];
        external = "";
        lastEmitted = "";
        control.value = "";
        loadedSignature = "";
        verified = new Set();
      }
      notice = "";
      render();
      return;
    }
    const signatureChanged = signatureNow !== loadedSignature;
    if (!busy && signatureChanged) {
      void load("");
    } else if (!busy && loadedSignature === undefined) {
      void load("");
    } else if (!busy && !verifying && query === "" && !error && !gaps.length) {
      void verifySelection();
    }
    render();
  }

  function render() {
    const hidden = wrapper.hidden;
    const disabled = locked || hidden || !ready();
    if (busy) wrapper.setAttribute?.("aria-busy", "true");
    else wrapper.removeAttribute?.("aria-busy");
    if (search) search.disabled = disabled;
    if (picker) {
      const selectedValue = picker.value || selectedId() || value();
      const options = [make("option", selectPlaceholder)];
      options[0].value = "";
      const visible = [...items];
      if (
        selectedValue &&
        !visible.some((item) => idOf(item) === selectedValue)
      ) {
        const knownItem = known.get(selectedValue);
        if (knownItem) visible.push(knownItem);
        else
          visible.push({ id: selectedValue, name: `待核对：${selectedValue}` });
      }
      for (const item of visible) {
        const option = make("option", labelOf(item));
        option.value = idOf(item);
        options.push(option);
      }
      picker.replaceChildren(...options);
      picker.value =
        selectedValue &&
        options.some((option) => option.value === selectedValue)
          ? selectedValue
          : "";
      picker.disabled = disabled;
    }
    if (list) {
      list.hidden = hidden || !items.length;
      list.replaceChildren(
        ...items.map((item) => {
          const row = make("li");
          const button = make(
            "button",
            describe(item),
            "intake-candidate-result-btn story-batch-result",
          );
          button.type = "button";
          button.disabled = disabled;
          button.setAttribute(
            "aria-pressed",
            String(
              multiple
                ? idsOf(control.value).includes(Number(idOf(item)))
                : selectedId() === idOf(item),
            ),
          );
          button.addEventListener("click", () => toggle(item));
          button.addEventListener("keydown", (event) => {
            if (event.key === "ArrowUp") {
              event.preventDefault?.();
              search?.focus?.();
            } else if (event.key === "ArrowDown") {
              event.preventDefault?.();
              const rows = [...list.children];
              const row = rows.find((entry) => entry.children.includes(button));
              const index = row ? rows.indexOf(row) : -1;
              rows[index + 1]?.children[0]?.focus?.();
            }
          });
          row.append(button);
          return row;
        }),
      );
    }
    chips.replaceChildren();
    if (multiple) {
      for (const item of selected) {
        const text = item.title
          ? `${shortLabel(item)} · ${shorten(item.title)}`
          : shortLabel(item);
        const chip = make(
          "button",
          text,
          "bzt-badge tone-primary story-batch-chip",
        );
        chip.type = "button";
        chip.disabled = disabled;
        chip.setAttribute(
          "aria-label",
          `移除需求 #${item.id}${item.title ? "：" + item.title : ""}`,
        );
        chip.title = item.title || "";
        chip.addEventListener("click", () => {
          if (locked) return;
          const id = String(item.id);
          commit(
            idsText(
              idsOf(control.value).filter((entry) => String(entry) !== id),
            ),
          );
        });
        chips.append(chip);
      }
    } else {
      const text = selected[0]
        ? `已选：${labelOf(selected[0])}`
        : external
          ? `待核对：${external}`
          : defaultEntry && emptyPolicy === "requireDefault"
            ? `默认：${defaultEntry.label}`
            : "";
      if (text) chips.append(make("span", text, "readonly-muted-note"));
    }
    const unverified = selectedValues().filter((entry) => !verified.has(entry));
    retry.hidden = hidden || !(error || gaps.length || unverified.length);
    retry.disabled = disabled;
    const selectedLabel = multiple
      ? selected.length
        ? `已选 ${selected.length} 条需求。`
        : ""
      : selected[0]
        ? `已从授权目录选择：${labelOf(selected[0])}`
        : external
          ? "接收人未在当前授权目录中，请重新选择。"
          : "";
    const noValue = !value();
    const policyLine =
      emptyPolicy === "requireDefault" && noValue
        ? defaultEntry
          ? `默认接收人：${defaultEntry.label} · 默认来源：${recipientSourceLabels[defaultEntry.source] ?? defaultEntry.source ?? "授权目录"}（授权目录）`
          : baselineLoaded
            ? baselineComplete
              ? baselineCount === 0
                ? emptyDirectoryError
                : baselineCount === 1
                  ? singleHint || "请从授权目录选择唯一合法接收人。"
                  : multipleError || "目标模块存在多个合法接收人，请明确选择。"
              : "候选目录不完整，请重试。"
            : ""
        : "";
    status.textContent = hidden
      ? ""
      : busy
        ? "正在读取候选…"
        : verifying
          ? "正在核验所选对象…"
          : error
            ? `候选目录读取失败：${error}`
            : gaps.length
              ? `候选目录不完整：${gaps.join("、")}，请重试。`
              : unverified.length
                ? multiple
                  ? `有 ${unverified.length} 条所选需求尚未通过授权目录核验，请重试或重新选择。`
                  : "所选对象尚未通过授权目录核验，请重试或重新选择。"
                : policyLine
                  ? policyLine
                  : truncated
                    ? "候选较多，请输入关键词缩小范围。"
                    : notice
                      ? notice
                      : selectedLabel ||
                        (ready() &&
                        loadedSignature === currentSignature() &&
                        !items.length
                          ? noResultsHint
                          : emptyHint);
  }

  function issue() {
    if (!ready())
      return spec.required
        ? fieldFailure(requiredHint || `请选择${spec.label}。`, spec.name)
        : undefined;
    if (busy) return fieldFailure("正在核对候选，请稍候。", spec.name);
    if (verifying) return fieldFailure("正在核验所选对象，请稍候。", spec.name);
    if (error) return fieldFailure(error, spec.name);
    if (gaps.length)
      return fieldFailure(
        `候选目录不完整：${gaps.join("、")}，请重试后再提交。`,
        spec.name,
      );
    if (multiple) {
      const values = selectedValues();
      if (!values.length)
        return spec.required
          ? fieldFailure(requiredHint || `请选择${spec.label}。`, spec.name)
          : undefined;
      if (values.some((entry) => !verified.has(entry)))
        return fieldFailure(
          "所选需求尚未全部通过授权目录核验，请重试或重新选择。",
          spec.name,
        );
      return;
    }
    const current = value();
    if (!current && emptyPolicy === "requireDefault") {
      if (defaultEntry && baselineComplete) return;
      if (!baselineLoaded)
        return fieldFailure("正在读取候选，请稍候。", spec.name);
      if (!baselineComplete)
        return fieldFailure("候选目录不完整，请重试或重新选择。", spec.name);
      if (baselineCount === 0)
        return fieldFailure(
          emptyDirectoryError || "未取得合法的授权接收人。",
          spec.name,
        );
      if (baselineCount === 1)
        return fieldFailure(
          singleHint || "请从授权目录选择唯一合法接收人。",
          spec.name,
        );
      return fieldFailure(
        multipleError || "目标模块存在多个合法接收人，请明确选择。",
        spec.name,
      );
    }
    if (!current)
      return spec.required
        ? fieldFailure(requiredHint || `请选择${spec.label}。`, spec.name)
        : undefined;
    if (!verified.has(current))
      return fieldFailure(
        "所选对象未通过授权目录核验，请重试或重新选择。",
        spec.name,
      );
  }

  retry.addEventListener("click", () => {
    if (locked) return;
    if (!error && !gaps.length) void verifySelection();
    else void load(query);
  });
  if (search) {
    search.addEventListener("keydown", (event) => {
      if (locked) return;
      if (event.key === "ArrowDown" || event.key === "Enter") {
        event.preventDefault?.();
        list?.children[0]?.children[0]?.focus?.();
      } else if (event.key === "Escape") {
        event.preventDefault?.();
        search.value = "";
        void load("");
      }
    });
    search.addEventListener("input", () => {
      if (locked) return;
      clearTimeout(timer);
      render();
      timer = setTimeout(() => void load(search.value.trim()), searchDelayMs);
    });
  }
  if (picker) {
    picker.addEventListener("change", () => {
      if (locked) return;
      const next = picker.value;
      if (!next) {
        commit("", undefined);
        return;
      }
      const item =
        items.find((entry) => idOf(entry) === next) ?? known.get(next);
      if (!item) {
        commit(next, undefined);
        void verifySelection();
        return;
      }
      if (!error && !gaps.length) verified.add(idOf(item));
      commit(next, item);
    });
  }

  return {
    wrapper,
    control,
    refresh,
    issue,
    load,
    setLocked(next) {
      locked = Boolean(next);
      render();
    },
    reset() {
      clearTimeout(timer);
      seq += 1;
      verifySeq += 1;
      items = [];
      known = new Map();
      knownSignature = undefined;
      selected = [];
      external = "";
      query = "";
      busy = false;
      error = "";
      gaps = [];
      truncated = false;
      notice = "";
      loadedSignature = undefined;
      lastEmitted = "";
      verified = new Set();
      verifying = false;
      wasHidden = false;
      resetBaseline();
      control.value = "";
      if (search) search.value = "";
      if (picker) picker.value = "";
      render();
    },
    value,
    verified() {
      const values = selectedValues();
      return (
        !busy &&
        !verifying &&
        !error &&
        !gaps.length &&
        values.length > 0 &&
        values.every((entry) => verified.has(entry))
      );
    },
  };
}

export function buildStoryBatchFields({ make, tool, options, mode }) {
  if (!BATCH_TOOLS.has(tool)) return;

  const pickers = new Map();
  const modeValue = () =>
    typeof mode === "function" ? String(mode() ?? "story") : "story";
  const request = (input) => {
    if (typeof options?.lifecycleCandidates !== "function")
      throw new Error(
        "当前入口无法读取授权目录，请重试；若仍失败，请从正式入口重新打开表单。",
      );
    return options.lifecycleCandidates("story", input);
  };
  const storyValue = () => {
    const story = pickers.get("storyIds");
    return story ? idsOf(story.control.value) : [];
  };

  function storyPicker(spec) {
    return createDirectoryPicker({
      make,
      spec,
      multiple: true,
      labelOf: (item) => `#${item.id}`,
      shortLabel: (item) => `#${item.id}`,
      idOf: (item) => String(item.id),
      describe: (item) =>
        `#${item.id} ${item.title}${storyStatus[item.status] ? " · " + storyStatus[item.status] : item.status ? " · " + item.status : ""}`,
      searchLabel: "搜索可操作需求",
      searchPlaceholder: "输入需求标题或编号搜索",
      emptyHint: "输入标题或编号搜索并选择需求。",
      requiredHint: "请选择至少一条需求。",
      load: ({ query }) =>
        request({ operation: tool, kind: "story", query, limit: 40 }),
    });
  }

  function personPicker(spec) {
    return createDirectoryPicker({
      make,
      spec,
      multiple: false,
      labelOf: (item) => `${item.realname}（${item.account}）`,
      idOf: (item) => String(item.account),
      describe: (item) =>
        `${item.realname}（${item.account}）${item.ambiguous ? " · 重名，请核对账号" : ""}`,
      searchLabel: "搜索可指派成员",
      searchPlaceholder: "输入中文姓名或账号搜索",
      emptyHint: "请先选择需求，再选择接收人。",
      requiredHint: "请从授权目录选择接收人。",
      signature: () => idsText(storyValue()),
      when: () => storyValue().length > 0,
      load: ({ query }) =>
        request({
          operation: "assign_story",
          kind: "person",
          storyIds: storyValue(),
          query,
          limit: 40,
        }),
    });
  }

  function teamPicker(spec) {
    return createDirectoryPicker({
      make,
      spec,
      presentation: "select",
      searchable: false,
      labelOf: (item) => item.name,
      idOf: (item) => String(item.id),
      selectPlaceholder: "全部我负责的团队",
      emptyHint: "可选：仅清理你负责的团队。",
      load: ({ query }) =>
        request({
          operation: "close_stories",
          kind: "team",
          query,
          limit: 40,
        }),
    });
  }

  function executionPicker(spec) {
    return createDirectoryPicker({
      make,
      spec,
      presentation: "select",
      searchable: true,
      labelOf: (item) => item.name,
      idOf: (item) => String(item.id),
      searchLabel: "搜索执行迭代",
      searchPlaceholder: "输入执行名称或编号搜索",
      selectPlaceholder: "全部执行",
      emptyHint: "可选：选择执行缩小清理范围。",
      signature: () => {
        const team = pickers.get("cleanup.scope.team");
        return team ? team.control.value.trim() : "";
      },
      load: ({ query }) => {
        const team = pickers.get("cleanup.scope.team")?.control.value.trim();
        return request({
          operation: "close_stories",
          kind: "execution",
          ...(team ? { team } : {}),
          query,
          limit: 40,
        });
      },
    });
  }

  const factories = {
    storyIds: storyPicker,
    to: personPicker,
    "cleanup.scope.team": teamPicker,
    "cleanup.scope.execution": executionPicker,
  };

  return {
    control(spec) {
      if (!factories[spec.name]) return undefined;
      if (!pickers.has(spec.name))
        pickers.set(spec.name, factories[spec.name](spec));
      return pickers.get(spec.name);
    },
    refresh() {
      if (modeValue() !== "cleanup") pickers.get("storyIds")?.refresh();
      if (tool === "assign_story") pickers.get("to")?.refresh();
      if (modeValue() === "cleanup") {
        pickers.get("cleanup.scope.team")?.refresh();
        pickers.get("cleanup.scope.execution")?.refresh();
      }
    },
    setLocked(value) {
      for (const picker of pickers.values()) picker.setLocked(value);
    },
    reset() {
      for (const picker of pickers.values()) picker.reset();
    },
    issue() {
      if (tool === "close_stories" && modeValue() === "cleanup") {
        for (const name of ["cleanup.scope.team", "cleanup.scope.execution"]) {
          const picker = pickers.get(name);
          if (!picker || picker.wrapper.hidden) continue;
          const issue = picker.issue();
          if (issue) return issue;
        }
        return;
      }
      const story = pickers.get("storyIds");
      if (story && !story.wrapper.hidden) {
        const issue = story.issue();
        if (issue) return issue;
      }
      if (tool === "assign_story") {
        const person = pickers.get("to");
        if (person && !person.wrapper.hidden) return person.issue();
      }
    },
  };
}
