#!/usr/bin/env bash
set -euo pipefail

usage() {
	cat <<'U'
One native release build, any version of the JavaScript inside it.

  swap-build.sh native ios|android          reuse or make the release build for this native code (3 to 12 min)
  swap-build.sh native ios|android PATH     keep a release .app or .apk you already have
  swap-build.sh js ios|android REF OUT      put REF's JavaScript into it; REF is a git ref, or . for this checkout
  swap-build.sh debug ios|android           a debug app for your own dev server; prints its path in this checkout

Before and after for a pull request:

  swap-build.sh js ios "$(git merge-base HEAD <upstream>/main)" before.app
  swap-build.sh js ios . after.app

The iOS build is for simulators. The Android build is a separate app, "AO Test" (aoagents.dev.test),
so it also installs beside the real app on a phone.

The Android swap carries JavaScript only: for a new image or font, build each side natively.
Native code must match on both sides. If the change touches it, js says no build exists for one side.
Then build "before" from a checkout of the merge base, with dependencies installed there:

  before=$(mktemp -d)/before
  git worktree add "$before" "$(git merge-base HEAD <upstream>/main)"
  (cd "$before/packages/mobile" && npm ci)
  AO_MOBILE_CHECKOUT=$before swap-build.sh native ios
  AO_MOBILE_CHECKOUT=$before swap-build.sh js ios . before.app
  swap-build.sh native ios && swap-build.sh js ios . after.app
  git worktree remove "$before"

native regenerates the ios or android folder, so hand edits there are lost and never reach the saved build.
U
}

root=$(git -C "${AO_MOBILE_CHECKOUT:-$(dirname "$0")}" rev-parse --show-toplevel)
mobile="$root/packages/mobile"
cache=${AO_MOBILE_BUILDS:-/tmp/ao-mobile-builds}
for name in $(env | sed -n 's/^\(AO_[A-Z0-9_]*\)=.*/\1/p'); do unset "$name"; done
unset CI
export SENTRY_DISABLE_AUTO_UPLOAD=true EXPO_PUBLIC_AO_TELEMETRY_DISABLED=1 EXPO_PUBLIC_SENTRY_DSN=

fingerprint() {
	(cd "$1" && npx expo-updates runtimeversion:resolve --platform "$2" 2>/dev/null) |
		node -e 'console.log(JSON.parse(require("fs").readFileSync(0, "utf8")).runtimeVersion)'
}

sdk_tool() {
	local sdk=${ANDROID_HOME:-$HOME/Library/Android/sdk}
	find "$sdk/build-tools" -name "$1" -maxdepth 2 2>/dev/null | sort -V | tail -1
}

logged() {
	local log=$1
	shift
	"$@" >>"$log" 2>&1 8>&- 9>&- && return
	{ grep -E 'error:|FAILED|What went wrong|^> ' "$log" | tail -20; echo "Full log: $log"; } >&2
	return 1
}

android_abis() { case $(uname -m) in arm64 | aarch64) echo arm64-v8a ;; *) echo arm64-v8a,x86_64 ;; esac; }

lock() {
	local fd=${2:-9}
	mkdir -p "$(dirname "$1")"
	eval "exec $fd>\"\$1.lock\""
	perl -e 'open(my $f, ">&=", $ARGV[0]) or die $!; flock($f, 6) or do { print STDERR "Waiting for another run to finish\n"; flock($f, 2) or die $! }' "$fd"
}
lock_checkout() { lock "$mobile/.expo/native-build" 8; }
unlock() { exec 9>&-; }

keep() {
	rm -rf "$2.partial"
	cp -R "$1" "$2.partial"
	rm -rf "$2"
	mv "$2.partial" "$2"
}

extension() { if [ "$1" = ios ]; then echo app; else echo apk; fi; }

native() {
	local platform=$1 given=${2:-} out built log file saved
	out="$cache/$platform-$(fingerprint "$mobile" "$platform").$(extension "$platform")"
	lock "$out"
	if [ -n "$given" ]; then
		keep "$given" "$out"
	elif [ ! -e "$out" ]; then
		lock_checkout
		cd "$mobile"
		log="$cache/native-$platform.log"
		: >"$log"
		echo "Building $platform. Log: $log" >&2
		EXPO_NO_GIT_STATUS=1 logged "$log" npx expo prebuild --platform "$platform" --clean
		if [ "$platform" = ios ]; then
			logged "$log" xcodebuild -workspace ios/Orchestrator.xcworkspace -scheme Orchestrator -configuration Release \
				-sdk iphonesimulator -destination 'generic/platform=iOS Simulator' -derivedDataPath ios/build \
				ARCHS="$(uname -m)" CODE_SIGN_IDENTITY=- -quiet
			built=ios/build/Build/Products/Release-iphonesimulator/Orchestrator.app
		else
			saved=$(mktemp -d)
			trap "cd '$mobile' && cp -R '$saved/android' . && rm -rf '$saved'" EXIT
			for file in android/app/src/main/AndroidManifest.xml android/app/build.gradle android/app/src/main/res/values/strings.xml android/app/google-services.json; do
				if [ -f "$file" ]; then mkdir -p "$saved/$(dirname "$file")" && cp "$file" "$saved/$file"; fi
			done
			perl -0pi -e 's/(expo\.modules\.updates\.ENABLED"\s+android:value=")true/$1false/' android/app/src/main/AndroidManifest.xml
			grep -q 'updates.ENABLED" android:value="false"' android/app/src/main/AndroidManifest.xml ||
				{ echo "Could not turn updates off in the Android build" >&2; exit 1; }
			perl -pi -e "s/applicationId '[^']+'/applicationId 'aoagents.dev.test'/" android/app/build.gradle
			perl -pi -e 's/(name="app_name">)[^<]*/$1AO Test/' android/app/src/main/res/values/strings.xml
			if [ -f android/app/google-services.json ]; then
				perl -pi -e 's/("package_name":\s*")aoagents\.dev"/$1aoagents.dev.test"/' android/app/google-services.json
			fi
			logged "$log" android/gradlew -p android :app:assembleRelease -x lintVitalAnalyzeRelease -x lintVitalReportRelease -x lintVitalRelease \
				-PreactNativeArchitectures="$(android_abis)" \
				-Dorg.gradle.jvmargs="-Xmx3072m -XX:MaxMetaspaceSize=1536m" --max-workers=4 -q
			built=android/app/build/outputs/apk/release/app-release.apk
		fi
		keep "$built" "$out"
		rm -rf ios/build android/build android/app/build android/app/.cxx
	fi
	echo "$out"
}

debug() {
	local platform=$1 log="$cache/debug-$1.log" built out="$mobile/$1/debug-app.$(extension "$1")"
	mkdir -p "$cache"
	lock_checkout
	cd "$mobile"
	: >"$log"
	echo "Building $platform. Log: $log" >&2
	EXPO_NO_GIT_STATUS=1 logged "$log" npx expo prebuild --platform "$platform" --clean
	if [ "$platform" = ios ]; then
		logged "$log" xcodebuild -workspace ios/Orchestrator.xcworkspace -scheme Orchestrator -configuration Debug \
			-sdk iphonesimulator -destination 'generic/platform=iOS Simulator' -derivedDataPath ios/build \
			ARCHS="$(uname -m)" CODE_SIGN_IDENTITY=- -quiet
		built=ios/build/Build/Products/Debug-iphonesimulator/Orchestrator.app
	else
		logged "$log" android/gradlew -p android :app:assembleDebug \
			-PreactNativeArchitectures="$(android_abis)" \
			-Dorg.gradle.jvmargs="-Xmx3072m -XX:MaxMetaspaceSize=1536m" --max-workers=4 -q
		built=android/app/build/outputs/apk/debug/app-debug.apk
	fi
	mv "$built" "$out"
	rm -rf ios/build android/build android/app/build android/app/.cxx
	echo "$out"
}

source_tree() {
	set -e
	if [ "$1" = . ]; then echo "$mobile"; return; fi
	local sha tree
	sha=$(git -C "$root" rev-parse --verify "$1^{commit}")
	tree="$cache/src-$(basename "$root")-${sha:0:12}"
	lock "$tree"
	if [ ! -f "$tree/.ready" ]; then
		rm -rf "$tree"
		mkdir -p "$tree"
		chmod 700 "$tree"
		git -C "$root" archive "$sha" packages | tar -x -C "$tree"
		for file in "$mobile"/google-services.json "$mobile"/.env*.local; do
			if [ -f "$file" ]; then cp "$file" "$tree/packages/mobile/"; fi
		done
		if cmp -s "$tree/packages/mobile/package-lock.json" "$mobile/package-lock.json" &&
			git -C "$root" diff --quiet "$sha" -- packages/mobile/patches &&
			[ -z "$(git -C "$root" ls-files --others -- packages/mobile/patches)" ]; then
			cp -Rc "$mobile/node_modules" "$tree/packages/mobile/node_modules" 2>/dev/null ||
				cp -R "$mobile/node_modules" "$tree/packages/mobile/node_modules"
		else
			(cd "$tree/packages/mobile" && npm ci >&2)
		fi
		touch "$tree/.ready"
	fi
	echo "$tree/packages/mobile"
}

js() {
	local platform=$1 ref=$2 out=$3 base tree work entry hermesc
	case $out in /*) ;; *) out="$PWD/$out" ;; esac
	tree=$(source_tree "$ref")
	base="$cache/$platform-$(fingerprint "$tree" "$platform").$(extension "$platform")"
	lock "$base"
	if [ ! -e "$base" ]; then
		echo "No $platform build for this native code. Run: swap-build.sh native $platform" >&2
		echo "If only one side is missing, the change is native: build each side natively." >&2
		exit 1
	fi
	unlock
	work=$(mktemp -d)
	trap "rm -rf '$work'" EXIT
	mkdir -p "$work/assets"
	entry=$(cd "$tree" && node -e "require('expo/scripts/resolveAppEntry')" "$tree" "$platform" absolute | tail -n 1)
	(cd "$tree" && NODE_ENV=production npx expo export:embed --platform "$platform" \
		--dev false --minify true --entry-file "$entry" \
		--bundle-output "$work/main.js" --assets-dest "$work/assets" --reset-cache >&2)
	hermesc="$tree/node_modules/hermes-compiler/hermesc/$([ "$(uname)" = Darwin ] && echo osx-bin || echo linux64-bin)/hermesc"
	"$hermesc" -emit-binary -O -w -out "$work/main.hbc" "$work/main.js"
	rm -rf "$out"
	lock "$base"
	if [ "$platform" = ios ]; then
		cp -Rc "$base" "$out" 2>/dev/null || cp -R "$base" "$out"
		unlock
		cp "$work/main.hbc" "$out/main.jsbundle"
		if [ -d "$work/assets/assets" ]; then cp -R "$work/assets/assets/." "$out/assets/"; fi
		/usr/libexec/PlistBuddy -c "Set :EXUpdatesEnabled false" "$out/Expo.plist"
		codesign --force --sign - --deep --preserve-metadata=identifier,entitlements "$out"
	else
		mkdir -p "$work/apk/assets"
		cp "$base" "$work/unsigned.apk"
		unlock
		cp "$work/main.hbc" "$work/apk/assets/index.android.bundle"
		(cd "$work/apk" && zip -q -0 ../unsigned.apk assets/index.android.bundle)
		zip -q -d "$work/unsigned.apk" 'META-INF/*.SF' 'META-INF/*.RSA' 'META-INF/MANIFEST.MF' >/dev/null 2>&1 || true
		"$(sdk_tool zipalign)" -f -p 4 "$work/unsigned.apk" "$work/aligned.apk"
		if [ ! -f "$cache/lab.jks" ]; then
			keytool -genkeypair -keystore "$cache/lab.jks" -storepass android -keypass android -alias lab \
				-keyalg RSA -validity 3650 -dname CN=lab >/dev/null 2>&1
		fi
		"$(sdk_tool apksigner)" sign --ks "$cache/lab.jks" --ks-pass pass:android --out "$out" "$work/aligned.apk"
	fi
	echo "$out"
}

platform=${2:-}
case "${1:-}:$platform" in
	native:ios | native:android) native "$platform" "${3:-}" ;;
	js:ios | js:android) [ $# -eq 4 ] || { usage >&2; exit 2; }; js "$platform" "$3" "$4" ;;
	debug:ios | debug:android) debug "$platform" ;;
	*) usage; [ "${1:-}" = help ] || exit 2 ;;
esac
