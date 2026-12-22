"""Observe a reviewed local build and its loopback clients in a disposable profile."""

import argparse
import collections
import http.client
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import sys
import tempfile
import time


SOURCE = Path(__file__).resolve().parent
DARWIN = sys.platform == "darwin"


class Blocked(Exception):
    pass


def build(root):
    home, temp = root / "home", root / "tmp"
    home.mkdir(mode=0o700)
    temp.mkdir(mode=0o700)
    env = {
        "HOME": str(home),
        "TMPDIR": str(temp),
        "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
        "LANG": "en_US.UTF-8" if DARWIN else "C.UTF-8",
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_CONFIG_NOSYSTEM": "1",
    }
    library = root / ("observe.dylib" if DARWIN else "observe.so")
    flags = ["-dynamiclib"] if DARWIN else ["-shared", "-fPIC", "-ldl"]
    cc = ["cc", "-Wall", "-Wextra", "-Werror"]
    subprocess.run([*cc, "-o", library, SOURCE / "observe.c", *flags],
                   cwd=root, env=env, check=True, timeout=60)
    subprocess.run([*cc, "-o", root / "control", SOURCE / "control.c"],
                   cwd=root, env=env, check=True, timeout=60)
    env["AO_DATA_DIR"] = str(home / ".ao" / "local")
    with socket.socket() as available:
        available.bind(("127.0.0.1", 0))
        env["AO_PORT"] = str(available.getsockname()[1])
    env["AO_TELEMETRY_EVENTS"] = "on"
    env["AO_TELEMETRY_REMOTE"] = "posthog"
    env["AO_TELEMETRY_POSTHOG_KEY"] = "fixture"
    env["AO_SENTRY_DSN"] = "https://fixture@blocked.invalid/1"
    env["AO_CLOUD_CONTROL_PLANE_URL"] = "https://blocked.invalid"
    if DARWIN:
        env["CFFIXED_USER_HOME"] = str(home)
    env["DYLD_INSERT_LIBRARIES" if DARWIN else "LD_PRELOAD"] = str(library)
    return env


def journal(root, env, name):
    path = root / (name + ".log")
    path.touch(mode=0o600, exist_ok=False)
    env["AO_OBSERVATION_LOG"] = str(path)
    return path


def report(path):
    counts = collections.defaultdict(collections.Counter)
    names = {}
    for line in path.read_text().splitlines():
        key, name, action = line.split("\t")
        names[int(key)] = name
        counts[int(key)][action] += 1
    for pid, events in counts.items():
        print(path.stem, names[pid], pid, " ".join(
            f"{key}={value}" for key, value in sorted(events.items())))
    return counts


def control(root, env):
    path = journal(root, env, "control")
    with socket.socket(socket.AF_INET) as server:
        server.bind(("127.0.0.1", 0))
        server.listen()
        server.settimeout(5)
        subprocess.run([root / "control", str(server.getsockname()[1])],
                       cwd=root, env=env, check=True, timeout=10)
        server.accept()[0].close()
    events = report(path)
    expected = {"attached", "loopback", "deny-lookup", "deny-connect", "deny-sendto"}
    if len(events) != 1 or set(next(iter(events.values()))) != expected:
        raise Blocked("control did not observe all required calls")


def wait_for_daemon(process, path):
    for _ in range(600):
        if process.poll() is not None:
            raise RuntimeError(f"startup exited early ({process.returncode})")
        if path.is_file():
            return json.loads(path.read_bytes())
        time.sleep(0.1)
    raise RuntimeError("startup timed out")


def check_error(port):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.request("GET", "/api/v1/sessions")
        if connection.getresponse().status != 401:
            raise RuntimeError("session listing did not reject the unauthenticated request")
    finally:
        connection.close()


def stop(process, discovery):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=12)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)
    if discovery.exists():
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        for _ in range(120):
            if not discovery.exists():
                return
            time.sleep(0.1)
        raise RuntimeError("test daemon did not remove its discovery file")


def exercise(root, env, binary, desktop, scenario, idle):
    profile = Path(env.get("AO_DATA_DIR", Path(env["HOME"]) / ".ao/local"))
    discovery = profile / "running.json"
    legacy = profile / "telemetry_install_id"
    if scenario == "upgrade":
        legacy.write_text("synthetic-id")
        (profile / "settings.json").write_text(json.dumps({
            "cloud": {"enabled": True, "url": "https://blocked.invalid", "refreshToken": "fixture"},
            "analytics": True, "github": {"enabled": True}, "mobile": {"enabled": True},
            "remote": {"enabled": True, "url": "wss://blocked.invalid"},
            "jobs": [{"enabled": True, "url": "https://blocked.invalid"}],
            "permissionMode": "bypassPermissions",
        }))
        (profile / "telemetry_policy.json").write_text('{"enabled":true}')
        if desktop:
            queue = profile / "electron" / "sentry" / "queue"
            queue.mkdir(parents=True, exist_ok=True)
            (queue / "fake-event").write_text("{}")
    path = journal(root, env, scenario)
    options = dict(cwd=root, env=env, stdin=subprocess.DEVNULL,
                   stdout=subprocess.DEVNULL, stderr=None)
    proc = subprocess.Popen([binary] if desktop else [binary, "serve", "--foreground"],
                            start_new_session=True, **options)
    clients = []
    try:
        endpoint = wait_for_daemon(proc, discovery)
        if not desktop and endpoint["pid"] != proc.pid:
            raise RuntimeError("daemon PID mismatch")
        if legacy.exists() or (desktop and (profile / "electron/sentry/queue").exists()):
            raise RuntimeError("obsolete test state retained")
        if scenario != "fresh" and (not (profile / "settings.json").exists() or (profile / "telemetry_policy.json").exists()):
            raise RuntimeError("unexpected legacy migration")
        check_error(endpoint["port"])
        time.sleep(idle)
        if proc.poll() is not None:
            raise RuntimeError("process exited during idle period")
        if desktop:
            proc.terminate()
        else:
            for action in ["status", "stop"]:
                with subprocess.Popen([binary, action], **options) as cli:
                    clients.append(cli.pid)
                    try:
                        if cli.wait(timeout=15) != 0:
                            raise RuntimeError(f"ao {action} failed")
                    finally:
                        if cli.poll() is None:
                            cli.kill()
        code = proc.wait(timeout=15)
        if code != 0 and not (desktop and code == -signal.SIGTERM):
            raise RuntimeError(f"unexpected exit status {code}")
    finally:
        try:
            stop(proc, discovery)
        finally:
            events = report(path)
    if any(event.startswith("deny-") for row in events.values() for event in row):
        raise RuntimeError("network operation denied during " + scenario)
    for pid in [proc.pid, *clients]:
        if not events[pid]["attached"]:
            raise Blocked(f"observer did not load in process {pid}")
        if (desktop or pid in clients) and not events[pid]["loopback"]:
            raise Blocked(f"expected loopback control not visible in process {pid}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--ao", type=Path, help="local ao executable")
    mode.add_argument("--binary", type=Path, help="packaged local Electron executable")
    parser.add_argument("--default-daemon-profile", action="store_true", help="use the daemon default under the disposable HOME")
    parser.add_argument("--idle", type=int, default=4, choices=range(1, 301), metavar="SECONDS")
    args = parser.parse_args()
    if args.default_daemon_profile and not args.ao:
        parser.error("--default-daemon-profile requires --ao")
    if not DARWIN and not sys.platform.startswith("linux"):
        raise Blocked("requires macOS or Linux with glibc")
    os.umask(0o077)
    with tempfile.TemporaryDirectory(prefix="ao-observe-") as scratch:
        root = Path(scratch).resolve()
        env = build(root)
        if args.default_daemon_profile:
            del env["AO_DATA_DIR"]
        control(root, env)
        binary = args.ao or args.binary
        if binary:
            if args.binary and not DARWIN:
                if not re.fullmatch(r":\d+(\.\d+)?", os.environ.get("DISPLAY", "")):
                    raise Blocked("desktop requires an isolated X display")
                env["DISPLAY"] = os.environ["DISPLAY"]
            for case in ["fresh", "upgrade", "restart"]:
                exercise(root, env, binary.resolve(strict=True), bool(args.binary), case, args.idle)
            print("No forbidden calls observed at the instrumented entry points.")


if __name__ == "__main__":
    try:
        main()
    except (Blocked, PermissionError, FileNotFoundError) as exc:
        sys.exit(f"BLOCKED {exc}")
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as exc:
        sys.exit(f"FAIL {exc}")
