import { z } from "zod";
import type { TeamConfig } from "../core/config.ts";
import type { StoryDetail } from "../core/dto/story.ts";
import { portalDenied, portalRoles, type PortalRole } from "./portal-policy.ts";

export type PortalActorScope = Readonly<{ role: PortalRole; account: string }>;
type ScopeConfig = Pick<
  TeamConfig,
  "modules" | "moduleDefaults" | "roles" | "teams"
>;
type ModuleScope = { product: number; module?: number | null | undefined };

const confirmedRoles = z.strictObject({
  authority: z.literal("scoped-or-created"),
  product: z.int().positive(),
  at: z.int(),
  maintainer: z.string().nullable(),
  receiver: z.string().nullable(),
});
export type StoryRoleEvidence = z.infer<typeof confirmedRoles>;

/** 只记录已回读的授权写入；tracking 从正文补写的 story_roles 仅用于展示。 */
export function readStoryRoleEvidence(
  cache: { get?(key: string): string | undefined } | undefined,
  story: ModuleScope & { id: number },
): StoryRoleEvidence | undefined {
  const raw = cache?.get?.(`story-role-evidence-v1:${story.id}`);
  if (raw === undefined) return undefined;
  try {
    const parsed = confirmedRoles.safeParse(JSON.parse(raw));
    return parsed.data?.product === story.product ? parsed.data : undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

export function writeStoryRoleEvidence(
  cache:
    | {
        get?(key: string): string | undefined;
        setPermanent?(key: string, value: string): void;
      }
    | undefined,
  story: { id: number; product: number },
  patch: { maintainer?: string | undefined; receiver?: string | undefined },
  at: number,
) {
  const prior = readStoryRoleEvidence(cache, story);
  if (prior && prior.at >= at) return;
  cache?.setPermanent?.(
    `story-role-evidence-v1:${story.id}`,
    JSON.stringify({
      authority: "scoped-or-created",
      product: story.product,
      at,
      maintainer: patch.maintainer ?? prior?.maintainer ?? null,
      receiver: patch.receiver ?? prior?.receiver ?? null,
    }),
  );
}

export function assertPortalActor(
  config: ScopeConfig,
  actor: PortalActorScope,
  account: string,
) {
  if (
    actor.account !== account ||
    !portalRoles(config.roles, account).some(({ id }) => id === actor.role)
  )
    portalDenied();
}

function moduleConfig(config: ScopeConfig, story: ModuleScope) {
  const module = config.modules[`${story.product}:${story.module ?? 0}`];
  const defaults = config.moduleDefaults[story.product];
  return {
    module,
    designLead: module?.designLead ?? defaults?.designLead,
    devLead: module?.devLead ?? defaults?.devLead,
  };
}

export function teamContains(
  team: TeamConfig["teams"][string] | undefined,
  account: string | null | undefined,
) {
  return (
    account != null &&
    team !== undefined &&
    (team.lead === account || team.members.includes(account))
  );
}

export function designMembers(config: ScopeConfig, actor: PortalActorScope) {
  return Object.entries(config.teams)
    .filter(
      ([id, team]) =>
        team.lead === actor.account &&
        (id === "design" || team.executionKinds?.includes("design")),
    )
    .flatMap(([, team]) => [team.lead, ...team.members]);
}

export function hasDesignModuleScope(
  config: ScopeConfig,
  actor: PortalActorScope,
) {
  return (
    Object.keys(config.moduleDefaults).some((product) =>
      managesStoryModule(config, actor, { product: Number(product) }),
    ) ||
    Object.keys(config.modules).some((key) => {
      const [product, module] = key.split(":").map(Number);
      return (
        product !== undefined &&
        managesStoryModule(config, actor, { product, module })
      );
    })
  );
}

export function managesStoryModule(
  config: ScopeConfig,
  actor: PortalActorScope,
  story: ModuleScope,
) {
  const { module, designLead, devLead } = moduleConfig(config, story);
  if (actor.role === "DM") {
    if (designLead !== undefined)
      return (
        designLead === actor.account ||
        designMembers(config, actor).includes(designLead)
      );
    return Object.entries(config.teams).some(
      ([id, team]) =>
        id === module?.team &&
        team.lead === actor.account &&
        (id === "design" || team.executionKinds?.includes("design")),
    );
  }
  if (actor.role === "RM")
    return module?.team !== undefined
      ? config.teams[module.team]?.lead === actor.account
      : devLead === actor.account;
  return false;
}

export function portalStoryRoles(
  config: ScopeConfig,
  story: Pick<StoryDetail, "product" | "module" | "openedBy">,
  evidence?: StoryRoleEvidence,
) {
  const { designLead, devLead } = moduleConfig(config, story);
  return {
    maintainer: evidence?.maintainer ?? designLead ?? story.openedBy,
    receiver: evidence?.receiver ?? devLead,
  };
}

export function roleChangeInScope(
  config: ScopeConfig,
  actor: PortalActorScope,
  story: ModuleScope,
  field: "maintainer" | "receiver",
  account: string,
) {
  const routing = moduleConfig(config, story);
  if (actor.role === "PM") return true;
  if (actor.role === "DM" && field === "maintainer")
    return (
      account === routing.designLead ||
      designMembers(config, actor).includes(account)
    );
  if (actor.role === "RM" && field === "receiver") {
    const key = routing.module?.team;
    if (key !== undefined) return teamContains(config.teams[key], account);
    return (
      account === routing.devLead ||
      Object.entries(config.teams).some(
        ([id, team]) =>
          (id === "fe" ||
            id === "be" ||
            id === "dev" ||
            team.executionKinds?.some(
              (kind) => kind === "dev" || kind === "ui",
            )) &&
          team.lead === actor.account &&
          teamContains(team, account),
      )
    );
  }
  return false;
}
