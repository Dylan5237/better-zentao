import { z } from "zod";
import { BztError } from "./errors.ts";

export const readRetryDelaysMs = Object.freeze([300, 900]);

const concurrencySetting = z.int().positive();

export interface PartitionedReadPoolOptions {
  readonly perInstanceLimit: number;
  readonly perUserLimit: number;
  readonly authReserve: number;
  readonly maxQueueSize?: number;
}

export interface ReadSlotRequest {
  readonly instanceHash: string;
  readonly account: string;
  /** 仅用实例与不可并发凭据的摘要，绝不传凭据原文。 */
  readonly serialKey?: string | undefined;
  readonly priority?: "auth" | undefined;
  readonly signal?: AbortSignal;
}

interface PoolSlot {
  readonly resolve: () => void;
  readonly request: ReadSlotRequest;
}

/**
 * CR-008 §4.4：分区读取并发池。
 * 普通读取按「实例 × 用户」双额度限流；认证请求走每实例独立的保留通道，
 * 不受普通额度挤占，避免单实例慢查询饿死登录或其他实例（F-11）。
 */
export function createPartitionedReadPool(options: PartitionedReadPoolOptions) {
  const setting = z
    .strictObject({
      perInstanceLimit: concurrencySetting,
      perUserLimit: concurrencySetting,
      authReserve: concurrencySetting,
      maxQueueSize: concurrencySetting.default(256),
    })
    .safeParse(options);
  if (!setting.success)
    throw new BztError("INVALID_INPUT", "分区读取并发池配置不合法。");

  const { perInstanceLimit, perUserLimit, authReserve, maxQueueSize } =
    setting.data;
  const instanceInFlight = new Map<string, number>();
  const userInFlight = new Map<string, number>();
  const activeChannels = new Set<string>();
  const authInFlight = new Map<string, number>();
  const waiting: PoolSlot[] = [];
  const userKeyOf = (request: Readonly<ReadSlotRequest>) =>
    request.instanceHash + "\n" + request.account;

  function hasCapacity(request: Readonly<ReadSlotRequest>): boolean {
    if (request.priority === "auth")
      return (authInFlight.get(request.instanceHash) ?? 0) < authReserve;
    return (
      (!request.serialKey || !activeChannels.has(request.serialKey)) &&
      (instanceInFlight.get(request.instanceHash) ?? 0) < perInstanceLimit &&
      (userInFlight.get(userKeyOf(request)) ?? 0) < perUserLimit
    );
  }

  function acquire(request: Readonly<ReadSlotRequest>): void {
    if (request.priority === "auth") {
      authInFlight.set(
        request.instanceHash,
        (authInFlight.get(request.instanceHash) ?? 0) + 1,
      );
      return;
    }
    instanceInFlight.set(
      request.instanceHash,
      (instanceInFlight.get(request.instanceHash) ?? 0) + 1,
    );
    if (request.serialKey) activeChannels.add(request.serialKey);
    const userKey = userKeyOf(request);
    userInFlight.set(userKey, (userInFlight.get(userKey) ?? 0) + 1);
  }

  function release(request: Readonly<ReadSlotRequest>): void {
    if (request.priority === "auth") {
      authInFlight.set(
        request.instanceHash,
        Math.max(0, (authInFlight.get(request.instanceHash) ?? 0) - 1),
      );
    } else {
      if (request.serialKey) activeChannels.delete(request.serialKey);
      instanceInFlight.set(
        request.instanceHash,
        Math.max(0, (instanceInFlight.get(request.instanceHash) ?? 0) - 1),
      );
      const userKey = userKeyOf(request);
      userInFlight.set(
        userKey,
        Math.max(0, (userInFlight.get(userKey) ?? 0) - 1),
      );
    }
    grant();
  }

  function grant(): void {
    for (let index = 0; index < waiting.length;) {
      const slot = waiting[index];
      if (!slot) break;
      if (!hasCapacity(slot.request)) {
        index += 1;
        continue;
      }
      waiting.splice(index, 1);
      acquire(slot.request);
      slot.resolve();
    }
  }

  async function withReadSlot<T>(
    request: ReadSlotRequest,
    fn: () => Promise<T>,
  ): Promise<T> {
    const { signal } = request;
    signal?.throwIfAborted();
    if (hasCapacity(request)) {
      acquire(request);
    } else {
      if (waiting.length >= maxQueueSize) {
        throw new BztError(
          "ZENTAO_UNAVAILABLE",
          "上游请求排队已满，请稍后重试。",
        );
      }
      await new Promise<void>((resolve, reject) => {
        const slot = {
          request,
          resolve: () => {
            signal?.removeEventListener("abort", abort);
            resolve();
          },
        };
        function abort() {
          const index = waiting.indexOf(slot);
          if (index !== -1) waiting.splice(index, 1);
          reject(signal?.reason);
        }
        waiting.push(slot);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
    try {
      return await fn();
    } finally {
      release(request);
    }
  }

  return { withReadSlot };
}

export type PartitionedReadPool = ReturnType<typeof createPartitionedReadPool>;

let readConcurrency = 8;
let readsInFlight = 0;
const waitingReads: Array<() => void> = [];
const writeTails = new Map<string, Promise<void>>();

function grantReadSlots(): void {
  while (readsInFlight < readConcurrency) {
    const next = waitingReads.shift();
    if (!next) return;
    readsInFlight++;
    next();
  }
}

export function configureReadConcurrency(concurrency: number): void {
  if (!concurrencySetting.safeParse(concurrency).success) {
    throw new BztError("INVALID_INPUT", "http.concurrency 必须是正整数。");
  }
  readConcurrency = concurrency;
  grantReadSlots();
}

export async function withReadSlot<T>(
  request: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const ready = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    function abort() {
      const index = waitingReads.indexOf(ready);
      if (index !== -1) waitingReads.splice(index, 1);
      reject(signal?.reason);
    }
    waitingReads.push(ready);
    signal?.addEventListener("abort", abort, { once: true });
    grantReadSlots();
  });
  try {
    signal?.throwIfAborted();
    return await request();
  } finally {
    readsInFlight--;
    grantReadSlots();
  }
}

export async function withInstanceWriteLock<T>(
  instance: string,
  request: () => Promise<T>,
): Promise<T> {
  const previous = writeTails.get(instance);
  const completion = Promise.withResolvers<void>();
  writeTails.set(instance, completion.promise);
  try {
    await previous;
    return await request();
  } finally {
    completion.resolve();
    if (writeTails.get(instance) === completion.promise)
      writeTails.delete(instance);
  }
}
