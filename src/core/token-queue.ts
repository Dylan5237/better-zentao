const tails = new Map<string, Promise<void>>();

/**
 * M2 跨客户端 Token 协调：同一实例 + Token 的实际发送在进程内串行。
 * 只包住实际 fetch 的调用方；排队期间撤权由调用方在取得槽位后复核。
 */
export async function withSharedTokenSlot<T>(
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = tails.get(key);
  const gate = Promise.withResolvers<void>();
  const tail = (previous ?? Promise.resolve()).then(() => gate.promise);
  tails.set(key, tail);
  if (previous) await previous.catch(() => {});
  try {
    return await run();
  } finally {
    gate.resolve();
    if (tails.get(key) === tail) tails.delete(key);
  }
}
