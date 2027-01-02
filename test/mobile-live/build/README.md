# Physical Release builds

Run these commands from the repo root for **trusted commits**. Building runs npm lifecycle scripts, Expo plugins and the target revision’s native build code with local privileges. The scratch export isolates generated files, but it is not a sandbox. Use a dedicated build host or account without sensitive credentials for untrusted code.

Install Python 3.9+, Git, tar and the [mobile prerequisites](../../../packages/mobile/README.md#prerequisites). Android needs JDK 17, `ANDROID_HOME` with SDK build-tools and an arm64 phone. iOS needs a Mac, CocoaPods, Xcode and existing development signing assets covering the QA app and its extension. The script does not register devices or request signing changes.

## Build

Choose a full SHA already present in local Git. This example takes a committed HEAD. Local edits are excluded. Use a new directory outside the repo for each run.

```sh
QA=test/mobile-live/build/qa.py
SHA=$(git rev-parse HEAD)
RUN=$(mktemp -d)
python3 "$QA" build android --sha "$SHA" --out "$RUN/android" --dry-run
python3 "$QA" build android --sha "$SHA" --out "$RUN/android"
python3 "$QA" build ios --team "$TEAM_ID" --sha "$SHA" --out "$RUN/ios"
```

Build dry-run validates inputs without exporting, compiling or contacting a device. A build exports `packages/`, installs dependencies from the mobile lockfile and runs Expo prebuild for one platform. Each build has fresh native directories and private iOS DerivedData. The underlying tools retain their normal dependency and Gradle caches. A successful build leaves an app and `build.json` containing the expected source SHA, QA ID, configuration and executable or APK and Hermes hashes. Keep both together. An interrupted build without that manifest is unusable. Retry in a new folder.

| Platform | QA app ID | Configuration |
| --- | --- | --- |
| Android | `aoagents.dev.test` | arm64-v8a, generated local signing key, no Firebase config |
| iOS | `aoagents.ao.test` | iphoneos, automatic signing, push and App Groups removed |

These embedded Release builds disable Expo updates and automatic Sentry uploads. They are unsuitable for push, production signing, iOS Share extension handoff or update validation. Both installs retain the app’s usual URL schemes. Launch by package or bundle ID and confirm the foreground app before exercising any link. A test app may still contact real services.

## Verify and install

For a previously built revision, set `SHA` independently to the commit you intend to test. The install dry-run reads the package locally, verifies signature, test ID, disabled OTA updates, Hermes bytecode, hashes and expected SHA. It does not query a device. The manifest guards against accidental mixups and is not signed provenance.

```sh
PLATFORM=android
ID="$ANDROID_SERIAL"
DIR="$RUN/$PLATFORM"
python3 "$QA" install "$DIR" --sha "$SHA" --device "$ID" --dry-run
python3 "$QA" install "$DIR" --sha "$SHA" --device "$ID"
```

Use `PLATFORM=ios` and the paired phone’s UDID for `ID` on iOS. When the preflight helper from #13661 is available, prefix the installation command with `python3 test/mobile-live/doctor.py --platform "$PLATFORM" --reserve "$ID" --`. A reservation lasts through the wrapped command. To hold it through launch, testing and restore, wrap the entire test script once instead. The installer only installs. Launch explicitly using `adb -s "$ID" shell am start -n aoagents.dev.test/.MainActivity` or `xcrun devicectl device process launch -d "$ID" --terminate-existing aoagents.ao.test`.

Reinstalling updates the existing QA app and may retain signed-in data. A signature conflict is a reason to find the original signing credentials. Uninstalling would delete that app’s local data. Preserve any required build and manifest for restoration. Remove only your own run directory after collecting the evidence.
