# Mobile fixtures

Use synthetic inputs for physical-device QA. This kit generates files and serves individual resources for a test harness. It does not implement the Orchestrator daemon API. Never direct an authenticated app or production send path to this server.

Run from the repository root with Python 3.9+ and a fresh temporary directory.

```sh
kit=test/mobile-live/fixtures
run=$(mktemp -d)
assets="$run/assets"
python3 "$kit/qa.py" generate "$assets"
```

## Attachment intake

The PNGs include Rose and Mint letter tiles, white, bright yellow, stripes, a 2560 × 1920 noisy image over 10 MiB, a truncated PNG, an empty file and 12 invalid bytes labeled PNG. The generator writes byte lengths and SHA-256 digests to `manifest.json`. Use the manifest from your run. The images reproduce the scenarios but differ from historical recordings.

- Feed Rose, bad, Mint into the clipboard adapter in order. Expect a warning and exactly two usable images in order. Repeat with truncated and empty in place of bad.
- Test white, bright and pattern over the remove control. Verify each tap removes the intended tile.
- Select large plus Mint repeatedly. Measure both the time to visible pixels and when Send becomes available. Compare the original size with the platform's source limits before interpreting a rejection.

### Android one-read clipboard source

Use JDK 17, Android SDK platform 35, build tools 35.0.1 and zip. Set `PLATFORM` and `BUILD_TOOLS` to installed SDK directory names for other versions. The build uses a disposable signing key. Install only on your reserved test phone after checking that the helper package is absent. The copy command replaces the clipboard, so use a test clipboard.

```sh
bash "$kit/android/build.sh" "$assets"
adb -s "$serial" shell pm list packages dev.orchestrator.mobilefixture
adb -s "$serial" install "$assets/source.apk"
adb -s "$serial" shell am start -n dev.orchestrator.mobilefixture/.Copy --es items mint --ei delay 3500
```

Paste into the focused draft, leave during preparation and return. Check that the original draft has one Mint and every other draft is empty. Repeat the copy command for each fresh attempt. Exercise explicit removal and a disposable account change before completion. Use `--es items rose,bad,mint` for a multi-item clip. Each Android UID gets one read per URI. The delay applies to each first open in milliseconds, up to 10000. Metadata queries do not count as an open.

Inspect `adb -s "$serial" logcat -d -s MobileFixture:I` for first and duplicate opens. Compare the logged UID with the QA app UID from `adb -s "$serial" shell pm list packages -U aoagents.dev.test`. Android clipboard previews and keyboards can read first under their own UIDs. A duplicate by the same UID fails even after the provider process restarts. The helper changes no Orchestrator permissions. Uninstall only your helper with `adb -s "$serial" uninstall dev.orchestrator.mobilefixture` after testing.

## Controlled reads and submissions

```sh
python3 "$kit/qa.py" serve "$assets" --port 38666 >"$run/events.jsonl" &
server=$!
python3 "$kit/qa.py" set "$assets" report.html --version 1 --delay 270
curl -i http://127.0.0.1:38666/report.html
```

Use the host URL directly from a local harness. For a physical Android device, `adb -s "$serial" reverse --no-rebind tcp:38666 tcp:38666` forwards device loopback. Only remove a mapping you created. An iPhone's loopback is separate from the Mac. Use the generated files directly in an isolated iOS fixture or an approved existing tunnel. The server binds exclusively to host loopback.

Each `set` replaces one route's state. Omitted options reset to status 200, zero delay, version 1 and the green report. Requests snapshot that state before sleeping, so later changes can overtake earlier responses. Sample with a stable URL. The harness must propagate the version ETag into its own metadata if testing a version-driven refresh.

```sh
python3 "$kit/qa.py" set "$assets" report.html --page orange --version 2 --delay 900
curl -sS http://127.0.0.1:38666/report.html >"$run/old.html" &
old=$!
sleep 0.2
python3 "$kit/qa.py" set "$assets" report.html --page purple --version 3 --delay 270
curl -sS http://127.0.0.1:38666/report.html >"$run/new.html"
wait "$old"
```

Inspect the event IDs and monotonic nanosecond timestamps to confirm actual ordering. A written response only establishes that the server completed a write. Collect device frames separately.

- Exercise metadata-only changes with the same page and a new version. Try `--status 503` during replacement, then restore access. Use 403 for denial and 404 or 410 for a deleted resource.
- Start with green, then switch to blue, white, black and blue in independent runs. Inspect whether an offline remount retains the last usable pixels. Compare with orange as a real update.
- Use `--page y41`, `y42`, `top`, `bottom`, `text`, `mark`, `near` and the other sparse controls shown by `python3 "$kit/qa.py" set --help`.
- Use `--page linked` and independently configure `mint.png --status 404` or `mint.png --status 503`. Reset with `python3 "$kit/qa.py" set "$assets" mint.png`.

Point a synthetic send callback at `POST /send`. Supply JSON like `{"text":"qa","images":[{"data":"...base64..."}]}`, up to 36 MiB per request. Each valid attempt logs ordered image and text byte counts and hashes, including on configured failure. Use `send --status 503 --delay 900` to exercise retries. Compare payload fingerprints with the manifest for unmodified bytes. Re-encoded files require a separate content check. This sink does not deduplicate or prove remote delivery.

Stop the server with `kill "$server"`. If you established the reverse mapping, run `adb -s "$serial" reverse --remove tcp:38666`. Keep any needed evidence and remove your disposable run directory.
