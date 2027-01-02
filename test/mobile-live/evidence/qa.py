import argparse
import base64
import csv
import html
import json
import os
from pathlib import Path
import subprocess
import tempfile
import uuid
import zipfile


def record(args):
    output = args.output.absolute()
    if os.environ.get("QA_DEVICE_ID", args.device) != args.device:
        raise ValueError("The selected device differs from QA_DEVICE_ID")
    if output.suffix != ".mp4" or not 1 <= args.seconds <= 180:
        raise ValueError("Specify an .mp4 output and a duration of 1–180 seconds")
    if output.exists():
        raise FileExistsError(output)
    duration = str(args.seconds)
    with tempfile.TemporaryDirectory(dir=output.parent) as scratch:
        video = Path(scratch) / "screen.mp4"
        if args.platform == "ios":
            subprocess.run(["xcrun", "devicectl", "device", "capture", "screenrecording",
                            "--device", args.device, "--duration", duration,
                            "--destination", video], check=True)
        else:
            adb = ["adb", "-s", args.device]
            remote = f"/data/local/tmp/qa-{uuid.uuid4().hex}.mp4"
            try:
                subprocess.run([*adb, "shell", "screenrecord", "--time-limit", duration, remote], check=True)
                subprocess.run([*adb, "pull", remote, video], check=True)
            finally:
                subprocess.run([*adb, "shell", "rm", remote], check=True)
        if not video.stat().st_size:
            raise ValueError("Recording was empty")
        os.link(video, output)


def pixels(args):
    x, y, w, h = map(int, args.roi.split(","))
    rgb = bytes.fromhex(args.rgb)
    if len(rgb) != 3 or not 0 <= args.tolerance <= 255 or not 1 <= args.min_pixels <= w * h:
        raise ValueError("Check RGB, tolerance (0–255) and minimum pixel count")
    source = ["-v", "error", "-protocol_whitelist", "file", "-f", "mov", "-i", args.input.resolve(strict=True)]
    info = json.loads(subprocess.check_output([
        "ffprobe", *source, "-select_streams", "v:0", "-show_entries",
        "stream=width,height:frame=best_effort_timestamp_time", "-of", "json"
    ]))
    stream, = info["streams"]
    if min(x, y) < 0 or min(w, h) < 1 or x + w > stream["width"] or y + h > stream["height"]:
        raise ValueError("ROI must fit the unrotated encoded frame")
    times = [float(frame["best_effort_timestamp_time"]) for frame in info["frames"]]
    if any(a > b for a, b in zip(times, times[1:])):
        raise ValueError("Timestamps are out of order")
    start = args.start_frame
    end = args.end_frame if args.end_frame is not None else len(times) - 1
    save = set(map(int, args.save.split(","))) if args.save else set()
    if not 0 <= start <= end < len(times) or not save.issubset(range(start, end + 1)):
        raise ValueError("Check the inclusive frame range and requested crops")
    masks = [bytes(abs(i - c) <= args.tolerance for i in range(256)) for c in rgb]
    size = f"{w}x{h}"
    filters = f"trim=start_frame={start}:end_frame={end+1},crop={w}:{h}:{x}:{y}:exact=1,format=rgb24"
    command = ["ffmpeg", "-nostdin", "-noautorotate", *source, "-map", "0:v:0", "-vf", filters,
               "-fps_mode", "passthrough", "-f", "rawvideo", "-"]
    first = None
    args.out.mkdir(parents=True)
    with (args.out / "frames.csv").open("w", newline="") as f, subprocess.Popen(command, stdout=subprocess.PIPE) as proc:
        rows = csv.writer(f)
        rows.writerow(["frame", "pts_s", "since_start_ms", "pixels", "matched"])
        for i in range(start, end + 1):
            data = proc.stdout.read(w * h * 3)
            if len(data) != w * h * 3:
                raise ValueError(f"Truncated decode at frame {i}")
            r, g, b = (int.from_bytes(data[j::3].translate(mask), "little") for j, mask in enumerate(masks))
            count = (r & g & b).bit_count()
            matched = count >= args.min_pixels
            ms = round((times[i] - times[start]) * 1000, 3)
            rows.writerow([i, times[i], ms, count, matched])
            if matched and first is None:
                first = {"frame": i, "ms": ms}
            if i in save:
                subprocess.run(["ffmpeg", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24",
                                "-s", size, "-i", "-", "-frames:v", "1", args.out / f"{i}.png"], input=data, check=True)
        if proc.stdout.read(1) or proc.wait():
            raise ValueError("Decoded frames disagree with timestamps")
    result = dict(start=start, end=end, roi=args.roi, rgb=args.rgb, tolerance=args.tolerance,
                  min_pixels=args.min_pixels, first_match=first)
    summary = json.dumps(result, indent=2)
    (args.out / "summary.json").write_text(summary + "\n")
    print(summary)


def report(args):
    root = args.manifest.resolve(strict=True).parent
    manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
    if not isinstance(manifest, dict) or any(not isinstance(manifest.get(key, []), list)
                                            for key in ("builds", "cases", "figures", "files")):
        raise ValueError("Expected a manifest with lists of builds, cases, figures and files")
    if not manifest.get("builds") or not manifest.get("cases"):
        raise ValueError("Provide builds and at least one case")
    if not 1 <= args.max_mb <= 24:
        raise ValueError("Use an upload budget from 1 to 24 MB")
    destination = root / "handoff"
    if destination.exists():
        raise FileExistsError(destination)

    def file(name):
        path = Path(name)
        if path.is_absolute() or ".." in path.parts or "\\" in name or ":" in name:
            raise ValueError(f"Invalid relative path {name!r}")
        resolved = (root / path).resolve(strict=True)
        if resolved != root / path or not resolved.is_file():
            raise ValueError(f"Expected a file inside the run directory: {name!r}")
        return resolved

    escape = html.escape
    title = escape(manifest["title"])
    parts = [f"""<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>{title}</title><style>
body{{font:16px/1.5 system-ui;color:#173049;margin:3% auto;max-width:1060px;padding:0 3%;overflow-wrap:anywhere}}
header{{background:#112f44;color:white;padding:1.5em;border-radius:1em}}h1{{line-height:1.12}}
table{{width:100%;border-collapse:collapse}}th,td{{text-align:left;vertical-align:top;border-bottom:1px solid #ccd6dc;padding:.6em}}
th:nth-child(2),td:nth-child(2){{white-space:nowrap}}th:first-child{{width:18%}}
.Pass{{color:#09684f}}.Fail{{color:#ae2121}}.Partial,.Blocked{{color:#905209}}
section{{margin-top:1em;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr));gap:1em}}
figure{{margin:0;background:#eff4f6}}img{{width:100%;max-height:80vh;object-fit:contain}}
figcaption{{padding:.8em}}@media print{{tr,figure{{break-inside:avoid}}}}
</style><body><header><h1>{title}</h1>{escape(manifest["verdict"])}</header><h2>Builds and devices</h2>"""]
    for build in manifest["builds"]:
        parts.append(f"<p>{escape(build)}</p>")
    parts.append("<h2>Results</h2><table><tr><th>Case<th>Status<th>Evidence and limits")
    for case in manifest["cases"]:
        status = case["status"]
        if status not in ("Pass", "Fail", "Partial", "Blocked", "Untested"):
            raise ValueError(f"Unknown status {status!r}")
        parts.append(f'<tr><td>{escape(case["case"])}<td class="{status}">{status}<td>{escape(case["detail"])}')
    parts.append("</table><section>")
    for figure in manifest.get("figures", []):
        data = file(figure["file"]).read_bytes()
        if data.startswith(b"\x89PNG\r\n\x1a\n"):
            mime = "image/png"
        elif data.startswith(b"\xff\xd8\xff"):
            mime = "image/jpeg"
        else:
            raise ValueError("Use PNG or JPEG figures")
        caption = escape(figure["caption"])
        encoded = base64.b64encode(data).decode("ascii")
        parts.append(f'<figure><img alt="{caption}" src="data:{mime};base64,{encoded}"><figcaption>{caption}</figcaption></figure>')
    parts.append("</section></body></html>")
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        report_path = Path(tmp) / "report.html"
        report_path.write_text("".join(parts), encoding="utf-8")
        archive = Path(tmp) / "handoff.zip"
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as bundle:
            bundle.write(report_path, "report.html")
            for name in manifest.get("files", []):
                bundle.write(file(name), f"evidence/{Path(name)}")
        limit = args.max_mb * 1_000_000
        if max(report_path.stat().st_size, archive.stat().st_size) > limit:
            raise ValueError(f"Report or ZIP exceeds {limit} bytes. Reduce figures or attachments.")
        destination.mkdir()
        report_path.rename(destination / report_path.name)
        archive.rename(destination / archive.name)
    print(destination)


def main():
    parser = argparse.ArgumentParser(description="Physical mobile QA recording, pixel analysis and handoff")
    commands = parser.add_subparsers(required=True)
    capture = commands.add_parser("record", help="Record one physical device")
    capture.set_defaults(run=record)
    capture.add_argument("platform", choices=["android", "ios"])
    capture.add_argument("device")
    capture.add_argument("output", type=Path)
    capture.add_argument("--seconds", type=int, default=10)
    analyze = commands.add_parser("pixels", help="Count fixture pixels in a fixed crop using recording timestamps")
    analyze.set_defaults(run=pixels)
    analyze.add_argument("input", type=Path)
    analyze.add_argument("--roi", required=True, metavar="X,Y,W,H")
    analyze.add_argument("--rgb", required=True, metavar="RRGGBB")
    analyze.add_argument("--out", type=Path, required=True)
    analyze.add_argument("--tolerance", type=int, default=45)
    analyze.add_argument("--min-pixels", type=int, default=501)
    analyze.add_argument("--start-frame", type=int, default=0)
    analyze.add_argument("--end-frame", type=int)
    analyze.add_argument("--save", metavar="FRAME,FRAME")
    package = commands.add_parser("report", help="Build a standalone HTML file and a capped ZIP from reviewed files")
    package.set_defaults(run=report)
    package.add_argument("manifest", type=Path)
    package.add_argument("--max-mb", type=int, default=24)
    args = parser.parse_args()
    try:
        args.run(args)
    except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.CalledProcessError) as exc:
        parser.error(str(exc))


if __name__ == "__main__":
    main()
