import { AsyncLocalStorage } from "node:async_hooks";

interface CachedRead {
  readonly status: number;
  readonly text: string;
}

const storage = new AsyncLocalStorage<Map<string, CachedRead>>();

/**
 * M2 授权安全读取缓存：只在一次业务调用内复用相同 Token + URL 的成功响应。
 * 调用结束即丢弃，不跨请求保留权限结论；每个读取仍按当前会话状态复核。
 */
export function withReadCache<T>(run: () => Promise<T>): Promise<T> {
  return storage.run(new Map(), run);
}

export function getCachedRead(key: string): CachedRead | undefined {
  return storage.getStore()?.get(key);
}

export function setCachedRead(key: string, value: CachedRead): void {
  storage.getStore()?.set(key, value);
}
