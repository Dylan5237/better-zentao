import { AsyncLocalStorage } from "node:async_hooks";

const currentAuthorization = new AsyncLocalStorage<() => void>();

export function withZentaoWriteAuthorization<T>(
  assertCurrent: () => void,
  run: () => Promise<T>,
): Promise<T> {
  return currentAuthorization.run(assertCurrent, run);
}

export function currentZentaoWriteAuthorization(): (() => void) | undefined {
  return currentAuthorization.getStore();
}
