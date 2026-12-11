import { createZentaoReadClient } from "../../src/api/client.ts";
import { getCurrentUser } from "../../src/api/org.ts";
import { teamConfigSchema } from "../../src/core/config.ts";
import { BztError } from "../../src/core/errors.ts";
import { resolveEffectiveAuthorization } from "../../src/services/effective-authorization.ts";
import type { AcceptanceAdapterModule } from "./acceptance/types.ts";
import { connectorPlanBatches } from "./plan-batch.ts";

export const create: AcceptanceAdapterModule["create"] = async (context) => {
  const base = new URL(context.baseUrl);
  const token = context.env.CR017_LAB_TOKEN;
  if (
    context.mode !== "live" ||
    base.hostname !== "127.0.0.1" ||
    base.username ||
    base.password ||
    !token
  )
    throw new BztError("INVALID_INPUT", "请使用本机隔离禅道与合成员工 Token。");
  let requests = 0;
  const client = createZentaoReadClient({
    baseUrl: base.href,
    account: context.account,
    token,
    clock: Date.now,
    logSink: () => {
      requests += 1;
    },
  });
  if ((await getCurrentUser(client)).account !== context.account)
    throw new BztError("PERMISSION_DENIED", "隔离账号与 Token 身份不一致。");
  const team = teamConfigSchema.parse({ roles: { PM: [context.account] } });
  const authorization = {
    ...resolveEffectiveAuthorization(
      team,
      { instanceId: base.href, account: context.account },
      {
        role: "PM",
        operation: "get_plan_progress",
        selection: { kind: "workspace" },
      },
    ),
    version: "cr017-lab-pm",
    assertCurrent() {},
  };
  let rowsReturned = 0;
  return {
    name: "route-a-connector",
    serviceInjection: true,
    reads: {
      async planStories(selection) {
        const batch = await connectorPlanBatches(client, authorization, {
          productId: context.productId,
          roundDeadline: Date.now() + 5_000,
        }).planStories?.(selection);
        rowsReturned += batch?.items.length ?? 0;
        return batch;
      },
    },
    metrics: () => ({ source: "live", requests, rowsReturned }),
  };
};
