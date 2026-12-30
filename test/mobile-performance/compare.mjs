import { isDeepStrictEqual } from "node:util";

const units = { work: "count", interaction: "ms", content: "ms", pss: "KiB", footprint: "bytes" };

const label = value => typeof value === "string" && value.trim().length > 0;

export function validateSource(run) {
  for (const key of ["build", "buildKind", "journey", "device", "os", "runtime", "platform"]) {
    if (!label(run[key])) throw Error(`Missing ${key}`);
  }
  if (typeof run.appSha !== "string" || !/^[0-9a-f]{40}$/.test(run.appSha)) throw Error("Expected full appSha");
  const fixture = run.fixture;
  if (!fixture || !(label(fixture.version) || Number.isSafeInteger(fixture.version)) ||
      !(label(fixture.seed) || Number.isSafeInteger(fixture.seed)) ||
      typeof fixture.digest !== "string" || !/^[0-9a-f]{64}$/.test(fixture.digest)) {
    throw Error("Expected fixture version, seed and SHA-256 digest");
  }
}

function validate(run) {
  validateSource(run);
  const { platform, metric, unit, samples, planned, appSha, build, ...profile } = run;
  if (!["android", "ios"].includes(platform) || !label(metric) || !Object.hasOwn(units, metric) || units[metric] !== unit ||
      (metric === "pss" && platform !== "android") || (metric === "footprint" && platform !== "ios")) {
    throw Error("Unsupported platform, metric or unit");
  }
  if (!label(profile.phase) || !label(profile.probe) || profile.data !== "synthetic" || (profile.synthetic !== undefined && profile.synthetic !== true)) {
    throw Error("Expected synthetic data with a phase and a named probe");
  }
  if (unit === "ms" && profile.clock !== "elapsed") throw Error("Latency requires an elapsed clock");
  if (!Number.isSafeInteger(planned) || planned < 2 || !Array.isArray(samples) || samples.length !== planned) {
    throw Error("Need all planned samples and at least two pairs");
  }
  for (const [i, sample] of samples.entries()) {
    if (sample?.iteration !== i + 1 || ![1, 2].includes(sample.position)) throw Error(`Invalid pair at iteration ${i + 1}`);
    if (sample.verified !== true || sample.unavailable != null) throw Error(`Unverified or unavailable iteration ${i + 1}`);
    const raw = sample.raw;
    if (run.journey === "workers-projects-return" && (!label(raw?.anchor) || raw.destinationVisible !== true || raw.sameAnchor !== true)) {
      throw Error("Need actual Projects content and the same named Workers anchor");
    }
    if (run.journey === "workers-projects-return" && raw.anchor !== samples[0].raw.anchor) {
      throw Error("Changed Workers anchor within a run");
    }
    if (raw?.anchorDeltaY != null && (!Number.isFinite(raw.anchorDeltaY) || raw.unit !== (platform === "ios" ? "pt" : "dp"))) {
      throw Error("Invalid anchor offset or logical unit");
    }
    for (const check of ["destinationVisible", "sameAnchor", "draftTextMatches", "inputFocused"]) {
      if (raw && Object.hasOwn(raw, check) && raw[check] !== true) throw Error(`Failed ${check}`);
    }
    const value = sample.value;
    if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER ||
        (value === 0 && metric !== "work") || (unit !== "ms" && !Number.isInteger(value))) {
      throw Error(`Invalid ${metric} at iteration ${i + 1}`);
    }
  }
  return { ...profile, platform, metric, unit };
}

function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[Math.floor((values.length - 1) / 2)] + sorted[Math.floor(values.length / 2)]) / 2;
}

function paired(a, b) {
  if (a.planned !== b.planned) throw Error("Unmatched sample counts");
  const rows = a.samples.map(({ iteration, position, value }, i) => {
    const other = b.samples[i];
    if (a.samples[i].raw?.anchor !== other.raw?.anchor) throw Error(`Different anchors at iteration ${iteration}`);
    if (position === other.position) throw Error(`Duplicate position at iteration ${iteration}`);
    return { iteration, order: position === 1 ? "AB" : "BA", a: value, b: other.value, delta: other.value - value };
  });
  const orders = ["AB", "BA"].map(order => rows.filter(row => row.order === order).map(row => row.delta));
  if (orders.some(group => !group.length)) throw Error("Need both AB and BA order");
  const deltas = rows.map(row => row.delta);
  return {
    rows, orders: orders.map(median), delta: median(deltas),
    a: median(rows.map(row => row.a)), b: median(rows.map(row => row.b)),
    min: deltas.reduce((a, b) => Math.min(a, b)), max: deltas.reduce((a, b) => Math.max(a, b)),
  };
}

export function compare(control, repeat, before, after) {
  const profile = validate(before);
  for (const run of [control, repeat, after]) {
    const other = validate(run);
    if (profile.journey === "workers-projects-return" && run.samples[0].raw.anchor !== before.samples[0].raw.anchor) {
      throw Error("Changed Workers anchor across runs");
    }
    if (!isDeepStrictEqual(profile, other)) throw Error("Incompatible measurement profiles");
  }
  if ([control, repeat].some(run => run.build !== before.build || run.appSha !== before.appSha)) {
    throw Error("A/A must use the baseline build and appSha");
  }
  const aa = paired(control, repeat);
  const ab = paired(before, after);
  const noise = Math.max(Math.abs(aa.min), Math.abs(aa.max));
  const warnings = [];
  if (before.build === after.build) warnings.push("Identical build repeat");
  if (Math.min(aa.rows.length, ab.rows.length) < 5) warnings.push("Fewer than five pairs");
  if (Math.abs(ab.delta) <= noise) warnings.push("Within observed A/A noise");
  if (ab.orders.some(d => Math.sign(d) !== Math.sign(ab.delta) || Math.abs(d) <= noise)) warnings.push("Direction unclear across orders");
  if (ab.min < 0 && ab.max > 0) warnings.push("Pairs disagree");
  if (Math.abs(ab.a - (aa.a + aa.b) / 2) > noise) warnings.push("Baseline drift exceeds A/A noise");
  return { profile, aa, ab, noise, warnings };
}
