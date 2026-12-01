import { z } from "zod";
import type {
  ConfirmOperation,
  OperationPlan,
  OperationStep,
} from "../contracts/operation.ts";
import type { Clock } from "../core/clock.ts";
import type { TeamConfig } from "../core/config.ts";
import { BztError } from "../core/errors.ts";
import type { InvocationChannel } from "./capability-runtime.ts";
import { OperationExecutor } from "./operation.ts";
import type { BusinessProvider } from "./ports/business-provider.ts";
import type { OperationStateStore } from "./ports/operation-store.ts";
import { type PortalRole } from "./portal-policy.ts";
import { assertPortalActor } from "./portal-story-scope.ts";
import type { TargetWriteCoordinator } from "./write-coordinator.ts";

export interface LifecycleOptions {
  readonly provider: BusinessProvider;
  readonly store: OperationStateStore;
  readonly config: TeamConfig;
  readonly clock: Clock;
  readonly channel: InvocationChannel;
  readonly role: keyof TeamConfig["roles"];
  readonly readOnly?: boolean;
  readonly assertBeforeDispatch?: (seq?: number) => void | Promise<void>;
  readonly writeCoordinator?: TargetWriteCoordinator;
}

export type LifecycleAction = Readonly<{
  action: string;
  fields?: readonly string[];
  transition?: string;
  kind?: string;
}>;

export type LifecycleAvailability = LifecycleAction &
  (
    | { readonly enabled: true }
    | {
        readonly enabled: false;
        readonly code: string;
        readonly reason: string;
      }
  );

export const lifecycleCandidateFilters = {
  query: z.string().trim().max(120).default(""),
  limit: z.int().min(1).max(100).default(40),
};

export function lifecycleCandidates<T>(
  kind: string,
  items: readonly T[],
  truncated: boolean,
  gaps: readonly { source: string; reason: string }[],
) {
  return {
    ok: true as const,
    kind,
    items,
    truncated,
    completeness:
      truncated || gaps.length ? ("partial" as const) : ("complete" as const),
    gaps,
  };
}

export function parseLifecycle<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success)
    throw new BztError("INVALID_INPUT", "生命周期操作参数不合法。");
  return result.data;
}

export function plainLifecycleText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export const lifecycleField = (
  value: z.infer<z.ZodJSONSchema>,
  origin: "user" | "derived" | "default" = "user",
) => ({ value, origin });
export function lifecycleFields(
  values: Readonly<Record<string, z.infer<z.ZodJSONSchema> | undefined>>,
): OperationStep["fields"] {
  return Object.fromEntries(
    Object.entries(values).flatMap(([key, value]) =>
      value === undefined ? [] : [[key, lifecycleField(value)]],
    ),
  );
}

export abstract class LifecycleSession {
  constructor(
    protected readonly options: LifecycleOptions,
    private readonly kind: "story" | "task",
  ) {}

  protected get provider() {
    return this.options.provider;
  }
  protected get account() {
    return this.options.store.location.account;
  }
  protected get config() {
    return this.options.config;
  }

  protected get role(): PortalRole {
    return this.options.role === "QA_LEAD" ? "QA" : this.options.role;
  }

  protected async authorize(): Promise<void> {
    const identity = await this.provider.getCurrentUser();
    if (this.provider.instanceHash !== this.options.store.location.instanceHash)
      throw new BztError("PERMISSION_DENIED", "当前身份无权使用该实例。");
    assertPortalActor(
      this.config,
      { role: this.role, account: this.account },
      identity.account,
    );
  }

  protected async authorizePlan(plan: OperationPlan) {
    this.assertWritable();
    await this.authorize();
    if (
      plan.lifecycleRole !== this.role ||
      !plan.kind.startsWith(`${this.kind}_`) ||
      !plan.lifecycleTargets?.length
    )
      throw new BztError("PERMISSION_DENIED", "仅原职责可操作该生命周期计划。");
  }

  protected assertWritable(): void {
    if (this.options.readOnly)
      throw new BztError("PERMISSION_DENIED", "当前服务处于只读模式。");
  }

  protected async forWrite(...actions: string[]): Promise<OperationExecutor> {
    this.assertWritable();
    await this.authorize();
    const {
      provider,
      store,
      config,
      clock,
      assertBeforeDispatch,
      writeCoordinator,
    } = this.options;
    const instanceVersion = await provider.resolveInstanceVersion();
    const channel = this.options.channel === "cli" ? "cli" : "mcp";
    this.checkCapabilities(instanceVersion, actions);
    return new OperationExecutor({
      store,
      baseUrl: provider.baseUrl,
      config,
      clock,
      channel,
      instanceVersion,
      assertBeforeDispatch,
      writeCoordinator,
      gateway: provider.createOperationGateway({
        account: this.account,
        instanceVersion,
        storyRoles: store.storyRoles,
        channel,
      }),
      checkCapability: (id, opts) => provider.checkCapability(id, opts),
      formatObjectUrl: (type, id) => provider.formatObjectUrl(type, id),
      lifecycle: {
        role: this.role,
        kind: this.kind,
        recheck: (plan) => this.recheckAccess(plan),
      },
    });
  }

  protected protectedPlan(
    plan: OperationPlan,
    targets: NonNullable<OperationPlan["lifecycleTargets"]>,
  ): OperationPlan {
    return {
      ...plan,
      lifecycleRole: this.role,
      lifecycleTargets: targets,
    };
  }

  private checkCapabilities(
    instanceVersion: string | undefined,
    actions: readonly string[],
  ) {
    const channel = this.options.channel === "cli" ? "cli" : "mcp";
    for (const action of actions) {
      this.provider.checkCapability(action, { channel, instanceVersion });
      if (this.config.write.disableCapabilities.includes(action))
        throw new BztError("CAPABILITY_DISABLED", "该能力已被团队配置禁用。", {
          capability: action,
        });
    }
  }

  protected capabilityChecker() {
    let version: Promise<string | undefined> | undefined;
    return async (...actions: string[]) => {
      this.assertWritable();
      version ??= this.provider.resolveInstanceVersion();
      this.checkCapabilities(await version, actions);
    };
  }

  protected async availability(
    action: LifecycleAction,
    check: () => void | Promise<void>,
  ): Promise<LifecycleAvailability> {
    try {
      this.assertWritable();
      await check();
      return { ...action, enabled: true };
    } catch (error) {
      if (!(error instanceof BztError)) throw error;
      return {
        ...action,
        enabled: false,
        code: error.code,
        reason: error.message,
      };
    }
  }

  abstract recheckAccess(plan: OperationPlan): Promise<void>;

  async confirm(input: ConfirmOperation) {
    if (this.options.channel === "ai" || this.options.channel === "mcp")
      throw new BztError(
        "PERMISSION_DENIED",
        "AI 助手不能代为确认生命周期操作。",
      );
    return (await this.forWrite()).confirm(input);
  }

  protected productAllowed(product: number) {
    const configured = this.config.products[product];
    return (
      configured !== undefined &&
      configured.enabled !== false &&
      !configured.probeOnly
    );
  }
}
