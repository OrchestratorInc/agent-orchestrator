import { validateSource } from "./compare.mjs";

export function summarizeSoak(input) {
  validateSource(input);
  const { samples, ...source } = input;
  if (source.platform !== "node" || source.data !== "synthetic" || !source.samplePoint?.trim() ||
      !["virtual", "elapsed"].includes(source.clock) || !Array.isArray(samples) || !samples.length) {
    throw Error("Expected synthetic Node samples with samplePoint and clock");
  }
  const phases = ["warmup", "steady", "cleanup"];
  const counts = { warmup: 0, steady: 0, cleanup: 0 };
  const metrics = ["settledHeapBytes", "activeSubscriptions", "pendingOperations", "duplicateRows", "staleRows", "recoveryMs"];
  let previous;
  for (const sample of samples) {
    const { phase, cycle } = sample;
    if (!phases.includes(phase) || !Number.isSafeInteger(cycle) || cycle < 0 ||
        (previous && (phases.indexOf(phase) < phases.indexOf(previous.phase) ||
        (phase === previous.phase && cycle !== previous.cycle + 1)))) throw Error("Invalid phase or cycle sequence");
    for (const key of metrics) {
      const value = sample[key];
      if (value !== null && (!Number.isFinite(value) || value < 0 || (key !== "recoveryMs" && !Number.isSafeInteger(value)))) {
        throw Error(`Invalid or missing ${key}`);
      }
    }
    counts[phase]++;
    previous = sample;
  }
  const steady = samples.filter(s => s.phase === "steady");
  const first = steady[0]?.settledHeapBytes;
  const last = steady.at(-1)?.settledHeapBytes;
  const pending = samples.map(s => s.pendingOperations).filter(v => v !== null);
  return {
    ...source, counts, samples,
    steadyHeapDeltaBytes: steady.length >= 2 && first != null && last != null ? last - first : null,
    peakObservedPending: pending.length ? Math.max(...pending) : null,
    pendingSamples: pending.length,
    finalCleanup: counts.cleanup ? samples.at(-1) : null,
  };
}
