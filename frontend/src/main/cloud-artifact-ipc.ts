/**
 * Reads a cloud session's artifact file for saving.
 *
 * A cloud artifact link is cross-origin to the renderer, and the cloud API
 * bridge carries text bodies only, so the main process reads the file's bytes
 * through the sender's own session. Only the control plane's artifact file
 * route is read.
 */

import { AoError } from "../../../packages/shared/telemetry/ao-error";
import { fetchWithIdleTimeout, readLimitedBody } from "../shared/limited-body";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { IpcMain, Session } from "electron";
import { isBrowserArtifactPath } from "../shared/editor-handoff";

/** The control plane refuses artifact files over 100 MiB. */
export const MAX_CLOUD_ARTIFACT_BYTES = 100 * 1024 * 1024;

/** At most this many artifact files are downloaded at once into a folder. */
export const CLOUD_ARTIFACT_COPY_CONCURRENCY = 3;

/** A copied session folder older than this is removed when the app starts. */
export const CLOUD_ARTIFACT_COPY_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

/** A half-written copy left by a crash is removed when the app starts once it is this old. */
const STAGING_MAX_AGE_MS = 60 * 60 * 1000;

const ARTIFACT_FILES_ROUTE = "/api/cloud/v1/artifact-files/";

/** A copy is written here first, then moved over the session's folder. */
const STAGING_PREFIX = ".staging-";

/** Keeps the message the renderer matches on, since IPC passes messages only. */
const tooLarge = () => new AoError("CLOUD_ARTIFACT_TOO_LARGE", "Artifact is too large");

/** Request a cloud artifact file through `session`, refusing any other URL and a file declared too large. */
async function requestCloudArtifact(session: Pick<Session, "fetch">, url: string, limit = MAX_CLOUD_ARTIFACT_BYTES): Promise<Response> {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error("Invalid artifact URL");
	}
	if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.pathname.includes(ARTIFACT_FILES_ROUTE)) {
		throw new Error("Not a cloud artifact URL");
	}
	const response = await session.fetch(parsed.toString());
	if (!response.ok) throw new Error(`Artifact request failed (${response.status})`);
	const declared = Number(response.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > limit) {
		void response.body?.cancel().catch(() => undefined);
		throw tooLarge();
	}
	return response;
}

/**
 * Fetch a cloud artifact file's bytes through `session`, refusing one over
 * `maxBytes` as soon as it is known to be, without reading the rest of it.
 */
export async function fetchCloudArtifact(session: Pick<Session, "fetch">, url: string, maxBytes = MAX_CLOUD_ARTIFACT_BYTES): Promise<Uint8Array> {
	const limit = Math.min(maxBytes, MAX_CLOUD_ARTIFACT_BYTES);
	const response = await requestCloudArtifact(session, url, limit);
	if (!response.body) {
		const bytes = new Uint8Array(await response.arrayBuffer());
		if (bytes.byteLength > limit) throw tooLarge();
		return bytes;
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > limit) {
			void reader.cancel().catch(() => undefined);
			throw tooLarge();
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(total);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.byteLength;
	}
	return bytes;
}

/**
 * The URL a shared link's file is read from as uploaded: the `contentUrl` the
 * control plane answered for it (its root, with a view token for a private
 * link) at `/raw`. Anything else is refused, so the renderer cannot use this
 * to read another URL past the browser's cross-origin rule.
 */
export function sharedArtifactRawUrl(contentUrl: string): string {
	let parsed: URL;
	try {
		parsed = new URL(contentUrl);
	} catch {
		throw new AoError("SHARED_ARTIFACT_URL_INVALID", "Invalid shared artifact URL");
	}
	const params = [...parsed.searchParams.keys()];
	if (
		(parsed.protocol !== "https:" && parsed.protocol !== "http:")
		|| parsed.username !== "" || parsed.password !== ""
		|| parsed.pathname !== "/" || parsed.hash !== ""
		|| params.some((name) => name !== "vt") || params.length > 1
	) {
		throw new AoError("SHARED_ARTIFACT_URL_REFUSED", "Not a shared artifact URL");
	}
	parsed.pathname = "/raw";
	return parsed.toString();
}

/** What the control plane answers for a shared link that opens for the signed-in person. */
export type SharedArtifactView = { contentUrl: string; name: string; contentType: string };

/** Asks the control plane, as the signed-in person, for a link's view; main's own request, never a renderer URL. */
export type ViewSharedArtifact = (linkId: string) => Promise<SharedArtifactView>;

/** A shared link's file as uploaded, with the name and type its link gives. */
export type SharedArtifactFile = { bytes: Uint8Array; name: string; contentType: string };

const LINK_ID = /^[A-Za-z0-9_-]{1,128}$/;

// The body is read in parts with a size cap and a stall timeout (shared with the renderer's artifact reads).
export { readLimitedBody };

/**
 * Reads the file of a link shared with the signed-in person. The renderer
 * names only the link: the main process asks the control plane for the link's
 * view itself, so only the share host the control plane answers is ever read,
 * and a link no longer shared with the person is refused there.
 */
export async function fetchSharedArtifact(session: Pick<Session, "fetch">, linkId: string, viewShare: ViewSharedArtifact): Promise<SharedArtifactFile> {
	if (!LINK_ID.test(linkId)) throw new AoError("SHARED_ARTIFACT_LINK_INVALID", "Invalid shared artifact link");
	const view = await viewShare(linkId);
	// Gives up when the share host does not answer, or stops sending, for 30 s.
	const response = await fetchWithIdleTimeout((url, init) => session.fetch(url, init), sharedArtifactRawUrl(view.contentUrl));
	if (!response.ok) throw new AoError("SHARED_ARTIFACT_READ_FAILED", `Artifact request failed (${response.status})`);
	return { bytes: await readLimitedBody(response, MAX_CLOUD_ARTIFACT_BYTES), name: view.name, contentType: view.contentType };
}

/**
 * Stream a cloud artifact file through `session` into `target`, so the main
 * process never holds a whole file. A body that grows past the size limit is
 * refused part way, leaving a partial file for the caller to discard.
 */
export async function downloadCloudArtifact(session: Pick<Session, "fetch">, url: string, target: string): Promise<void> {
	const response = await requestCloudArtifact(session, url);
	await fs.mkdir(path.dirname(target), { recursive: true });
	let received = 0;
	const limit = new Transform({
		transform(chunk: Buffer, _encoding, done) {
			received += chunk.byteLength;
			if (received > MAX_CLOUD_ARTIFACT_BYTES) done(new Error("Artifact is too large"));
			else done(null, chunk);
		},
	});
	const body = response.body ? Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>) : Readable.from([]);
	await pipeline(body, limit, createWriteStream(target));
}

/** Run `task` over `items`, at most `limit` at a time, failing on the first error. */
async function forEachLimited<T>(items: readonly T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	let failed = false;
	const worker = async () => {
		while (!failed && next < items.length) {
			const item = items[next++];
			try {
				await task(item);
			} catch (error) {
				failed = true;
				throw error;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** One file of a cloud session's artifacts: its path in the session and its artifact file URL. */
export interface CloudArtifactFolderFile {
	path: string;
	url: string;
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A session's folder, or its separate copy for pages opened in a browser. */
const SESSION_FOLDER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\.browser)?$/i;

/** The folder every cloud session's copied artifacts live under: under ~/.ao, never an OS app-data location. */
function cloudArtifactsRoot(env: NodeJS.ProcessEnv): string {
	return path.join(env.AO_DATA_DIR?.trim() || path.join(os.homedir(), ".ao"), "cloud-artifacts");
}

/**
 * Where a cloud session's artifacts are copied to open them in a folder: under
 * ~/.ao, never an OS app-data location. A page opened in a browser gets its
 * own copy, so a later "Show in" of one file does not take its files away.
 */
export function cloudArtifactsFolder(sessionId: string, env: NodeJS.ProcessEnv = process.env, browser = false): string {
	return path.join(cloudArtifactsRoot(env), browser ? `${sessionId}.browser` : sessionId);
}

/** Copies of one session's folder run one after another, so two never race to replace it. */
const copiesInFlight = new Map<string, Promise<unknown>>();

function oneCopyAtATime<T>(sessionId: string, copy: () => Promise<T>): Promise<T> {
	const previous = copiesInFlight.get(sessionId) ?? Promise.resolve();
	const current = previous.catch(() => undefined).then(copy);
	copiesInFlight.set(sessionId, current);
	const forget = () => {
		if (copiesInFlight.get(sessionId) === current) copiesInFlight.delete(sessionId);
	};
	current.then(forget, forget);
	return current;
}

/**
 * Copies the given artifact files of a cloud session into its folder under
 * ~/.ao, replacing what an earlier copy left, and returns the folder (or, with
 * `reveal`, the copied file named by it). A cloud session's artifacts live in
 * the control plane, so this is the folder a local session's "Show in"
 * actions open. Each file is streamed to disk, a few at a time, into a
 * staging folder that replaces the session's folder only once every file has
 * arrived. A path that would leave the folder is refused.
 */
export async function copyCloudArtifactsToFolder(
	session: Pick<Session, "fetch">,
	input: { sessionId: string; files: CloudArtifactFolderFile[]; reveal?: string; browser?: boolean },
	env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
	if (!SESSION_ID.test(String(input.sessionId))) throw new Error("Invalid session");
	const sessionId = String(input.sessionId);
	const browser = input.browser === true;
	const parent = cloudArtifactsRoot(env);
	const root = cloudArtifactsFolder(sessionId, env, browser);
	const revealed = input.reveal === undefined ? undefined : path.resolve(root, String(input.reveal));
	const files = input.files.map((file) => {
		const target = path.resolve(root, String(file.path));
		if (!target.startsWith(root + path.sep)) throw new Error("Invalid artifact path");
		// For a browser only the page must arrive; its other files are best effort.
		return { path: String(file.path), relative: path.relative(root, target), url: String(file.url), required: !browser || target === revealed };
	});
	await oneCopyAtATime(path.basename(root), async () => {
		await fs.mkdir(parent, { recursive: true });
		const staging = await fs.mkdtemp(path.join(parent, `${STAGING_PREFIX}${sessionId}-`));
		try {
			await forEachLimited(files, CLOUD_ARTIFACT_COPY_CONCURRENCY, async (file) => {
				const target = path.join(staging, file.relative);
				try {
					await downloadCloudArtifact(session, file.url, target);
				} catch (error) {
					if (file.required) throw new Error(`Couldn't copy ${file.path}: ${error instanceof Error ? error.message : String(error)}`);
					await fs.rm(target, { force: true });
				}
			});
			await fs.rm(root, { recursive: true, force: true });
			await fs.rename(staging, root);
		} catch (error) {
			await fs.rm(staging, { recursive: true, force: true });
			throw error;
		}
		// The folder's age is when it was last copied, for the startup prune.
		const now = new Date();
		await fs.utimes(root, now, now);
	});
	if (revealed === undefined) return root;
	return revealed.startsWith(root + path.sep) ? revealed : root;
}

/**
 * Removes copied session folders not refreshed for `maxAgeMs`, and copies a
 * crash left half written, so ~/.ao/cloud-artifacts does not grow without
 * bound. Run once when the app starts. Only folders this module writes (a
 * session id, or a staging folder) are touched.
 */
export async function pruneCloudArtifactFolders(
	env: NodeJS.ProcessEnv = process.env,
	now: number = Date.now(),
	maxAgeMs: number = CLOUD_ARTIFACT_COPY_MAX_AGE_MS,
): Promise<string[]> {
	const parent = cloudArtifactsRoot(env);
	let entries: import("node:fs").Dirent[];
	try {
		entries = await fs.readdir(parent, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	const removed: string[] = [];
	await Promise.all(entries.map(async (entry) => {
		const staging = entry.name.startsWith(STAGING_PREFIX);
		if (!entry.isDirectory() || (!staging && !SESSION_FOLDER.test(entry.name))) return;
		const target = path.join(parent, entry.name);
		const { mtimeMs } = await fs.stat(target);
		if (now - mtimeMs <= (staging ? STAGING_MAX_AGE_MS : maxAgeMs)) return;
		await fs.rm(target, { recursive: true, force: true });
		removed.push(entry.name);
	}));
	return removed.sort();
}

export function registerCloudArtifactIpc(deps: {
	ipcMain: Pick<IpcMain, "handle">;
	/** Opens a folder, or shows a file in its folder, in the file manager. */
	openInFileManager?: (target: string, isFile: boolean) => Promise<void> | void;
	/** Opens a file in the system's default browser. */
	openInBrowser?: (target: string) => Promise<void> | void;
	/** The control plane's view of a link shared with the signed-in person; absent, shared links can't be read. */
	viewSharedArtifact?: ViewSharedArtifact;
}): void {
	deps.ipcMain.handle("cloudArtifact:fetch", (event, url: string, maxBytes?: unknown) => fetchCloudArtifact(
		event.sender.session,
		String(url),
		typeof maxBytes === "number" && Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : undefined,
	));
	deps.ipcMain.handle("cloudArtifact:fetchShared", (event, linkId: string) => {
		if (!deps.viewSharedArtifact) throw new AoError("SHARED_ARTIFACT_UNAVAILABLE", "Shared artifacts can't be read here");
		return fetchSharedArtifact(event.sender.session, String(linkId), deps.viewSharedArtifact);
	});
	deps.ipcMain.handle("cloudArtifact:openFolder", async (event, input: { sessionId: string; files: CloudArtifactFolderFile[]; reveal?: string; open?: "browser" }) => {
		// A browser opens only the copied file named by reveal, and only one it renders itself.
		const browser = input.open === "browser";
		if (browser && (input.reveal === undefined || !isBrowserArtifactPath(String(input.reveal)))) throw new Error("This file does not open in a browser.");
		if (browser && !deps.openInBrowser) throw new Error("Opening in a browser is not available.");
		const target = await copyCloudArtifactsToFolder(event.sender.session, { ...input, browser });
		const isFile = input.reveal !== undefined && target !== cloudArtifactsFolder(input.sessionId, process.env, browser);
		if (browser) {
			if (!isFile) throw new Error("That artifact is not valid.");
			await deps.openInBrowser?.(target);
			return;
		}
		await deps.openInFileManager?.(target, isFile);
	});
}
