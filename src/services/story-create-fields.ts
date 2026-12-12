import type { ZentaoReadClient } from "../api/client.ts";
import { getStoryCreateMetadata } from "../api/story.ts";
import type { OperationStep } from "../contracts/operation.ts";
import { BztError } from "../core/errors.ts";

// docs/06 Q8。表单必填项因产品和当前账号而异，空的评审人列表不能满足必填。
export async function assertStoryCreateFields(
  client: ZentaoReadClient,
  product: number,
  fields: OperationStep["fields"],
) {
  const { fields: settings } = await getStoryCreateMetadata(client, product);
  const missing = Object.entries(settings).flatMap(([name, setting]) => {
    const value = fields[name]?.value;
    return setting?.required &&
      (value == null ||
        (typeof value === "string" && !value.trim()) ||
        (Array.isArray(value) && !value.length))
      ? [name]
      : [];
  });
  if (missing.length)
    throw new BztError(
      "MISSING_REQUIRED",
      missing.includes("reviewer")
        ? "禅道要求指定评审人，当前草稿流程不能代填。请在禅道选择评审人后创建。"
        : "请补充提需所需的信息。",
      { missing },
    );
  const source = fields.source?.value;
  if (
    (source && !settings.source.options.includes(String(source))) ||
    !settings.category.options.includes(String(fields.category?.value))
  )
    throw new BztError("INVALID_INPUT", "来源或类别不在目标产品的可选范围内。");
}
