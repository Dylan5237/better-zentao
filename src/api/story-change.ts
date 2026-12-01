import type { ZentaoReadClient } from "./client.ts";
import { getReadClient } from "./internal/read-client.ts";
import { BztError } from "../core/errors.ts";
import {
  storyChangeFormDto,
  type StoryChangeBasis,
  type StoryChangeBody,
  type StoryChangeContent,
  type StoryChangeForm,
} from "../core/dto/story-change.ts";

export const nativeStoryChangePath = "/api.php/v2/story/change";

export function getStoryChangeForm(
  client: ZentaoReadClient,
  id: number,
): Promise<StoryChangeForm> {
  const { http, timezone } = getReadClient(client);
  return http.read(
    {
      pathTemplate: nativeStoryChangePath,
      query: { storyID: id },
      objectId: id,
      schemaFields: ["story", "fields", "forceReview", "needReview"],
    },
    storyChangeFormDto(timezone),
  );
}

export function storyMentionedAccounts(
  ...fields: (string | null | undefined)[]
) {
  const mention =
    /<span(?=[^>]*\bmention-label\b)(?=[^>]*\bdata-type=["']mention["'])[^>]*\bdata-id=["']([^"']+)["'][^>]*>/giu;
  return new Set(
    fields.flatMap((text) =>
      [...(text ?? "").matchAll(mention)].flatMap(
        (entry) => entry[1]?.trim() || [],
      ),
    ),
  );
}

export function prepareStoryChangeBody(
  form: StoryChangeForm,
  target: { id: number; product: number; module?: number },
  basis: StoryChangeBasis,
  content: StoryChangeContent,
): StoryChangeBody {
  const preSend = { phase: "pre_send" };
  if (
    form.id !== target.id ||
    form.product !== target.product ||
    (target.module !== undefined && form.module !== target.module) ||
    form.status !== "active" ||
    form.deleted ||
    form.frozen ||
    form.version !== basis.version ||
    form.editedAt !== basis.editedAt
  )
    throw new BztError(
      "RULE_VIOLATION",
      "变更目标、版本或最后编辑时间已变化。",
      preSend,
    );
  if (
    form.reviewer.length === 0 ||
    !form.reviewerAvailable ||
    (form.commentRequired && !content.comment?.trim())
  )
    throw new BztError(
      "RULE_VIOLATION",
      "缺少可保留的原生审核配置或变更说明。",
      preSend,
    );
  if (
    form.title === content.title &&
    (form.spec ?? "") === content.spec &&
    (form.verify ?? "") === content.verify
  )
    throw new BztError(
      "RULE_VIOLATION",
      "正式变更需要实际修改标题、正文或验收。",
      preSend,
    );
  const earlierMentions = storyMentionedAccounts(form.spec, form.verify);
  if (
    [
      ...storyMentionedAccounts(content.spec, content.verify, content.comment),
    ].some((account) => !earlierMentions.has(account))
  )
    throw new BztError(
      "RULE_VIOLATION",
      "变更包含新增的通知接收人，请在禅道中确认处理。",
      preSend,
    );

  // A nonempty unchanged reviewer list satisfies native validation without bypassing review.
  // This status belongs only to the official change form's “do not submit” action.
  return {
    title: content.title,
    spec: content.spec,
    verify: content.verify,
    ...(content.comment === undefined ? {} : { comment: content.comment }),
    status: "changing",
    reviewer: form.reviewer,
    color: form.color,
    lastEditedDate: form.lastEditedDate,
  };
}
