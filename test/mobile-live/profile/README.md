# Native profiling

Use Python 3.10+ on the host. Run inside your existing device reservation. The collector rejects a target that differs from `QA_DEVICE_ID`. Supply a fresh directory per invocation, even after a failed attempt. It never launches a target app or resets frame counters.

## Android

With the QA app in the foreground, set `SERIAL` and `PACKAGE` to the reserved phone and installed application ID.

```sh
RUN=$(mktemp -d)
PROFILE=test/mobile-live/profile/qa.py
python3 "$PROFILE" android "$SERIAL" "$RUN/before" --package "$PACKAGE"
# Exercise a fixed workload, then collect the same process again.
python3 "$PROFILE" android "$SERIAL" "$RUN/after" --package "$PACKAGE"
```

Each `summary.json` contains the main process identity, host wall times in nanoseconds, a dumpsys memory snapshot in KiB and cumulative gfxinfo counters. PSS includes shared memory proportionally. Heap and graphics rows are components of total PSS. Divide by 1024 for MiB. These samples do not measure peak allocations or isolated JS heap usage.

Only subtract counters from the same phone with matching package, PID and non-null `stats_start_ns`. Reject decreases and missing values. Divide the difference in janky frames by the positive difference in rendered frames for the observed jank fraction. These HWUI counters are neither a count of dropped frames nor a measure of visible pixels. Use Perfetto for scheduling attribution.

## iPhone

Use Xcode with Instruments. Set PROFILE and RUN as above, and UDID and PID for the phone and app. Verify the active QA app process via `xcrun devicectl device info processes --device "$UDID"` and check the build's signing team. Attach only to that process.

```sh
python3 "$PROFILE" ios "$UDID" "$RUN/cpu" --pid "$PID" \
  --template 'Time Profiler' --seconds 15
open "$RUN/cpu/profile.trace"
```

Run the workload once recording starts. For allocation analysis repeat with `--template Allocations` and a different directory. The duration is 1–180 seconds plus startup and finalization time. Instruments attaches by device and PID and may require development signing or device authorization. Inspect the recorded process and actual duration before interpreting samples. Failed captures can leave partial traces.

For an offline evidence report, collect summaries under its manifest directory and list paths such as `before/summary.json` and `after/summary.json` in `files`. Record the SHA, OS, model, workload and interpreted measurements in the manifest. Review summaries for identifying metadata before sharing. Keep raw traces private.
