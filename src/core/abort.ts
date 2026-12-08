import { addAbortListener } from "node:events";

export async function untilAbort<T>(
  result: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return result;
  // Attach the race even if aborted, so a late task rejection stays handled.
  const stopped = Promise.withResolvers<never>();
  const listener = addAbortListener(signal, () =>
    stopped.reject(signal.reason),
  );
  try {
    return await Promise.race([stopped.promise, result]);
  } finally {
    listener[Symbol.dispose]();
  }
}
