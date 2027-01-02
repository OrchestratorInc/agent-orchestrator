set -eu
src=$(cd "$(dirname "$0")" && pwd)
assets=$(cd "${1:?supply generated fixtures directory}" && pwd)
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:?set ANDROID_HOME}}
tools="$sdk/build-tools/${BUILD_TOOLS:-35.0.1}"
jar="$sdk/platforms/${PLATFORM:-android-35}/android.jar"
work=$(mktemp -d)
trap 'rm -r "$work"' EXIT
cd "$work"
mkdir classes assets
for file in mint rose truncated white bright pattern large empty bad; do
    cp "$assets/$file.png" assets/
done
javac --release 11 -cp "$jar" -d classes "$src"/*.java
"$tools/d8" --lib "$jar" --min-api 29 --output . classes/dev/orchestrator/mobilefixture/*.class
"$tools/aapt2" link -o base.apk --manifest "$src/AndroidManifest.xml" -I "$jar"
zip -0q base.apk classes.dex assets/*.png
"$tools/zipalign" -f 4 base.apk aligned.apk
keytool -genkeypair -alias fixture -keyalg RSA -validity 7 -dname "CN=Disposable QA" \
    -keystore qa.p12 -storepass android
"$tools/apksigner" sign --ks qa.p12 --ks-pass pass:android --out "$assets/source.apk" aligned.apk
"$tools/apksigner" verify "$assets/source.apk"
