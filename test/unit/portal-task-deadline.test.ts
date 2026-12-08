import { afterEach, expect, it, vi } from "vitest";
import { deadlineDocument } from "../helpers/task-deadline-dom.ts";
// @ts-expect-error Native browser module.
import { renderTaskDeadline } from "../../web/task-deadline.js";

afterEach(() => vi.unstubAllGlobals());
const current = () => true;
function candidates() {
  return Promise.resolve({
    completeness: "complete",
    recent: [],
    writeAvailable: true,
    tasks: [
      {
        id: 31,
        name: "工作项",
        deadline: "2026-12-03",
        estStarted: "2026-12-01",
        timeState: "due_today",
      },
    ],
  });
}
function fill(root: ReturnType<typeof deadlineDocument>) {
  const date = root.find("input");
  date.value = "2026-12-08";
  root.find("textarea").value = "环境联调";
  root.find("form").dispatchEvent(new Event("submit"));
}

it("设置预计开始日期下限，失败后相同内容生成新提交编号", async () => {
  const root = deadlineDocument();
  const submit = vi.fn<
    (payload: { requestId: string }) => Promise<{ writeState: string }>
  >(async () => ({
    writeState: "failed",
  }));
  await renderTaskDeadline(root, { current, candidates, submit }, 31);
  expect(root.find("input").min).toBe("2026-12-01");
  fill(root);
  await vi.waitFor(() => expect(root.text).toContain("禅道拒绝了本次修改"));
  fill(root);
  await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  const [first, second] = submit.mock.calls.map(([payload]) => payload);
  expect(second?.requestId).not.toBe(first?.requestId);
});

it.each([400, 403, 404, 409, 422, 503])(
  "提交错误 %i 按是否终态保留编号",
  async (status) => {
    const root = deadlineDocument();
    const submit = vi.fn<(payload: { requestId: string }) => Promise<never>>(
      async () => {
        throw Object.assign(new Error("模拟提交错误"), {
          status,
          code: "RULE_VIOLATION",
        });
      },
    );
    await renderTaskDeadline(root, { current, candidates, submit }, 31);
    fill(root);
    await vi.waitFor(() => expect(root.text).toContain("模拟提交错误"));
    fill(root);
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    const [first, second] = submit.mock.calls.map(([payload]) => payload);
    if (status === 503) expect(second?.requestId).toBe(first?.requestId);
    else expect(second?.requestId).not.toBe(first?.requestId);
  },
);

it("提交回执未知时状态提示展示提交编号", async () => {
  const root = deadlineDocument();
  const submit = vi.fn(async ({ requestId }: { requestId: string }) => ({
    writeState: "unknown",
    requestId,
  }));
  await renderTaskDeadline(root, { current, candidates, submit }, 31);
  fill(root);
  await vi.waitFor(() => {
    const requestId = submit.mock.calls[0]?.[0].requestId;
    expect(requestId).toBeTruthy();
    expect(root.text).toContain(requestId);
  });
});

it("P2-1 GET 收敛为 confirmed+skipped 时保留历史“补写禅道备注”入口并用同编号完成补写", async () => {
  const root = deadlineDocument();
  let phase: "initial" | "confirmed_skipped" | "comment_done" = "initial";
  let capturedId = "";
  const onAdjusted = vi.fn();
  const submit = vi.fn(
    async ({ requestId }: { requestId: string; newDeadline: string }) => {
      capturedId = requestId;
      if (phase === "initial") {
        throw Object.assign(new Error("网络波动"), { status: 503 });
      }
      phase = "comment_done";
      return {
        requestId,
        writeState: "confirmed",
        commentState: "confirmed",
        notifyState: "skipped",
      };
    },
  );
  const candidatesFn = vi.fn(async () => ({
    completeness: "complete",
    writeAvailable: true,
    tasks: [
      {
        id: 31,
        name: "工作项",
        deadline: phase === "initial" ? "2026-12-03" : "2026-12-08",
        estStarted: "2026-12-01",
        timeState: "normal",
      },
    ],
    recent:
      phase === "initial"
        ? []
        : [
            {
              requestId: capturedId,
              taskId: 31,
              oldDeadline: "2026-12-03",
              newDeadline: "2026-12-08",
              reason: "环境联调",
              writeState: "confirmed",
              commentState:
                phase === "confirmed_skipped" ? "skipped" : "confirmed",
              notifyState: "skipped",
              changedAt: Date.UTC(2026, 11, 8, 9),
            },
          ],
  }));

  await renderTaskDeadline(
    root,
    { current, candidates: candidatesFn, submit },
    31,
    { onAdjusted },
  );
  fill(root);
  await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(onAdjusted).not.toHaveBeenCalled();

  phase = "confirmed_skipped";
  root.find("button", "刷新任务").dispatchEvent(new Event("click"));
  await vi.waitFor(() => expect(root.text).toContain("补写禅道备注"));
  expect(onAdjusted).not.toHaveBeenCalled();
  expect(() => root.find("button", "核对状态")).toThrow();

  root.find("button", "补写禅道备注").dispatchEvent(new Event("click"));
  await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  expect(submit.mock.calls[1]?.[0].requestId).toBe(capturedId);
  expect(onAdjusted).toHaveBeenCalledWith(
    expect.objectContaining({
      requestId: capturedId,
      writeState: "confirmed",
      commentState: "confirmed",
    }),
  );
});

it("P2-1 若任务在禅道已被再次改期偏离历史目标日期，则不渲染“补写禅道备注”", async () => {
  const root = deadlineDocument();
  await renderTaskDeadline(
    root,
    {
      current,
      candidates: async () => ({
        completeness: "complete",
        writeAvailable: true,
        tasks: [
          {
            id: 31,
            name: "工作项",
            deadline: "2026-12-15",
            estStarted: "2026-12-01",
            timeState: "normal",
          },
        ],
        recent: [
          {
            requestId: "req-stale-comment",
            taskId: 31,
            oldDeadline: "2026-12-03",
            newDeadline: "2026-12-08",
            reason: "环境联调",
            writeState: "confirmed",
            commentState: "skipped",
            notifyState: "skipped",
            changedAt: Date.UTC(2026, 11, 8, 9),
          },
        ],
      }),
      submit: async () => ({}),
    },
    31,
  );
  expect(() => root.find("button", "补写禅道备注")).toThrow();
});

it("P2-1 若历史已确认任务缺失于当前候选列表或带有阻塞原因，则隐藏“补写禅道备注”与引导横幅", async () => {
  for (const tasks of [
    [],
    [
      {
        id: 31,
        name: "工作项",
        deadline: "2026-12-08",
        estStarted: "2026-12-01",
        timeState: "normal",
        blockedReason: "存在未闭合子任务或无编辑权限",
      },
    ],
  ]) {
    const root = deadlineDocument();
    await renderTaskDeadline(
      root,
      {
        current,
        candidates: async () => ({
          completeness: "complete",
          writeAvailable: true,
          tasks,
          recent: [
            {
              requestId: "req-hidden-comment-replay",
              taskId: 31,
              oldDeadline: "2026-12-03",
              newDeadline: "2026-12-08",
              reason: "环境联调",
              writeState: "confirmed",
              commentState: "skipped",
              notifyState: "skipped",
              changedAt: Date.UTC(2026, 11, 8, 9),
            },
          ],
        }),
        submit: async () => ({}),
      },
      31,
    );
    expect(() => root.find("button", "补写禅道备注")).toThrow();
    expect(root.text).not.toContain("点击“补写禅道备注”");
  }
});
