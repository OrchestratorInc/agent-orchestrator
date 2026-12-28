/**
 * Saves an artifact's image or video of any size.
 *
 * The bytes go from the artifact's own source to disk in the main process, so
 * no process holds the whole file. They are written to a hidden file beside the
 * chosen one, which it replaces only once complete.
 */

import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Dialog, IpcMain, Session, WebContents } from "electron";
import { chatImageFileName } from "./chat-image-ipc";
import { isCloudArtifactUrl, requestCloudArtifact, writeArtifactBody } from "./cloud-artifact-ipc";
import { ExpectedIpcError } from "./main-error-capture";
import { markDownloaded } from "./quarantine";
import { ARTIFACT_SAVE_ERRORS } from "../shared/artifact-save-errors";
import { EXTENSION_BY_MIME } from "../shared/chat-image";
import { fetchWithIdleTimeout } from "../shared/limited-body";

export type ArtifactMediaIpcDeps = {
	ipcMain: Pick<IpcMain, "handle">;
	dialog: Pick<Dialog, "showSaveDialog">;
	downloadsDirectory: () => string;
	/** The app name a saved file's quarantine names as its downloader. */
	appName: string;
	isTrustedSender: (sender: WebContents) => boolean;
	/** The API bases session files are read from: the local daemon's and each connected host's proxy. */
	apiBases: () => string[];
	/** The configured control plane, the only server Cloud files are read from. */
	cloudControlPlaneUrl: () => Promise<string | null>;
	/** The Origin the daemon and the host proxies accept. */
	rendererOrigin: () => string;
	/** Marks a saved file as downloaded; markDownloaded unless a test replaces it. */
	markDownloaded?: (filePath: string, appName: string) => Promise<void>;
};

const SESSION_FILE_PATH = /^\/api\/v1\/sessions\/[^/]+\/(?:preview\/files|artifact-files)\/./;
/** The origin a host's proxy gives a session's artifacts (RemoteRegistry.previewUrl). */
const HOST_PREVIEW_HOSTNAME = /^ao-preview-[0-9a-f]{32}\.localhost$/;

/** Whether url is a session's file on one of the API bases; nothing else on this computer is ever read. */
export function isSessionFileUrl(url: string, apiBases: readonly string[]): boolean {
	const parsed = URL.parse(url);
	if (!parsed || parsed.protocol !== "http:" || parsed.username || parsed.password) return false;
	return apiBases.some((value) => {
		const base = new URL(value);
		if (HOST_PREVIEW_HOSTNAME.test(parsed.hostname)) return parsed.port === base.port;
		const root = base.pathname.replace(/\/+$/, "");
		return parsed.origin === base.origin && parsed.pathname.startsWith(root) && SESSION_FILE_PATH.test(parsed.pathname.slice(root.length));
	});
}

type OpenArtifact = (signal: AbortSignal) => Promise<Response>;

/** How to request url, or undefined when it is not an artifact this app may save. */
function artifactOpener(session: Pick<Session, "fetch">, url: string, deps: Pick<ArtifactMediaIpcDeps, "apiBases" | "rendererOrigin">, controlPlaneUrl: string | null): OpenArtifact | undefined {
	const request = (signal: AbortSignal, init: RequestInit = {}) => (target: string) => fetchWithIdleTimeout(
		(source, options) => session.fetch(source, { ...options, signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal }),
		target,
		{ ...init, cache: "no-store" },
	).catch((error: unknown) => {
		throw new ExpectedIpcError(ARTIFACT_SAVE_ERRORS.interrupted, { cause: error });
	});
	if (controlPlaneUrl && isCloudArtifactUrl(url) && new URL(url).origin === URL.parse(controlPlaneUrl)?.origin) return (signal) => requestCloudArtifact(request(signal), url);
	if (!isSessionFileUrl(url, deps.apiBases())) return undefined;
	return async (signal) => {
		const response = await request(signal, { headers: { Origin: deps.rendererOrigin() }, redirect: "error", credentials: "omit" })(url);
		if (response.ok) return response;
		throw new ExpectedIpcError(`Media request failed (${response.status})`);
	};
}

/**
 * Requests the artifact, and closes the request once read is done with it.
 * Electron keeps a request whose body was only canceled open, and a few of
 * those take every connection the host allows.
 */
async function withArtifact<T>(open: OpenArtifact, quitting: AbortSignal, read: (response: Response) => Promise<T> | T): Promise<T> {
	const request = new AbortController();
	try {
		return await read(await open(AbortSignal.any([quitting, request.signal])));
	} finally {
		request.abort();
	}
}

function isFileSystemError(error: unknown): boolean {
	return error instanceof Error && "syscall" in error;
}

/** The name to offer for a file that has none of its own. */
function unnamedMedia(response: Response): string {
	const type = (response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
	return type.startsWith("video/") ? "video.mp4" : `image.${EXTENSION_BY_MIME[type] ?? "png"}`;
}

/** Writes the body to partial, refusing one that ends before the length its host declared. */
async function writeWhole(response: Response, partial: string, signal: AbortSignal): Promise<void> {
	const declared = response.headers.has("content-encoding") ? 0 : Number(response.headers.get("content-length"));
	try {
		await writeArtifactBody(response, partial, { signal });
	} catch (error) {
		if (isFileSystemError(error) || (error instanceof Error && "code" in error && error.code === "CLOUD_ARTIFACT_NO_SPACE")) throw error;
		throw new ExpectedIpcError(ARTIFACT_SAVE_ERRORS.interrupted, { cause: error });
	}
	if (declared > 0 && (await fs.stat(partial)).size !== declared) throw new ExpectedIpcError(ARTIFACT_SAVE_ERRORS.interrupted);
}

/** Registers the save; returns a function that drops unfinished saves, for when the app quits. */
export function registerArtifactMediaIpc(deps: ArtifactMediaIpcDeps): () => void {
	const mark = deps.markDownloaded ?? ((filePath: string, appName: string) => markDownloaded(filePath, appName));
	const quitting = new AbortController();
	const partials = new Map<string, string>(); // by the file each will replace

	/** True once saved, false when the person cancels, null for a URL this does not read. */
	deps.ipcMain.handle("artifactMedia:save", async (event, input: { url: string; name: string }): Promise<boolean | null> => {
		if (!deps.isTrustedSender(event.sender)) throw new Error("Untrusted artifact save request.");
		const url = String(input.url);
		const open = artifactOpener(event.sender.session, url, deps, isCloudArtifactUrl(url) ? await deps.cloudControlPlaneUrl() : null);
		if (!open) return null;
		// Asked once before the dialog, so an expired link or a missing file is said first.
		const offered = await withArtifact(open, quitting.signal, (response) => ({
			etag: response.headers.get("etag"),
			name: String(input.name) || unnamedMedia(response),
		}));
		const result = await deps.dialog.showSaveDialog({
			defaultPath: path.join(deps.downloadsDirectory(), chatImageFileName(offered.name)),
		});
		if (result.canceled || !result.filePath) return false;
		if (partials.has(result.filePath)) throw new ExpectedIpcError(ARTIFACT_SAVE_ERRORS.busy);
		const partial = path.join(path.dirname(result.filePath), `.${randomUUID()}.part`);
		partials.set(result.filePath, partial);
		try {
			// Never readable by more people than the replaced file: its group bits can hide an ACL or another group, so they are kept only when anyone could read it.
			const mode = await fs.stat(result.filePath).then((stats) => stats.mode & (stats.mode & 0o004 ? 0o777 : 0o700), () => undefined);
			await fs.writeFile(partial, "", { mode });
			await withArtifact(open, quitting.signal, (response) => {
				if (response.headers.get("etag") !== offered.etag) throw new ExpectedIpcError(ARTIFACT_SAVE_ERRORS.changed);
				return writeWhole(response, partial, quitting.signal);
			});
			// Saved either way: a browser keeps a download it could not mark, too.
			await mark(partial, deps.appName).catch((error: unknown) => {
				console.warn("AO: could not mark a saved file as downloaded", error);
			});
			await fs.rename(partial, result.filePath);
		} catch (error) {
			await fs.rm(partial, { force: true }).catch(() => undefined);
			throw error;
		} finally {
			partials.delete(result.filePath);
		}
		return true;
	});

	return () => {
		quitting.abort();
		for (const partial of partials.values()) rmSync(partial, { force: true });
	};
}
