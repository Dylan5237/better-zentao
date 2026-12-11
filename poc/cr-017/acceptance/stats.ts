/** Small deterministic statistics helpers for benchmark evidence. */
export interface TimingSummary {
  readonly samples: number;
  readonly minMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
  readonly meanMs: number;
}

export function summarizeTiming(samples: readonly number[]): TimingSummary {
  if (samples.length === 0)
    return { samples: 0, minMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, meanMs: 0 };
  const sorted = [...samples].sort((left, right) => left - right);
  const at = (percent: number) => {
    const index = Math.min(
      sorted.length - 1,
      Math.max(0, Math.ceil((percent / 100) * sorted.length) - 1),
    );
    return sorted[index] ?? 0;
  };
  const total = sorted.reduce((sum, value) => sum + value, 0);
  return {
    samples: sorted.length,
    minMs: sorted[0] ?? 0,
    p50Ms: at(50),
    p95Ms: at(95),
    maxMs: sorted.at(-1) ?? 0,
    meanMs: total / sorted.length,
  };
}

export function rounded(value: number, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function elapsedMs(started: number) {
  return rounded(performance.now() - started);
}
