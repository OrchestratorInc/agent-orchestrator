import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { CloudShareError, type ResolvedShareFile, type ShareSnapshot } from "./cloud-share";

export const CANVAS_SHARE_NAME = "Canvas.json";
export const CANVAS_SHARE_PATH = "canvas.json";
export const CANVAS_SHARE_FORMAT = "orchestrator-canvas";
export const CANVAS_SHARE_VERSION = 1;

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FRAME_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CANVAS_MANIFEST_VERSION = "canvas-manifest-v1";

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

export interface SharedCanvasFrameEntry {
	id: string;
	title: string;
	x: number;
	y: number;
	width: number;
	height: number;
	revision: number;
	path: string;
}

export interface SharedCanvasManifest {
	format: typeof CANVAS_SHARE_FORMAT;
	version: typeof CANVAS_SHARE_VERSION;
	revision: number;
	frames: SharedCanvasFrameEntry[];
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
	return createHash("sha256").update(JSON.stringify([CANVAS_MANIFEST_VERSION, payload])).digest("hex");
}

export async function readCanvasForShare(dataDir: string, sessionId: unknown): Promise<CanvasShareDoc> {
	const validSessionId = validateSessionId(sessionId);
	let canvasDir: string;
	let raw: string;
	try {
		canvasDir = await fs.realpath(path.join(dataDir, "canvas", validSessionId));
		const manifestPath = await fs.realpath(path.join(canvasDir, "canvas.json"));
		const manifestRel = path.relative(canvasDir, manifestPath);
		if (manifestRel === "" || manifestRel.startsWith("..") || path.isAbsolute(manifestRel)) {
			throw new CloudShareError("invalid_file", "The canvas resolves outside the canvas folder.");
		}
		raw = await fs.readFile(manifestPath, "utf8");
	} catch (error) {
		if (error instanceof CloudShareError) throw error;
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
		const framesRel = path.relative(doc.canvasDir, realFramesDir);
		if (framesRel === "" || framesRel.startsWith("..") || path.isAbsolute(framesRel)) {
			throw new CloudShareError("invalid_file", "The canvas frames folder resolves outside the canvas folder.");
		}
	} catch (error) {
		if (error instanceof CloudShareError) throw error;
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

export function buildSharedCanvasManifest(doc: Pick<CanvasShareDoc, "revision" | "frames">): SharedCanvasManifest {
	return {
		format: CANVAS_SHARE_FORMAT,
		version: CANVAS_SHARE_VERSION,
		revision: doc.revision,
		frames: doc.frames.map((frame) => ({
			id: frame.id,
			title: frame.title,
			x: frame.x,
			y: frame.y,
			width: frame.width,
			height: frame.height,
			revision: frame.revision,
			path: `frames/${frame.id}.html`,
		})),
	};
}

export function canvasFrameScanHtml(frames: readonly Pick<CanvasShareFrame, "id">[]): string {
	return frames.map((frame) => `<iframe src="frames/${frame.id}.html"></iframe>`).join("\n");
}

export async function writeCanvasManifestSnapshot(manifest: SharedCanvasManifest, snapshotDir: string, fingerprint: string): Promise<ShareSnapshot> {
	await fs.mkdir(snapshotDir, { recursive: true, mode: 0o700 });
	const bytes = Buffer.from(JSON.stringify(manifest), "utf8");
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
