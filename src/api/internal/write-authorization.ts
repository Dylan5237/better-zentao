import { AsyncLocalStorage } from "node:async_hooks";

interface WriteAuthorization {
  readonly assertCurrent: () => void;
  readonly storyTargets?: ReadonlyMap<number, number> | undefined;
}

const currentAuthorization = new AsyncLocalStorage<WriteAuthorization>();

export function withZentaoWriteAuthorization<T>(
  assertCurrent: () => void,
  run: () => Promise<T>,
  storyTargets?: ReadonlyMap<number, number>,
): Promise<T> {
  return currentAuthorization.run({ assertCurrent, storyTargets }, run);
}

export function currentZentaoWriteAuthorization():
  WriteAuthorization | undefined {
  return currentAuthorization.getStore();
}
