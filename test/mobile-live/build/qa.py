import argparse
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import zipfile


ROOT = Path(__file__).resolve().parents[3]
IDS = {"android": "aoagents.dev.test", "ios": "aoagents.ao.test"}
PRODUCT = {"android": "Orchestrator.apk", "ios": "Orchestrator.app"}


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def output(*args):
    return subprocess.check_output(args, cwd=ROOT, text=True).strip()


def build_android(mobile, dest):
    android = mobile / "android"
    subprocess.run([
        "./gradlew", ":app:assembleRelease", "-PreactNativeArchitectures=arm64-v8a",
        "--build-cache", "--max-workers=1", "--no-parallel", "--no-daemon",
        "-Pkotlin.compiler.execution.strategy=in-process",
        "-Dorg.gradle.jvmargs=-Xmx2048m -XX:MaxMetaspaceSize=576m -XX:ActiveProcessorCount=3",
    ], cwd=android, check=True)
    shutil.copyfile(android / "app/build/outputs/apk/release/app-release.apk", dest)


def build_ios(mobile, dest, team):
    ios = mobile / "ios"
    for path in ios.glob("*/*.entitlements"):
        entitlements = plistlib.loads(path.read_bytes())
        for key in ("aps-environment", "com.apple.security.application-groups"):
            entitlements.pop(key, None)
        path.write_bytes(plistlib.dumps(entitlements))
    subprocess.run(["pod", "install"], cwd=ios, check=True)
    derived = mobile.parents[2] / "DerivedData"
    subprocess.run([
        "xcodebuild", "-workspace", "Orchestrator.xcworkspace", "-scheme", "Orchestrator",
        "-configuration", "Release", "-destination", "generic/platform=iOS",
        "-derivedDataPath", derived, f"DEVELOPMENT_TEAM={team}", "CODE_SIGN_STYLE=Automatic",
        "COMPILER_INDEX_STORE_ENABLE=NO", "DEBUG_INFORMATION_FORMAT=dwarf", "-jobs", "5", "build",
    ], cwd=ios, check=True)
    subprocess.run(["ditto", derived / "Build/Products/Release-iphoneos/Orchestrator.app", dest], check=True)


def build(args):
    require(re.fullmatch("[0-9a-f]{40}", args.sha), "--sha requires a full lowercase commit SHA")
    require(output("git", "cat-file", "-t", args.sha) == "commit", "Expected a commit")
    if args.platform == "ios":
        require(re.fullmatch("[A-Z0-9]{10}", args.team or ""), "Pass --team with an Apple development team ID")
    dest = args.out.resolve()
    require(ROOT not in dest.parents and dest != ROOT, "Choose an output directory outside the repository")
    require(not dest.exists(), "Choose a new output directory")
    metadata = dict(platform=args.platform, sha=args.sha, appId=IDS[args.platform],
                    configuration="Release", updates=False)
    print(json.dumps(metadata), dest, flush=True)
    if args.dry_run:
        return
    os.umask(0o077)
    dest.mkdir(mode=0o700, parents=True)
    for key in list(os.environ):
        if key.startswith(("EXPO_PUBLIC_", "SENTRY_", "EAS_", "AO_")) or key == "GOOGLE_SERVICES_JSON":
            del os.environ[key]
    os.environ.update(CI="1", SENTRY_DISABLE_AUTO_UPLOAD="true", EXPO_NO_DOTENV="1")
    with tempfile.TemporaryDirectory(prefix="qa-", dir=dest) as scratch:
        source = Path(scratch) / "src"
        source.mkdir()
        archive = Path(scratch) / "source.tar"
        subprocess.run(["git", "archive", "--output", archive, args.sha, "packages"], cwd=ROOT, check=True)
        subprocess.run(["tar", "-xf", archive], cwd=source, check=True)
        archive.unlink()
        mobile = source / "packages/mobile"
        subprocess.run(["npm", "ci"], cwd=mobile, check=True)
        config = mobile / "app.json"
        app = json.loads(config.read_text())
        expo = app["expo"]
        expo["ios"]["bundleIdentifier"] = IDS["ios"]
        expo["android"]["package"] = IDS["android"]
        expo["updates"]["enabled"] = False
        config.write_text(json.dumps(app))
        subprocess.run(["node_modules/.bin/expo", "prebuild", "--no-install", "--platform", args.platform],
                       cwd=mobile, check=True)
        product = dest / PRODUCT[args.platform]
        if args.platform == "android":
            build_android(mobile, product)
        else:
            build_ios(mobile, product, args.team)
    if product.is_dir():
        for path in [product, *product.rglob("*")]:
            if not path.is_symlink():
                path.chmod(stat.S_IMODE(path.stat().st_mode) & 0o700)
    metadata.update(verify(args.platform, product))
    (dest / "build.json").write_text(json.dumps(metadata, indent=2) + "\n")
    print(json.dumps(metadata))


def digest(path):
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(block)
    return result.hexdigest()


def android_tools():
    sdk = os.getenv("ANDROID_HOME") or os.getenv("ANDROID_SDK_ROOT")
    require(sdk, "Set ANDROID_HOME to your Android SDK")
    versions = [p for p in (Path(sdk) / "build-tools").iterdir() if re.fullmatch(r"\d+\.\d+\.\d+", p.name)]
    require(versions, "Install Android SDK build-tools")
    return max(versions, key=lambda p: tuple(map(int, p.name.split("."))))


def hermes_digest(data):
    require(data.startswith(bytes.fromhex("c61fbc03c103191f")), "Expected embedded Hermes bytecode")
    return hashlib.sha256(data).hexdigest()


def verify(platform, product):
    if platform == "android":
        tools = android_tools()
        subprocess.run([tools / "apksigner", "verify", product], check=True)
        manifest = output(tools / "aapt", "dump", "xmltree", product, "AndroidManifest.xml")
        require(f'A: package="{IDS[platform]}"' in manifest, "Unexpected Android package")
        require(re.search(r'"expo.modules.updates.ENABLED".*\n\s*A: android:value\(\w+\)=\(type 0x12\)0x0\b',
                          manifest), "Could not verify OTA disabled")
        with zipfile.ZipFile(product) as apk:
            bundle = hermes_digest(apk.read("assets/index.android.bundle"))
        return dict(apkSha256=digest(product), bundleSha256=bundle)
    subprocess.run(["codesign", "--verify", "--strict", "--deep", product], check=True)
    info = plistlib.loads((product / "Info.plist").read_bytes())
    require(info["CFBundleIdentifier"] == IDS[platform], "Unexpected iOS bundle identifier")
    expo = plistlib.loads((product / "Expo.plist").read_bytes())
    require(expo["EXUpdatesEnabled"] is False, "Could not verify OTA disabled")
    return dict(binarySha256=digest(product / info["CFBundleExecutable"]), bundleSha256=hermes_digest((product / "main.jsbundle").read_bytes()))


def install(args):
    require(re.fullmatch("[A-Za-z0-9][A-Za-z0-9_.:-]*", args.device), "Expected a device identifier")
    require(os.environ.get("QA_DEVICE_ID", args.device) == args.device, "Reserved device differs from target")
    folder = args.folder.resolve()
    manifest = json.loads((folder / "build.json").read_text())
    platform = manifest["platform"]
    require(platform in IDS and manifest["appId"] == IDS[platform], "Unknown QA app")
    product = folder / PRODUCT[platform]
    require(manifest["configuration"] == "Release" and manifest["updates"] is False, "Expected OTA-disabled Release build")
    require(re.fullmatch("[0-9a-f]{40}", args.sha) and manifest["sha"] == args.sha, "Wrong build SHA")
    for key, value in verify(platform, product).items():
        require(manifest[key] == value, f"Build mismatch for {key}")
    print(f"{manifest['sha']} {manifest['appId']} -> {args.device}", flush=True)
    if args.dry_run:
        return
    if platform == "android":
        subprocess.run(["adb", "-s", args.device, "install", "-r", product], check=True)
    else:
        subprocess.run(["xcrun", "devicectl", "device", "install", "app", "-d", args.device, product], check=True)


def main():
    parser = argparse.ArgumentParser(description="Physical-device QA builds with a bundled Release entry")
    commands = parser.add_subparsers(required=True)
    builder = commands.add_parser("build", help="export a trusted commit and build in a new folder")
    builder.add_argument("platform", choices=IDS)
    builder.add_argument("--sha", required=True)
    builder.add_argument("--out", required=True, type=Path)
    builder.add_argument("--team", help="local iOS development team ID")
    builder.add_argument("--dry-run", action="store_true", help="validate revision and output without building")
    builder.set_defaults(action=build)
    installer = commands.add_parser("install", help="verify and install an existing QA build")
    installer.add_argument("folder", type=Path)
    installer.add_argument("--sha", required=True, help="expected full source commit SHA")
    installer.add_argument("--device", required=True, help="ADB serial or Apple UDID")
    installer.add_argument("--dry-run", action="store_true", help="verify only, without contacting any device")
    installer.set_defaults(action=install)
    args = parser.parse_args()
    args.action(args)


if __name__ == "__main__":
    try:
        main()
    except (OSError, subprocess.CalledProcessError, KeyError, ValueError, zipfile.BadZipFile) as error:
        sys.exit(f"QA failed: {error}")
