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
import type { TargetWriteCoordinator } from "./write-coordinator.ts";

export interface LifecycleOptions {
  readonly provider: BusinessProvider;
  readonly store: OperationStateStore;
  readonly config: TeamConfig;
  readonly clock: Clock;
  readonly channel: InvocationChannel;
  readonly role: keyof TeamConfig["roles"];
  readonly readOnly?: boolean;
  readonly assertBeforeDispatch?: () => void | Promise<void>;
  readonly writeCoordinator?: TargetWriteCoordinator;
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

  protected async authorize(): Promise<void> {
    const { provider, store, config, role } = this.options;
    const identity = await provider.getCurrentUser();
    if (
      provider.instanceHash !== store.location.instanceHash ||
      identity.account !== this.account ||
      !config.roles[role]?.includes(this.account)
    )
      throw new BztError("PERMISSION_DENIED", "当前身份无权使用该职责。");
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
    for (const action of actions) {
      provider.checkCapability(action, { channel, instanceVersion });
      if (config.write.disableCapabilities.includes(action))
        throw new BztError("CAPABILITY_DISABLED", "该能力已被团队配置禁用。", {
          capability: action,
        });
    }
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
        role: this.options.role,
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
      lifecycleRole: this.options.role,
      lifecycleTargets: targets,
    };
  }

  protected abstract recheckAccess(plan: OperationPlan): Promise<void>;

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
