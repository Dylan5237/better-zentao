/**
 * CR-009 §12：提需求四步向导（确定提需方式 → 确定业务归属 → 完善需求内容 → 核对并提交）。
 * - 共享同一 <form>、同一份未提交草稿（draftBridge）与同一 OperationPlan 生命周期；
 * - 复用 Meridian 全局 CSS 变量与组件体系，不引入第二套视觉系统；
 * - 真实查重通过既有 query_stories 能力获取，失败或部分数据时如实标注，绝不伪造“无重复”。
 */

const STEP_META = [
  { step: 1, title: "确定提需方式", short: "提需方式" },
  { step: 2, title: "确定业务归属", short: "业务归属" },
  { step: 3, title: "完善需求内容", short: "需求内容" },
  { step: 4, title: "核对并提交", short: "核对提交" },
];

const MODE_DETAILS = {
  standard: {
    title: "常规提需",
    desc: "为单个产品创建 1 条需求草稿，按所选路径推进。",
  },
  pair: {
    title: "设计态 / 运行态双建",
    desc: "跨两个不同产品各建 1 条配对需求，共享正文并各自匹配计划。",
  },
  crossModule: {
    title: "跨模块提需",
    desc: "提跨模块依赖研发需求，关联触发源需求并由本人作为状态维护人跟进。",
  },
  backfilled: {
    title: "急事先做后补录",
    desc: "已先开工后补建需求草稿，需如实填写实际开工日期，不提前激活。",
  },
};

const CATEGORY_CHOICES = [
  {
    value: "",
    label: "按规范推荐",
    hint: "填写内容后系统给出建议，可随时调整",
  },
  {
    value: "design",
    label: "先设计后研发",
    hint: "先建设计类草稿，评审后移交研发",
  },
  {
    value: "feature",
    label: "直接研发",
    hint: "建研发类草稿，由状态维护人受理推进",
  },
];

const FIELD_STEP = {
  category: 1,
  product: 2,
  module: 2,
  plan: 2,
  version: 2,
  "pair.product": 2,
  "pair.module": 2,
  "pair.plan": 2,
  derivesFrom: 2,
  "backfilled.actualStartedAt": 2,
  maintainer: 2,
  assignTo: 2,
  requirementId: 2,
  title: 3,
  "pair.title": 3,
  feedbackBy: 3,
  "intake.channel": 3,
  "spec.background": 3,
  "spec.scope": 3,
  "spec.notInScope": 3,
  "spec.designRef.doc": 3,
  "spec.designRef.section": 3,
  "spec.designRef.version": 3,
  verify: 3,
  pri: 3,
  "intake.rawText": 3,
};

const MONTH_QUERY_RE =
  /^(?:L3\s+)?(?:\d{4}-(?:0[1-9]|1[0-2])|本月|下月|上月)$/u;

/** 轻量化本地规范推荐预览（口径与 src/domain/templates.ts recommendStoryCategory 一致，最终以服务端 OperationPlan 为准）。 */
export function estimateStoryCategory({
  title,
  background,
  scope,
  crossProduct,
  crossModule,
}) {
  if (crossModule) {
    return {
      value: "feature",
      label: "研发类（直接研发）",
      reason: "跨模块依赖按规范默认归为研发类需求",
    };
  }
  const text = [title, background, scope].filter(Boolean).join("\n");
  if (crossProduct || /跨(?:产品|模块)|多个(?:产品|模块)/u.test(text)) {
    return {
      value: "design",
      label: "设计类（先走设计）",
      reason: "涉及多个产品或模块，建议先走设计评审",
    };
  }
  if (
    /新(?:增)?(?:功能|页面)|交互(?:流程|调整|变更)|流程(?:调整|变更)|(?:需要|待)评审|方案待定/u.test(
      text,
    )
  ) {
    return {
      value: "design",
      label: "设计类（先走设计）",
      reason: "涉及新功能、新页面、流程变更或方案评审",
    };
  }
  return {
    value: "feature",
    label: "研发类（直接研发）",
    reason: "当前描述未显示需另行设计评审，可直接按研发类受理",
  };
}

export function stepForField(fieldName) {
  return FIELD_STEP[fieldName] ?? 3;
}

export function stepTitle(step) {
  return STEP_META.find((item) => item.step === step)?.title ?? "提需求";
}

export function isMonthPlanQuery(value) {
  const trimmed = String(value ?? "").trim();
  return !trimmed || MONTH_QUERY_RE.test(trimmed);
}

/**
 * 装配提需求四步向导 UI，挂载到共享的 <form> 内。
 */
export function buildIntakeWizard({
  make,
  adorn,
  choices,
  getIntakeMode,
  setIntakeMode,
  isLocked,
  locate,
  matchingModule,
  appendFieldInto,
  appendCandidateSelectInto,
  appendCandidateSearchInto,
  appendCandidateVersionInto,
  directoryIssue,
  getCandidateSelection,
  canManageAssignment,
  specByName,
  markManualEdit,
  updateForm,
  onResetForm,
  onStepChange,
  onTriggerPreview,
  onClearPreview,
  hasValidPreview,
  hasActiveReceipt,
  inlineHost,
  call,
  canQuery,
  aiEnabled,
  onOpenStory,
}) {
  let currentStep = 1;
  let switchNoticeText = "";
  let dupSeq = 0;
  let dupSignature = "";

  const root = make("div", "", "intake-wizard");
  const stepperNav = make("nav", "", "intake-stepper-nav");
  stepperNav.setAttribute("aria-label", "提需求步骤");
  const stepperList = make("ol", "", "intake-stepper");
  stepperNav.append(stepperList);

  const stepItems = STEP_META.map((meta) => {
    const li = make("li", "", "intake-stepper-item");
    const button = make("button", "", "intake-stepper-btn");
    button.type = "button";
    button.dataset.wizardStep = String(meta.step);
    const num = make("span", String(meta.step), "intake-stepper-num");
    const textWrap = make("span", "", "intake-stepper-text");
    const title = make("span", meta.title, "intake-stepper-title");
    const summary = make("span", "", "intake-stepper-summary");
    textWrap.append(title, summary);
    button.append(num, textWrap);
    button.addEventListener("click", () => {
      if (isLocked() && meta.step !== 4) return;
      goToStep(meta.step);
    });
    li.append(button);
    stepperList.append(li);
    return { ...meta, li, button, num, summary };
  });

  const panelsHost = make("div", "", "intake-wizard-panels");
  const stepPanels = new Map();
  for (const meta of STEP_META) {
    const panel = make("section", "", "intake-wizard-step");
    panel.dataset.stepPanel = String(meta.step);
    panel.setAttribute("aria-label", `第 ${meta.step} 步：${meta.title}`);
    stepPanels.set(meta.step, panel);
    panelsHost.append(panel);
  }

  // ==================== Step 1: 确定提需方式 ====================
  const step1 = stepPanels.get(1);
  const step1Head = make("div", "", "intake-step-head");
  step1Head.append(
    make("h3", "选择本次提需方式与推进路径"),
    make(
      "p",
      "不同工作方式会动态调整后续必填归属与流转说明，不会额外拆出多余步骤。",
      "intake-step-sub",
    ),
  );
  const switchNotice = make(
    "div",
    "",
    "bzt-alert tone-info intake-switch-notice",
  );
  switchNotice.setAttribute("role", "status");
  switchNotice.hidden = true;

  const modeGroup = make("div", "", "intake-choice-grid");
  modeGroup.setAttribute("role", "radiogroup");
  modeGroup.setAttribute("aria-label", "提需场景");
  const modeButtons = choices.map(([mode, fallbackLabel]) => {
    const info = MODE_DETAILS[mode] ?? { title: fallbackLabel, desc: "" };
    const card = make("button", "", "intake-choice-card");
    card.type = "button";
    card.dataset.intakeMode = mode;
    card.setAttribute("role", "radio");
    const head = make("span", "", "intake-choice-head");
    const title = make("strong", info.title);
    const badge = make("span", "", "bzt-badge");
    badge.hidden = true;
    head.append(title, badge);
    const desc = make("span", info.desc, "intake-choice-desc");
    card.append(head, desc);
    card.addEventListener("click", () => {
      if (isLocked() || mode === getIntakeMode()) return;
      handleModeChange(mode);
    });
    modeGroup.append(card);
    return { mode, card, badge };
  });

  const categoryBlock = make("div", "", "intake-path-block");
  const categoryTitle = make("div", "需求推进路径", "intake-sub-label");
  const categorySegs = make("div", "", "segmented-tabs is-full");
  categorySegs.setAttribute("role", "group");
  categorySegs.setAttribute("aria-label", "需求推进路径");
  const categoryHint = make("p", "", "intake-path-hint");
  const categoryCrossNote = make(
    "p",
    "跨模块依赖按团队规范默认归为研发类（直接研发），由本人作为状态维护人跟进。",
    "intake-path-hint",
  );
  categoryCrossNote.hidden = true;

  // 挂载隐藏的 category 控件到 step1，保持与原 form 契约 100% 一致
  const categoryFieldWrap = make("div", "", "intake-hidden-field");
  appendFieldInto(specByName("category"), categoryFieldWrap);
  const categoryButtons = CATEGORY_CHOICES.map((item) => {
    const btn = make("button", item.label, "seg-tab");
    btn.type = "button";
    btn.dataset.categoryChoice = item.value;
    btn.addEventListener("click", () => {
      if (isLocked()) return;
      const ctrl = locate("category")?.control;
      if (!ctrl || ctrl.value === item.value) return;
      ctrl.value = item.value;
      markManualEdit("category");
      updateForm();
    });
    categorySegs.append(btn);
    return { ...item, btn };
  });
  categoryBlock.append(
    categoryTitle,
    categorySegs,
    categoryHint,
    categoryCrossNote,
    categoryFieldWrap,
  );

  const outcomeNote = make(
    "div",
    "",
    "bzt-alert tone-info intake-outcome-note",
  );
  const outcomeBody = make("div");
  const outcomeTitle = make("strong");
  const outcomeDesc = make("p", "", "alert-sub");
  outcomeBody.append(outcomeTitle, outcomeDesc);
  outcomeNote.append(outcomeBody);
  adorn(outcomeNote, "Info", 15);

  step1.append(step1Head, switchNotice, modeGroup, categoryBlock, outcomeNote);

  // ==================== Step 2: 确定业务归属 ====================
  const step2 = stepPanels.get(2);
  const step2Head = make("div", "", "intake-step-head");
  step2Head.append(
    make("h3", "确定产品、模块与计划排期"),
    make(
      "p",
      "能按目录和规范解析的归属会自动带出并标明，缺失或需调整时再补充。",
      "intake-step-sub",
    ),
  );

  const primaryGroup = make("div", "", "intake-group-box");
  primaryGroup.append(make("div", "主需求业务归属", "intake-group-title"));
  const primaryGrid = make("div", "", "form-grid");
  primaryGroup.append(primaryGrid);
  appendCandidateSelectInto(specByName("product"), "product", primaryGrid, "");
  appendCandidateSelectInto(specByName("module"), "module", primaryGrid, "");
  appendCandidateSelectInto(specByName("plan"), "plan", primaryGrid, "");
  appendCandidateVersionInto(specByName("version"), primaryGrid, "");

  // 自动解析的角色与计划摘要条
  const resolvedStrip = make("div", "", "intake-resolved-strip");
  const resolvedCells = [
    ["归属产品", "待选择"],
    ["计划匹配", "自动匹配本月 L3"],
    ["状态维护人", "按规范带出"],
    ["研发接收人", "按模块配置"],
    ["草稿指派给", "待解析"],
  ].map(([label, initVal]) => {
    const cell = make("div", "", "intake-resolved-cell");
    const k = make("span", label, "intake-resolved-k");
    const v = make("strong", initVal, "intake-resolved-v");
    const tag = make("span", "", "bzt-badge");
    cell.append(k, v, tag);
    resolvedStrip.append(cell);
    return { v, tag };
  });

  // 双建第二组归属
  const pairGroup = make("div", "", "intake-group-box intake-conditional-box");
  pairGroup.append(
    make("div", "配对产品业务归属（第二条需求）", "intake-group-title"),
  );
  const pairGrid = make("div", "", "form-grid");
  pairGroup.append(pairGrid);
  appendCandidateSelectInto(
    specByName("pair.product"),
    "product",
    pairGrid,
    "pair.",
  );
  appendCandidateSelectInto(
    specByName("pair.module"),
    "module",
    pairGrid,
    "pair.",
  );
  appendCandidateSelectInto(specByName("pair.plan"), "plan", pairGrid, "pair.");

  const pairSameProductWarn = make(
    "p",
    "双建配对需求须属于两个不同的产品，请重新选择配对产品。",
    "field-warn",
  );
  pairSameProductWarn.hidden = true;
  const pairPlanWarn = make(
    "p",
    "主需求已指定具体计划，请为配对产品同步指定对应计划，避免配对需求静默归入本月。",
    "field-warn",
  );
  pairPlanWarn.hidden = true;
  const pairDefaults = make("p", "", "intake-inline-hint");
  pairGroup.append(pairDefaults, pairSameProductWarn, pairPlanWarn);

  // 跨模块触发源
  const crossGroup = make("div", "", "intake-group-box intake-conditional-box");
  crossGroup.append(make("div", "跨模块追溯信息", "intake-group-title"));
  const crossGrid = make("div", "", "form-grid");
  appendCandidateSearchInto(specByName("derivesFrom"), "story", crossGrid);
  crossGroup.append(crossGrid);

  // 补录实际开工日期
  const backfillGroup = make(
    "div",
    "",
    "intake-group-box intake-conditional-box",
  );
  backfillGroup.append(
    make("div", "补录事实信息（需人工如实填写）", "intake-group-title"),
  );
  const backfillGrid = make("div", "", "form-grid");
  appendFieldInto(specByName("backfilled.actualStartedAt"), backfillGrid);
  backfillGroup.append(backfillGrid);

  // 高级归属覆盖（折叠）
  const step2Advanced = make("details", "", "intake-advanced-details");
  step2Advanced.append(
    make("summary", "按需指定维护人、指派对象或关联用户需求"),
  );
  const step2AdvGrid = make("div", "", "form-grid");
  if (canManageAssignment !== false) {
    appendCandidateSearchInto(specByName("maintainer"), "person", step2AdvGrid);
    appendCandidateSearchInto(specByName("assignTo"), "person", step2AdvGrid);
  } else {
    step2Advanced.append(
      make(
        "p",
        "状态维护人与指派对象由服务端按模块规范自动推断，本职责不可手工指定。",
        "intake-inline-hint",
      ),
    );
  }
  appendCandidateSearchInto(
    specByName("requirementId"),
    "requirement",
    step2AdvGrid,
  );
  step2Advanced.append(step2AdvGrid);

  step2.append(
    step2Head,
    primaryGroup,
    resolvedStrip,
    pairGroup,
    crossGroup,
    backfillGroup,
    step2Advanced,
  );

  // ==================== Step 3: 完善需求内容 ====================
  const step3 = stepPanels.get(3);
  const step3Head = make("div", "", "intake-step-head");
  step3Head.append(
    make("h3", "完善需求内容与验收标准"),
    make(
      "p",
      aiEnabled
        ? "可手动编写，也可展开右侧 AI 助手原位辅助补全；手写字段始终受保护。"
        : "请填写清晰的需求标题、本次实现范围与可测量的验收标准。",
      "intake-step-sub",
    ),
  );

  const contentGrid = make("div", "", "form-grid");
  appendFieldInto(specByName("title"), contentGrid);
  appendFieldInto(specByName("pair.title"), contentGrid);
  appendCandidateSearchInto(specByName("feedbackBy"), "person", contentGrid, {
    external: true,
    placeholder: "内部人员可搜索姓名/账号；外部反馈者可直接输入原文",
  });
  appendFieldInto(specByName("intake.channel"), contentGrid);
  appendFieldInto(specByName("spec.background"), contentGrid);
  appendFieldInto(specByName("spec.scope"), contentGrid);
  appendFieldInto(specByName("verify"), contentGrid);

  const pairShareNote = make(
    "p",
    "双建默认共享背景、实现范围与验收标准；如需区分两条需求标题，可填写上方「配对需求标题」。",
    "intake-inline-hint",
  );
  pairShareNote.hidden = true;

  // 实时规范推荐确认条（仅当 category === "" 时在内容区展示，不强制返回第 1 步）
  const recBox = make("div", "", "intake-recommend-bar");
  const recText = make("div", "", "intake-recommend-text");
  const recActions = make("div", "", "intake-recommend-actions");
  const btnPickDesign = make("button", "改为先走设计", "btn-secondary btn-xs");
  btnPickDesign.type = "button";
  btnPickDesign.addEventListener("click", () => {
    if (isLocked()) return;
    locate("category").control.value = "design";
    markManualEdit("category");
    updateForm();
  });
  const btnPickFeature = make("button", "改为直接研发", "btn-secondary btn-xs");
  btnPickFeature.type = "button";
  btnPickFeature.addEventListener("click", () => {
    if (isLocked()) return;
    locate("category").control.value = "feature";
    markManualEdit("category");
    updateForm();
  });
  recActions.append(btnPickDesign, btnPickFeature);
  recBox.append(recText, recActions);

  const missingSectionWarn = make(
    "p",
    "已填写设计文档名称但未注明章节，请补充章节编号或标题。",
    "field-warn",
  );
  missingSectionWarn.hidden = true;

  const step3Advanced = make("details", "", "intake-advanced-details");
  step3Advanced.append(
    make("summary", "按需补充排除边界、设计引用、优先级或反馈原话"),
  );
  const step3AdvGrid = make("div", "", "form-grid");
  appendFieldInto(specByName("spec.notInScope"), step3AdvGrid);
  appendFieldInto(specByName("spec.designRef.doc"), step3AdvGrid);
  appendFieldInto(specByName("spec.designRef.section"), step3AdvGrid);
  appendFieldInto(specByName("spec.designRef.version"), step3AdvGrid);
  appendFieldInto(specByName("pri"), step3AdvGrid);
  appendFieldInto(specByName("intake.rawText"), step3AdvGrid);
  step3Advanced.append(step3AdvGrid);

  step3.append(
    step3Head,
    contentGrid,
    pairShareNote,
    recBox,
    missingSectionWarn,
    step3Advanced,
  );

  // ==================== Step 4: 核对并提交 ====================
  const step4 = stepPanels.get(4);
  const step4Head = make("div", "", "intake-step-head");
  step4Head.append(
    make("h3", "核对创建内容并确认提交"),
    make(
      "p",
      "系统已基于真实业务规则生成操作预检与查重参考；需您本人勾选确认后才会写入禅道。",
      "intake-step-sub",
    ),
  );

  const validationBox = make("div", "", "intake-validation-box");
  validationBox.hidden = true;
  let visibleIssues = [];

  const staleNotice = make(
    "div",
    "",
    "bzt-alert tone-warn intake-stale-notice",
  );
  const staleMsg = make(
    "span",
    "前序草稿已修改，旧预览已失效，请重新生成核对预览后再提交。",
  );
  const retryPreviewBtn = make("button", "重新核对预览", "btn-primary btn-xs");
  retryPreviewBtn.type = "button";
  retryPreviewBtn.addEventListener("click", () => {
    void enterReviewStep(true);
  });
  staleNotice.append(staleMsg, retryPreviewBtn);
  staleNotice.hidden = true;

  const dupBox = make("section", "", "intake-dup-box");
  const dupHead = make("div", "", "intake-dup-head");
  const dupTitle = make("strong", "同产品相似需求查重参考");
  const dupBadge = make("span", "待检索", "bzt-badge");
  dupHead.append(dupTitle, dupBadge);
  const dupBody = make("div", "", "intake-dup-body");
  dupBox.append(dupHead, dupBody);

  const reviewHost = make("div", "", "intake-review-host");
  if (inlineHost) reviewHost.append(inlineHost);

  step4.append(step4Head, staleNotice, dupBox, reviewHost);

  // ==================== 统一底部导航条 ====================
  const footer = make("div", "", "form-footer-bar intake-wizard-footer");
  const footerLeft = make("div", "", "intake-footer-left");
  const prevBtn = make("button", "上一步", "btn-secondary");
  prevBtn.type = "button";
  prevBtn.addEventListener("click", () => {
    if (isLocked() || currentStep <= 1) return;
    goToStep(currentStep - 1);
  });
  const resetBtn = make("button", "清空草稿", "btn-ghost btn-sm");
  resetBtn.type = "button";
  resetBtn.addEventListener("click", () => {
    if (isLocked()) return;
    switchNoticeText = "";
    onResetForm();
    goToStep(1);
  });
  footerLeft.append(prevBtn, resetBtn);

  const footerNote = make("span", "", "form-footer-note");
  const nextBtn = make("button", "下一步", "btn-primary");
  nextBtn.type = "button";
  nextBtn.addEventListener("click", () => {
    if (isLocked()) return;
    if (currentStep === 2) {
      const issues = validateStep(2);
      if (issues.length) {
        showStepValidation(issues);
        return;
      }
      goToStep(3);
      return;
    }
    if (currentStep === 3) {
      const issues = [...validateStep(2), ...validateStep(3)];
      if (issues.length) {
        showStepValidation(issues);
        return;
      }
      goToStep(4);
      return;
    }
    if (currentStep < 4) goToStep(currentStep + 1);
  });

  footer.append(footerLeft, footerNote, nextBtn);
  root.append(stepperNav, validationBox, panelsHost, footer);

  // ==================== 核心业务与状态辅助 ====================
  function clearFields(names) {
    const cleared = [];
    for (const name of names) {
      const entry = locate(name);
      if (!entry) continue;
      if (String(entry.control.value ?? "").trim()) {
        cleared.push(entry.spec.label);
        entry.control.value = "";
      }
    }
    return cleared;
  }

  function handleModeChange(nextMode) {
    const prevMode = getIntakeMode();
    const cleaned = [];
    if (prevMode === "pair" && nextMode !== "pair") {
      cleaned.push(
        ...clearFields([
          "pair.product",
          "pair.module",
          "pair.plan",
          "pair.title",
        ]),
      );
    }
    if (prevMode === "crossModule" && nextMode !== "crossModule") {
      cleaned.push(...clearFields(["derivesFrom"]));
    }
    if (prevMode === "backfilled" && nextMode !== "backfilled") {
      cleaned.push(...clearFields(["backfilled.actualStartedAt"]));
    }
    setIntakeMode(nextMode);
    const label = MODE_DETAILS[nextMode]?.title ?? nextMode;
    switchNoticeText = cleaned.length
      ? `已切换为「${label}」，仅清理了不再适用的字段（${cleaned.join("、")}），已填写的标题与正文已保留。`
      : `已切换为「${label}」，已有草稿内容已保留。`;
    onClearPreview?.();
    updateForm();
  }

  function validateStep(step) {
    const mode = getIntakeMode();
    const issues = [];
    const val = (name) => String(locate(name)?.control.value ?? "").trim();
    // 目录候选错误按字段自身所在步骤归类，避免第三步的反馈者候选把用户送回第二步。
    const directory = directoryIssue?.();
    if (directory && stepForField(directory.fieldName) === step)
      issues.push({
        step,
        field: directory.fieldName,
        message: directory.message,
      });

    if (step === 2) {
      if (!val("product"))
        issues.push({
          step: 2,
          field: "product",
          message: "请选择归属产品",
        });
      if (!val("module"))
        issues.push({
          step: 2,
          field: "module",
          message: "请选择功能模块",
        });
      if (mode === "pair") {
        if (!val("pair.product"))
          issues.push({
            step: 2,
            field: "pair.product",
            message: "请选择配对产品",
          });
        if (!val("pair.module"))
          issues.push({
            step: 2,
            field: "pair.module",
            message: "请选择配对模块",
          });
        const p1 = matchingModule("")?.product.id ?? val("product");
        const p2 = matchingModule("pair.")?.product.id ?? val("pair.product");
        if (p1 && p2 && String(p1) === String(p2)) {
          issues.push({
            step: 2,
            field: "pair.product",
            message: "配对产品须与主产品不同",
          });
        }
        if (
          val("plan") &&
          !isMonthPlanQuery(val("plan")) &&
          !val("pair.plan") &&
          !getCandidateSelection("pair.").resolve?.plan
        ) {
          issues.push({
            step: 2,
            field: "pair.plan",
            message: "主需求已指定具体计划，请同时指定配对产品的计划",
          });
        }
      }
      if (mode === "backfilled" && !val("backfilled.actualStartedAt")) {
        issues.push({
          step: 2,
          field: "backfilled.actualStartedAt",
          message: "补录模式必须如实填写研发实际开始日期",
        });
      }
    }

    if (step === 3) {
      if (!val("title"))
        issues.push({ step: 3, field: "title", message: "请填写需求标题" });
      if (!val("spec.scope"))
        issues.push({
          step: 3,
          field: "spec.scope",
          message: "请写清本次实现范围",
        });
      if (!val("verify"))
        issues.push({
          step: 3,
          field: "verify",
          message: "请填写可验证的验收标准",
        });
      if (val("spec.designRef.doc") && !val("spec.designRef.section")) {
        issues.push({
          step: 3,
          field: "spec.designRef.section",
          message: "填写了设计文档名称，请补充对应章节",
        });
      }
    }
    return issues;
  }

  function focusVisibleField(fieldName, targetStep) {
    const entry = locate(fieldName);
    if (!entry) return;
    if (entry.spec.advanced) {
      if (targetStep === 2) step2Advanced.open = true;
      if (targetStep === 3) step3Advanced.open = true;
    }
    entry.wrapper.scrollIntoView?.({ block: "nearest" });
    (entry.focusControl ?? entry.control).focus?.();
  }

  function showStepValidation(issues) {
    if (!issues.length) return;
    const first = issues[0];
    if (first.step !== currentStep) {
      goToStep(first.step, { skipAutoPreview: true });
    }
    renderValidationBox(issues);
    focusVisibleField(first.field, first.step);
  }

  function renderValidationBox(issues) {
    // 输入时保留仍有效的“去填写”按钮及焦点，只在错误列表变化时更新。
    if (
      visibleIssues.length === issues.length &&
      visibleIssues.every(
        (item, i) =>
          item.field === issues[i].field && item.message === issues[i].message,
      )
    )
      return;
    for (const { field } of visibleIssues) {
      const entry = locate(field);
      if (!entry) continue;
      entry.wrapper.classList?.remove?.("is-invalid");
      (entry.focusControl ?? entry.control).removeAttribute?.("aria-invalid");
    }
    visibleIssues = issues;
    validationBox.replaceChildren();
    if (!issues.length) {
      validationBox.hidden = true;
      return;
    }
    validationBox.hidden = false;
    const alert = make("div", "", "bzt-alert tone-warn");
    const body = make("div", "", "intake-validation-body");
    body.append(make("strong", "尚有必填项待完善，补齐后即可生成核对预览："));
    const list = make("ul", "", "intake-validation-list");
    for (const item of issues) {
      const entry = locate(item.field);
      if (entry) {
        entry.wrapper.classList?.add?.("is-invalid");
        (entry.focusControl ?? entry.control).setAttribute?.(
          "aria-invalid",
          "true",
        );
      }
      const li = make("li");
      li.append(make("span", `第 ${item.step} 步 · ${item.message}`));
      const jump = make("button", "去填写", "btn-ghost btn-xs");
      jump.type = "button";
      jump.addEventListener("click", () => {
        goToStep(item.step, { skipAutoPreview: true });
        focusVisibleField(item.field, item.step);
      });
      li.append(jump);
      list.append(li);
    }
    body.append(list);
    alert.append(body);
    adorn(alert, "TriangleAlert", 16);
    validationBox.append(alert);
  }

  async function runDuplicateCheck(force = false) {
    const productEntry = matchingModule("");
    const rawProduct = String(locate("product")?.control.value ?? "").trim();
    const productId =
      productEntry?.product.id ??
      (/^\d+$/u.test(rawProduct) ? Number(rawProduct) : undefined);
    const title = String(locate("title")?.control.value ?? "").trim();
    const sig = `${productId ?? ""}|${title}`;
    if (!force && sig === dupSignature) return;
    dupSignature = sig;
    dupBody.replaceChildren();

    if (!canQuery || typeof call !== "function") {
      dupBadge.textContent = "未启用";
      dupBadge.className = "bzt-badge";
      dupBody.append(
        make(
          "p",
          "当前职责未开放需求查询权限，跳过自动查重参考。",
          "intake-step-sub",
        ),
      );
      return;
    }
    if (!productId || !title) {
      dupBadge.textContent = "待归属";
      dupBadge.className = "bzt-badge";
      dupBody.append(
        make(
          "p",
          "选择已知产品并填写需求标题后，自动检索同产品相似需求。",
          "intake-step-sub",
        ),
      );
      return;
    }

    const reqId = ++dupSeq;
    dupBadge.textContent = "检索中…";
    dupBadge.className = "bzt-badge tone-primary";
    dupBody.append(make("p", "正在检索同产品既有需求…", "intake-step-sub"));

    try {
      const keyword = title.slice(0, 12);
      const res = await call("query_stories", {
        product: String(productId),
        keyword,
        limit: 5,
      });
      if (reqId !== dupSeq) return;
      dupBody.replaceChildren();
      const items = Array.isArray(res?.data?.items) ? res.data.items : [];
      const partial = res?.completeness === "partial";
      if (items.length > 0) {
        dupBadge.textContent = `发现 ${items.length} 条相似${partial ? "（部分数据）" : ""}`;
        dupBadge.className = "bzt-badge tone-warn";
        const ul = make("ul", "", "intake-dup-list");
        for (const item of items.slice(0, 5)) {
          const li = make("li", "", "intake-dup-item");
          const meta = make("div", "", "intake-dup-meta");
          meta.append(
            make("span", `#${item.id}`, "mono req-id"),
            make("span", item.title || "(无标题)", "intake-dup-title"),
          );
          if (item.status) meta.append(make("span", item.status, "bzt-badge"));
          li.append(meta);
          if (onOpenStory && typeof item.id === "number") {
            const viewBtn = make("button", "查看", "btn-ghost btn-xs");
            viewBtn.type = "button";
            viewBtn.addEventListener("click", () => onOpenStory(item.id));
            li.append(viewBtn);
          }
          ul.append(li);
        }
        dupBody.append(ul);
      } else if (partial) {
        dupBadge.textContent = "部分数据";
        dupBadge.className = "bzt-badge tone-warn";
        dupBody.append(
          make(
            "p",
            "部分需求数据未读取，暂无法确认是否存在重复需求，请人工留意。",
            "intake-step-sub",
          ),
        );
      } else {
        dupBadge.textContent = "未发现重复";
        dupBadge.className = "bzt-badge tone-success";
        dupBody.append(
          make(
            "p",
            `在「${productEntry?.product.name ?? `产品 #${productId}`}」中未检出标题相近的既有需求。`,
            "intake-step-sub",
          ),
        );
      }
    } catch (err) {
      if (reqId !== dupSeq) return;
      dupBody.replaceChildren();
      dupBadge.textContent = "查重失败";
      dupBadge.className = "bzt-badge tone-warn";
      dupBody.append(
        make(
          "p",
          `查重服务暂不可用（${err?.message || "查询失败"}），不影响核对操作预览。`,
          "intake-step-sub",
        ),
      );
    }
  }

  async function enterReviewStep(force = false) {
    if (hasActiveReceipt()) return;
    const issues = [...validateStep(2), ...validateStep(3)];
    renderValidationBox(issues);
    if (issues.length) {
      staleNotice.hidden = true;
      return;
    }
    staleNotice.hidden = true;
    void runDuplicateCheck(force);
    if (force || !hasValidPreview()) {
      await onTriggerPreview();
    }
  }

  function goToStep(step, opts = {}) {
    const clamped = Math.max(1, Math.min(4, step));
    const changed = currentStep !== clamped;
    currentStep = clamped;
    sync();
    if (changed) onStepChange?.();
    if (changed && opts.focus !== false) {
      // 键盘步进后把焦点移到新步骤标题，避免停留在页面底部的“下一步”按钮。
      const panel = stepPanels.get(currentStep);
      const heading = panel?.querySelector?.("h3");
      if (heading) {
        heading.setAttribute("tabindex", "-1");
        heading.focus?.();
      }
    }
    if (currentStep === 4 && !opts.skipAutoPreview) {
      void enterReviewStep(false);
    }
  }

  function jumpToField(fieldName) {
    const target = stepForField(fieldName);
    goToStep(target, { skipAutoPreview: true });
    const entry = locate(fieldName);
    if (entry && entry.spec.advanced) {
      if (target === 2) step2Advanced.open = true;
      if (target === 3) step3Advanced.open = true;
    }
  }

  function sync() {
    const mode = getIntakeMode();
    const cat = locate("category")?.control.value ?? "";
    const locked = isLocked();
    const step2Issues = validateStep(2);
    const step3Issues = validateStep(3);
    const step2Done = step2Issues.length === 0;
    const step3Done = step3Issues.length === 0;

    // 1. 顶部四步进度条
    const entry1 = matchingModule("");
    const entry2 = matchingModule("pair.");
    const selection = getCandidateSelection("");
    const resolved = selection.resolve;
    const selectedProduct = selection.product?.name ?? entry1?.product?.name;
    const selectedModule = selection.module?.path ?? entry1?.module?.path;
    const modeTitle = MODE_DETAILS[mode]?.title ?? mode;
    const catShort =
      cat === "design"
        ? "先走设计"
        : cat === "feature"
          ? "直接研发"
          : "规范推荐";
    const stepSummaries = {
      1: `${modeTitle} · ${catShort}`,
      2: step2Done
        ? mode === "pair"
          ? `${selectedProduct ?? locate("product").control.value} + ${entry2?.product?.name ?? locate("pair.product").control.value}`
          : `${selectedProduct ?? locate("product").control.value} / ${selectedModule ?? locate("module").control.value}`
        : "待选产品与模块",
      3: step3Done
        ? locate("title").control.value.trim().slice(0, 14) || "已填写"
        : "待补标题/范围/验收",
      4: hasActiveReceipt()
        ? "已生成回执"
        : hasValidPreview()
          ? "待勾选确认"
          : "待核对预览",
    };

    for (const item of stepItems) {
      const isCurrent = item.step === currentStep;
      const isDone =
        (item.step === 1 && currentStep > 1) ||
        (item.step === 2 && step2Done && currentStep !== 2) ||
        (item.step === 3 && step3Done && currentStep !== 3) ||
        (item.step === 4 && hasActiveReceipt());
      item.li.className = `intake-stepper-item${isCurrent ? " is-current" : ""}${isDone ? " is-done" : ""}`;
      item.button.setAttribute("aria-current", isCurrent ? "step" : "false");
      item.button.disabled = locked && item.step !== 4;
      item.num.textContent = isDone ? "✓" : String(item.step);
      item.summary.textContent = stepSummaries[item.step];
      item.summary.hidden = hasActiveReceipt() && item.step < 4;
    }

    for (const [step, panel] of stepPanels.entries()) {
      panel.hidden = step !== currentStep;
    }

    // 2. Step 1 状态
    switchNotice.hidden = !switchNoticeText;
    switchNotice.textContent = switchNoticeText;
    for (const { mode: m, card, badge } of modeButtons) {
      const selected = m === mode;
      card.classList.toggle("is-active", selected);
      card.setAttribute("aria-checked", String(selected));
      card.disabled = locked;
      badge.hidden = !selected;
      badge.textContent = "已选";
      badge.className = "bzt-badge tone-primary";
    }
    const isCross = mode === "crossModule";
    categoryCrossNote.hidden = !isCross;
    for (const item of categoryButtons) {
      const selected = item.value === cat;
      item.btn.className = selected ? "seg-tab is-active" : "seg-tab";
      item.btn.setAttribute("aria-pressed", String(selected));
      item.btn.disabled = locked;
    }
    const activeCat =
      CATEGORY_CHOICES.find((c) => c.value === cat) ?? CATEGORY_CHOICES[0];
    categoryHint.textContent = activeCat.hint;

    if (mode === "pair") {
      outcomeTitle.textContent = `预计创建：2 条跨产品配对草稿需求（${catShort}）`;
      outcomeDesc.textContent =
        "两条需求分别落入不同产品并各自匹配 L3 计划，共享背景/范围/验收标准，默认草稿状态，不自动激活或指派研发。";
    } else if (mode === "crossModule") {
      outcomeTitle.textContent = "预计创建：1 条跨模块依赖草稿需求（研发类）";
      outcomeDesc.textContent =
        "关联触发源需求，默认由您本人作为状态维护人推进，研发接收人按目标模块带出，不提前激活。";
    } else if (mode === "backfilled") {
      outcomeTitle.textContent = `预计创建：1 条后补录草稿需求（${catShort}）`;
      outcomeDesc.textContent =
        "记录研发实际开工日期，按草稿受理并交由模块设计主管确认，不提前激活或跳过评审。";
    } else {
      outcomeTitle.textContent = `预计创建：1 条常规草稿需求（${catShort}）`;
      outcomeDesc.textContent =
        cat === "design"
          ? "先创建设计类草稿，评审通过后再由移交流程生成研发需求。"
          : cat === "feature"
            ? "创建研发类草稿，由状态维护人受理推进，不默认激活或直接指派研发。"
            : "内容填写完成后按规范给出类别建议，最终以第 4 步操作预检为准。";
    }

    // 3. Step 2 条件区块与自动解析摘要
    pairGroup.hidden = mode !== "pair";
    crossGroup.hidden = mode !== "crossModule";
    backfillGroup.hidden = mode !== "backfilled";

    const rawProduct = locate("product").control.value.trim();
    const rawPlan = locate("plan")?.control.value.trim() ?? "";
    const rawPairPlan = locate("pair.plan")?.control.value.trim() ?? "";
    const [cellProduct, cellPlan, cellMaintainer, cellReceiver, cellAssignee] =
      resolvedCells;
    cellProduct.v.textContent =
      selection.product?.name ??
      entry1?.product?.name ??
      (rawProduct || "待选择");
    cellProduct.tag.textContent = selection.product
      ? "目录已选"
      : rawProduct
        ? "已填写"
        : "待补充";
    if (selection.plan) {
      cellPlan.v.textContent = selection.plan.title;
      cellPlan.tag.textContent = "手动指定";
    } else if (resolved?.plan) {
      cellPlan.v.textContent = resolved.plan.title;
      cellPlan.tag.textContent = "服务端已解析";
    } else if (resolved?.planState === "missing") {
      cellPlan.v.textContent = "待挂接（所选月份无 L3 计划）";
      cellPlan.tag.textContent = "待挂接";
    } else if (rawPlan) {
      cellPlan.v.textContent = "已指定候选计划";
      cellPlan.tag.textContent = "已指定";
    } else {
      cellPlan.v.textContent = "自动匹配本月 L3 计划";
      cellPlan.tag.textContent = "待解析";
    }
    const explicitMaintainer = locate("maintainer")?.control.value.trim();
    cellMaintainer.v.textContent =
      explicitMaintainer || resolved?.maintainer || "待解析";
    cellMaintainer.tag.textContent = explicitMaintainer
      ? "手动指定"
      : resolved?.maintainer
        ? resolved.maintainerSource === "self"
          ? "按规则取当前账号"
          : "按模块设计主管"
        : "待解析";
    cellReceiver.v.textContent =
      resolved?.receiver ?? (resolved ? "未配置研发接收人" : "待解析");
    cellReceiver.tag.textContent = resolved?.receiver
      ? "按模块研发主管"
      : "待解析";

    const explicitAssignee = locate("assignTo")?.control.value.trim();
    cellAssignee.v.textContent =
      explicitAssignee || explicitMaintainer || resolved?.assignTo || "待解析";
    cellAssignee.tag.textContent = explicitAssignee
      ? "手动指定"
      : resolved || explicitMaintainer
        ? "随状态维护人"
        : "待解析";
    if (mode === "pair") {
      const p1 = entry1?.product.id ?? rawProduct;
      const p2 =
        entry2?.product.id ?? locate("pair.product").control.value.trim();
      pairSameProductWarn.hidden = !(p1 && p2 && String(p1) === String(p2));
      pairPlanWarn.hidden = !(
        rawPlan &&
        !isMonthPlanQuery(rawPlan) &&
        !rawPairPlan &&
        !getCandidateSelection("pair.").resolve?.plan
      );
      const paired = getCandidateSelection("pair.");
      const route = paired.resolve;
      pairDefaults.textContent = route
        ? `配对计划：${route.plan?.title ?? "所选月份无匹配"} · 状态维护人：${route.maintainer ?? "未配置"} · 草稿指派给：${route.assignTo ?? "未配置"} · 研发接收人：${route.receiver ?? "未配置"}`
        : "请选择配对产品和模块以解析归属。";
    } else {
      pairSameProductWarn.hidden = true;
      pairPlanWarn.hidden = true;
    }

    // 4. Step 3 实时规范推荐与提示
    pairShareNote.hidden = mode !== "pair";
    const titleVal = locate("title").control.value.trim();
    const bgVal = locate("spec.background").control.value.trim();
    const scopeVal = locate("spec.scope").control.value.trim();
    if (cat === "") {
      recBox.hidden = false;
      if (titleVal || scopeVal) {
        const rec = estimateStoryCategory({
          title: titleVal,
          background: bgVal,
          scope: scopeVal,
          crossProduct: mode === "pair",
          crossModule: mode === "crossModule",
        });
        recText.textContent = `按当前内容规范推荐：${rec.label}（${rec.reason}），可直接确认或调整，无需返回第一步。`;
      } else {
        recText.textContent =
          "当前为「按规范推荐」：填写标题与实现范围后，系统将实时给出设计类 / 研发类建议。";
      }
    } else {
      recBox.hidden = true;
    }
    const docVal = locate("spec.designRef.doc").control.value.trim();
    const secVal = locate("spec.designRef.section").control.value.trim();
    missingSectionWarn.hidden = !docVal || Boolean(secVal);

    // 5. Step 4 过期与按钮状态；在步骤 2/3 时若仍有未消除的校验提示且当前步已通过则自动收起
    const reviewingReceipt = currentStep === 4 && hasActiveReceipt();
    step4Head.hidden = reviewingReceipt;
    dupBox.hidden = reviewingReceipt;
    if (reviewingReceipt) {
      renderValidationBox([]);
      staleNotice.hidden = true;
    } else if (currentStep === 4) {
      renderValidationBox([...step2Issues, ...step3Issues]);
      staleNotice.hidden =
        !step2Done ||
        !step3Done ||
        hasValidPreview() ||
        hasActiveReceipt() ||
        locked;
    } else {
      staleNotice.hidden = true;
      if (!validationBox.hidden)
        renderValidationBox(
          currentStep === 2
            ? step2Issues
            : currentStep === 3
              ? step3Issues
              : [],
        );
    }

    // 6. 底部导航条
    prevBtn.hidden = currentStep === 1;
    prevBtn.disabled = locked;
    resetBtn.hidden = currentStep === 4 && hasActiveReceipt();
    resetBtn.disabled = locked;
    if (currentStep === 1) {
      footerNote.textContent = "第 1 / 4 步 · 可随时返回修改，草稿自动保留";
      nextBtn.hidden = false;
      nextBtn.textContent = "下一步：确定业务归属";
      nextBtn.disabled = locked;
    } else if (currentStep === 2) {
      footerNote.textContent = step2Done
        ? "第 2 / 4 步 · 业务归属已就绪"
        : "第 2 / 4 步 · 请先补齐必填归属字段";
      nextBtn.hidden = false;
      nextBtn.textContent = "下一步：完善需求内容";
      nextBtn.disabled = locked;
    } else if (currentStep === 3) {
      footerNote.textContent = step3Done
        ? "第 3 / 4 步 · 内容已完备，下一步进入真实核对与查重"
        : "第 3 / 4 步 · 补齐标题、实现范围与验收标准";
      nextBtn.hidden = false;
      nextBtn.textContent = "下一步：核对并提交";
      nextBtn.disabled = locked;
    } else {
      footerNote.textContent = hasActiveReceipt()
        ? "第 4 / 4 步 · 已生成真实执行回执"
        : "第 4 / 4 步 · 核对真实预览后需本人勾选确认";
      nextBtn.hidden = true;
    }
  }

  return {
    root,
    sync,
    goToStep,
    jumpToField,
    enterReviewStep,
    getStep: () => currentStep,
    getMeta: () => ({
      step: currentStep,
      stepTitle: stepTitle(currentStep),
      intakeMode: getIntakeMode(),
    }),
    onDraftReset() {
      switchNoticeText = "";
      dupSignature = "";
      currentStep = 1;
    },
    onExternalPrefill() {
      // 从待关联需求或自然语言 AI 发起带入后，智能停在待补充步骤（不强制跳过核对）。
      const step2Issues = validateStep(2);
      const step3Issues = validateStep(3);
      if (step2Issues.length) goToStep(2, { skipAutoPreview: true });
      else if (step3Issues.length) goToStep(3, { skipAutoPreview: true });
      else goToStep(3, { skipAutoPreview: true });
    },
  };
}
