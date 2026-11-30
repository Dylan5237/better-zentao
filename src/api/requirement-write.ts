import { z } from "zod";
import { storyActionReceiptDto } from "../core/dto/story-write.ts";
import { BztError } from "../core/errors.ts";
import { assertCapabilityExecutable } from "./capabilities.ts";
import type { ZentaoReadClient } from "./client.ts";
import { getReadClient } from "./internal/read-client.ts";

const id = z.int().positive();
const linkRequest = z.strictObject({ stories: z.tuple([id]) });
const unlinkRequest = z.strictObject({ linkedStoryId: id });

export async function linkRequirementStory(
  client: ZentaoReadClient,
  requirementId: number,
  fields: Readonly<Record<string, z.infer<z.ZodJSONSchema>>>,
  options: Readonly<{ opId: string; instanceVersion: string | undefined }>,
): Promise<{ status: "accepted" } | { status: "unknown" }> {
  assertCapabilityExecutable("requirement.linkStory", {
    instanceVersion: options.instanceVersion,
  });
  const objectId = id.safeParse(requirementId);
  const body = linkRequest.safeParse(fields);
  if (
    !objectId.success ||
    !body.success ||
    body.data.stories[0] === objectId.data
  )
    throw new BztError("INVALID_INPUT", "用户需求关联字段不合法。");
  const receipt = await getReadClient(client, "write").http.write(
    {
      opId: options.opId,
      method: "POST",
      pathTemplate: "/api.php/v2/requirement/linkStory",
      query: { storyID: objectId.data },
      objectId: objectId.data,
      body: body.data,
      allowReceiptMessage: true,
    },
    storyActionReceiptDto,
  );
  return { status: receipt.status };
}

export async function unlinkRequirementStory(
  client: ZentaoReadClient,
  requirementId: number,
  fields: Readonly<Record<string, z.infer<z.ZodJSONSchema>>>,
  options: Readonly<{ opId: string; instanceVersion: string | undefined }>,
): Promise<{ status: "accepted" } | { status: "unknown" }> {
  assertCapabilityExecutable("requirement.unlinkStory", {
    instanceVersion: options.instanceVersion,
  });
  const objectId = id.safeParse(requirementId);
  const body = unlinkRequest.safeParse(fields);
  if (
    !objectId.success ||
    !body.success ||
    body.data.linkedStoryId === objectId.data
  )
    throw new BztError("INVALID_INPUT", "解除用户需求关联的参数不合法。");
  // Candidate from the #29 cleanup recipe. Acknowledgement cannot confirm removal.
  const receipt = await getReadClient(client, "write").http.write(
    {
      opId: options.opId,
      method: "POST",
      pathTemplate: "/api.php/v2/requirement/unlinkStory",
      query: {
        storyID: objectId.data,
        linkedStoryID: body.data.linkedStoryId,
        confirm: "yes",
      },
      objectId: objectId.data,
      body: {},
      allowReceiptMessage: true,
    },
    storyActionReceiptDto,
  );
  return { status: receipt.status };
}
