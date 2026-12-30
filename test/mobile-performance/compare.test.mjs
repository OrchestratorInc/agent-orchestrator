import assert from "node:assert/strict";
import test from "node:test";
import { compare } from "./compare.mjs";
import { androidPss, startProbe } from "./probe.mjs";
import { diagnostics, summarizeSoak } from "./soak.mjs";

function arm(position, values, build = "baseline") {
  return {
    data: "synthetic", appSha: "a".repeat(40), build, buildKind: "release",
    device: "emulator", os: "13", platform: "android", runtime: "Hermes",
    fixture: { version: 1, seed: 17, digest: "b".repeat(64) },
    journey: "workers-projects-return", phase: "warm", probe: "row renders", metric: "work", unit: "count",
    planned: values.length,
    samples: values.map((value, i) => ({
      iteration: i + 1, position: i % 2 ? 3 - position : position, value,
      verified: true, raw: { destinationVisible: true, sameAnchor: true, anchor: "W0040" },
    })),
  };
}

function inputs() {
  const values = [10, 10, 11, 10, 10, 10];
  return [arm(1, values), arm(2, [10, 9, 10, 10, 10, 10]), arm(1, values), arm(2, [0, 6, 8, 6, 6, 2], "candidate")];
}

test("pairs B minus A in either order and preserves zero work and the worst run", () => {
  const { ab, noise, warnings } = compare(...inputs());
  assert.deepEqual(ab.rows.map(r => r.delta), [-10, -4, -3, -4, -4, -8]);
  assert.equal(ab.delta, -4);
  assert.equal(noise, 1);
  assert.deepEqual(warnings, []);
});

test("rejects incomplete or duplicated pairs, censored results and failed content checks", () => {
  for (const patch of [
    { value: null }, { value: NaN }, { value: Infinity }, { value: -1 }, { value: "1" }, { value: 0.2 },
    { iteration: 2 }, { position: 1 }, { verified: false }, { unavailable: "timeout" },
    { raw: { destinationVisible: true, sameAnchor: false } }, { raw: { sameAnchor: true } },
    { raw: { destinationVisible: true, sameAnchor: true, anchor: "W0040", draftTextMatches: false } },
    { raw: { destinationVisible: true, sameAnchor: true, anchor: "W0039" } },
    { raw: { destinationVisible: true, sameAnchor: true, anchor: "W0040", anchorDeltaY: 2, unit: "pt" } },
  ]) {
    const runs = inputs();
    Object.assign(runs[3].samples[0], patch);
    assert.throws(() => compare(...runs));
  }
  const runs = inputs();
  runs[3].samples.pop();
  assert.throws(() => compare(...runs), /planned/);
});

test("refuses drift in A/A builds, fixtures, platforms, runtime and units", () => {
  for (const patch of [
    { appSha: "d".repeat(40) }, { build: "other" }, { phase: "cold" }, { runtime: "Node" },
    { fixture: { version: 1, seed: 18, digest: "b".repeat(64) } }, { platform: "ios" },
    { unit: "bytes" }, { data: "live" }, { metric: "fps" }, { buildKind: "Expo Go" },
  ]) {
    const runs = inputs();
    Object.assign(runs[1], patch);
    assert.throws(() => compare(...runs));
  }
});

test("marks a second identical-build run inconclusive and rejects zero latency", () => {
  const runs = inputs();
  runs[3].build = runs[2].build;
  assert.ok(compare(...runs).warnings.includes("Identical build repeat"));
  for (const run of runs) Object.assign(run, { metric: "content", unit: "ms" });
  assert.throws(() => compare(...runs), /elapsed clock/);
  for (const run of runs) run.clock = "elapsed";
  assert.throws(() => compare(...runs), /Invalid content/);
});

test("makes control noise, order dependence and baseline drift visible", () => {
  const runs = inputs();
  runs[1].samples[0].value = 18;
  runs[3] = arm(2, [2, 12, 2, 12, 2, 12], "candidate");
  assert.deepEqual(compare(...runs).ab.orders, [-8, 2]);
  assert.ok(compare(...runs).warnings.includes("Within observed A/A noise"));
  assert.ok(compare(...runs).warnings.includes("Pairs disagree"));
  runs[2].samples.forEach(s => s.value = 25);
  assert.ok(compare(...runs).warnings.includes("Baseline drift exceeds A/A noise"));
  for (const run of runs) run.samples.forEach(s => s.position = run.samples[0].position);
  assert.throws(() => compare(...runs), /both AB and BA/);
});

test("counts only the open window and never turns a missed destination into zero work", () => {
  const probe = startProbe();
  probe.tick();
  probe.tick();
  assert.equal(probe.finish(true).work, 2);
  assert.throws(() => probe.finish(true));
  assert.equal(startProbe().finish(false).value, null);
});

test("takes Android total PSS only from a single matching process", () => {
  const dump = "** MEMINFO in pid 678 [sample] **\n TOTAL PSS:  1040    TOTAL RSS:  2052";
  assert.equal(androidPss(dump, "678"), 1040);
  assert.throws(() => androidPss(dump, "679"));
  assert.throws(() => androidPss(dump + dump, "678"));
  assert.throws(() => androidPss(dump.replace("1040", "1040.5"), "678"));
  assert.throws(() => androidPss("TOTAL RSS: 2052", "678"));
  assert.throws(() => androidPss("** MEMINFO in pid 678 [sample] **\nGot IoException! java.io.IOException: Timeout", "678"));
});

test("uses steady endpoints only, preserving nulls, units and cleanup", () => {
  const samples = ["warmup", "steady", "steady", "cleanup"].map((phase, cycle) => ({
    phase, cycle, settledHeapBytes: [20, 200, 190, 130][cycle], pendingOperations: [0, 7, null, 0][cycle],
    activeSubscriptions: 0, duplicateRows: 0, staleRows: 0, recoveryMs: null,
  }));
  const run = { ...arm(1, []), platform: "node", runtime: "Node 22", samplePoint: "post-GC", clock: "virtual", samples };
  const result = summarizeSoak(run);
  assert.equal(result.steadyHeapDeltaBytes, -10);
  assert.equal(result.peakObservedPending, 7);
  assert.equal(result.pendingSamples, 3);
  assert.equal(result.finalCleanup.phase, "cleanup");
  for (const flag of [{ verified: "false" }, { control: 0 }, { controlDetected: null }]) {
    assert.throws(() => summarizeSoak({ ...run, samples: [{ ...samples[1], ...flag }, samples[2]] }), /Invalid/);
  }
  const missing = summarizeSoak({ ...run, samples: [samples[2]] });
  assert.equal(missing.reportedPeakPending, null);
  assert.equal(missing.peakObservedPending, null);
  samples[1].settledHeapBytes = null;
  assert.equal(summarizeSoak(run).steadyHeapDeltaBytes, null);
  assert.equal(summarizeSoak({ ...run, samples: [samples[2]] }).steadyHeapDeltaBytes, null);
});

test("counts a dropped sync once per chat cycle and keeps anchor controls and nulls separate", () => {
  const row = {
    ...arm(1, []), synthetic: true, fixture: "b".repeat(64), journey: "chat-stream-recovery",
    scope: "test shell", clock: "elapsed", cycle: 1, arm: "drop-sync", phase: "steady",
    control: true, controlDetected: true, verified: false, metric: "staleRows", value: 1,
  };
  const rows = [
    row,
    { ...row, metric: "recoveryMs", unit: "ms", value: null, unavailable: "missed sync" },
    { ...row, journey: "workers-projects-return", verified: true, metric: "anchorDelta", unit: "dp", value: 0 },
  ];
  const result = diagnostics(rows);
  assert.equal(result.detectedChatCycles, 1);
  assert.equal(result.cycles.length, 2);
  assert.deepEqual(result.cycles.flatMap(c => c.readings), rows);
  assert.throws(() => diagnostics([...rows, row]), /Duplicate/);
  assert.throws(() => diagnostics([{ ...row, data: "live" }]), /synthetic/);
});

test("keeps device fault controls, peak counters and heap samples distinct", () => {
  const source = arm(1, []);
  delete source.data;
  const samples = [true, false, false, true].map((control, i) => ({
    phase: "steady", cycle: i + 1, arm: control ? "drop-sync" : "clean",
    verified: !control, control, controlDetected: control, staleRows: Number(control),
    settledHeapBytes: 120 + i, pendingOperations: 0, peakPendingToDate: 4,
    activeSubscriptions: 1, duplicateRows: 0, recoveryMs: control ? null : 1133,
  }));
  const run = { ...source, journey: "chat-stream-recovery", synthetic: true, samplePoint: "after reconnect", clock: "elapsed", samples };
  const result = summarizeSoak(run);
  assert.equal(result.steadyHeapDeltaBytes, null);
  assert.equal(result.detectedChatCycles, 2);
  assert.equal(result.peakObservedPending, 0);
  assert.equal(result.reportedPeakPending, 4);
  assert.equal(result.finalCleanup, null);
  assert.throws(() => summarizeSoak({ ...run, data: "live" }));
});
