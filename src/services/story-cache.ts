import type { CacheRepository } from "../core/store/repositories.ts";

export const storyCachePrefixes = ["story:", "stories:"] as const;

export interface StoryCacheState {
  generation: number;
  disabled: boolean;
}

// 缓存对象已按实例与账号隔离。跟踪查询和门户快照沿用同一对象的失效状态。
const states = new WeakMap<
  Pick<CacheRepository, "trimPrefix">,
  StoryCacheState
>();

export function storyCacheState(cache: Pick<CacheRepository, "trimPrefix">) {
  let state = states.get(cache);
  if (!state) {
    state = { generation: 0, disabled: false };
    states.set(cache, state);
  }
  return state;
}
