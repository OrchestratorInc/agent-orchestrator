# Mobile journey comparisons

Use Node 22+ from the repository root. No install, device discovery, account access or CI gate. Collect synthetic runs on one device at a time. Compare within Android or within iOS, keeping the runtime, fixture, probe and process state fixed. Run the exact same baseline binary twice per control pair before comparing builds.

## Try it locally

The following example generates **illustrative** work counts and a standalone HTML report. Replace the arrays with observed samples for real comparisons. The two optional final arguments are reviewed, matching before and after PNGs. The report embeds the complete inputs, including raw diagnostics. Never pass account data, private recordings, tokens or device identifiers.

```sh
tool=test/mobile-performance
node --test "$tool/compare.test.mjs"
out=$(mktemp -d)
node --input-type=module - "$out" <<'JS'
import { writeFileSync } from "node:fs";
const profile = {
  data: "synthetic", platform: "ios", device: "simulator portrait 402x874 @3 dark",
  os: "27.2", runtime: "Hermes", buildKind: "Expo Go 58", appSha: "a".repeat(40),
  fixture: {version: 1, seed: 17, digest: "b".repeat(64)}, events: "paused",
  journey: "workers-projects-return", phase: "warm", probe: "Workers render calls",
  metric: "work", unit: "count", planned: 6
};
function write(name, first, values, build = "baseline") {
  const samples = values.map((value, i) => ({
    iteration: i + 1, position: i % 2 ? 3 - first : first, verified: true, value,
    raw: { destinationVisible: true, sameAnchor: true, anchor: "W0040", anchorDeltaY: 0, unit: "pt" }
  }));
  writeFileSync(process.argv[2] + "/" + name + ".json", JSON.stringify({...profile, build, samples}));
}
write("control", 1, [5,4,5,4,5,4]);
write("repeat",  2, [4,5,5,4,5,5]);
write("before",  1, [5,5,4,4,5,4]);
write("after",   2, [4,5,4,3,5,3], "candidate");
JS
node "$tool/report.mjs" "$out/control.json" "$out/repeat.json" \
  "$out/before.json" "$out/after.json" > "$out/report.html"
echo "$out/report.html"
```

## Capture

- Record the full app commit in `appSha` and the installed APK or bundle digest in `build`. Use the fixture version, seed and SHA-256 of the exact input bytes, including the final LF if present. Keep the same screen size, scale, theme, OS, device profile, runtime, network, update cadence and measurement window. Put these in the profile. All extra top-level metadata is matched too. Keep Expo Go, development builds, Release, simulators and physical devices separate.
- Predeclare `planned` pairs per experiment. Alternate AB and BA, with at least five pairs each for A/A and A/B where practical. In A/A, B is the repeated A. Preserve capture order via `position` (1 or 2), with one sample per arm per consecutive `iteration` starting at 1. Keep raw values and landmarks in `sample.raw`. Use separate files for each metric, cold vs warm, events paused vs replaying and other changes in conditions.
- For `workers-projects-return`, start on visible synthetic Workers, scroll to a stable row and note its ID and visible bounds. Use the same target across all four runs. Switch to Projects and verify a project row. Return to Workers and check the same ID and offset. A highlighted tab alone is insufficient. Supply a synthetic row ID in `raw.anchor` and `raw.destinationVisible` and `raw.sameAnchor` booleans. Keep Y deltas signed in Android dp or iOS pt. For editing journeys also check `draftTextMatches` and `inputFocused` where applicable. These checks are operator or driver assertions. The tool cannot infer correctness from screenshots.
- Set `verified: true` only after verifying content and a complete measurement. On failure retain `verified: false, value: null, unavailable: "reason"` in the run log. Missing or invalid input stops comparison. Investigate failures and repeat the complete pair, documenting exclusions. Never drop a slow valid pair. Capture pixels separately from timings.

### Signals

| metric | unit | Measurement boundary |
| --- | --- | --- |
| work | count | Calls to one named function during the journey, including measured zero |
| interaction | ms | Input to a defined response on one monotonic clock |
| content | ms | Input to first verified correct content on one monotonic clock |
| pss | KiB | Android process total PSS at a fixed point |
| footprint | bytes | iOS process physical footprint from a native instrument at a fixed point |

For latency metrics include `clock: "elapsed"`. In a disposable test harness, import `startProbe` from `probe.mjs`, call `const probe = startProbe()` at input, then `probe.tick()` at the named work site. Call `probe.finish(verified)` once at the endpoint. Use `work` or `elapsedMs` as the sample value and retain `raw`. A JS callback measures JS response. It cannot certify displayed pixels. Use a presentation trace with content verification for pixel latency. Never time a remote driver round trip. Frame cadence, jank, energy and leak diagnosis are unsupported.

For a dedicated synthetic Android emulator, verify the expected foreground package and stable PID throughout. At the same settle delay on each run, read one process only. The Android 13 example uses `--local` to avoid calling back into a busy app. Record this in `probe` and keep collection mode fixed. Treat a timeout as unavailable.

```sh
pid=$(adb -s "$SERIAL" shell pidof -s "$PACKAGE")
adb -s "$SERIAL" shell dumpsys meminfo --local -s "$pid" | node "$tool/report.mjs" pss "$pid"
```

## Read the result

The report shows each B − A, its median and range, and separate AB and BA medians. Noise is the largest absolute observed A/A delta. Short series, identical builds, drift of the baseline median from the control midpoint beyond that noise, mixed signs and ambiguous order results are flagged. These are descriptive cautions. A direction outside observed noise is still subject to sampling error. No emulator result establishes production speed. Exit status indicates input validity only.

## Soak diagnostics

`node test/mobile-performance/report.mjs soak soak.json` prints a separate JSON summary. Use the same synthetic source fields through `fixture`, with `platform` (node, android, ios), the exact runtime, `journey`, `samplePoint` (e.g. post-GC), `clock` (`virtual` or `elapsed`) and chronological `samples`. Each has `phase` (warmup, steady, cleanup), consecutive `cycle` within phase and the following readings, each nullable when unavailable.

```json
{"phase":"steady","cycle":1,"settledHeapBytes":41000,"activeSubscriptions":1,"pendingOperations":0,"duplicateRows":0,"staleRows":0,"recoveryMs":null}
```

Device envelopes can use `synthetic: true` in place of `data: "synthetic"`. Retain each run and its sampling point. The heap delta uses the last minus the first steady reading only and stays null without both endpoints in separate cycles or with mixed arms, failed checks or injected controls. Peak observed pending operations includes all phases. A producer’s optional `peakPendingToDate` can include work between samples and is reported separately. Check sample counts and final cleanup before interpreting it. Keep JS heap separate from native memory and virtual time separate from elapsed time.

## Device diagnostics in JSONL

`node test/mobile-performance/report.mjs diagnostics readings.jsonl` groups raw single-metric rows by cycle without inferring A/B pairs or a speed change. Supply one experiment per file. Never add counts from two exports of the same experiment. Use `synthetic: true`, `fixture` as the input digest string, and the original `appSha`, `platform`, `os`, `device`, `buildKind`, `build`, `journey`, `clock`, `scope`, `probe`, `arm`, `phase` and integer `cycle`. Each reading keeps its metric, unit, value, verification and boolean `control` and `controlDetected` flags. A null value requires an `unavailable` reason. Preserve iteration and position on the original rows. The detected fault count includes each flagged `chat-stream-recovery` cycle once, even when its flag also appears on anchor readings.
