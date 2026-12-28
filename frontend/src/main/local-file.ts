import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type { Protocol } from "electron";
import { fileMediaKind } from "../../../packages/shared/files/file-formats";
import { AoError } from "../../../packages/shared/telemetry/ao-error";
import {
	isUnpreviewableBinaryPath,
	LOCAL_FILE_HOST,
	LOCAL_FILE_SCHEME,
	type LocalFileInspectInput,
	type LocalFileInspectResult,
	type LocalFileRoot,
	type OpenDefaultAppInput,
	type OpenDefaultAppResult,
} from "../shared/local-file";

/** Matches backend's maxWorkspaceFileBytes (256 KiB). */
const MAX_LOCAL_TEXT_BYTES = 256 * 1024;
/** Upper bound on concurrent media URL grants held in memory. */
const MAX_MEDIA_GRANTS = 256;
/** Bytes read to detect executable magic headers (DOS/PE headers are at least 64 bytes). */
const HEADER_SNIFF_BYTES = 64;

const MEDIA_MIME_TYPES: Readonly<Record<string, string>> = {
	".apng": "image/apng",
	".avif": "image/avif",
	".bmp": "image/bmp",
	".gif": "image/gif",
	".ico": "image/x-icon",
	".jfif": "image/jpeg",
	".jpeg": "image/jpeg",
	".jpg": "image/jpeg",
	".png": "image/png",
	".webp": "image/webp",
	".m4v": "video/mp4",
	".mov": "video/quicktime",
	".mp4": "video/mp4",
	".ogv": "video/ogg",
	".webm": "video/webm",
	".aac": "audio/aac",
	".flac": "audio/flac",
	".m4a": "audio/mp4",
	".mp3": "audio/mpeg",
	".oga": "audio/ogg",
	".ogg": "audio/ogg",
	".opus": "audio/opus",
	".wav": "audio/wav",
	".pdf": "application/pdf",
};

/**
 * macOS package directories that Launch Services executes or installs rather
 * than browsing as ordinary folders.
 */
const MAC_EXECUTABLE_BUNDLE_EXTENSIONS: ReadonlySet<string> = new Set([
	".app",
	".action",
	".bundle",
	".framework",
	".kext",
	".mpkg",
	".pkg",
	".plugin",
	".prefpane",
	".qlgenerator",
	".saver",
	".scptd",
	".workflow",
	".xpc",
]);

/**
 * File extensions whose OS default handler executes code, installs software, or
 * launches an external shortcut/command. Never pass these to shell.openPath on
 * click; reveal them in the system file manager instead.
 */
const BLOCKED_EXECUTABLE_EXTENSIONS: ReadonlySet<string> = new Set([
	...MAC_EXECUTABLE_BUNDLE_EXTENSIONS,
	// macOS scripts, disk images, profiles, shortcuts
	".applescript",
	".command",
	".dmg",
	".img",
	".inetloc",
	".iso",
	".mobileconfig",
	".osa",
	".osx",
	".scpt",
	".sparsebundle",
	".sparseimage",
	".terminal",
	".tool",
	".webloc",
	// Windows executables, installers, scripts, shortcuts
	".appref-ms",
	".bat",
	".cmd",
	".com",
	".cpl",
	".dll",
	".drv",
	".exe",
	".gadget",
	".hta",
	".inf",
	".jse",
	".lnk",
	".msc",
	".msi",
	".msp",
	".msu",
	".ocx",
	".pif",
	".ps1",
	".psd1",
	".psm1",
	".reg",
	".scf",
	".scr",
	".sys",
	".url",
	".vbe",
	".vbs",
	".wsf",
	".wsh",
	// Unix / cross-platform scripts, packages, native binaries
	".appimage",
	".awk",
	".bash",
	".bin",
	".csh",
	".deb",
	".desktop",
	".dylib",
	".elf",
	".fish",
	".flatpakref",
	".jar",
	".jnlp",
	".js",
	".ksh",
	".lua",
	".mjs",
	".cjs",
	".out",
	".php",
	".pl",
	".py",
	".pyw",
	".rb",
	".rpm",
	".run",
	".sh",
	".so",
	".tcsh",
	".zsh",
]);

export type MediaGrant = {
	realPath: string;
	mimeType: string;
};

export type LocalFileServiceDeps = {
	platform: NodeJS.Platform;
	homeDir: string;
	resolveWorkspace: (sessionId: string) => Promise<string>;
	resolveArtifactDir: (sessionId: string) => Promise<string>;
	openPath: (filePath: string) => Promise<void>;
	revealPath: (filePath: string) => Promise<void>;
	realPath?: (candidatePath: string) => Promise<string>;
};

export type LocalFileService = {
	inspect(input: LocalFileInspectInput): Promise<LocalFileInspectResult>;
	openInDefaultApp(input: OpenDefaultAppInput): Promise<OpenDefaultAppResult>;
	resolveMediaGrant(token: string): MediaGrant | undefined;
};

function pathAPI(platform: NodeJS.Platform) {
	return platform === "win32" ? path.win32 : path.posix;
}

function isInside(api: typeof path.posix, dir: string, candidate: string): boolean {
	const relative = api.relative(dir, candidate);
	return Boolean(relative) && relative !== ".." && !relative.startsWith(`..${api.sep}`) && !api.isAbsolute(relative);
}

function extensionOf(filePath: string): string {
	const name = filePath.slice(Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\")) + 1);
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

function isExecutableMagic(header: Uint8Array): boolean {
	if (header.length >= 2) {
		// Shebang script (#!)
		if (header[0] === 0x23 && header[1] === 0x21) return true;
		// Windows DOS/PE executable: "MZ" plus binary NUL bytes (avoids false positives on plain text starting with "MZ").
		if (header[0] === 0x4d && header[1] === 0x5a && header.includes(0)) return true;
	}
	if (header.length >= 4) {
		// ELF executable
		if (header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46) return true;
		// Mach-O (32/64-bit, big/little endian, universal fat)
		const magic = ((header[0] << 24) | (header[1] << 16) | (header[2] << 8) | header[3]) >>> 0;
		if (
			magic === 0xfeedface ||
			magic === 0xcefaedfe ||
			magic === 0xfeedfacf ||
			magic === 0xcffaedfe ||
			magic === 0xcafebabe ||
			magic === 0xbebafeca
		) {
			return true;
		}
	}
	return false;
}

/**
 * Checks whether opening a resolved path via shell.openPath could execute a
 * program, script, installer, or macOS app bundle. Checks both the requested
 * spelling and the symlink-resolved target path.
 */
export function isBlockedExecutable(
	candidatePaths: readonly string[],
	options: {
		isDirectory: boolean;
		headerBytes?: Uint8Array;
		mode: number;
		platform: NodeJS.Platform;
	},
): boolean {
	for (const candidate of candidatePaths) {
		const ext = extensionOf(candidate);
		if (options.isDirectory) {
			if (MAC_EXECUTABLE_BUNDLE_EXTENSIONS.has(ext)) return true;
		} else if (BLOCKED_EXECUTABLE_EXTENSIONS.has(ext)) {
			return true;
		}
	}
	if (options.isDirectory) return false;
	if (options.headerBytes && isExecutableMagic(options.headerBytes)) return true;
	// An extensionless file with POSIX execute bits set (e.g. compiled Go/C binary).
	const resolvedExt = extensionOf(candidatePaths[candidatePaths.length - 1] ?? "");
	if (options.platform !== "win32" && resolvedExt === "" && (options.mode & 0o111) !== 0) {
		return true;
	}
	return false;
}

/**
 * Decodes up to MAX_LOCAL_TEXT_BYTES of a file as UTF-8, matching Go's isBinary
 * rule (NUL byte or invalid UTF-8 => binary). When truncated at the byte limit,
 * trims any trailing incomplete multi-byte UTF-8 sequence before validating.
 */
export function decodeTextSnippet(bytes: Uint8Array, truncated: boolean): { binary: true } | { binary: false; content: string } {
	let slice = bytes;
	if (truncated && slice.length > 0) {
		// Walk back over up to 3 trailing bytes if a UTF-8 sequence was split at the cap.
		let end = slice.length;
		let cont = 0;
		while (end > 0 && cont < 3 && (slice[end - 1]! & 0xc0) === 0x80) {
			end -= 1;
			cont += 1;
		}
		if (end > 0 && (slice[end - 1]! & 0x80) !== 0) {
			const lead = slice[end - 1]!;
			const expectedLen = (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
			if (expectedLen > slice.length - (end - 1)) {
				slice = slice.subarray(0, end - 1);
			}
		}
	}
	for (let i = 0; i < slice.length; i += 1) {
		if (slice[i] === 0) return { binary: true };
	}
	try {
		const content = new TextDecoder("utf-8", { fatal: true }).decode(slice);
		return { binary: false, content };
	} catch {
		return { binary: true };
	}
}

async function readBoundedBytes(filePath: string, limit: number): Promise<Uint8Array> {
	const handle = await open(filePath, "r");
	try {
		const buffer = Buffer.allocUnsafe(limit);
		let offset = 0;
		while (offset < limit) {
			const { bytesRead } = await handle.read(buffer, offset, limit - offset, offset);
			if (bytesRead <= 0) break;
			offset += bytesRead;
		}
		return buffer.subarray(0, offset);
	} finally {
		await handle.close();
	}
}

export function createLocalFileService(deps: LocalFileServiceDeps): LocalFileService {
	const realPath = deps.realPath ?? ((candidatePath: string) => realpath(candidatePath));
	const grantsByToken = new Map<string, MediaGrant>();
	const tokenByRealPath = new Map<string, string>();

	const rememberMediaGrant = (realTarget: string, mimeType: string): string => {
		const existing = tokenByRealPath.get(realTarget);
		if (existing && grantsByToken.has(existing)) {
			// Refresh LRU order.
			grantsByToken.delete(existing);
			grantsByToken.set(existing, { realPath: realTarget, mimeType });
			return existing;
		}
		const token = randomBytes(24).toString("base64url");
		grantsByToken.set(token, { realPath: realTarget, mimeType });
		tokenByRealPath.set(realTarget, token);
		while (grantsByToken.size > MAX_MEDIA_GRANTS) {
			const oldest = grantsByToken.entries().next().value;
			if (!oldest) break;
			grantsByToken.delete(oldest[0]);
			if (tokenByRealPath.get(oldest[1].realPath) === oldest[0]) {
				tokenByRealPath.delete(oldest[1].realPath);
			}
		}
		return token;
	};

	const resolveTarget = async (input: { sessionId: string; path: string; root?: LocalFileRoot }): Promise<{ requestedPath: string; realTarget: string }> => {
		if (typeof input.sessionId !== "string" || !input.sessionId.trim()) {
			throw new AoError("LOCAL_FILE_SESSION_REQUIRED", "Session is required.");
		}
		if (typeof input.path !== "string" || !input.path.trim() || /[\x00-\x1f]/.test(input.path)) {
			throw new AoError("LOCAL_FILE_INVALID_PATH", "That path is not valid.");
		}
		const api = pathAPI(deps.platform);
		const reference = input.path;
		if (
			(/^[a-z][a-z\d+.-]*:/i.test(reference) && !(deps.platform === "win32" && /^[a-z]:[\\/]/i.test(reference))) ||
			reference.startsWith("//") ||
			reference.startsWith("\\\\")
		) {
			throw new AoError("LOCAL_FILE_INVALID_PATH", "That path is not valid.");
		}
		const expanded = reference === "~" ? deps.homeDir : reference.startsWith("~/") ? deps.homeDir + reference.slice(1) : reference;
		const absolute = api.isAbsolute(expanded);
		let rootDir: string | undefined;
		let target: string;
		if (absolute) {
			const root = api.parse(expanded).root;
			const tail = expanded.slice(root.length);
			const sep = /[\\/]$/.test(root) ? "" : api.sep;
			const unnormalized = `${root}${sep}${tail}`;
			target = deps.platform === "win32" ? unnormalized.replace(/\//g, "\\") : unnormalized;
		} else {
			const sessionId = input.sessionId.trim();
			rootDir = input.root === "artifact"
				? await deps.resolveArtifactDir(sessionId)
				: await deps.resolveWorkspace(sessionId);
			const sep = /[\\/]$/.test(rootDir) ? "" : api.sep;
			const unnormalized = `${rootDir}${sep}${expanded}`;
			target = deps.platform === "win32" ? unnormalized.replace(/\//g, "\\") : unnormalized;
		}
		const realTarget = await realPath(target).catch(() => {
			throw new AoError("LOCAL_FILE_NOT_FOUND", "That file no longer exists.");
		});
		if (!absolute && rootDir) {
			const realRoot = await realPath(rootDir);
			if (realTarget !== realRoot && !isInside(api, realRoot, realTarget)) {
				throw new AoError("LOCAL_FILE_OUTSIDE_ROOT", "That path is outside the session directory.");
			}
		}
		return { requestedPath: target, realTarget };
	};

	return {
		async inspect(input) {
			const { requestedPath, realTarget } = await resolveTarget(input);
			const info = await stat(realTarget).catch(() => {
				throw new AoError("LOCAL_FILE_NOT_FOUND", "That file no longer exists.");
			});
			if (info.isDirectory()) {
				// macOS .app/.pkg/.workflow bundles are directories on disk; report as
				// binary so clicking hands off to openInDefaultApp (which reveals them).
				if (isBlockedExecutable([requestedPath, realTarget], { isDirectory: true, mode: info.mode, platform: deps.platform })) {
					return { kind: "binary", path: realTarget, size: info.size, mtimeMs: info.mtimeMs };
				}
				return { kind: "directory", path: realTarget };
			}
			if (!info.isFile()) {
				throw new AoError("LOCAL_FILE_NOT_REGULAR", "That path is not a regular file.");
			}
			const mediaKind = fileMediaKind(realTarget);
			if (mediaKind) {
				const ext = extensionOf(realTarget);
				const mimeType = MEDIA_MIME_TYPES[ext] ?? "application/octet-stream";
				const token = rememberMediaGrant(realTarget, mimeType);
				const fileName = encodeURIComponent(pathAPI(deps.platform).basename(realTarget));
				return {
					kind: "media",
					path: realTarget,
					mediaKind,
					mediaUrl: `${LOCAL_FILE_SCHEME}://${LOCAL_FILE_HOST}/${token}/${fileName}`,
					size: info.size,
					mtimeMs: info.mtimeMs,
				};
			}
			// Known unpreviewable formats (including ASCII-encoded ones like .rtf) hand off to their default app.
			if (isUnpreviewableBinaryPath(realTarget)) {
				return { kind: "binary", path: realTarget, size: info.size, mtimeMs: info.mtimeMs };
			}
			const readLimit = Math.min(info.size, MAX_LOCAL_TEXT_BYTES + 1);
			const raw = readLimit > 0 ? await readBoundedBytes(realTarget, readLimit) : new Uint8Array(0);
			const truncated = raw.length > MAX_LOCAL_TEXT_BYTES || info.size > MAX_LOCAL_TEXT_BYTES;
			const snippet = truncated ? raw.subarray(0, MAX_LOCAL_TEXT_BYTES) : raw;
			const decoded = decodeTextSnippet(snippet, truncated);
			if (decoded.binary) {
				return { kind: "binary", path: realTarget, size: info.size, mtimeMs: info.mtimeMs };
			}
			return {
				kind: "text",
				path: realTarget,
				content: decoded.content,
				size: info.size,
				mtimeMs: info.mtimeMs,
				truncated,
			};
		},

		async openInDefaultApp(input) {
			const { requestedPath, realTarget } = await resolveTarget(input);
			const info = await stat(realTarget).catch(() => {
				throw new AoError("LOCAL_FILE_NOT_FOUND", "That file no longer exists.");
			});
			const isDir = info.isDirectory();
			if (!isDir && !info.isFile()) {
				throw new AoError("LOCAL_FILE_NOT_REGULAR", "That path is not a regular file.");
			}
			const headerBytes = !isDir && info.size > 0
				? await readBoundedBytes(realTarget, Math.min(info.size, HEADER_SNIFF_BYTES)).catch(() => undefined)
				: undefined;
			if (isBlockedExecutable([requestedPath, realTarget], { isDirectory: isDir, headerBytes, mode: info.mode, platform: deps.platform })) {
				await deps.revealPath(realTarget);
				return { outcome: "revealed", reason: "executable" };
			}
			await deps.openPath(realTarget);
			return { outcome: "opened" };
		},

		resolveMediaGrant(token) {
			return grantsByToken.get(token);
		},
	};
}

function parseLocalMediaToken(rawUrl: string): string | undefined {
	try {
		const url = new URL(rawUrl);
		if (url.protocol !== `${LOCAL_FILE_SCHEME}:` || url.host !== LOCAL_FILE_HOST) return undefined;
		const segments = url.pathname.split("/").filter(Boolean);
		const token = segments[0];
		return token && /^[A-Za-z0-9_-]{16,128}$/.test(token) ? token : undefined;
	} catch {
		return undefined;
	}
}

function normalizeOrigin(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	try {
		return new URL(raw).origin;
	} catch {
		return undefined;
	}
}

function parseByteRange(rangeHeader: string, totalSize: number): { start: number; end: number } | "invalid" | undefined {
	if (!rangeHeader.startsWith("bytes=")) return undefined;
	const spec = rangeHeader.slice(6).split(",")[0]?.trim();
	if (!spec) return "invalid";
	const dash = spec.indexOf("-");
	if (dash < 0) return "invalid";
	const startStr = spec.slice(0, dash).trim();
	const endStr = spec.slice(dash + 1).trim();
	if (!startStr && !endStr) return "invalid";
	let start: number;
	let end: number;
	if (!startStr) {
		const suffix = Number(endStr);
		if (!Number.isInteger(suffix) || suffix <= 0) return "invalid";
		start = Math.max(0, totalSize - suffix);
		end = totalSize - 1;
	} else {
		start = Number(startStr);
		end = endStr ? Number(endStr) : totalSize - 1;
		if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end) return "invalid";
		end = Math.min(end, totalSize - 1);
	}
	if (start >= totalSize) return "invalid";
	return { start, end };
}

/**
 * Serves token-granted local media files to the renderer's <img>, <video>,
 * <audio>, and PDF.js fetch() requests, with HTTP byte-range support for media
 * seeking. Never exposes arbitrary paths without an explicit main-process grant.
 */
export function registerLocalFileProtocol(deps: {
	protocol: Pick<Protocol, "handle">;
	store: Pick<LocalFileService, "resolveMediaGrant">;
	/** Exact origins permitted to read media bytes via CORS (app://renderer, plus dev server origin in unpackaged builds). */
	allowedOrigins?: readonly string[];
}): void {
	const allowedOrigins = new Set<string>(["app://renderer"]);
	for (const origin of deps.allowedOrigins ?? []) {
		const normalized = normalizeOrigin(origin);
		if (normalized) allowedOrigins.add(normalized);
	}
	deps.protocol.handle(LOCAL_FILE_SCHEME, async (request) => {
		if (request.method !== "GET" && request.method !== "HEAD") {
			return new Response(null, { status: 405 });
		}
		const token = parseLocalMediaToken(request.url);
		const grant = token ? deps.store.resolveMediaGrant(token) : undefined;
		if (!grant) {
			return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
		}
		const info = await stat(grant.realPath).catch(() => undefined);
		if (!info || !info.isFile()) {
			return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
		}
		const origin = request.headers.get("origin");
		const headers: Record<string, string> = {
			"content-type": grant.mimeType,
			"accept-ranges": "bytes",
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			...(origin && allowedOrigins.has(origin) ? { "access-control-allow-origin": origin } : {}),
		};
		const rangeHeader = request.headers.get("range");
		if (rangeHeader && info.size > 0) {
			const range = parseByteRange(rangeHeader, info.size);
			if (range === "invalid") {
				return new Response(null, {
					status: 416,
					headers: { ...headers, "content-range": `bytes */${info.size}` },
				});
			}
			if (range) {
				const length = range.end - range.start + 1;
				headers["content-range"] = `bytes ${range.start}-${range.end}/${info.size}`;
				headers["content-length"] = String(length);
				if (request.method === "HEAD") {
					return new Response(null, { status: 206, headers });
				}
				const stream = Readable.toWeb(createReadStream(grant.realPath, { start: range.start, end: range.end })) as ReadableStream;
				return new Response(stream, { status: 206, headers });
			}
		}
		headers["content-length"] = String(info.size);
		if (request.method === "HEAD") {
			return new Response(null, { status: 200, headers });
		}
		const stream = Readable.toWeb(createReadStream(grant.realPath)) as ReadableStream;
		return new Response(stream, { status: 200, headers });
	});
}
