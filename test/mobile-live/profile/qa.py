"""Collect a physical Android process snapshot or a bounded iOS Instruments trace."""

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import time


def number(text, label):
    match = re.search(r"(?m)^\s*" + re.escape(label) + r":\s*(\d+)", text)
    return int(match[1]) if match else None


def memory(text):
    fields = {key: number(text, label) for key, label in (
        ("java_heap", "Java Heap"), ("native_heap", "Native Heap"),
        ("graphics", "Graphics"), ("total", "TOTAL PSS"))}
    if fields["total"] is None:
        raise SystemExit("No TOTAL PSS in dumpsys meminfo. Check app and OS support.")
    rss = re.search(r"TOTAL RSS:\s*(\d+)", text)
    return {"pss_kib": fields, "total_rss_kib": int(rss[1]) if rss else None}


def graphics(text, package, pid):
    sections = re.split(r"(?m)^\s*\*\* Graphics info for pid (\d+) \[([^\]]+)\](?: \(user \d+\))? \*\*", text)
    for index in range(1, len(sections), 3):
        current, name, body = sections[index:index + 3]
        if current == pid and name == package:
            return {
                "scope": "cumulative gfxinfo counters since Stats start",
                "stats_start_ns": number(body, "Stats since"),
                "frames": number(body, "Total frames rendered"),
                "janky_frames": number(body, "Janky frames"),
            }
    raise SystemExit("gfxinfo has no matching process. Open the UI and retry.")


def android(args):
    def adb(*command):
        return subprocess.check_output(
            ["adb", "-s", args.device, "shell", *command], text=True, timeout=20
        )

    try:
        pid = adb("pidof", args.package).strip()
    except subprocess.CalledProcessError as error:
        raise SystemExit("Check the device connection and launch the selected package.") from error
    if not re.fullmatch(r"[1-9][0-9]*", pid):
        raise SystemExit("Expected one running process for this package.")
    data = memory(adb("dumpsys", "meminfo", pid))
    data["graphics"] = graphics(adb("dumpsys", "gfxinfo", args.package), args.package, pid)
    if adb("pidof", args.package).strip() != pid:
        raise SystemExit("Process changed during collection. Discard the sample.")
    return {"package": args.package, "pid": int(pid), **data}


def ios(args):
    trace = args.output / "profile.trace"
    subprocess.run([
        "xcrun", "xctrace", "record", "--device", args.device,
        "--template", args.template, "--attach", str(args.pid),
        "--time-limit", f"{args.seconds}s", "--output", str(trace.resolve()),
    ], check=True, timeout=args.seconds + 90)
    if not trace.is_dir() or not any(trace.iterdir()):
        raise SystemExit("Instruments did not create a trace bundle.")
    return {"pid": args.pid, "template": args.template,
            "requested_seconds": args.seconds, "trace": trace.name}


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    commands = cli.add_subparsers(dest="platform", required=True)
    for platform in ("android", "ios"):
        sub = commands.add_parser(platform)
        sub.add_argument("device")
        sub.add_argument("output", type=Path, help="new directory for this sample")
        if platform == "android":
            sub.add_argument("--package", required=True)
        else:
            sub.add_argument("--pid", type=int, required=True)
            sub.add_argument("--template", choices=["Time Profiler", "Allocations"], required=True)
            sub.add_argument("--seconds", type=int, default=15)
    args = cli.parse_args()
    if not args.device.strip() or args.device.startswith("-"):
        cli.error("Provide an explicit device identifier")
    if os.environ.get("QA_DEVICE_ID", args.device) != args.device:
        cli.error("Device differs from QA_DEVICE_ID")
    if args.platform == "android":
        if not re.fullmatch(r"[A-Za-z]\w*(?:\.[A-Za-z]\w*)+", args.package, re.ASCII):
            cli.error("Invalid Android package name")
    elif args.pid <= 0 or not 1 <= args.seconds <= 180:
        cli.error("Use a positive PID and 1–180 seconds")
    try:
        args.output.mkdir(mode=0o700)
        start = time.time_ns()
        result = android(args) if args.platform == "android" else ios(args)
        result.update(platform=args.platform, host_start_ns=start, host_end_ns=time.time_ns())
        path = args.output / "summary.json"
        with path.open("x") as output:
            json.dump(result, output, indent=2)
        print(path)
    except (OSError, subprocess.SubprocessError) as error:
        raise SystemExit(str(error)) from error


if __name__ == "__main__":
    main()
