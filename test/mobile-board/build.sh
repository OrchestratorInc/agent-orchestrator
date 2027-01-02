#!/usr/bin/env bash
set -euo pipefail
umask 077
if [[ $# != 2 || ! $1 =~ ^[0-9a-f]{40}$ ]]; then
  echo 'usage: bash test/mobile-board/build.sh FULL_COMMIT_SHA synthetic-rows.json' >&2
  exit 2
fi
: "${ANDROID_HOME:?Set ANDROID_HOME to the Android SDK}"
: "${JAVA_HOME:?Set JAVA_HOME to JDK 17}"
fixture=$(cd "$(dirname "$0")" && pwd)
rows=$(realpath "$2")
cd "$(git rev-parse --show-toplevel)"
[[ $(git rev-parse --verify "$1^{commit}") == "$1" ]]
out=$(mktemp -d /tmp/mobile-board.XXXXXXXX)
echo "Offline board export $out"
git archive "$1" packages | tar xf - -C "$out"
printf '%s\n' "$1" > "$out/revision"
cd "$out/packages/mobile"
[[ ! -e google-services.json ]]
env -i HOME="$HOME" PATH="$JAVA_HOME/bin:$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/build-tools/37.0.0:$PATH" \
  JAVA_HOME="$JAVA_HOME" ANDROID_HOME="$ANDROID_HOME" GRADLE_USER_HOME="${GRADLE_USER_HOME:-$HOME/.gradle}" \
  EXPO_NO_TELEMETRY=1 EXPO_NO_DOTENV=1 CI=1 SENTRY_DISABLE_AUTO_UPLOAD=true \
  bash -euo pipefail -s -- "$fixture" "$rows" "$out" <<'BUILD'
fixture=$1 rows=$2 out=$3
node -v
npm ci
node "$fixture/prepare.mjs" "$rows"
cp "$fixture/fixture.test.ts" lib/boardFixture.test.ts
GOMEMLIMIT=800MiB GOMAXPROCS=2 npm run typecheck
node_modules/.bin/vitest run lib/boardFixture.test.ts
rm lib/boardFixture.test.ts
node_modules/.bin/expo prebuild --platform android --no-install
cd android
key="$HOME/.android/offline-board.jks"
mkdir -p "$HOME/.android"
if [[ ! -e $key ]]; then
  keytool -genkeypair -keystore "$key" -storepass android -keypass android -alias androiddebugkey \
    -keyalg RSA -keysize 2048 -validity 30 -dname 'CN=Offline Board QA'
fi
cp "$key" app/debug.keystore
export NODE_ENV=production
./gradlew :app:assembleRelease -PreactNativeArchitectures=x86_64 --max-workers=1 --no-parallel \
  --no-daemon -Pkotlin.compiler.execution.strategy=in-process '-Dorg.gradle.jvmargs=-Xmx1950m -XX:MaxMetaspaceSize=768m -XX:ActiveProcessorCount=2 -XX:+UseSerialGC'
apk=app/build/outputs/apk/release/app-release.apk
apksigner verify --print-certs "$apk"
[[ $(apkanalyzer manifest application-id "$apk") == aoagents.dev.test ]]
[[ $(apkanalyzer manifest debuggable "$apk") == false ]]
apkanalyzer manifest print "$apk" > "$out/manifest.xml"
python3 - "$apk" "$out/manifest.xml" <<'PY'
import sys, xml.etree.ElementTree as ET, zipfile
android = "{http://schemas.android.com/apk/res/android}"
root = ET.parse(sys.argv[2])
if any(tag.get(android + "name") == "android.permission.INTERNET" for tag in root.iter()):
    sys.exit("Unexpected Internet permission")
meta = {x.get(android + "name"): x.get(android + "value") for x in root.findall("application/meta-data")}
if meta.get("expo.modules.updates.ENABLED") != "false":
    sys.exit("Expected updates to be disabled")
with zipfile.ZipFile(sys.argv[1]) as apk:
    if "lib/x86_64/libhermesvm.so" not in apk.namelist() or not apk.read("assets/index.android.bundle"):
        sys.exit("Missing x86_64 Hermes or embedded bundle")
PY
cp "$apk" "$out/board.apk"
cd "$out"
sha256sum board.apk packages/mobile/{package-lock.json,lib/boardFixture.ts,lib/syntheticRows.ts,lib/store.tsx} > SHA256SUMS
unzip -p board.apk assets/index.android.bundle | sha256sum | sed 's/  -$/  assets\/index.android.bundle/' > bundle.sha256
cat revision SHA256SUMS bundle.sha256
echo "Verified private test APK $out/board.apk"
BUILD
