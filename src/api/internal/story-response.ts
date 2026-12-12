import {
  storyDetailDto,
  storyDetailDtoFor,
  storyDetailFields,
} from "../../core/dto/story.ts";
import type { StoryDetail } from "../../core/dto/story.ts";
import type { ZentaoReadClient } from "../client.ts";
import type { TaskReadBoundary } from "../task.ts";
import { decodeReadResponse } from "./http.ts";
import { clientSchema, getReadClient } from "./read-client.ts";

const storySchema = clientSchema((timezone) => storyDetailDtoFor(timezone));

export function decodeStoryResponse(response: Response): Promise<StoryDetail> {
  return decodeReadResponse(response, storyDetailDto, storyDetailFields);
}

export function readStoryDetail(
  client: ZentaoReadClient,
  storyId: number,
  boundary?: TaskReadBoundary,
): Promise<StoryDetail> {
  const state = getReadClient(client);
  return state.http.read(
    {
      pathTemplate: "/api.php/v1/stories/{id}",
      params: { id: storyId },
      objectId: storyId,
      ...boundary,
      schemaFields: storyDetailFields,
    },
    storySchema(state),
  );
}
