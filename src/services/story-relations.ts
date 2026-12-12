import type { ZentaoReadClient } from "../api/client.ts";
import { getStoryDetailV2 } from "../api/story.ts";
import type { StoryDetail } from "../core/dto/story.ts";
import { BztError } from "../core/errors.ts";

// docs/06 §6.4。22.6 双向关联保存在 relations.story，v1 的 linkStories 仍可能为空。
// 返回值仅为候选编号，不能用关联中的标题、类型或单独的编号代替目标对象授权。
export async function nativeStoryLinks(
  client: ZentaoReadClient,
  source: StoryDetail,
) {
  const { story, relations } = await getStoryDetailV2(client, source.id);
  if (
    story.id !== source.id ||
    story.deleted ||
    story.product !== source.product ||
    (source.branch !== undefined && story.branch !== source.branch) ||
    story.category !== source.category
  ) {
    throw new BztError("ZENTAO_SCHEMA_MISMATCH", "无法核实关联需求的来源。");
  }
  return [
    ...new Set([
      ...(source.linkStories ?? []),
      ...(story.linkStories ?? []),
      ...relations.filter(({ type }) => type === "story").map(({ id }) => id),
    ]),
  ].filter((id) => id !== source.id);
}
