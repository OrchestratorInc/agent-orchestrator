import { validateSource } from "./compare.mjs";

const maximum = readings => readings.length ? readings.reduce((a, b) => Math.max(a, b)) : null;

export function summarizeSoak(input) {
  validateSource(input);
  const { samples, ...source } = input;
  const synthetic = source.data === "synthetic" || source.synthetic === true;
  if (!synthetic || (source.data !== undefined && source.data !== "synthetic") ||
      (source.synthetic !== undefined && source.synthetic !== true) ||
      !["node", "android", "ios"].includes(source.platform) || !source.samplePoint?.trim() ||
      !["virtual", "elapsed"].includes(source.clock) || !Array.isArray(samples) || !samples.length) {
    throw Error("Expected synthetic samples with samplePoint and clock");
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
    for (const flag of ["verified", "control", "controlDetected"]) {
      if (Object.hasOwn(sample, flag) && typeof sample[flag] !== "boolean") throw Error(`Invalid ${flag}`);
    }
    for (const key of metrics) {
      const value = sample[key];
      if (value !== null && (!Number.isFinite(value) || value < 0 || (key !== "recoveryMs" && !Number.isSafeInteger(value)))) {
        throw Error(`Invalid or missing ${key}`);
      }
    }
    if (sample.peakPendingToDate != null &&
        (!Number.isSafeInteger(sample.peakPendingToDate) || sample.peakPendingToDate < (sample.pendingOperations ?? 0))) {
      throw Error("Invalid peakPendingToDate");
    }
    counts[phase]++;
    previous = sample;
  }
  const steady = samples.filter(s => s.phase === "steady");
  const first = steady[0]?.settledHeapBytes;
  const last = steady.at(-1)?.settledHeapBytes;
  const comparable = steady.length >= 2 && steady.every(s =>
    s.arm === steady[0].arm && s.verified !== false && !s.control);
  const pending = samples.map(s => s.pendingOperations).filter(v => v !== null);
  const peaks = samples.map(s => s.peakPendingToDate).filter(v => v != null);
  return {
    ...source, counts, samples,
    detectedChatCycles: source.journey === "chat-stream-recovery"
      ? samples.filter(s => s.control === true && s.controlDetected === true).length : 0,
    steadyHeapDeltaBytes: comparable && first != null && last != null ? last - first : null,
    reportedPeakPending: maximum(peaks),
    peakObservedPending: maximum(pending),
    pendingSamples: pending.length,
    finalCleanup: counts.cleanup ? samples.at(-1) : null,
  };
}

export function diagnostics(rows) {
  const fields = ["arm", "phase", "appSha", "platform", "os", "device", "buildKind", "build", "fixture", "journey", "clock", "scope", "probe"];
  const groups = new Map();
  if (!rows.length) throw Error("No diagnostic samples");
  for (const row of rows) {
    if (row.synthetic !== true || (row.data !== undefined && row.data !== "synthetic") ||
        !Number.isSafeInteger(row.cycle) || row.cycle < 0 ||
        typeof row.verified !== "boolean" || typeof row.control !== "boolean" || typeof row.controlDetected !== "boolean" ||
        (row.value === null ? !row.unavailable?.trim() : !Number.isFinite(row.value) || row.unavailable != null)) {
      throw Error("Incomplete synthetic diagnostic");
    }
    if (![...fields, "metric", "unit"].every(field => typeof row[field] === "string" && row[field].trim())) {
      throw Error("Missing diagnostic provenance");
    }
    const key = JSON.stringify([...fields.map(field => row[field]), row.cycle]);
    if (!groups.has(key)) groups.set(key, { readings: [] });
    const cycle = groups.get(key);
    if (cycle.readings.some(r => r.metric === row.metric)) throw Error("Duplicate cycle metric");
    cycle.readings.push(row);
  }
  const cycles = [...groups.values()];
  const detectedChatCycles = cycles.filter(c => c.readings.some(row =>
    row.journey === "chat-stream-recovery" && row.control && row.controlDetected)).length;
  return { detectedChatCycles, cycles };
}
