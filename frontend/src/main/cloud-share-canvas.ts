import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { CloudShareError, type ResolvedShareFile, type ShareSnapshot } from "./cloud-share";

export const CANVAS_SHARE_NAME = "Canvas.html";
export const CANVAS_SHARE_PATH = "canvas.html";

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FRAME_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CANVAS_VIEWER_VERSION = "canvas-v1";

export interface CanvasShareFrame {
	id: string;
	title: string;
	x: number;
	y: number;
	width: number;
	height: number;
	revision: number;
	page: string;
}

export interface CanvasShareDoc {
	revision: number;
	frames: CanvasShareFrame[];
	fingerprint: string;
	canvasDir: string;
}

export interface ResolvedCanvasFrameFile {
	frame: CanvasShareFrame;
	file: ResolvedShareFile;
}

function validateSessionId(sessionId: unknown): string {
	if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId) || sessionId === "." || sessionId === "..") {
		throw new CloudShareError("invalid_file", "Not a session's canvas.");
	}
	return sessionId;
}

function parseFrame(raw: unknown): CanvasShareFrame | null {
	if (typeof raw !== "object" || raw === null) return null;
	const frame = raw as Record<string, unknown>;
	if (
		typeof frame.id !== "string" || !FRAME_ID_PATTERN.test(frame.id) ||
		typeof frame.title !== "string" ||
		typeof frame.x !== "number" || !Number.isFinite(frame.x) ||
		typeof frame.y !== "number" || !Number.isFinite(frame.y) ||
		typeof frame.width !== "number" || !Number.isFinite(frame.width) || frame.width <= 0 ||
		typeof frame.height !== "number" || !Number.isFinite(frame.height) || frame.height <= 0 ||
		typeof frame.revision !== "number" || !Number.isFinite(frame.revision)
	) {
		return null;
	}
	const page = typeof frame.page === "string" && frame.page !== "" ? frame.page : `${frame.id}.html`;
	return {
		id: frame.id,
		title: frame.title,
		x: frame.x,
		y: frame.y,
		width: frame.width,
		height: frame.height,
		revision: frame.revision,
		page,
	};
}

export function canvasFingerprint(frames: readonly CanvasShareFrame[]): string {
	const payload = frames.map((frame) => [frame.id, frame.title, frame.x, frame.y, frame.width, frame.height, frame.revision, frame.page]);
	return createHash("sha256").update(JSON.stringify([CANVAS_VIEWER_VERSION, payload])).digest("hex");
}

export async function readCanvasForShare(dataDir: string, sessionId: unknown): Promise<CanvasShareDoc> {
	const validSessionId = validateSessionId(sessionId);
	let canvasDir: string;
	let raw: string;
	try {
		canvasDir = await fs.realpath(path.join(dataDir, "canvas", validSessionId));
		raw = await fs.readFile(path.join(canvasDir, "canvas.json"), "utf8");
	} catch {
		throw new CloudShareError("file_missing", "The canvas is no longer available.");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new CloudShareError("invalid_file", "The canvas could not be read.");
	}
	const doc = parsed as { revision?: unknown; frames?: unknown };
	const rawFrames = Array.isArray(doc?.frames) ? doc.frames : [];
	const frames: CanvasShareFrame[] = [];
	const seenIds = new Set<string>();
	for (const entry of rawFrames) {
		const frame = parseFrame(entry);
		if (!frame || seenIds.has(frame.id)) continue;
		seenIds.add(frame.id);
		frames.push(frame);
	}
	if (frames.length === 0) {
		throw new CloudShareError("file_missing", "There are no frames on the canvas to share.");
	}
	const revision = typeof doc?.revision === "number" && Number.isFinite(doc.revision) ? doc.revision : 0;
	return {
		revision,
		frames,
		fingerprint: canvasFingerprint(frames),
		canvasDir,
	};
}

export async function resolveCanvasFrameFiles(doc: CanvasShareDoc): Promise<ResolvedCanvasFrameFile[]> {
	let realFramesDir: string;
	try {
		realFramesDir = await fs.realpath(path.join(doc.canvasDir, "frames"));
	} catch {
		throw new CloudShareError("file_missing", "The canvas frames are no longer available.");
	}
	const resolved: ResolvedCanvasFrameFile[] = [];
	for (const frame of doc.frames) {
		if (frame.page.includes("\0") || path.isAbsolute(frame.page) || path.win32.isAbsolute(frame.page)) {
			throw new CloudShareError("invalid_file", "A canvas frame path is invalid.");
		}
		let realFile: string;
		try {
			realFile = await fs.realpath(path.resolve(realFramesDir, frame.page));
		} catch {
			throw new CloudShareError("file_missing", "A canvas frame is no longer available.");
		}
		const relative = path.relative(realFramesDir, realFile);
		if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
			throw new CloudShareError("invalid_file", "A canvas frame resolves outside the canvas folder.");
		}
		const stat = await fs.stat(realFile);
		if (!stat.isFile()) {
			throw new CloudShareError("invalid_file", "A canvas frame is not a file.");
		}
		resolved.push({
			frame,
			file: {
				realPath: realFile,
				name: `${frame.id}.html`,
				relativePath: `frames/${frame.id}.html`,
				size: stat.size,
				dev: stat.dev,
				ino: stat.ino,
			},
		});
	}
	return resolved;
}

export async function writeHtmlSnapshot(html: string, snapshotDir: string, fingerprint: string): Promise<ShareSnapshot> {
	await fs.mkdir(snapshotDir, { recursive: true, mode: 0o700 });
	const bytes = Buffer.from(html, "utf8");
	const target = path.join(snapshotDir, randomUUID());
	try {
		await fs.writeFile(target, bytes, { flag: "wx", mode: 0o600 });
	} catch (error) {
		await fs.rm(target, { force: true }).catch(() => undefined);
		throw error;
	}
	return {
		path: target,
		size: bytes.byteLength,
		sha256: createHash("sha256").update(bytes).digest("hex"),
		fingerprint,
	};
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function escapeJsonScript(value: unknown): string {
	return JSON.stringify(value).replace(/</g, "\\u003c");
}

export function renderSharedCanvasHtml(frames: readonly CanvasShareFrame[]): string {
	const frameMarkup = frames.map((frame) => {
		const id = escapeHtml(frame.id);
		const title = escapeHtml(frame.title);
		const dims = `${frame.width} × ${frame.height}`;
		return `<div class="canvas-frame" data-frame-id="${id}" style="left:${frame.x}px;top:${frame.y}px;width:${frame.width}px;height:${frame.height}px;--frame-w:${frame.width}px">` +
			`<div class="canvas-frame__title" data-canvas-title="" title="${title}">${title}</div>` +
			`<div class="canvas-frame__surface"><iframe class="canvas-frame__iframe" src="frames/${id}.html" sandbox="" loading="eager" tabindex="-1" title="${title}" width="${frame.width}" height="${frame.height}"></iframe></div>` +
			`<div class="canvas-frame__size" aria-hidden="true">${dims}</div>` +
			`</div>`;
	}).join("\n");

	const frameRects = frames.map(({ id, x, y, width, height }) => ({ id, x, y, width, height }));

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>Canvas</title>
<style>
:root{
	--bg:#f4f4f5;
	--surface:#ffffff;
	--overlay:#ffffff;
	--border:rgba(24,24,27,0.12);
	--border-overlay:rgba(24,24,27,0.14);
	--fg:#18181b;
	--muted:#71717a;
	--hover:rgba(24,24,27,0.06);
	--accent:#2563eb;
	--accent-fg:#ffffff;
	--shadow:0 6px 24px rgba(0,0,0,0.12),0 1px 3px rgba(0,0,0,0.08);
	--font:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
}
@media (prefers-color-scheme:dark){
	:root{
		--bg:#141416;
		--surface:#ffffff;
		--overlay:#1e1e22;
		--border:rgba(255,255,255,0.12);
		--border-overlay:rgba(255,255,255,0.14);
		--fg:#f4f4f5;
		--muted:#a1a1aa;
		--hover:rgba(255,255,255,0.08);
		--accent:#3b82f6;
		--accent-fg:#ffffff;
		--shadow:0 10px 30px rgba(0,0,0,0.45),0 1px 3px rgba(0,0,0,0.3);
	}
}
*{box-sizing:border-box}
html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:var(--bg);color:var(--fg);font-family:var(--font);-webkit-font-smoothing:antialiased}
.board{position:relative;width:100%;height:100%;overflow:hidden;touch-action:none;user-select:none;outline:none}
.board[data-panning]{cursor:grabbing}
.board[data-space]{cursor:grab}
.world{position:absolute;left:0;top:0;transform-origin:0 0;--canvas-zoom:1}
.board[data-zooming] .canvas-frame__title,
.board[data-zooming] .canvas-frame__size{opacity:0}
.canvas-frame{position:absolute}
.canvas-frame__title{
	position:absolute;bottom:100%;left:0;
	transform-origin:bottom left;transform:scale(calc(1 / var(--canvas-zoom)));
	max-width:calc(var(--frame-w) * var(--canvas-zoom));
	padding-bottom:4px;font-size:11px;line-height:1.1;color:var(--muted);
	white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
	transition:color 120ms ease,opacity 80ms ease;
}
.canvas-frame:hover .canvas-frame__title,
.canvas-frame[data-selected] .canvas-frame__title{color:var(--accent)}
.canvas-frame__surface{
	position:absolute;inset:0;overflow:hidden;background:var(--surface);
	box-shadow:0 0 0 calc(1px / var(--canvas-zoom)) var(--border);
}
.canvas-frame:hover .canvas-frame__surface,
.canvas-frame[data-selected] .canvas-frame__surface{
	box-shadow:0 0 0 calc(1.5px / var(--canvas-zoom)) var(--accent);
}
.canvas-frame__iframe{display:block;width:100%;height:100%;border:0;pointer-events:none;background:#fff}
.canvas-frame__size{
	display:none;position:absolute;left:50%;top:100%;
	margin-top:6px;padding:2px 6px;border-radius:4px;
	background:var(--accent);color:var(--accent-fg);
	font-size:11px;line-height:1.1;font-variant-numeric:tabular-nums;white-space:nowrap;
	transform-origin:top center;transform:translateX(-50%) scale(calc(1 / var(--canvas-zoom)));
	pointer-events:none;
}
.canvas-frame[data-selected] .canvas-frame__size{display:block}
.zoom-bar{
	position:fixed;right:12px;bottom:12px;z-index:20;
	display:flex;align-items:center;gap:1px;padding:2px;
	border-radius:8px;border:1px solid var(--border-overlay);
	background:var(--overlay);box-shadow:var(--shadow);
}
.zoom-btn{
	appearance:none;border:0;background:transparent;color:var(--fg);
	height:26px;min-width:26px;padding:0 6px;border-radius:6px;
	display:inline-flex;align-items:center;justify-content:center;
	font:500 12px/1 var(--font);font-variant-numeric:tabular-nums;cursor:pointer;
}
.zoom-btn:hover{background:var(--hover)}
.zoom-btn:focus-visible{outline:2px solid var(--accent);outline-offset:-1px}
.zoom-label{min-width:48px}
.zoom-menu{
	position:fixed;right:12px;bottom:46px;z-index:21;min-width:176px;
	padding:4px;border-radius:8px;border:1px solid var(--border-overlay);
	background:var(--overlay);box-shadow:var(--shadow);display:none;
}
.zoom-menu[data-open]{display:block}
.zoom-menu button{
	appearance:none;border:0;background:transparent;color:var(--fg);
	width:100%;padding:6px 8px;border-radius:5px;
	display:flex;align-items:center;justify-content:space-between;gap:16px;
	font:400 12px/1.2 var(--font);cursor:pointer;text-align:left;
}
.zoom-menu button:hover:not(:disabled){background:var(--hover)}
.zoom-menu button:disabled{opacity:0.45;cursor:default}
.zoom-menu .kbd{color:var(--muted);font-size:11px}
.zoom-menu hr{border:0;border-top:1px solid var(--border);margin:4px 0}
.frame-menu{
	position:fixed;z-index:22;min-width:168px;
	padding:4px;border-radius:8px;border:1px solid var(--border-overlay);
	background:var(--overlay);box-shadow:var(--shadow);display:none;
}
.frame-menu[data-open]{display:block}
.frame-menu button{
	appearance:none;border:0;background:transparent;color:var(--fg);
	width:100%;padding:6px 8px;border-radius:5px;
	display:flex;align-items:center;justify-content:space-between;gap:16px;
	font:400 12px/1.2 var(--font);cursor:pointer;text-align:left;
}
.frame-menu button:hover{background:var(--hover)}
.frame-menu .kbd{color:var(--muted);font-size:11px}
</style>
</head>
<body>
<div class="board" id="board" role="application" aria-label="Design canvas" tabindex="0">
<div class="world" id="world">
${frameMarkup}
</div>
</div>
<div class="zoom-bar" id="zoomBar">
	<button class="zoom-btn" id="zoomOut" type="button" aria-label="Zoom out">−</button>
	<button class="zoom-btn zoom-label" id="zoomMenuBtn" type="button" aria-label="Zoom menu" aria-expanded="false">100%</button>
	<button class="zoom-btn" id="zoomIn" type="button" aria-label="Zoom in">+</button>
</div>
<div class="zoom-menu" id="zoomMenu" role="menu">
	<button type="button" data-action="in"><span>Zoom in</span><span class="kbd">+</span></button>
	<button type="button" data-action="out"><span>Zoom out</span><span class="kbd">−</span></button>
	<hr>
	<button type="button" data-action="fit"><span>Zoom to fit</span><span class="kbd" data-shift-key="1">⇧1</span></button>
	<button type="button" data-action="selection" id="zoomSelectionBtn" disabled><span>Zoom to selection</span><span class="kbd" data-shift-key="2">⇧2</span></button>
	<button type="button" data-action="actual"><span>Zoom to 100%</span><span class="kbd" data-shift-key="0">⇧0</span></button>
</div>
<div class="frame-menu" id="frameMenu" role="menu">
	<button type="button" data-frame-action="zoom"><span>Zoom to frame</span><span class="kbd" data-shift-key="2">⇧2</span></button>
	<button type="button" data-frame-action="fit"><span>Zoom to fit</span><span class="kbd" data-shift-key="1">⇧1</span></button>
</div>
<script id="canvas-data" type="application/json">${escapeJsonScript(frameRects)}</script>
<script>
(() => {
	const frames = JSON.parse(document.getElementById("canvas-data").textContent || "[]");
	const frameMap = new Map(frames.map((f) => [f.id, f]));
	const orderedFrames = [...frames].sort((a, b) => a.y - b.y || a.x - b.x);
	const board = document.getElementById("board");
	const world = document.getElementById("world");
	const zoomLabel = document.getElementById("zoomMenuBtn");
	const zoomMenu = document.getElementById("zoomMenu");
	const zoomSelectionBtn = document.getElementById("zoomSelectionBtn");
	const frameMenu = document.getElementById("frameMenu");
	const MIN_ZOOM = 0.02;
	const MAX_ZOOM = 8;
	const FIT_PAD = 48;
	const ARROW_PAN_PX = 64;
	const ANIMATE_MS = 240;
	const STEPS = [0.02, 0.05, 0.1, 0.125, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8];
	const ARROW_PANS = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
	const isMac = /mac/i.test((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "");
	for (const el of document.querySelectorAll("[data-shift-key]")) {
		const k = el.getAttribute("data-shift-key");
		el.textContent = isMac ? "⇧" + k : "Shift+" + k;
	}
	const reducedMotion = () => window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
	let camera = { x: 0, y: 0, zoom: 1 };
	let follow = true;
	let selectedId = null;
	let menuFrameId = null;
	let committedZoom = null;
	let zooming = false;
	let settleTimer = null;
	let spaceHeld = false;
	let drag = null;
	const pointers = new Map();
	let pinch = null;

	const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
	const boundsOf = (rects) => {
		if (!rects.length) return null;
		let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
		for (const r of rects) {
			if (r.x < minX) minX = r.x;
			if (r.y < minY) minY = r.y;
			if (r.x + r.width > maxX) maxX = r.x + r.width;
			if (r.y + r.height > maxY) maxY = r.y + r.height;
		}
		return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
	};
	const viewportSize = () => ({ width: board.clientWidth || window.innerWidth, height: board.clientHeight || window.innerHeight });
	const apply = (next, animate = false) => {
		camera = next;
		const glide = animate && !reducedMotion();
		const transition = glide ? "transform " + ANIMATE_MS + "ms cubic-bezier(0.16, 1, 0.3, 1)" : "none";
		if (world.style.transition !== transition) world.style.transition = transition;
		world.style.transform = "translate3d(" + next.x + "px," + next.y + "px,0) scale(" + next.zoom + ")";
		if (committedZoom === null) {
			committedZoom = next.zoom;
			world.style.setProperty("--canvas-zoom", String(next.zoom));
		} else if (!zooming && Math.abs(next.zoom - committedZoom) > 1e-6) {
			zooming = true;
			board.dataset.zooming = "";
		}
		if (world.style.willChange !== "transform") world.style.willChange = "transform";
		clearTimeout(settleTimer);
		settleTimer = setTimeout(() => {
			world.style.willChange = "auto";
			if (camera.zoom !== committedZoom) {
				committedZoom = camera.zoom;
				world.style.setProperty("--canvas-zoom", String(camera.zoom));
			}
			const label = Math.round(camera.zoom * 100) + "%";
			if (zoomLabel.textContent !== label) zoomLabel.textContent = label;
			zooming = false;
			delete board.dataset.zooming;
		}, glide ? ANIMATE_MS + 60 : 180);
	};
	const fitTo = (rects, maxZoom, animate) => {
		const b = boundsOf(rects);
		const v = viewportSize();
		if (!b || !v.width || !v.height) return;
		const availW = Math.max(1, v.width - FIT_PAD * 2);
		const availH = Math.max(1, v.height - FIT_PAD * 2);
		const zoom = clamp(Math.min(availW / Math.max(1, b.width), availH / Math.max(1, b.height), maxZoom), MIN_ZOOM, MAX_ZOOM);
		const x = (v.width - b.width * zoom) / 2 - b.x * zoom;
		const y = (v.height - b.height * zoom) / 2 - b.y * zoom;
		if (Math.abs(x - camera.x) < 0.5 && Math.abs(y - camera.y) < 0.5 && Math.abs(zoom - camera.zoom) < 1e-4) return;
		apply({ x, y, zoom }, animate);
	};
	const zoomTo = (targetZoom, anchor, animate = false) => {
		const z = clamp(targetZoom, MIN_ZOOM, MAX_ZOOM);
		const ratio = z / camera.zoom;
		apply({ x: anchor.x - (anchor.x - camera.x) * ratio, y: anchor.y - (anchor.y - camera.y) * ratio, zoom: z }, animate);
	};
	const stepZoom = (dir) => {
		follow = false;
		const v = viewportSize();
		const anchor = { x: v.width / 2, y: v.height / 2 };
		const next = dir > 0
			? (STEPS.find((s) => s > camera.zoom + 1e-6) ?? MAX_ZOOM)
			: ([...STEPS].reverse().find((s) => s < camera.zoom - 1e-6) ?? MIN_ZOOM);
		zoomTo(next, anchor, true);
	};
	const selectFrame = (id) => {
		selectedId = id && frameMap.has(id) ? id : null;
		for (const el of world.querySelectorAll(".canvas-frame")) {
			if (el.dataset.frameId === selectedId) el.dataset.selected = "";
			else delete el.dataset.selected;
		}
		zoomSelectionBtn.disabled = !selectedId;
	};
	const frameIdAt = (clientX, clientY) => {
		for (const el of document.elementsFromPoint(clientX, clientY)) {
			const frame = el.closest && el.closest(".canvas-frame");
			if (frame) return frame.dataset.frameId || null;
		}
		return null;
	};
	const zoomToFit = (animate = true) => { follow = true; fitTo(frames, 1, animate); };
	const zoomToFrame = (id) => {
		const f = id ? frameMap.get(id) : null;
		if (!f) { zoomToFit(true); return; }
		follow = false;
		fitTo([f], MAX_ZOOM, true);
	};
	const zoomToSelection = () => zoomToFrame(selectedId);
	const zoomToActual = () => {
		follow = false;
		const v = viewportSize();
		zoomTo(1, { x: v.width / 2, y: v.height / 2 }, true);
	};
	const snapActiveGlide = () => {
		if (typeof world.getAnimations === "function" && world.getAnimations().length > 0 && typeof DOMMatrixReadOnly !== "undefined") {
			const shown = getComputedStyle(world).transform;
			if (shown && shown !== "none") {
				const m = new DOMMatrixReadOnly(shown);
				apply({ x: m.e, y: m.f, zoom: m.a }, false);
			}
		}
	};

	const closeMenus = () => {
		delete zoomMenu.dataset.open;
		zoomLabel.setAttribute("aria-expanded", "false");
		delete frameMenu.dataset.open;
		menuFrameId = null;
	};
	zoomLabel.addEventListener("click", (e) => {
		e.stopPropagation();
		const open = zoomMenu.dataset.open !== undefined;
		closeMenus();
		if (!open) {
			zoomMenu.dataset.open = "";
			zoomLabel.setAttribute("aria-expanded", "true");
		}
	});
	document.getElementById("zoomIn").addEventListener("click", () => { closeMenus(); stepZoom(1); });
	document.getElementById("zoomOut").addEventListener("click", () => { closeMenus(); stepZoom(-1); });
	zoomMenu.addEventListener("click", (e) => {
		const btn = e.target.closest("button[data-action]");
		if (!btn || btn.disabled) return;
		closeMenus();
		const action = btn.dataset.action;
		if (action === "in") stepZoom(1);
		else if (action === "out") stepZoom(-1);
		else if (action === "fit") zoomToFit(true);
		else if (action === "selection") zoomToSelection();
		else if (action === "actual") zoomToActual();
	});
	frameMenu.addEventListener("click", (e) => {
		const btn = e.target.closest("button[data-frame-action]");
		if (!btn) return;
		const id = menuFrameId;
		closeMenus();
		if (btn.dataset.frameAction === "zoom" && id) {
			selectFrame(id);
			zoomToFrame(id);
		} else if (btn.dataset.frameAction === "fit") {
			zoomToFit(true);
		}
	});
	board.addEventListener("contextmenu", (e) => {
		const id = frameIdAt(e.clientX, e.clientY);
		if (!id) { closeMenus(); return; }
		e.preventDefault();
		closeMenus();
		menuFrameId = id;
		selectFrame(id);
		frameMenu.dataset.open = "";
		const left = clamp(e.clientX, 8, Math.max(8, window.innerWidth - frameMenu.offsetWidth - 8));
		const top = clamp(e.clientY, 8, Math.max(8, window.innerHeight - frameMenu.offsetHeight - 8));
		frameMenu.style.left = left + "px";
		frameMenu.style.top = top + "px";
	});
	window.addEventListener("click", (e) => {
		if (!zoomMenu.contains(e.target) && e.target !== zoomLabel && !frameMenu.contains(e.target)) closeMenus();
	});

	board.addEventListener("wheel", (e) => {
		e.preventDefault();
		follow = false;
		const rect = board.getBoundingClientRect();
		const anchor = { x: e.clientX - rect.left, y: e.clientY - rect.top };
		if (e.ctrlKey || e.metaKey) {
			const delta = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
			const factor = Math.exp(-clamp(delta, -25, 25) / 100);
			zoomTo(camera.zoom * factor, anchor, false);
		} else {
			const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1;
			let dx = e.deltaX * unit;
			let dy = e.deltaY * unit;
			if (e.shiftKey && dx === 0) { dx = dy; dy = 0; }
			apply({ x: camera.x - dx, y: camera.y - dy, zoom: camera.zoom }, false);
		}
	}, { passive: false });

	board.addEventListener("pointerdown", (e) => {
		if (e.button !== 0 && e.button !== 1) return;
		closeMenus();
		e.preventDefault();
		board.focus({ preventScroll: true });
		snapActiveGlide();
		board.setPointerCapture(e.pointerId);
		pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		if (pointers.size === 2) {
			drag = null;
			const [a, b] = [...pointers.values()];
			const rect = board.getBoundingClientRect();
			pinch = {
				dist: Math.hypot(b.x - a.x, b.y - a.y) || 1,
				mid: { x: (a.x + b.x) / 2 - rect.left, y: (a.y + b.y) / 2 - rect.top },
				camera: { ...camera },
			};
			return;
		}
		drag = {
			pointerId: e.pointerId,
			startX: e.clientX,
			startY: e.clientY,
			camera: { ...camera },
			moved: false,
			frameId: frameIdAt(e.clientX, e.clientY),
			middle: e.button === 1,
		};
		if (spaceHeld || drag.middle) board.dataset.panning = "";
	});

	board.addEventListener("pointermove", (e) => {
		if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		if (pinch && pointers.size === 2) {
			follow = false;
			const [a, b] = [...pointers.values()];
			const rect = board.getBoundingClientRect();
			const dist = Math.hypot(b.x - a.x, b.y - a.y) || 1;
			const mid = { x: (a.x + b.x) / 2 - rect.left, y: (a.y + b.y) / 2 - rect.top };
			const nextZoom = clamp(pinch.camera.zoom * (dist / pinch.dist), MIN_ZOOM, MAX_ZOOM);
			const ratio = nextZoom / pinch.camera.zoom;
			apply({
				x: mid.x - (pinch.mid.x - pinch.camera.x) * ratio,
				y: mid.y - (pinch.mid.y - pinch.camera.y) * ratio,
				zoom: nextZoom,
			}, false);
			return;
		}
		if (!drag || drag.pointerId !== e.pointerId) return;
		const dx = e.clientX - drag.startX;
		const dy = e.clientY - drag.startY;
		if (!drag.moved && Math.hypot(dx, dy) >= 3) {
			drag.moved = true;
			follow = false;
			board.dataset.panning = "";
		}
		if (drag.moved) {
			apply({ x: drag.camera.x + dx, y: drag.camera.y + dy, zoom: drag.camera.zoom }, false);
		}
	});

	const endPointer = (e) => {
		pointers.delete(e.pointerId);
		if (pointers.size < 2) pinch = null;
		if (!drag || drag.pointerId !== e.pointerId) return;
		const current = drag;
		drag = null;
		delete board.dataset.panning;
		if (board.hasPointerCapture(e.pointerId)) board.releasePointerCapture(e.pointerId);
		if (!current.moved && e.type !== "pointercancel" && !current.middle && !spaceHeld) selectFrame(current.frameId);
	};
	board.addEventListener("pointerup", endPointer);
	board.addEventListener("pointercancel", endPointer);
	board.addEventListener("lostpointercapture", () => {
		drag = null;
		pinch = null;
		pointers.clear();
		delete board.dataset.panning;
	});

	board.addEventListener("dblclick", (e) => {
		const id = frameIdAt(e.clientX, e.clientY);
		if (!id) return;
		selectFrame(id);
		zoomToFrame(id);
	});

	window.addEventListener("keydown", (e) => {
		const mod = e.metaKey || e.ctrlKey;
		if (e.key === " " && !mod) {
			e.preventDefault();
			if (!e.repeat && !spaceHeld) {
				spaceHeld = true;
				board.dataset.space = "";
			}
			return;
		}
		if (e.shiftKey && !mod && !e.altKey) {
			if (e.code === "Digit1") { e.preventDefault(); closeMenus(); zoomToFit(true); return; }
			if (e.code === "Digit2") { e.preventDefault(); closeMenus(); zoomToSelection(); return; }
			if (e.code === "Digit0") { e.preventDefault(); closeMenus(); zoomToActual(); return; }
		}
		if (mod && e.key === "0") { e.preventDefault(); closeMenus(); zoomToActual(); return; }
		if (e.key === "+" || e.key === "=") { e.preventDefault(); closeMenus(); stepZoom(1); return; }
		if (e.key === "-" || e.key === "_") { e.preventDefault(); closeMenus(); stepZoom(-1); return; }
		if (e.key === "Escape") {
			closeMenus();
			selectFrame(null);
			return;
		}
		if (e.key === "Tab" && !mod && !e.altKey && orderedFrames.length > 0) {
			const dir = e.shiftKey ? -1 : 1;
			const idx = orderedFrames.findIndex((f) => f.id === selectedId);
			const next = idx < 0 ? (dir > 0 ? orderedFrames[0] : orderedFrames[orderedFrames.length - 1]) : orderedFrames[idx + dir];
			if (!next) return;
			e.preventDefault();
			closeMenus();
			selectFrame(next.id);
			follow = false;
			fitTo([next], 1, true);
			return;
		}
		const pan = ARROW_PANS[e.key];
		if (pan && !mod && !e.altKey) {
			e.preventDefault();
			closeMenus();
			follow = false;
			const step = e.shiftKey ? ARROW_PAN_PX * 4 : ARROW_PAN_PX;
			apply({ x: camera.x + pan[0] * step, y: camera.y + pan[1] * step, zoom: camera.zoom }, true);
		}
	});
	const releaseSpace = () => {
		spaceHeld = false;
		delete board.dataset.space;
	};
	window.addEventListener("keyup", (e) => {
		if (e.key === " ") releaseSpace();
	});
	window.addEventListener("blur", releaseSpace);
	if (typeof ResizeObserver !== "undefined") {
		new ResizeObserver(() => {
			if (follow) fitTo(frames, 1, false);
		}).observe(board);
	} else {
		window.addEventListener("resize", () => {
			if (follow) fitTo(frames, 1, false);
		});
	}

	fitTo(frames, 1, false);
	zoomLabel.textContent = Math.round(camera.zoom * 100) + "%";
})();
</script>
</body>
</html>
`;
}
