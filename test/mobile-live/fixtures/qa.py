"""Synthetic inputs and loopback HTTP fixtures for mobile QA."""

import argparse
import base64
import hashlib
import itertools
import json
import random
import struct
import time
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import NamedTemporaryFile

IMAGES = ("mint", "rose", "bright", "white", "pattern", "large", "empty", "bad", "truncated")
VIEWPORT = '<meta name="viewport" content="width=device-width, initial-scale=1">'
SPARSE = {
    "text": '<span style="position:absolute;left:42px;top:37px;font:12px sans-serif">Net 84%</span>',
    "mark": '<div style="position:absolute;left:77px;top:54px;width:10px;height:10px;background:#172842"></div>',
    "near": '<span style="position:absolute;left:32px;top:39px;font:16px sans-serif;color:#dcdcdc">Revenue 84%</span>',
    "top": '<div style="height:3px;background:black"></div>',
    "bottom": '<div style="position:fixed;bottom:0;left:0;right:0;height:3px;background:black"></div>',
}
for y in range(40, 44):
    SPARSE[f"y{y}"] = f'<div style="margin-top:{y}px;height:1px;background:black"></div>'
for delta in (3, 4, 8):
    color = f"{240 - delta:02x}" * 3
    SPARSE[f"contrast{delta}"] = f'<div style="height:85px;background:#{color}"></div>'

PAGES = {key: VIEWPORT + "<style>html,body{margin:0;background:#f0f0f0}</style>" + markup
         for key, markup in SPARSE.items()}
for key, color in (("blue", "#1188dd"), ("white", "#ffffff"), ("black", "#101010")):
    PAGES[key] = f'<html style="background:{color}"></html>'
for key, color, percent in (("green", "#077761", 72), ("orange", "#dc4617", 84), ("purple", "#834ad4", 96)):
    PAGES[key] = (VIEWPORT + "<style>body{margin:0;background:" + color +
                  ";color:white;font:700 58px sans-serif;padding:34px}"
                  "b{display:block;width:76%;height:28px;background:#f8ce4b;margin:22px 0}"
                  f"</style>Report<b></b>{percent}%")
PAGES["linked"] = VIEWPORT + '<img width="160" src="mint.png" alt="linked image">'


def png(width, rows):
    def chunk(name, data):
        return struct.pack(">I", len(data)) + name + data + struct.pack(">I", zlib.crc32(name + data))

    header = struct.pack(">2I5B", width, len(rows), 8, 2, 0, 0, 0)
    pixels = b"".join(b"\0" + row for row in rows)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) +
            chunk(b"IDAT", zlib.compress(pixels, 1)) + chunk(b"IEND", b""))


def images():
    white = b"\xff\xff\xff"
    yield "empty", b""
    yield "bad", b"not an image"
    yield "truncated", png(512, [white * 512] * 512)[:64]
    yield "white", png(512, [white * 512] * 512)
    yield "bright", png(512, [b"\xff\xf3\0" * 512] * 512)
    stripe = (white * 20 + b"\0\0\x50" * 20) * 14
    offsets = (3 * (y % 40) for y in range(512))
    yield "pattern", png(512, [stripe[i:i + 1536] for i in offsets])
    for name, rgb, glyph in (("mint", "19d9aa", (17, 27, 21, 17, 17)),
                             ("rose", "f11848", (30, 17, 30, 18, 17))):
        color = bytes.fromhex(rgb)
        rows = [color * 512] * 96
        for bits in glyph:
            letters = b"".join((white if bits & (1 << i) else color) * 64 for i in reversed(range(5)))
            rows.extend([color * 96 + letters + color * 96] * 64)
        yield name, png(512, rows + [color * 512] * 96)
    rng = random.Random(13328)
    yield "large", png(2560, [rng.randbytes(2560 * 3) for _ in range(1536)] +
                       [b"\xf7\x9b\x2d" * 2560] * 384)


def digest(data):
    return {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def generate(root):
    root.mkdir(mode=0o700, parents=True)
    manifest = {}
    for name, data in images():
        (root / f"{name}.png").write_bytes(data)
        manifest[name + ".png"] = digest(data)
    for name, page in PAGES.items():
        (root / f"{name}.html").write_text(page, encoding="utf-8")
    (root / "manifest.json").write_text(json.dumps(manifest, indent=2))


def controls(root, route):
    return root / (route + ".json")


def configure(args):
    if not 0 <= args.delay <= 60000 or args.version < 1:
        raise SystemExit("Use a delay in 0–60000 ms and a positive version")
    state = dict(page=args.page, version=args.version, status=args.status, delay=args.delay)
    with NamedTemporaryFile("w", dir=args.root, delete=False) as tmp:
        json.dump(state, tmp)
    Path(tmp.name).replace(controls(args.root, args.route))


class Handler(BaseHTTPRequestHandler):
    sequence = itertools.count(1)

    def log_message(self, *args):
        pass

    def submission(self):
        length = int(self.headers.get("Content-Length", 0))
        if not 0 < length <= 36 * 1024 * 1024:
            raise ValueError()
        data = json.loads(self.rfile.read(length))
        text, images = data["text"], data["images"]
        if not isinstance(text, str) or not isinstance(images, list):
            raise ValueError()
        return dict(text=digest(text.encode()), images=[
            digest(base64.b64decode(image["data"], validate=True)) for image in images
        ])

    def respond(self, body, mime, route, **extra):
        path = controls(self.server.root, route)
        state = json.loads(path.read_text()) if path.exists() else dict(page="green", version=1, status=200, delay=0)
        if route == "report.html":
            body = PAGES[state["page"]].encode()
        request_id = next(self.sequence)
        start = time.monotonic_ns()
        print(json.dumps(dict(id=request_id, route=route, start_ns=start, **state, **extra)), flush=True)
        time.sleep(state["delay"] / 1000)
        if state["status"] != 200:
            body = b""
        try:
            self.send_response(state["status"])
            self.send_header("ETag", f'"{state["version"]}"')
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            result = "written"
        except (BrokenPipeError, ConnectionResetError):
            result = "disconnected"
        print(json.dumps(dict(id=request_id, end_ns=time.monotonic_ns(), result=result)), flush=True)

    def do_GET(self):
        if self.path == "/report.html":
            self.respond(None, "text/html", "report.html")
        elif self.path in {f"/{name}.png" for name in IMAGES}:
            name = self.path[1:]
            self.respond(self.server.assets[name], "image/png", name)
        else:
            self.send_error(404)

    def do_POST(self):
        if self.path != "/send":
            return self.send_error(404)
        try:
            result = self.submission()
        except (ValueError, KeyError, TypeError, RecursionError):
            return self.send_error(400)
        self.respond(b'{"ok":true}', "application/json", "send", **result)


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    actions = cli.add_subparsers(required=True, dest="action")
    for name in ["generate", "serve", "set"]:
        command = actions.add_parser(name)
        command.add_argument("root", type=Path)
        if name == "serve":
            command.add_argument("--port", type=int, default=38666)
        if name == "set":
            command.add_argument("route", choices=["report.html", "send"] + [f"{n}.png" for n in IMAGES])
            command.add_argument("--page", choices=sorted(PAGES), default="green")
            command.add_argument("--delay", type=int, default=0, help="milliseconds")
            command.add_argument("--status", type=int, choices=[200, 403, 404, 410, 503], default=200)
            command.add_argument("--version", type=int, default=1)
    args = cli.parse_args()
    if args.action == "generate":
        generate(args.root)
    elif args.action == "set":
        configure(args)
    else:
        with ThreadingHTTPServer(("127.0.0.1", args.port), Handler) as server:
            server.root = args.root
            server.assets = {f"{n}.png": (args.root / f"{n}.png").read_bytes() for n in IMAGES}
            try:
                server.serve_forever()
            except KeyboardInterrupt:
                pass


if __name__ == "__main__":
    main()
