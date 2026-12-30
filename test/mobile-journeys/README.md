# Mobile return journeys

Run on a **fresh disposable Expo Go 58 simulator or emulator** with the synthetic export below. This is an opt-in functional test. It uses the Mulator UI API to read visible accessibility elements, follow their frames and save local JPEGs. Use only a session you just created for this test. Never point it at a personal device, an account session or a running development server.

The export uses the app's native tab layouts, Workers and Projects pages, session route, Chat timeline and composer from a committed revision. It isolates those routes in a test root. A single fake laptop supplies 320 workers across 12 projects. Conversations start with C0540–C0599 and serve earlier pages of 60. The request adapter rejects writes. W0001 stays unavailable until you leave that conversation. On recovery W0001 must have an empty composer, even after saving a draft in another chat.

The app needs its own native build for release testing. Expo Go uses React Native Text for custom iOS text views here. Speech, PDF and the native artifact gallery are unsupported. Native patches, custom views, production sign-in, synchronization and device performance are outside this check.

## Prepare locally

Use Node 22, npm, Git and tar. From the repository root, choose `ios` or `android` and use a clean shell without credentials. This exports HEAD and copies the journey adapters from the working directory. It does not modify the checkout.

```sh
platform=ios
suite="$PWD/test/mobile-journeys"
app=$(node "$suite/prepare.mjs")
out=$(mktemp -d)
mkdir "$out/assets"
(
  set -e
  cd "$app"
  export CI=1 EXPO_NO_TELEMETRY=1 EXPO_NO_DOTENV=1
  npm ci
  node_modules/.bin/tsgo --noEmit -p tsconfig.journeys.json
  NODE_ENV=production node_modules/.bin/expo export:embed --entry-file entry.js \
    --dev false --minify true --platform "$platform" --max-workers 2 \
    --bundle-output "$out/app.bundle" --assets-dest "$out/assets" --unstable-transform-profile hermes
)
node "$suite/serve.mjs" "$platform" "$app" "$out/app.bundle"
```

The loopback server holds the minified JS, a synthetic manifest, fonts and icons in memory. Keep the printed app revision, fixture source digest and bundle SHA-256 with the results. Do not expose Metro, the temporary export or source maps.

## Replay

Use Android 14 with the 412 × 916 logical screenshot profile, Launcher3 and three-button navigation for the Recents step. The iOS run used an iPhone 17 Pro simulator.

In another shell use your own private Mulator session with Expo Go SDK 58 and an independent short expiry. Check capacity before starting a paid session. The runner never provisions, chooses, extends or stops a device. Supply `MULATOR_API_KEY` through the environment and set `session` to your explicit session ID. Use the same platform as the export.

```sh
npx --yes @mulator/cli@0.3.1 tunnel 8178 --session "$session"
```

Keep that tunnel running. Open the project in another shell with the same `platform` and `session` variables.

```sh
npx --yes @mulator/cli@0.3.1 app open_url exp://127.0.0.1:8178 --session "$session"
```

Dismiss the Expo Go first-run tip and close the developer menu if shown. Start from the top of Workers. Use a new directory for the evidence.

```sh
evidence=$(mktemp -d)
node test/mobile-journeys/run.mjs "$platform" "$session" "$evidence/run"
```

Stop the session even on failure, verify it ended, stop the local server and tunnel and discard the temporary export. Repeat with a clean device for each run. Review any images before sharing.

- The board check expands a minimized iOS bar, requires two project cards with worker counts and no visible worker rows, then compares the same central worker on return. It rejects a selected tab with an error body or stale board rows.
- The chat check leaves the newest reply behind, goes Home and returns via the launcher on iOS or Recents on Android. The runner compares a message in the middle of the viewport. It allows two logical units for rounding and reports signed displacement and both frames in pt or dp.
- The composer check proves focus by typing and reading back the exact unsent text. It uses the iOS edge swipe or Android Back, checks the board position, reopens the same worker and checks the restored draft. Finally it reselects Workers and exercises the failed read, Back and recovery on W0001.

Keep the app revision, fixture and build fixed for repeated controls. The runner waits for matching visible IDs and frames on two successive polls at least 200 ms apart before recording a scroll position, including after Back. Each readiness check has a 15-second deadline. Remote command duration includes network latency and cannot measure time to first correct pixels.
