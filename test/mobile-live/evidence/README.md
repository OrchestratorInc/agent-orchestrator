# Physical mobile evidence

Use Python 3.10 or newer. Pixel analysis also needs `ffprobe` and `ffmpeg` with `-fps_mode` support. The report builder uses only the Python standard library. Run these commands at the repository root.

## Record a controlled scenario

Use a synthetic draft or artifact. Hide notifications and keep credentials and personal conversations off screen. Resolve the physical device ID with adb or devicectl. Confirm the target is free. When the preflight tool from #13661 is available, prefix the recording command with `python3 test/mobile-live/doctor.py --platform android --reserve "$SERIAL" --` to reserve it.

```sh
RUN=$(mktemp -d)
QA=test/mobile-live/evidence/qa.py
python3 "$QA" record android "$SERIAL" "$RUN/pixel.mp4" --seconds 12
```

For iPhone use `--platform ios --reserve "$UDID"` and `record ios "$UDID" "$RUN/phone.mp4"`. Android uses adb and removes the unique remote clip after pulling it. iPhone requires an Xcode version with `xcrun devicectl device capture screenrecording`. Run the recorder inside the existing reservation if one covers your whole scenario. Use a fresh MP4 path and 1–180 seconds. Review the recording locally before exporting any evidence.

## Measure a fixed region

Choose a stable, distinct fixture color and crop the actual view, excluding instrumentation and nearby content. Use a known absent frame as a negative control. The large PNG fixture includes an amber band (`F79B2D`). The example coordinates and frames are from a 1260 × 2736 recording. Adapt them to your clip.

```sh
python3 "$QA" pixels "$RUN/phone.mp4" --roi 0,1170,522,1566 --rgb F79B2D \
  --start-frame 161 --end-frame 180 --save 161,177 --out "$RUN/field"
```

- Coordinates are `x,y,width,height` from the top left of the unrotated encoded image. Use a new output directory. Frame numbers are zero-based and inclusive. Omit both bounds for the entire recording. `--save` exports only the requested crops.
- `frames.csv` gives decoded timestamps, elapsed milliseconds, matching pixel counts and threshold results. Each channel must fall within `--tolerance` (default 45) of the target. The default `--min-pixels` is 501.
- `summary.json` includes the first matching frame and elapsed time from the chosen start frame. No match yields `null`. Pick an observable start event and document it. Check the frames around the transition manually.
- A missing color can mean a placeholder, wrong image, valid replacement or a moving target. Check those separately. This fixed crop does not track moving tiles. Recording gaps limit precision. Use a device profiler for dropped frames and CPU.

## Build an offline report

Write `$RUN/manifest.json` after inspecting each crop. Use full commit IDs, device details, configuration and test boundaries. Distinguish local callback counts from remote delivery. The example below uses illustrative results.

```json
{
  "title": "Image paste verification",
  "verdict": "Hold until the cross-app case is verified.",
  "builds": ["Replace with tested SHA, model, OS, build and instrumentation"],
  "cases": [
    {"case": "Paste", "status": "Partial", "detail": "First amber pixels at +267 ms from pending. Cross-app grant untested."}
  ],
  "figures": [
    {"file": "field/161.png", "caption": "Pending"},
    {"file": "field/177.png", "caption": "First sampled amber pixels"}
  ],
  "files": ["field/frames.csv", "field/summary.json"]
}
```

```sh
python3 "$QA" report "$RUN/manifest.json" --max-mb 24
```

Allowed statuses are Pass, Fail, Partial, Blocked and Untested. Only listed PNG and JPEG figures are embedded in `handoff/report.html`. The ZIP at `handoff/handoff.zip` contains the HTML plus only the relative paths in `files`. Paths must stay under the manifest directory and cannot use symlinks. Media bytes and metadata are preserved. Remove sensitive details before listing any file. Open the HTML offline and inspect the ZIP contents before sharing.

Both files must fit the decimal MB limit (1–24, default 24). No evidence is silently dropped. Reduce selected files or compress figures if needed. Move the previous handoff before rebuilding. Keep original recordings private unless explicitly selected for sharing.
