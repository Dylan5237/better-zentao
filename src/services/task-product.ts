import type { ZentaoReadClient } from "../api/client.ts";
import { getStoryDetail } from "../api/story.ts";
import { getTaskProjectProducts } from "../api/task-write.ts";
import { listExecutionTasks, type TaskReadBoundary } from "../api/task.ts";
import { taskDetailWithProduct, type TaskDetail } from "../core/dto/task.ts";
import { BztError } from "../core/errors.ts";

function assertReadScope(boundary?: TaskReadBoundary): void {
  boundary?.signal?.throwIfAborted();
  if (boundary?.isAuthorized?.() === false)
    throw new BztError("AUTH_FAILED", "当前会话已结束，无法核对任务产品。");
}

export type ProjectProductsLookup = (projectId: number) => Promise<number[]>;

/**
 * M2 性能治理：同一轮内按项目复用产品核对结果。
 * 项目级 403/404 也会被缓存，避免每个任务重复发起同一个无效请求；
 * 缓存生命周期与调用方的一轮扫描一致，不跨轮保留权限结论。
 */
export function createProjectProductMemo(
  client: ZentaoReadClient,
  boundary?: TaskReadBoundary,
): ProjectProductsLookup {
  const cache = new Map<number, Promise<number[]>>();
  return (projectId) => {
    let pending = cache.get(projectId);
    if (!pending) {
      pending = getTaskProjectProducts(client, projectId, {
        ...boundary,
        includeClosed: true,
      });
      pending.catch(() => {});
      cache.set(projectId, pending);
    }
    return pending;
  };
}

export async function resolveTaskDetailProduct(
  client: ZentaoReadClient,
  detail: TaskDetail,
  boundary?: TaskReadBoundary,
  knownProduct?: TaskDetail["product"],
  projectProducts?: ProjectProductsLookup,
): Promise<TaskDetail> {
  if (typeof detail.product === "number") return detail;
  if (typeof knownProduct === "number")
    return taskDetailWithProduct(detail, knownProduct);

  try {
    assertReadScope(boundary);
    const page = await listExecutionTasks(client, detail.execution, "all", {
      ...boundary,
      maxPages: 20,
    });
    assertReadScope(boundary);
    if (page.truncated)
      throw new BztError(
        "ZENTAO_UNAVAILABLE",
        "执行任务列表不完整，无法核对任务产品。",
      );
    const listed = page.items.find(({ id }) => id === detail.id);
    if (listed && listed.execution !== detail.execution)
      throw new BztError(
        "ZENTAO_SCHEMA_MISMATCH",
        "任务与执行列表的归属不一致。",
      );
    if (typeof listed?.product === "number")
      return taskDetailWithProduct(detail, listed.product);

    if (typeof detail.story === "number" && detail.story > 0) {
      const story = await getStoryDetail(client, detail.story, boundary);
      assertReadScope(boundary);
      if (
        story.id === detail.story &&
        !story.deleted &&
        typeof story.product === "number"
      )
        return taskDetailWithProduct(detail, story.product);
    }
    if (typeof detail.project === "number" && detail.project > 0) {
      const products = projectProducts
        ? await projectProducts(detail.project)
        : await getTaskProjectProducts(client, detail.project, {
            ...boundary,
            includeClosed: true,
          });
      assertReadScope(boundary);
      if (products.length === 1 && typeof products[0] === "number")
        return taskDetailWithProduct(detail, products[0]);
    }
  } catch (error) {
    // A denied lookup cannot be replaced with an inference from a wider scope.
    if (
      !(error instanceof BztError) ||
      (error.code !== "PERMISSION_DENIED" && error.code !== "NOT_FOUND")
    )
      throw error;
  }
  return detail;
}
