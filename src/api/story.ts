import { z } from "zod";
import { storyCreateMetadataDto } from "../core/dto/metadata.ts";
import type { StoryCreateMetadata } from "../core/dto/metadata.ts";
import { storyDetailV2DtoFor, storyDtoFor } from "../core/dto/story.ts";
import type { Story, StoryDetail, StoryDetailV2 } from "../core/dto/story.ts";
import { BztError } from "../core/errors.ts";
import type { ZentaoReadClient } from "./client.ts";
import { paginate } from "./internal/paginate.ts";
import { clientSchema, getReadClient } from "./internal/read-client.ts";
import { pageSchema } from "./internal/read-page.ts";
import { readStoryDetail } from "./internal/story-response.ts";
import type { TaskReadBoundary } from "./task.ts";

const storyStatusFilter = z.enum([
  "all",
  "unclosed",
  "draft",
  "reviewing",
  "active",
  "changing",
  "closed",
]);

export type StoryStatusFilter = z.infer<typeof storyStatusFilter>;

export async function listProductStories(
  client: ZentaoReadClient,
  productId: number,
  status: StoryStatusFilter = "all",
): Promise<{ items: Story[]; truncated: boolean }> {
  if (!storyStatusFilter.safeParse(status).success) {
    throw new BztError("INVALID_INPUT", "研发需求查询状态不合法。");
  }
  const { http, timezone } = getReadClient(client);
  const result = await paginate(
    http,
    {
      pathTemplate: "/api.php/v1/products/{id}/stories",
      params: { id: productId },
      query: { status: status === "unclosed" ? "unclosed" : "all" },
      objectId: productId,
      schemaFields: ["stories", "total", "pager"],
    },
    {
      mode: "v1",
      pageSize: 100,
      schema: pageSchema("stories", storyDtoFor(timezone)),
    },
  );

  // docs/06 Q3：先完整计算分页边界，具体状态和类型按客户端口径筛选。
  return {
    items: result.items.filter(
      (item) =>
        item.type === "story" &&
        (status === "all" ||
          (status === "unclosed"
            ? item.status !== "closed"
            : item.status === status)),
    ),
    truncated: result.truncated,
  };
}

export async function getStoryDetail(
  client: ZentaoReadClient,
  storyId: number,
  boundary?: TaskReadBoundary,
): Promise<StoryDetail> {
  const row = await readStoryDetail(client, storyId, boundary);
  // 22.6 的 v1 历史会将账号替换为显示名。仅结构化备注需要按作者决定业务权限。
  const notes = row.actions?.filter(
    ({ action, comment }) =>
      action.toLowerCase() === "commented" && comment?.includes("[bzt:"),
  );
  if (!notes?.length || row.deleted || row.id !== storyId) return row;
  const { story, actions } = await getStoryDetailV2(client, storyId, boundary);
  const byId = new Map(actions.map((item) => [item.id, item]));
  if (
    story.id !== storyId ||
    story.deleted ||
    story.product !== row.product ||
    (row.branch !== undefined && story.branch !== row.branch) ||
    byId.size !== actions.length ||
    notes.some(({ id, comment }) => {
      const canonical = byId.get(id);
      return (
        !canonical?.actor ||
        canonical.action.toLowerCase() !== "commented" ||
        canonical.comment !== comment
      );
    })
  )
    throw new BztError(
      "ZENTAO_SCHEMA_MISMATCH",
      "无法核实需求结构化备注的原生作者。",
    );
  return Object.assign(row, { actions });
}

const storyV2Schema = clientSchema(storyDetailV2DtoFor);

export function getStoryDetailV2(
  client: ZentaoReadClient,
  storyId: number,
  boundary?: TaskReadBoundary,
): Promise<StoryDetailV2> {
  const state = getReadClient(client);
  return state.http.read(
    {
      pathTemplate: "/api.php/v2/story/view",
      query: { storyID: storyId },
      objectId: storyId,
      ...boundary,
      schemaFields: ["story", "actions", "bugs", "relations"],
    },
    storyV2Schema(state),
  );
}

export function getStoryCreateMetadata(
  client: ZentaoReadClient,
  productId: number,
): Promise<StoryCreateMetadata> {
  const { http } = getReadClient(client);
  return http.read(
    {
      pathTemplate: "/api.php/v2/story/create",
      query: { productID: productId },
      objectId: productId,
      schemaFields: Object.keys(storyCreateMetadataDto.in.shape),
    },
    storyCreateMetadataDto,
  );
}
