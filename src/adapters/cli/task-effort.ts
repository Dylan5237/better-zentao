import { parseArgs } from "node:util";
import {
  openTaskEffort,
  type TaskEffortCandidate,
  type TaskEffortCandidateRead,
  type TaskEffortContext,
  type TaskEffortInspected,
} from "../../services/task-effort.ts";

interface TaskEffortRuntime {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly clock: () => number;
  readonly prompt?: (question: string) => Promise<string>;
}

const taskNumber = /^[1-9]\d*$/u;
const hoursText = /^(?:0|[1-9]\d*)(?:\.\d+)?$/u;

interface CliError {
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

function isCliError(error: unknown): error is CliError {
  return (
    error instanceof Error && "code" in error && typeof error.code === "string"
  );
}

function renderError(runtime: TaskEffortRuntime, error: unknown): number {
  if (!isCliError(error)) {
    runtime.stderr("ZENTAO_UNAVAILABLE 无法完成工时登记入口。\n");
    return 1;
  }
  const native =
    typeof error.details?.nativePath === "string"
      ? ` ${error.details.nativePath}`
      : "";
  const interactive =
    error.code === "CAPABILITY_UNVERIFIED" ||
    error.code === "CAPABILITY_DISABLED"
      ? " 本入口只允许本人在交互终端逐项录入并确认。"
      : "";
  runtime.stderr(`${error.code} ${error.message}${native}${interactive}\n`);
  return 1;
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim().slice(0, 160);
}

function localTime(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    dateStyle: "short",
    timeStyle: "medium",
  }).format(ms);
}

function formatDetail(detail: TaskEffortInspected, timeZone: string): string {
  const records = detail.effort.records ?? [];
  return (
    [
      `任务 #${detail.id} ${detail.name}`,
      `状态：${detail.status}${detail.realStarted == null ? "" : `；实际开始：${localTime(detail.realStarted, timeZone)}`}`,
      `负责人：${detail.assignedTo ?? "（未指派）"}；执行：#${detail.execution}${detail.story == null ? "" : `；需求：#${detail.story}`}`,
      `已记录工时：累计 ${detail.effort.consumed ?? "未知"}，剩余 ${detail.effort.left ?? "未知"}`,
      "原工时明细（禅道记录，按数据展示）：",
      ...(records.length
        ? records.map(
            (record) =>
              `  #${record.id} ${record.date} 消耗 ${record.consumed} 剩余 ${record.left} 内容：${oneLine(record.work ?? "")}`,
          )
        : ["  （暂无记录）"]),
    ].join("\n") + "\n"
  );
}

function gapText(read: TaskEffortCandidateRead): string {
  return read.gaps.map(({ reason }) => reason).join("；") || "未说明原因";
}

function parseSelection(
  answer: string,
  items: readonly TaskEffortCandidate[],
): number | undefined {
  if (taskNumber.test(answer)) {
    const index = Number(answer);
    return index <= items.length ? items[index - 1]?.id : undefined;
  }
  const match = /^#([1-9]\d*)$/u.exec(answer);
  if (match?.[1] === undefined) return undefined;
  const id = Number(match[1]);
  return items.some((item) => item.id === id) ? id : undefined;
}

async function chooseTask(
  context: TaskEffortContext,
  ask: (question: string) => Promise<string>,
  runtime: TaskEffortRuntime,
): Promise<number | undefined> {
  while (true) {
    const read = await context.candidates();
    if (read.issue) {
      runtime.stderr(
        `ZENTAO_UNAVAILABLE 无法读取本人工作目录中的候选任务：${read.issue}。\n`,
      );
    } else if (read.completeness === "partial") {
      runtime.stderr(`候选读取不完整：${gapText(read)}。\n`);
    } else if (read.items.length === 0) {
      runtime.stdout("本人工作目录中没有处于进行中、可登记工时的叶子任务。\n");
    } else {
      runtime.stdout(
        `本人可登记工时的进行中叶子任务（完整授权候选；禅道记录，按数据展示；登记前会核对工时资格）：\n${read.items
          .map(
            (item, index) =>
              `  ${index + 1}. #${item.id} ${item.name}（执行 #${item.execution.id} ${item.execution.name}）`,
          )
          .join("\n")}\n`,
      );
      while (true) {
        const answer = await ask(
          `请输入候选序号（1-${read.items.length}）或 #任务编号（仅限列表中的候选；留空退出）：`,
        );
        if (!answer) {
          runtime.stderr("已取消，未写入工时。\n");
          return undefined;
        }
        const selected = parseSelection(answer, read.items);
        if (selected !== undefined) return selected;
        runtime.stderr(
          "未选择完整候选列表中的序号或 #编号，未写入；请重试。\n",
        );
      }
    }
    runtime.stderr("可输入 R 当场重试读取，或直接回车退出。\n");
    while (true) {
      const retry = await ask("输入 R 重试读取，回车退出：");
      if (!retry) {
        runtime.stderr("已取消，未写入工时。\n");
        return undefined;
      }
      if (retry === "R" || retry === "r" || retry === "重试") break;
      runtime.stderr("请输入 R 重试读取，或直接回车退出。\n");
    }
  }
}

export async function runTaskEffortCommand(
  args: string[],
  runtime: TaskEffortRuntime,
): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: { config: { type: "string" } },
      allowPositionals: true,
      strict: true,
    });
  } catch {
    runtime.stderr("参数不合法。\n");
    return 2;
  }
  const { positionals, values } = parsed;
  const [action, task, ...extra] = positionals;
  if (
    action !== "effort" ||
    extra.length > 0 ||
    (values.config !== undefined && !values.config.trim())
  ) {
    runtime.stderr("参数不合法。\n");
    return 2;
  }
  if (task !== undefined && !taskNumber.test(task)) {
    runtime.stderr("任务编号必须是正整数。\n");
    return 2;
  }
  const taskId = task === undefined ? undefined : Number(task);
  const openOptions = {
    taskId,
    config: values.config,
    env: runtime.env,
    homeDir: runtime.homeDir,
    clock: runtime.clock,
    logSink: runtime.stderr,
  } as const;

  const interactive = runtime.prompt;
  if (!interactive) {
    try {
      const context = await openTaskEffort({
        ...openOptions,
        interactive: false,
      });
      context.close();
    } catch (error) {
      return renderError(runtime, error);
    }
    return 1;
  }

  let context: TaskEffortContext;
  try {
    context = await openTaskEffort({ ...openOptions, interactive: true });
  } catch (error) {
    return renderError(runtime, error);
  }
  const ask = async (question: string) => (await interactive(question)).trim();
  try {
    const firstRole = context.roles[0];
    if (firstRole === undefined) {
      runtime.stderr("PERMISSION_DENIED 当前账号没有可用职责，未写入。\n");
      return 1;
    }
    let role = firstRole.id;
    if (context.roles.length > 1) {
      const choice = await ask(
        `当前账号有多个职责：${context.roles
          .map((item, index) => `${index + 1}=${item.id}（${item.label}）`)
          .join("；")}。请输入序号或职责代码选择本次登记使用的职责：`,
      );
      const selected =
        context.roles.find(({ id }) => id === choice) ??
        (/^[1-9]\d*$/u.test(choice)
          ? context.roles[Number(choice) - 1]
          : undefined);
      if (selected === undefined) {
        runtime.stderr("已取消：未选择有效职责，未写入。\n");
        return 1;
      }
      role = selected.id;
    }

    const session = context.session(role);
    let selectedTask = taskId;
    if (selectedTask === undefined) {
      selectedTask = await chooseTask(context, ask, runtime);
      if (selectedTask === undefined) return 1;
    }

    const detail = await session.inspect(selectedTask);
    const effort = detail.actions.find(
      ({ action }) => action === "record-effort",
    );
    if (effort === undefined || !effort.enabled) {
      const code = effort?.code ?? "PERMISSION_DENIED";
      const reason = effort?.reason ?? "当前职责不能登记该任务的工时。";
      runtime.stderr(`${code} ${reason} ${context.nativePath(selectedTask)}\n`);
      return 1;
    }
    runtime.stdout(formatDetail(detail, context.timeZone));

    const date = await ask("实际工作日期（YYYY-MM-DD）：");
    const consumedText = await ask("本次实际消耗工时（正数，最多两位小数）：");
    const leftText = await ask("剩余工时（大于零；为零请在禅道完成该任务）：");
    const workContent = await ask("实际工作内容：");
    const consumed = hoursText.test(consumedText)
      ? Number(consumedText)
      : undefined;
    const left = hoursText.test(leftText) ? Number(leftText) : undefined;
    if (!date || consumed === undefined || left === undefined || !workContent) {
      runtime.stderr(
        "已取消：日期、消耗、剩余和工作内容均须由本人填写，未预填也未写入。\n",
      );
      return 1;
    }

    const preview = await session.recordEffort({
      taskId: selectedTask,
      date,
      consumed,
      left,
      work: workContent,
    });
    const fields = preview.preview.steps[0]?.fields ?? {};
    const shown = {
      taskId: selectedTask,
      date: fields.date?.value,
      consumed: fields.consumed?.value,
      left: fields.left?.value,
      work: fields.work?.value,
      expectedConsumed: fields.expectedConsumed?.value,
    };
    runtime.stdout(
      `W3 工时登记预览（opId ${preview.opId}）\n${JSON.stringify(shown, null, 2)}\n`,
    );

    const confirmation = `确认登记工时 #${selectedTask}`;
    const confirmed = await ask(
      `请核对任务、日期、消耗、剩余和工作内容。确认写入请输入“${confirmation}”；其他输入取消：`,
    );
    if (confirmed !== confirmation) {
      runtime.stderr("已取消，未写入工时。\n");
      return 1;
    }

    const result = await session.confirm(preview.opId);
    runtime.stdout(JSON.stringify(result) + "\n");
    if (result.status === "confirmed") {
      runtime.stderr(`已登记工时 #${selectedTask}（opId ${result.opId}）。\n`);
      return 0;
    }
    if (result.status === "unknown") {
      runtime.stderr(
        `结果不明：工时可能已写入，请勿重发；请到禅道核对任务 #${selectedTask} 的本人明细（opId ${result.opId}），不要重跑。${context.nativePath(selectedTask)}\n`,
      );
      return 1;
    }
    runtime.stderr(
      `工时登记未确认（${result.status}），请按回执核对，不要重跑。\n`,
    );
    return 1;
  } catch (error) {
    return renderError(runtime, error);
  } finally {
    context.close();
  }
}
