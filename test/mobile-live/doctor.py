"""Inspect physical test phones or reserve one for a foreground QA command."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


def run(*args, timeout=8):
    try:
        result = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=timeout, text=True, check=True)
        return result.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None


def apple(*args):
    with tempfile.TemporaryDirectory() as folder:
        output = Path(folder) / 'result.json'
        run('xcrun', 'devicectl', *args, '--timeout', '5', '--json-output', str(output))
        try:
            data = json.loads(output.read_text())
            if data.get('info', {}).get('outcome') == 'success':
                return data.get('result')
        except (OSError, ValueError):
            pass
    return None


def ios():
    listing = apple('list', 'devices')
    if listing is None:
        return [], 'Cannot list devices. Check xcode-select and Xcode setup.'
    phones = []
    for item in listing.get('devices', []):
        hw = item.get('hardwareProperties', {})
        if hw.get('reality') != 'physical' or hw.get('platform') != 'iOS':
            continue
        uid = hw.get('udid')
        props = item.get('deviceProperties', {})
        if not uid:
            continue
        if item.get('connectionProperties', {}).get('pairingState') != 'paired':
            status = 'Pair with Xcode and accept Trust on the device'
        elif props.get('developerModeStatus') != 'enabled':
            status = 'Check Developer Mode on the device'
        else:
            state = apple('device', 'info', 'lockState', '--device', uid)
            if state is None or 'passcodeRequired' not in state:
                status = 'Known device, reachability unconfirmed. Connect and unlock'
            elif state['passcodeRequired']:
                status = 'Unlock on the device'
            else:
                status = 'reachable'
        phones.append((uid, hw.get('marketingName'), props.get('osVersionNumber'), status, uid))
    return phones, None


def android():
    listing = run('adb', 'devices', '-l')
    if listing is None:
        return [], 'Cannot run adb devices. Check Android platform-tools and the adb server.'
    phones = []
    for line in listing.splitlines():
        fields = line.split()
        if len(fields) < 2 or line.startswith(('List of devices', '*', 'emulator-')):
            continue
        uid, status = fields[:2]
        model = next((x[6:].replace('_', ' ') for x in fields if x.startswith('model:')), None)
        version = None
        serial = uid
        if status == 'device':
            def prop(name):
                return run('adb', '-s', uid, 'shell', 'getprop', name, timeout=3)
            if prop('ro.kernel.qemu') == '1' or prop('ro.boot.qemu') == '1':
                continue
            serial = prop('ro.serialno') or uid
            version = prop('ro.build.version.release')
            status = 'reachable' if version else 'Check adb connection'
        elif status == 'unauthorized':
            status = 'Accept the USB debugging prompt'
        phones.append((uid, model, version, status, serial))
    return phones, None


def lock(platform, uid):
    root = Path('/tmp') / f'mobile-live-{os.getuid()}'
    root.mkdir(mode=0o700, exist_ok=True)
    if root.is_symlink() or root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077:
        raise SystemExit('Expected a private temporary lock directory')
    key = hashlib.sha256(f'{platform}/{uid}'.encode()).hexdigest()
    handle = (root / key).open('a')
    try:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        handle.close()
        return None
    return handle


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--platform', choices=['ios', 'android'])
    parser.add_argument('--json', action='store_true', help='Local output includes device identifiers')
    parser.add_argument('--reserve', metavar='ID', help='Hold a cooperative lock until COMMAND exits')
    parser.add_argument('command', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command[1:] if args.command[:1] == ['--'] else args.command
    if bool(args.reserve) != bool(command) or (args.reserve and not args.platform):
        parser.error('Use --platform PLATFORM --reserve ID -- COMMAND [ARGS...]')
    result = {'devices': [], 'errors': {}, 'freeGiB': shutil.disk_usage(tempfile.gettempdir()).free // 2**30,
              'tools': {n: shutil.which(n) for n in ('node', 'npm', 'adb', 'java', 'pod', 'xcrun', 'ffmpeg', 'ffprobe')}}
    result['node'] = run('node', '--version')
    if args.platform != 'ios':
        result['androidSdk'] = next((path for path in (os.getenv('ANDROID_HOME'), os.getenv('ANDROID_SDK_ROOT'),
                                     str(Path.home() / 'Library/Android/sdk')) if path and Path(path).is_dir()), None)
    for platform, inspect in [('android', android), ('ios', ios)]:
        if args.platform and args.platform != platform:
            continue
        if platform == 'ios':
            result['xcode'] = run('xcodebuild', '-version')
            identities = run('security', 'find-identity', '-v', '-p', 'codesigning')
            result['developmentIdentity'] = None if identities is None else 'Apple Development:' in identities
            result['xcTestAuthorization'] = 'unknown until a UI test starts'
        devices, error = inspect()
        if error:
            result['errors'][platform] = error
        for uid, model, version, status, serial in devices:
            if args.reserve and uid != args.reserve:
                continue
            held = lock(platform, serial)
            if args.reserve:
                if not held:
                    raise SystemExit('Another mobile-live run holds this device')
                if status != 'reachable':
                    raise SystemExit(status)
                os.environ['QA_DEVICE_ID'] = uid
                if platform == 'android':
                    os.environ['ANDROID_SERIAL'] = uid
                with held:
                    try:
                        return subprocess.call(command, pass_fds=(held.fileno(),))
                    except OSError as error:
                        raise SystemExit(str(error)) from error
            result['devices'].append(dict(platform=platform, id=uid, model=model, os=version,
                                          status=status, reserved=held is None))
            if held:
                held.close()
    if args.reserve:
        raise SystemExit(result['errors'].get(args.platform, 'No matching physical device'))
    if args.json:
        print(json.dumps(result, indent=2))
    else:
        print('Free temporary storage', result['freeGiB'], 'GiB')
        print('Node', result['node'] or 'unavailable')
        if 'androidSdk' in result:
            print('Android SDK', result['androidSdk'] or 'set ANDROID_HOME')
        print('Missing tools', ', '.join(n for n, path in result['tools'].items() if not path) or 'none')
        if 'xcode' in result:
            print(result['xcode'] or 'Xcode unavailable')
            print('Apple Development identity', result['developmentIdentity'], '• XCTest', result['xcTestAuthorization'])
        for platform, error in result['errors'].items():
            print(platform, error)
        for d in result['devices']:
            print(d['platform'], d['model'] or '?', d['os'] or '?', d['id'], d['status'],
                  'reserved' if d['reserved'] else '')
        if not result['devices']:
            print('No physical devices detected')
    return int(not any(d['status'] == 'reachable' and not d['reserved'] for d in result['devices']))


if __name__ == '__main__':
    sys.exit(main())
