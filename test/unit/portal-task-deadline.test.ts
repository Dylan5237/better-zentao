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
