import {
  storyReviewFormDto,
  storySubmissionFormDto,
  type StoryReviewForm,
  type StorySubmissionForm,
} from "../core/dto/story-review.ts";
import type { ZentaoReadClient } from "./client.ts";
import { getReadClient } from "./internal/read-client.ts";

export const nativeStorySubmissionPath = "/api.php/v2/story/submitReview";
export const nativeStoryReviewPath = "/api.php/v2/story/review";

export function readStorySubmissionForm(
  client: ZentaoReadClient,
  id: number,
): Promise<StorySubmissionForm> {
  const { http, timezone } = getReadClient(client);
  return http.read(
    {
      pathTemplate: nativeStorySubmissionPath,
      query: { storyID: id },
      objectId: id,
      schemaFields: ["story", "reviewers", "needReview", "actions"],
    },
    storySubmissionFormDto(timezone),
  );
}

export function readStoryReviewForm(
  client: ZentaoReadClient,
  id: number,
): Promise<StoryReviewForm> {
  const { http } = getReadClient(client);
  return http.read(
    {
      pathTemplate: nativeStoryReviewPath,
      query: { storyID: id },
      objectId: id,
      schemaFields: ["story", "reviewers", "isLastOne", "fields"],
    },
    storyReviewFormDto,
  );
}
