/**
 * cloudShare IPC: the only way to publish a share link. Agents, the ao CLI,
 * MCP and the daemon have no route to it; only the app's own window's main
 * frame can ask, when the person presses Publish in its share popover. A
 * local file is uploaded from here, as is a remote host's file, downloaded
 * first through that host's loopback proxy; a cloud session's file is copied
 * by the control plane. See shared/cloud-share.ts for what is and is not confirmed.
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import {
	artifactShareUrl,
	CLOUD_SHARE_PROGRESS_CHANNEL,
	isUnplayableShareVideo,
	MAX_LISTED_PAGE_FILE_SKIPS,
	sameShareFingerprint,
	type CloudShareAccess,
	type CloudShareFile,
	type CloudShareGrants,
	type CloudShareInvite,
	type CloudShareInspection,
	type PublishedContent,
	type CloudShareLinks,
	type CloudSharePageFiles,
	type CloudSharePublishResult,
	type CloudCanvasShareFile,
	type CloudSessionShareFile,
	type CloudHostShareFile,
	type CloudShareLink,
	type HostShareLink,
} from "../shared/cloud-share";
import {
	buildSharedCanvasManifest,
	CANVAS_SHARE_NAME,
	CANVAS_SHARE_PATH,
	canvasFrameScanHtml,
	readCanvasForShare,
	resolveCanvasFrameFiles,
	writeCanvasManifestSnapshot,
} from "./cloud-share-canvas";
import {
	CloudShareError,
	HOST_SHARE_TIMEOUTS,
	type CloudShareApi,
	cloudSessionArtifactVersion,
	type CloudSessionArtifact,
	type CloudSessionShareFileRef,
	listCloudSessionArtifacts,
	readCloudSessionArtifactText,
	ensureSnapshotRoom,
	readHostShareFileText,
	SESSION_PAGE_FILE_BATCH,
	sharePageFeatures,
	type SharePageFeatures,
	stageCloudSessionShareFiles,
	type CloudSessionPageFilesResult,
	hashHostShareFile,
	hashShareFile,
	type HostFetch,
	type HostShareFileInfo,
	hostShareFileUrl,
	inspectHostShareFile,
	inviteShareGrants,
	listShareGrants,
	listShareLinks,
	removeShareGrant,
	setShareLinkAccess,
	resolveShareFile,
	shareLinksAvailable,
	shareCloudSessionArtifact,
	MAX_SCANNED_PAGE,
	type PageFileSnapshot,
	type PageFilesOutcome,
	readShareFileText,
	type ResolvedShareFile,
	type ShareFileHash,
	type ShareSnapshot,
	shareFileFingerprint,
	snapshotHostShareFile,
	snapshotShareFile,
	statShareFile,
	unpublishShareLink,
	uploadShare,
} from "./cloud-share";
import { type PublishedPage, type ShareLinkRecordStore, artifactRecordKey, shareAccess, shareRecordKey } from "./cloud-share-links";
import { includePageLibraries, libraryURL, type LibraryFetch } from "./cloud-share-libraries";
import { browserLimitedVideoCodec } from "./share-video-codec";
import { ExpectedIpcError } from "./main-error-capture";
import { chromiumFetchError, isUnreachableFetchError } from "./network-unreachable";
import { BATCHED_PAGE_FILE_LIMITS, collectPageFiles, findPageFiles, isSharePage, LISTED_PAGE_FILE_LIMITS, MAX_PAGE_FILES, pageImportMap, type PageExternalReference, type PageFilesOptions, type PageImportMapEntry, type PageFileSkip } from "./cloud-share-page-files";

/** Filesystem errors that say a file is no longer there to open, or is no longer a plain file. */
const SOURCE_GONE_CODES = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);

/**
 * Whether copying a page's file failed because the file changed since it was
 * found: removed, swapped for a symlink or rewritten. Then only that file is
 * left out. A cancel, a full disk or an error writing the copy is still fatal.
 */
function sourceFileGone(error: unknown, realPath: string): boolean {
	if (error instanceof CloudShareError) return error.code !== "cancelled" && error.code !== "disk_full";
	const failure = error as NodeJS.ErrnoException | null;
	return typeof failure?.code === "string" && SOURCE_GONE_CODES.has(failure.code) && failure.path === realPath;
}

/**
 * What a page's file was when it was published, kept under the path the page
 * names it by: the file that path resolved to and its fingerprint. A symlink
 * pointed at another file then shows as a change, though neither file did.
 */
function pageFileVersion(file: ResolvedShareFile, fingerprint: string): string {
	return `${file.relativePath}\n${fingerprint}`;
}

/**
 * What a remote host's page file was when it was published: the path the
 * host resolved it to and its fingerprint, as pageFileVersion keeps a local one.
 */
function hostPageFileVersion(resolvedPath: string, fingerprint: string): string {
	return `${resolvedPath}\n${fingerprint}`;
}

/**
 * Whether a host refused one file of a page (403): that file is left out. Its
 * other refusals are about the request, not the file (401 for a revoked
 * device or wrong password, 408, 429 while it locks this address out), so
 * they fail the publish rather than drop files a link may already serve. A
 * missing file (404) is file_missing.
 */
function hostRefusedFile(error: unknown): boolean {
	return error instanceof CloudShareError && error.code === "host_unavailable" && error.status === 403;
}

/** How many of a published host page's files are looked up at once, to tell whether any changed. */
const HOST_PAGE_FILE_CHECKS = 8;

/** How long telling whether a published host page's files changed may take, all of them together. */
const HOST_PAGE_FILES_DEADLINE_MS = 10_000;

/** How many of a host page's files download at once. */
const HOST_PAGE_FILE_DOWNLOADS = 4;

/** How many of a local page's files are copied for sharing at once. */
const PAGE_FILE_SNAPSHOTS = 4;

/**
 * What the control plane does with a page's files, asked once per publish
 * and only when first needed.
 */
function pageFeaturesOnce(api: CloudShareApi, baseUrl: string, signal?: AbortSignal): () => Promise<SharePageFeatures> {
	let asked: Promise<SharePageFeatures> | undefined;
	return () => (asked ??= sharePageFeatures(api, baseUrl, signal));
}

/**
 * How to find a page's files for a control plane: beside its folder when it
 * serves pages at their own path (asked only when the page uses a file
 * there), and as many as it takes, any number when it takes them in batches
 * (asked only when the page uses more than it could take in one list).
 */
function pageFileOptions(features: () => Promise<SharePageFeatures>, signal?: AbortSignal): PageFilesOptions {
	return {
		outside: async () => (await features()).entries,
		limits: async () => (await features()).batches ? BATCHED_PAGE_FILE_LIMITS : LISTED_PAGE_FILE_LIMITS,
		...(signal ? { signal } : {}),
	};
}

/**
 * Whether a page's files go in batches: only when the control plane takes
 * them so, and they need it, being more than one list takes or an update's,
 * whose unchanged files its link keeps. A first publish of a smaller page
 * lists them as before, asking nothing.
 */
async function pageFilesInBatches(features: () => Promise<SharePageFeatures>, files: number, update: boolean): Promise<boolean> {
	if (files === 0 || (files <= MAX_PAGE_FILES && !update)) return false;
	return (await features()).batches;
}

/**
 * Whether any file a published page used changed since: rewritten, gone,
 * resolving to another file, or there now though it was missing. Read from
 * each file's metadata alone.
 */
async function pageFilesChanged(dataDir: string, sessionId: string, recorded: Record<string, string>): Promise<boolean> {
	for (const [referencedPath, version] of Object.entries(recorded)) {
		let now = "";
		try {
			const file = await resolveShareFile(dataDir, sessionId, referencedPath);
			now = pageFileVersion(file, await statShareFile(file));
		} catch (error) {
			if (!(error instanceof CloudShareError) && !(error as NodeJS.ErrnoException | null)?.code) throw error;
		}
		if (now !== version) return true;
	}
	return false;
}

async function pageFilesNow(recorded: Record<string, string> | null | undefined, changedSince: (recorded: Record<string, string>) => Promise<boolean | undefined>): Promise<Pick<CloudShareInspection, "pageFilesChanged" | "pageFilesUnknown">> {
	if (recorded === undefined) return {};
	const changed = recorded ? await changedSince(recorded) : undefined;
	if (changed === undefined) return { pageFilesUnknown: true };
	return changed ? { pageFilesChanged: true } : {};
}

/** A page's files as they were copied for upload (or listed, for a cloud session's page), and what it left out. */
interface PageFilesTaken<F = PageFileSnapshot> {
	files: F[];
	skipped: PageFileSkip[];
	/** Which file the page names by each included path. */
	referenced: Map<string, string>;
	/** Where the link serves the page under its root, beside files from outside its folder. */
	entryPath?: string;
	/** The files included from outside the page's folder (PageFilesFound.outside). */
	outside?: Array<{ referencedPath: string; relativePath: string }>;
	/** The libraries copied from CDNs into the link (PageLibraries.copied). */
	libraries?: { count: number; hosts: string[]; files: string[] };
	/** The included videos in a codec some browsers can't play, by the path the link serves them at (limitedVideos). */
	limitedVideos?: string[];
}

/**
 * The files of a page's that are videos in a codec some browsers can't play
 * (share-video-codec.ts), by the path the link serves them at, read from
 * their snapshots.
 */
async function limitedVideos(files: PageFileSnapshot[]): Promise<string[]> {
	// A few at a time: each may read up to a video's whole movie box.
	const limited: boolean[] = new Array(files.length).fill(false);
	let next = 0;
	const worker = async () => {
		while (next < files.length) {
			const index = next++;
			limited[index] = (await browserLimitedVideoCodec(files[index].snapshot.path, files[index].path)) !== undefined;
		}
	};
	await Promise.all(Array.from({ length: Math.min(VIDEO_CODEC_READS, files.length) }, worker));
	return files.filter((_, index) => limited[index]).map((used) => used.path);
}

/** How many videos' codecs are read at once. */
const VIDEO_CODEC_READS = 4;

/**
 * Copies the libraries a local or host page loads from known CDNs into its
 * link, beside its files, and rewrites the page and its files to load the
 * copies (see cloud-share-libraries.ts). Only what the page and the files it
 * includes load is copied: a file left out names nothing. What is not copied
 * joins what the page left out. Returns the page's snapshot to upload and
 * its files with the copies; every snapshot made is added to made, for
 * removal once published.
 */
async function copyPageLibraries(
	page: { relativePath: string; html: string; snapshot: ShareSnapshot; external: PageExternalReference[]; importMaps?: Map<string, PageImportMapEntry[]> },
	pageFiles: PageFilesTaken,
	features: () => Promise<SharePageFeatures>,
	options: { snapshotDir: string; fetcher?: LibraryFetch; signal?: AbortSignal; made: ShareSnapshot[] },
): Promise<{ page: ShareSnapshot; bytes: number }> {
	const included = new Set([page.relativePath, ...pageFiles.referenced.values()]);
	// Both the file that names it and the one its text is in: a bare import's in is the page whose import map it goes through.
	const external = page.external.filter((used) => included.has(used.in) && included.has(used.namedBy ?? used.in));
	if (external.length === 0) return { page: page.snapshot, bytes: 0 };
	const importMap = pageImportMap(page.html);
	// One list takes at most MAX_PAGE_FILES, the page's own files first; batches take any number.
	const batches = (await features()).batches;
	const libraries = await includePageLibraries({
		external,
		...(importMap ? { importMap } : {}),
		...(page.importMaps ? { importMaps: page.importMaps } : {}),
		...(batches ? {} : { maxCopies: Math.max(0, MAX_PAGE_FILES - pageFiles.files.length) }),
		page: { relativePath: page.relativePath, served: pageFiles.entryPath ?? "", snapshot: page.snapshot },
		files: pageFiles.files.map((used) => ({ ...used, referencedPath: pageFiles.referenced.get(used.path) ?? used.path })),
		takesCopies: async () => (await features()).libraries,
		snapshotDir: options.snapshotDir,
		...(options.fetcher ? { fetcher: options.fetcher } : {}),
		...(options.signal ? { signal: options.signal } : {}),
	}, MAX_LISTED_PAGE_FILE_SKIPS);
	options.made.push(...libraries.snapshots);
	pageFiles.files = libraries.files;
	pageFiles.skipped.push(...libraries.skipped);
	if (libraries.copied) pageFiles.libraries = libraries.copied;
	return { page: libraries.page, bytes: libraries.bytes };
}

/**
 * What a cloud session's page loads from other sites, which is not copied
 * there yet: from a known CDN, cloud_session; from anywhere else, as a local
 * page's, library_host.
 */
function cloudPageLibrarySkips(external: PageExternalReference[]): PageFileSkip[] {
	const said = new Set<string>();
	const skips: PageFileSkip[] = [];
	for (const used of external) {
		const url = libraryURL(used.url);
		if (url === undefined || said.has(used.reference)) continue;
		said.add(used.reference);
		skips.push({ reference: used.reference, reason: url === "host" ? "library_host" : "cloud_session" });
	}
	return skips;
}

/**
 * What publishing a page did with its files, for the popover to say. The
 * videos the control plane refused are added to what the page left out, as a
 * missing file is; onRefusedVideo gets each one refused for being a video,
 * by its path in the session's artifacts.
 */
function pageFilesOutcome(page: PageFilesTaken<unknown>, uploaded: PageFilesOutcome | undefined, onRefusedVideo?: (relativePath: string) => void): CloudSharePageFiles | undefined {
	if (!uploaded) return undefined;
	const left = [
		...uploaded.refusedVideos.map((refused) => [refused, "video"] as const),
		...uploaded.tooLargeVideos.map((refused) => [refused, "too_large"] as const),
	];
	for (const [refused, reason] of left) {
		const relativePath = page.referenced.get(refused);
		page.skipped.push({ reference: refused, reason, ...(relativePath ? { relativePath } : {}) });
		if (relativePath && reason === "video") onRefusedVideo?.(relativePath);
	}
	// What went beyond the page's folder, of what the control plane took.
	const leftOut = new Set(page.skipped.flatMap((skip) => (skip.relativePath ? [skip.relativePath] : [])));
	const outside = uploaded.unsupported ? [] : (page.outside ?? []).filter((used) => !leftOut.has(used.referencedPath));
	// What the link serves that some browsers can't play.
	const limited = uploaded.unsupported ? [] : (page.limitedVideos ?? []).flatMap((served) => {
		const relativePath = page.referenced.get(served) ?? served;
		return leftOut.has(relativePath) ? [] : [relativePath];
	});
	// What was left out here is said whether or not the control plane takes files.
	return {
		included: uploaded.included,
		skipped: page.skipped.length,
		videos: page.skipped.filter((skip) => skip.reason === "video").length,
		...(page.skipped.some((skip) => skip.reason === "host_outdated") ? { hostOutdated: page.skipped.filter((skip) => skip.reason === "host_outdated").length } : {}),
		// Said only when the page had files to include.
		unsupported: uploaded.unsupported && page.files.length > 0,
		left: page.skipped.slice(0, MAX_LISTED_PAGE_FILE_SKIPS).map(({ reference, reason }) => ({ reference, reason })),
		...(outside.length > 0 ? { outside: { count: outside.length, files: outside.slice(0, MAX_LISTED_PAGE_FILE_SKIPS).map((used) => used.relativePath) } } : {}),
		...(page.libraries && !uploaded.unsupported ? { libraries: page.libraries } : {}),
		...(limited.length > 0 ? { limitedVideos: { count: limited.length, files: limited.slice(0, MAX_LISTED_PAGE_FILE_SKIPS) } } : {}),
	};
}

/** What publishing a page too large to look in did with its files: none were looked for. */
const UNSCANNED_PAGE_FILES: CloudSharePageFiles = { included: 0, skipped: 0, videos: 0, unsupported: false, left: [], unscanned: true };

export interface CloudShareIpcDeps extends CloudShareApi {
	ipcMain: Pick<IpcMain, "handle">;
	/** The daemon's data directory, which holds artifacts/<session>. */
	daemonDataDir: () => string;
	/** A private directory for upload snapshots. */
	snapshotDir: () => string;
	/** Which link each local and remote-host file was last published to. */
	records: ShareLinkRecordStore;
	/** A connected remote host's API base on its loopback proxy; undefined while it is not connected. */
	hostApiBase: (hostId: string) => string | undefined;
	/** Requests to a host's loopback proxy, which adds the host's credential. */
	fetchHost: HostFetch;
	/** Downloads a library a page loads from a CDN; the network (fetchLibraryOverNetwork) by default. */
	fetchLibrary?: LibraryFetch;
}

/**
 * Refuses a video browsers cannot play before anything is uploaded. Any other
 * video goes to the control plane, which refuses it (415) while its video
 * CDN is off.
 */
const UNPLAYABLE_VIDEO_MESSAGE = "This video format can't be played in a browser. Use MP4, MOV or WebM.";

function accessArgument(value: unknown): CloudShareAccess | undefined {
	if (value === undefined) return undefined;
	if (value !== "restricted" && value !== "anyone") throw new CloudShareError("invalid_request", "Not who a link opens for.");
	return value;
}

function emailsArgument(value: unknown): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || !value.every((email) => typeof email === "string")) {
		throw new CloudShareError("invalid_request", "Not a list of emails.");
	}
	return value as string[];
}

function inviteArgument(value: unknown): CloudShareInvite {
	const { emails, orgId, teamIds, workspace } = (value ?? {}) as Record<string, unknown>;
	if (orgId !== undefined && typeof orgId !== "string") throw new CloudShareError("invalid_request", "Not a workspace.");
	if (teamIds !== undefined && (!Array.isArray(teamIds) || !teamIds.every((id) => typeof id === "string"))) {
		throw new CloudShareError("invalid_request", "Not a list of teams.");
	}
	if (workspace !== undefined && typeof workspace !== "boolean") throw new CloudShareError("invalid_request", "Not a workspace.");
	return {
		emails: emailsArgument(emails),
		...(orgId !== undefined ? { orgId } : {}),
		...(teamIds !== undefined ? { teamIds: teamIds as string[] } : {}),
		...(workspace !== undefined ? { workspace } : {}),
	};
}

function shareFileArgument(value: unknown): CloudShareFile {
	if (typeof value !== "object" || value === null) throw new CloudShareError("invalid_request", "Not a file to share.");
	const { source, baseUrl, sessionId, path: filePath, projectId, orgId, artifactId, shareId, fingerprint } = value as Record<string, unknown>;
	if (typeof baseUrl !== "string" || typeof sessionId !== "string" || typeof filePath !== "string" ||
		(artifactId !== undefined && (typeof artifactId !== "string" || artifactId === "")) ||
		(shareId !== undefined && typeof shareId !== "string") || (fingerprint !== undefined && typeof fingerprint !== "string")) {
		throw new CloudShareError("invalid_request", "Not a file to share.");
	}
	const access = accessArgument((value as { access?: unknown }).access);
	const emails = emailsArgument((value as { emails?: unknown }).emails);
	const startsWith = { ...(access ? { access } : {}), ...(emails ? { emails } : {}) };
	if (source === "cloud") {
		if (typeof orgId !== "string") throw new CloudShareError("invalid_request", "Not a file to share.");
		return { source, baseUrl, orgId, sessionId, path: filePath, projectId: "", artifactId, shareId, fingerprint, ...startsWith } satisfies CloudSessionShareFile;
	}
	// A local or remote-host file's project names the document: an empty one
	// would make a second document, and link, for a file already published.
	if (source === "canvas") {
		if (typeof projectId !== "string" || projectId === "") throw new CloudShareError("invalid_request", "Not a file to share.");
		return { source, baseUrl, sessionId, path: filePath, projectId, shareId, fingerprint, ...startsWith } satisfies CloudCanvasShareFile;
	}
	if (source !== undefined && source !== "local" && source !== "host") throw new CloudShareError("invalid_request", "Not a file to share.");
	if (typeof projectId !== "string" || projectId === "") throw new CloudShareError("invalid_request", "Not a file to share.");
	if (source === "host") {
		const { hostId } = value as Record<string, unknown>;
		if (typeof hostId !== "string" || hostId === "") throw new CloudShareError("invalid_request", "Not a file to share.");
		return { source, hostId, baseUrl, sessionId, path: filePath, projectId, artifactId, shareId, fingerprint, ...startsWith } satisfies CloudHostShareFile;
	}
	return { baseUrl, sessionId, path: filePath, projectId, artifactId, shareId, fingerprint, ...startsWith };
}

function shareIdArgument(value: unknown): string {
	const shareId = (value as { shareId?: unknown } | null)?.shareId;
	if (typeof shareId !== "string") throw new CloudShareError("invalid_request", "Not a share link.");
	return shareId;
}

/** What the file's link serves, to compare its bytes with; undefined when not asked. */
function publishedContentArgument(options: unknown): PublishedContent | undefined {
	const { size, sha256 } = ((options as { published?: unknown } | undefined)?.published ?? {}) as Partial<Record<keyof PublishedContent, unknown>>;
	return typeof size === "number" && typeof sha256 === "string" && sha256 !== "" ? { size, sha256 } : undefined;
}

/** A file up to this size is read again for every comparison, which also tells a rewrite its version does not show. */
const REREAD_SIZE = 1024 * 1024;

/** A file as compared with its link: `key` names it on this computer, `version` tells one state of it from another. */
interface ComparedFile {
	key: string;
	version: string;
	size: number;
	fingerprint: string;
	/** A page may have been uploaded rewritten, to load the libraries copied with it. */
	page: boolean;
}

/** Files' SHA-256 while the app runs: a large file, maybe on a remote host, is read once per version, not for every comment on it. */
class FileContents {
	private readonly hashes = new Map<string, { version: string; hash: Promise<ShareFileHash> }>();

	/** The file's own content as it was just published. */
	published(file: ComparedFile, taken: ShareSnapshot): void {
		void this.keep(file, Promise.resolve({ sha256: taken.sha256, fingerprint: taken.fingerprint }));
	}

	/**
	 * Whether the file's bytes are the ones its link serves. A different size answers without reading it; a read that
	 * fails, or of another version, leaves it unset. So does a page with other bytes than its link when `recorded`
	 * is not of the copy the link serves: that copy may be this page, rewritten.
	 */
	async matches(published: PublishedContent, file: ComparedFile, recorded: PublishedPage | undefined, read: () => Promise<ShareFileHash>): Promise<Pick<CloudShareInspection, "contentMatches">> {
		const source = recorded?.uploadedSha256 === published.sha256 ? recorded.pageSha256 : undefined;
		const differs = file.page && source === undefined ? {} : { contentMatches: false };
		if (source === undefined && file.size !== published.size) return differs;
		const known = this.hashes.get(file.key);
		const hash = known?.version === file.version ? known.hash : this.keep(file, read());
		const found = await hash.catch(() => undefined);
		if (found?.fingerprint !== file.fingerprint) return {};
		return found.sha256 === (source ?? published.sha256) ? { contentMatches: true } : differs;
	}

	private keep(file: ComparedFile, hash: Promise<ShareFileHash>): Promise<ShareFileHash> {
		if (file.size <= REREAD_SIZE) return hash;
		const entry = { version: file.version, hash };
		this.hashes.set(file.key, entry);
		const forget = () => {
			if (this.hashes.get(file.key) === entry) this.hashes.delete(file.key);
		};
		hash.then((found) => { if (found?.fingerprint !== file.fingerprint) forget(); }, forget);
		return hash;
	}
}

function localContent(resolved: ResolvedShareFile, fingerprint: string): ComparedFile {
	return { key: resolved.realPath, version: `${fingerprint}:${resolved.ino}:${resolved.ctimeMs}`, size: resolved.size, fingerprint, page: isSharePage(resolved.name) };
}

function hostContent(file: CloudHostShareFile, info: HostShareFileInfo): ComparedFile {
	return { key: JSON.stringify([file.hostId, file.sessionId, info.relativePath]), version: `${info.fingerprint}:${info.resolvedPath ?? ""}`, size: info.size, fingerprint: info.fingerprint, page: isSharePage(info.name) };
}

function isCloudFile(file: CloudShareFile): file is CloudSessionShareFile {
	return file.source === "cloud" && typeof file.orgId === "string";
}

/**
 * The record key of a file: by its artifact ID when it has one, so the record
 * follows the file through a rename, else by its path. A record kept under the
 * path from before the file had an ID moves to the ID's key.
 */
async function recordKey(records: ShareLinkRecordStore, baseUrl: string, sessionId: string, relativePath: string, artifactId: string | undefined): Promise<string> {
	const byPath = shareRecordKey(baseUrl, sessionId, relativePath);
	if (!artifactId) return byPath;
	const key = artifactRecordKey(baseUrl, sessionId, artifactId);
	await records.adopt(key, byPath);
	return key;
}

/** The record key of a cloud session's file: apart from every local session's. */
function cloudRecordKey(records: ShareLinkRecordStore, baseUrl: string, file: CloudSessionShareFile): Promise<string> {
	return recordKey(records, baseUrl, `cloud:${file.orgId}/${file.sessionId}`, file.path, file.artifactId);
}

function isHostFile(file: CloudShareFile): file is CloudHostShareFile {
	return file.source === "host" && typeof file.hostId === "string";
}

function isCanvasFile(file: CloudShareFile): file is CloudCanvasShareFile {
	return file.source === "canvas";
}

function canvasRecordKey(baseUrl: string, sessionId: string): string {
	return shareRecordKey(baseUrl, `canvas:${sessionId}`, CANVAS_SHARE_PATH);
}

const CANVAS_SESSION_PREFIX = "canvas:";

function canvasShareSessionIds(entries: readonly { key: string; url?: string }[], baseUrl: string): string[] {
	const sessions = new Set<string>();
	for (const { key, url } of entries) {
		if (!url) continue;
		let parts: unknown;
		try {
			parts = JSON.parse(key);
		} catch {
			continue;
		}
		if (!Array.isArray(parts) || parts.length !== 3 || parts[0] !== baseUrl || typeof parts[1] !== "string" || parts[2] !== CANVAS_SHARE_PATH) continue;
		if (!parts[1].startsWith(CANVAS_SESSION_PREFIX) || parts[1].length <= CANVAS_SESSION_PREFIX.length) continue;
		sessions.add(parts[1].slice(CANVAS_SESSION_PREFIX.length));
	}
	return [...sessions];
}

/**
 * The session part of a remote host's record keys: apart from every local
 * and cloud session's, and from the same session ID on another host. A
 * session ID has no "/", so the last one ends the host's ID.
 */
const HOST_SESSION_PREFIX = "host:";
function hostRecordSession(hostId: string, sessionId: string): string {
	return `${HOST_SESSION_PREFIX}${hostId}/${sessionId}`;
}

/** The host and session a record key's session part names, when it is a remote host's. */
function parseHostRecordSession(session: string): { hostId: string; sessionId: string } | undefined {
	if (!session.startsWith(HOST_SESSION_PREFIX)) return undefined;
	const slash = session.lastIndexOf("/");
	if (slash <= HOST_SESSION_PREFIX.length || slash === session.length - 1) return undefined;
	return { hostId: session.slice(HOST_SESSION_PREFIX.length, slash), sessionId: session.slice(slash + 1) };
}

/**
 * The remote hosts' links among the records, for one control plane: keys
 * [baseUrl, session, path] and [baseUrl, session, "", artifactId], with a
 * host's session part, whose link is active.
 */
function hostShareLinks(entries: readonly { key: string; url?: string; access?: CloudShareAccess }[], baseUrl: string): HostShareLink[] {
	return entries.flatMap(({ key, url, access }): HostShareLink[] => {
		if (!url) return [];
		let parts: unknown;
		try {
			parts = JSON.parse(key);
		} catch {
			return [];
		}
		if (!Array.isArray(parts) || parts[0] !== baseUrl || typeof parts[1] !== "string") return [];
		const host = parseHostRecordSession(parts[1]);
		if (!host) return [];
		const link = { ...host, url, ...(access ? { access } : {}) };
		if (parts.length === 4 && parts[2] === "" && typeof parts[3] === "string" && parts[3] !== "") return [{ ...link, artifactId: parts[3] }];
		if (parts.length === 3 && typeof parts[2] === "string" && parts[2] !== "") return [{ ...link, path: parts[2] }];
		return [];
	});
}

function baseUrlArgument(value: unknown): string {
	const baseUrl = (value as { baseUrl?: unknown } | null)?.baseUrl;
	if (typeof baseUrl !== "string") throw new CloudShareError("invalid_request", "Not a control plane.");
	return baseUrl;
}

/**
 * Refuses a call from anything but a window's main frame, where the bridge
 * lives: a frame with a parent is a subframe. It compares no frame objects,
 * so it does not depend on Electron returning the same one twice.
 */
function requireMainFrame(event: unknown): void {
	const { senderFrame } = event as Partial<IpcMainInvokeEvent>;
	if (senderFrame === null || (senderFrame && senderFrame.parent !== null)) {
		throw new CloudShareError("invalid_request", "Sharing is only available from the app window.");
	}
}

// Refusals that mean the bytes never made it to AO Cloud: the upload, or the
// machine or disk the file is read from.
const UPLOAD_FAILURES = new Set(["upload_failed", "timeout", "host_unavailable", "disk_full", "source_changed", "file_missing"]);

/** A refusal's category for publish telemetry. A file over the size limit is answered 413 or a too_large code. */
function shareFailure(error: CloudShareError): { failure?: "too_large" | "upload_failed" } {
	if (error.status === 413 || error.code.includes("too_large")) return { failure: "too_large" };
	if (UPLOAD_FAILURES.has(error.code)) return { failure: "upload_failed" };
	return {};
}

/**
 * Maps a refusal to its result. Every refusal is returned, not thrown: a
 * thrown error reaches the renderer wrapped in Electron's IPC text. Anything
 * else is a bug and is thrown.
 */
function refusal(error: unknown): CloudSharePublishResult {
	if (error instanceof CloudShareError) {
		switch (error.code) {
			case "signed_out":
				return { status: "signed_out" };
			case "artifact_share_limit_reached":
				return { status: "limit", message: error.message };
			case "artifact_share_type_unsupported":
				return { status: "unsupported", message: error.message };
			case "artifact_share_not_owner":
				return { status: "not_owner" };
		}
		return { status: "error", message: error.message, ...shareFailure(error) };
	}
	throw error;
}

export function registerCloudShareIpc(deps: CloudShareIpcDeps): void {
	const inFlight = new Map<number, AbortController>();
	const contents = new FileContents();

	// A cloud session's file is named by its committed version: the
	// fingerprint is its SHA-256, which the renderer already has from the
	// session's artifact list, and the control plane refuses to share another
	// version. Only when the renderer did not name it is the list read here.
	const inspectCloudFile = async (file: CloudSessionShareFile, refresh = false, linkOnly = false, published?: PublishedContent): Promise<CloudShareInspection> => {
		const key = await cloudRecordKey(deps.records, file.baseUrl, file);
		const listed = refresh || !file.fingerprint ? await cloudSessionArtifactVersion(deps, file.baseUrl, file) : undefined;
		const name = listed?.name ?? (file.path.split("/").pop() || file.path);
		const shareId = await deps.records.get(key);
		const publishedFingerprint = shareId ? await deps.records.publishedFingerprint(key) : undefined;
		const pageFiles = (shareId || published) && !linkOnly ? await deps.records.publishedPageFiles(key) : undefined;
		return {
			name,
			...(listed ? { size: listed.size } : {}),
			unsupported: isUnplayableShareVideo(name),
			fingerprint: listed?.sha256 ?? file.fingerprint ?? "",
			...(published && (listed?.sha256 ?? file.fingerprint) ? { contentMatches: (listed?.sha256 ?? file.fingerprint) === published.sha256 } : {}),
			...(shareId ? { shareId } : {}),
			...(publishedFingerprint ? { publishedFingerprint } : {}),
			...(await pageFilesNow(pageFiles, (recorded) => cloudPageFilesChangedOrUnknown(file, recorded))),
		};
	};

	// The link and fingerprint are already known: a list that fails, times out
	// or loses its connection (fetch rejects with a TypeError) leaves only the
	// page's files unknown (undefined), as a remote host that stops answering
	// does.
	const cloudPageFilesChangedOrUnknown = async (file: CloudSessionShareFile, recorded: Record<string, string>): Promise<boolean | undefined> => {
		try {
			return await cloudPageFilesChanged(file, recorded);
		} catch (error) {
			if (error instanceof CloudShareError || error instanceof TypeError) return undefined;
			throw error;
		}
	};

	// Whether any file a published cloud page used changed since: committed
	// again, deleted, or committed though it was missing. Read from one list of
	// the session's files.
	const cloudPageFilesChanged = async (file: CloudSessionShareFile, recorded: Record<string, string>): Promise<boolean> => {
		if (Object.keys(recorded).length === 0) return false;
		const listed = new Map((await listCloudSessionArtifacts(deps, file.baseUrl, file)).map((artifact) => [artifact.path, artifact.sha256]));
		return Object.entries(recorded).some(([artifactPath, sha256]) => (listed.get(artifactPath) ?? "") !== sha256);
	};

	// The files a cloud session's HTML page uses, found in the page as the
	// session committed it and looked up in the session's artifact list; the
	// control plane copies them beside the page. Null when the session
	// committed another version of the page than the one the person was shown;
	// undefined for a page too large to look in.
	const findCloudPageFiles = async (file: CloudSessionShareFile & { fingerprint: string }, features: () => Promise<SharePageFeatures>, signal?: AbortSignal): Promise<(PageFilesTaken<CloudSessionShareFileRef> & { fingerprints: Record<string, string> }) | null | undefined> => {
		const listed = await listCloudSessionArtifacts(deps, file.baseUrl, file, signal);
		const page = listed.find((artifact) => artifact.path === file.path);
		if (!page || page.sha256 !== file.fingerprint) return null;
		if (page.size > MAX_SCANNED_PAGE) return undefined;
		const html = await readCloudSessionArtifactText(deps, file.baseUrl, { ...file, sha256: file.fingerprint }, MAX_SCANNED_PAGE, signal);
		if (html === null) return null;
		const byPath = new Map(listed.map((artifact) => [artifact.path, artifact]));
		const found = await findPageFiles(file.path, html, async (relative): Promise<CloudSessionArtifact & { relativePath: string }> => {
			const artifact = byPath.get(relative);
			if (!artifact) throw new CloudShareError("file_missing", "The file is no longer available.");
			return { ...artifact, relativePath: relative };
		}, async (artifact, limit) => {
			// One larger than allowed is still published, without what it uses: it is not downloaded to be scanned.
			if (artifact.size > limit) return null;
			// Read at the listed version only: the copy is bound to that version too.
			const text = await readCloudSessionArtifactText(deps, file.baseUrl, { ...file, path: artifact.path, sha256: artifact.sha256 }, limit, signal);
			return text === null ? null : { text };
		}, pageFileOptions(features));
		// Each file's committed version, and "" for one missing, so a later commit shows.
		const fingerprints: Record<string, string> = {};
		for (const skip of found.skipped) if (skip.relativePath) fingerprints[skip.relativePath] = "";
		// One whose scan read no version ("") may use files not looked for: "" offers the page again.
		for (const used of found.files) fingerprints[used.referencedPath] = used.scannedFingerprint === "" ? "" : used.file.sha256;
		return {
			// Each is bound to the version listed, the one its fingerprint records:
			// one committed again since is left out and named missing.
			files: found.files.map((used) => ({ path: used.path, artifactPath: used.referencedPath, sha256: used.file.sha256 })),
			skipped: [...found.skipped, ...cloudPageLibrarySkips(found.external)],
			referenced: new Map(found.files.map((used) => [used.path, used.referencedPath])),
			fingerprints,
			...(found.entryPath ? { entryPath: found.entryPath } : {}),
			outside: found.outside,
		};
	};

	// A cloud session page's files, copied by the control plane in batches
	// under one stage token: what it did with them all, as one share with a
	// files list answers it.
	const stageCloudPageFiles = async (file: CloudSessionShareFile, sha256: string, files: CloudSessionShareFileRef[]): Promise<{ stageToken: string; pageFiles: CloudSessionPageFilesResult }> => {
		let stageToken: string | undefined;
		const pageFiles: CloudSessionPageFilesResult = { included: 0, refusedVideos: [], tooLargeVideos: [], missing: [] };
		for (let first = 0; first < files.length; first += SESSION_PAGE_FILE_BATCH) {
			const staged = await stageCloudSessionShareFiles(deps, file.baseUrl, {
				...file, sha256, ...(stageToken ? { stageToken } : {}), files: files.slice(first, first + SESSION_PAGE_FILE_BATCH),
			});
			stageToken = staged.stageToken;
			pageFiles.included += staged.pageFiles.included;
			pageFiles.refusedVideos.push(...staged.pageFiles.refusedVideos);
			pageFiles.tooLargeVideos.push(...staged.pageFiles.tooLargeVideos);
			pageFiles.missing.push(...staged.pageFiles.missing);
		}
		if (!stageToken) throw new CloudShareError("invalid_request", "A page with no files is not staged.");
		return { stageToken, pageFiles };
	};

	const publishCloudFile = async (file: CloudSessionShareFile): Promise<CloudSharePublishResult> => {
		if (isUnplayableShareVideo(file.path)) return { status: "unsupported", message: UNPLAYABLE_VIDEO_MESSAGE };
		if (!(await deps.getToken())) return { status: "signed_out" };
		if (!file.fingerprint) return { status: "changed", inspection: await inspectCloudFile(file, true) };
		const sha256 = file.fingerprint;
		try {
			const features = pageFeaturesOnce(deps, file.baseUrl);
			// Finding a page's files reads only the session's list and the page.
			const pageFiles = isSharePage(file.path) ? await findCloudPageFiles({ ...file, fingerprint: sha256 }, features) : undefined;
			if (pageFiles === null) return { status: "changed", inspection: await inspectCloudFile(file, true) };
			const unscanned = pageFiles === undefined && isSharePage(file.path);
			// The control plane copies the files inside its bucket, so there is
			// nothing to cancel: stopping the wait could leave a public link the
			// person was told was cancelled.
			let result: Awaited<ReturnType<typeof shareCloudSessionArtifact>>;
			let unsupported = false;
			try {
				const entry = pageFiles?.entryPath ? { entryPath: pageFiles.entryPath } : {};
				// The control plane keeps unchanged files itself here, so only a page past one list's files needs batches.
				if (pageFiles && await pageFilesInBatches(features, pageFiles.files.length, false)) {
					// Copied in batches, any number of them, keeping those the link serves unchanged.
					const staged = await stageCloudPageFiles(file, sha256, pageFiles.files);
					result = { ...await shareCloudSessionArtifact(deps, file.baseUrl, { ...file, sha256, stageToken: staged.stageToken, ...entry }), pageFiles: staged.pageFiles };
				} else {
					// A page too large to look in is published alone: an empty list leaves the link no files.
					result = await shareCloudSessionArtifact(deps, file.baseUrl, { ...file, sha256, ...(pageFiles ? { files: pageFiles.files, ...entry } : unscanned ? { files: [] } : {}) });
				}
			} catch (error) {
				// A control plane that predates a page's files refuses the request
				// before it does anything: the page is published alone.
				if (!((pageFiles || unscanned) && error instanceof CloudShareError && error.status === 400 && error.code === "invalid_request")) throw error;
				unsupported = true;
				result = await shareCloudSessionArtifact(deps, file.baseUrl, { ...file, sha256 });
			}
			if (pageFiles) {
				for (const missing of result.pageFiles?.missing ?? []) {
					const relativePath = pageFiles.referenced.get(missing);
					pageFiles.skipped.push({ reference: missing, reason: "missing", ...(relativePath ? { relativePath } : {}) });
					if (relativePath) pageFiles.fingerprints[relativePath] = "";
				}
			}
			const servesFiles = Boolean(result.pageFiles) && !unsupported;
			// A video refused now is offered again once the control plane takes it.
			const outcome = pageFiles ? pageFilesOutcome(pageFiles, {
				included: result.pageFiles?.included ?? 0,
				unsupported: !servesFiles,
				refusedVideos: result.pageFiles?.refusedVideos ?? [],
				tooLargeVideos: result.pageFiles?.tooLargeVideos ?? [],
			}, (relativePath) => { pageFiles.fingerprints[relativePath] = ""; }) : isSharePage(file.path) ? UNSCANNED_PAGE_FILES : undefined;
			const key = await cloudRecordKey(deps.records, file.baseUrl, file);
			// The link serves the page's files only when the control plane took them.
			await deps.records.set(key, result.share.id, sha256, artifactShareUrl(result.share), shareAccess(result.share), pageFiles && servesFiles ? pageFiles.fingerprints : undefined);
			return { status: "published", share: result.share, replaced: result.replaced, ...(outcome ? { pageFiles: outcome } : {}) };
		} catch (error) {
			// Another version was committed since: offer the newest.
			if (error instanceof CloudShareError && error.code === "artifact_share_source_changed") {
				return { status: "changed", inspection: await inspectCloudFile(file, true) };
			}
			throw error;
		}
	};

	// A remote host's file, at its address on the host's loopback proxy. The
	// host must be connected: its file is read nowhere else.
	const hostFile = (file: CloudHostShareFile) => {
		const apiBase = deps.hostApiBase(file.hostId);
		if (!apiBase) throw new CloudShareError("host_unavailable", "The machine this file is on isn't connected. Check that it is online and try again.");
		return hostShareFileUrl(apiBase, file.sessionId, file.path);
	};
	const hostRecordKey = (file: CloudHostShareFile, relativePath: string) =>
		recordKey(deps.records, file.baseUrl, hostRecordSession(file.hostId, file.sessionId), relativePath, file.artifactId);

	// Read from the file's headers on its host: its bytes are not downloaded.
	// What a file a remote host's page uses is now, as a published page
	// records it (hostPageFileVersion): "" when the host no longer serves it
	// there, and undefined when the host could not say.
	// One the host no longer says it resolves is "" too: publishing leaves it
	// out, as it does one resolving outside the page's folder when the control
	// plane serves only that folder. One resolving to another file is another
	// version, in the page's folder or, when served, beside it.
	const hostPageFileNow = async (file: CloudHostShareFile, referencedPath: string, folder: string, outsideServed: () => Promise<boolean>, signal: AbortSignal): Promise<string | undefined> => {
		try {
			const info = await inspectHostShareFile(deps.fetchHost, hostFile({ ...file, path: referencedPath }), signal);
			if (!info.resolvedPath) return "";
			if (folder !== "." && !info.resolvedPath.startsWith(`${folder}/`) && !(await outsideServed())) return "";
			return hostPageFileVersion(info.resolvedPath, info.fingerprint);
		} catch (error) {
			if (error instanceof CloudShareError && (error.code === "file_missing" || error.code === "invalid_file" || error.code === "host_unsupported" || hostRefusedFile(error))) return "";
			// The host, not the file: a timeout, a lost connection, a lockout, or the check's own deadline.
			return undefined;
		}
	};

	// Whether any file a published host page used changed since: rewritten,
	// gone, resolving to another file, or there now though it was missing.
	// Each is looked up from its headers alone, a few at a time, until one has.
	// The check has one deadline and stops at the first answer about the host
	// rather than a file, and the answer is then unknown (undefined): the panel waits on it.
	const hostPageFilesChanged = async (file: CloudHostShareFile, recorded: Record<string, string>, folder: string): Promise<boolean | undefined> => {
		const entries = Object.entries(recorded);
		const deadline = AbortSignal.timeout(HOST_PAGE_FILES_DEADLINE_MS);
		// Asked only when a file resolves outside the page's folder.
		const features = pageFeaturesOnce(deps, file.baseUrl, deadline);
		const outsideServed = async () => (await features()).entries;
		let next = 0;
		let changed = false;
		let stopped = false;
		const worker = async () => {
			while (!changed && !stopped && !deadline.aborted && next < entries.length) {
				const [referencedPath, version] = entries[next++];
				const now = await hostPageFileNow(file, referencedPath, folder, outsideServed, deadline);
				if (now === undefined) stopped = true;
				else if (now !== version) changed = true;
			}
		};
		await Promise.all(Array.from({ length: Math.min(HOST_PAGE_FILE_CHECKS, entries.length) }, worker));
		return !changed && (stopped || next < entries.length) ? undefined : changed;
	};

	const inspectHostFile = async (file: CloudHostShareFile, linkOnly = false, published?: PublishedContent): Promise<CloudShareInspection> => {
		const located = hostFile(file);
		const info = await inspectHostShareFile(deps.fetchHost, located);
		const key = await hostRecordKey(file, info.relativePath);
		const shareId = await deps.records.get(key);
		const publishedFingerprint = shareId ? await deps.records.publishedFingerprint(key) : undefined;
		const pageFiles = (shareId || published) && !linkOnly ? await deps.records.publishedPageFiles(key) : undefined;
		return {
			name: info.name,
			size: info.size,
			unsupported: isUnplayableShareVideo(info.name),
			fingerprint: info.fingerprint,
			...(published ? await contents.matches(published, hostContent(file, info), await deps.records.publishedPage(key), () => hashHostShareFile(deps.fetchHost, located)) : {}),
			...(shareId ? { shareId } : {}),
			...(publishedFingerprint ? { publishedFingerprint } : {}),
			...(await pageFilesNow(pageFiles, (recorded) => hostPageFilesChanged(file, recorded, path.posix.dirname(info.resolvedPath ?? info.relativePath)))),
		};
	};

	// A file a remote host's page uses, looked up on that host from its
	// headers alone, and named by the path the host resolves it to, so the
	// page's folder check sees where a symlink leads, as a local page's does.
	// One the host refuses to serve, or that a host too old to say where it
	// resolves names, is left out, as one outside the page's folder is; a host
	// that stopped answering fails the publish.
	const hostPageFile = async (file: CloudHostShareFile, relative: string, signal: AbortSignal) => {
		const located = hostFile({ ...file, path: relative });
		try {
			const info = await inspectHostShareFile(deps.fetchHost, located, signal);
			if (!info.resolvedPath) throw new CloudShareError("host_unsupported", "The machine this file is on is running an older Orchestrator. Update it to share a page's files.");
			return { ...located, relativePath: info.resolvedPath, size: info.size };
		} catch (error) {
			if (error instanceof CloudShareError && hostRefusedFile(error)) {
				throw new CloudShareError("invalid_file", error.message, error.status);
			}
			throw error;
		}
	};

	// Downloaded into a private snapshot through the host's proxy, then
	// uploaded as a local file is. Downloading is the first half of the
	// progress, uploading the second. An HTML page's files are downloaded
	// through the proxy too and go with it, as a local page's do.
	const publishHostFile = async (file: CloudHostShareFile, sender: IpcMainInvokeEvent["sender"], controller: AbortController): Promise<CloudSharePublishResult> => {
		if (isUnplayableShareVideo(file.path)) return { status: "unsupported", message: UNPLAYABLE_VIDEO_MESSAGE };
		if (!(await deps.getToken())) return { status: "signed_out" };
		const located = hostFile(file);
		const key = await hostRecordKey(file, located.relativePath);
		const shareId = await deps.records.get(key);
		const progress = (sentBytes: number, totalBytes: number) => {
			if (!sender.isDestroyed()) sender.send(CLOUD_SHARE_PROGRESS_CHANNEL, { sessionId: file.sessionId, path: file.path, sentBytes, totalBytes });
		};
		// The file as it is now, for the panel to show and publish again.
		const changed = async (): Promise<CloudSharePublishResult> => {
			const now = await inspectHostShareFile(deps.fetchHost, located, controller.signal);
			return { status: "changed", inspection: { name: now.name, size: now.size, unsupported: false, fingerprint: now.fingerprint, ...(shareId ? { shareId } : {}) } };
		};
		const expected = await inspectHostShareFile(deps.fetchHost, located, controller.signal);
		// Publish only the file as the panel showed it: one rewritten since is offered again.
		if (!file.fingerprint || !sameShareFingerprint(expected.fingerprint, file.fingerprint)) return await changed();
		// A page's files are found in its downloaded copy, so the progress
		// starts once they are, when it knows every byte.
		const page = isSharePage(located.name) && expected.size <= MAX_SCANNED_PAGE;
		const features = pageFeaturesOnce(deps, file.baseUrl, controller.signal);
		// A page's files are found from the folder the page really is in, as a
		// local page's are: a symlinked page names its neighbours, not the
		// link's. A host too old to say where it resolves uses the path asked for.
		const pageBase = expected.resolvedPath ?? located.relativePath;
		let snapshot: ShareSnapshot | undefined;
		const fileSnapshots: ShareSnapshot[] = [];
		try {
			try {
				snapshot = await snapshotHostShareFile(deps.fetchHost, located, deps.snapshotDir(), {
					expectedSize: expected.size,
					// The page must still resolve where its files are found from.
					...(page && expected.resolvedPath ? { expectedResolvedPath: expected.resolvedPath } : {}),
					signal: controller.signal,
					...(page ? {} : { onProgress: (copied: number) => progress(copied, expected.size * 2) }),
				});
			} catch (error) {
				if (error instanceof CloudShareError && error.code === "source_changed") return await changed();
				throw error;
			}
			const taken = snapshot;
			// The download names its own version: one written between the check and the download is offered again.
			if (!sameShareFingerprint(taken.fingerprint, file.fingerprint)) return await changed();
			if (controller.signal.aborted) return { status: "cancelled" };
			let copied = taken.size;
			let total = taken.size * 2;
			// The page as uploaded: rewritten to load the copies of its libraries, if any.
			let upload = taken;
			let pageFiles: (PageFilesTaken & { fingerprints: Record<string, string> }) | undefined;
			if (page) {
				const html = await fs.readFile(taken.path, "utf8");
				const found = await findPageFiles(
					pageBase,
					html,
					(relative) => hostPageFile(file, relative, controller.signal),
					async (used, limit) => {
						if (used.size > limit) return null;
						try {
							const got = await readHostShareFileText(deps.fetchHost, used, limit, controller.signal);
							// Read from another file than it resolved to when looked up (a symlink pointed
							// elsewhere meanwhile): no version, so the copy published never matches it and
							// the publish is offered again.
							if (got?.resolvedPath !== undefined && got.resolvedPath !== used.relativePath) return { text: got.text, fingerprint: "" };
							return got;
						} catch (error) {
							// One the host refuses now is left out of the scan, as a lookup leaves it out; a host that stopped answering fails the publish.
							if (hostRefusedFile(error)) throw new CloudShareError("invalid_file", (error as CloudShareError).message, (error as CloudShareError).status);
							throw error;
						}
					},
					pageFileOptions(features, controller.signal),
				);
				if (controller.signal.aborted) return { status: "cancelled" };
				total = (taken.size + found.files.reduce((sum, used) => sum + used.file.size, 0)) * 2;
				// Every file downloads before any uploads: they must all fit.
				if (found.files.length > 0) await ensureSnapshotRoom(deps.snapshotDir(), found.files.reduce((sum, used) => sum + used.file.size, 0));
				// What each file was as it downloaded, and what was missing, so a later change shows.
				pageFiles = { files: [], skipped: [...found.skipped], referenced: new Map(), fingerprints: {}, outside: [], ...(found.entryPath ? { entryPath: found.entryPath } : {}) };
				for (const skip of found.skipped) if (skip.relativePath) pageFiles.fingerprints[skip.relativePath] = "";
				// A few download at once, each a round trip or two to the host;
				// progress is the bytes of every one so far.
				const downloaded = new Array<number>(found.files.length).fill(0);
				const results = new Array<ShareSnapshot | PageFileSkip | undefined>(found.files.length);
				const base = copied;
				const report = () => progress(base + downloaded.reduce((sum, bytes) => sum + bytes, 0), total);
				let next = 0;
				let failed = false;
				const worker = async () => {
					while (!failed && !controller.signal.aborted && next < found.files.length) {
						const index = next++;
						const used = found.files[index];
						try {
							const copy = await snapshotHostShareFile(deps.fetchHost, used.file, deps.snapshotDir(), {
								expectedSize: used.file.size,
								expectedResolvedPath: used.file.relativePath,
								signal: controller.signal,
								// A file that grew since it was listed counts no more than listed, so progress never passes the total.
								onProgress: (bytes) => { downloaded[index] = Math.min(bytes, used.file.size); report(); },
							});
							fileSnapshots.push(copy);
							results[index] = copy;
						} catch (error) {
							if (error instanceof CloudShareError && hostRefusedFile(error)) {
								// One the host refuses to serve now is left out, as it is when it is looked up.
								results[index] = { reference: used.path, reason: "outside" };
							} else if (error instanceof CloudShareError && (error.code === "file_missing" || error.code === "source_changed")) {
								// A file gone or rewritten on the host while it downloaded is left out, not the page.
								results[index] = { reference: used.path, reason: "missing", relativePath: used.referencedPath };
							} else {
								failed = true;
								throw error;
							}
						}
						downloaded[index] = used.file.size;
					}
				};
				// Every download settles before a failure is thrown, so each copy made is cleaned up.
				const settled = await Promise.allSettled(Array.from({ length: Math.min(HOST_PAGE_FILE_DOWNLOADS, found.files.length) }, worker));
				const failure = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
				if (failure) throw failure.reason;
				if (controller.signal.aborted) return { status: "cancelled" };
				// Rewritten since it was read, a copy may use files that were not looked for: nothing is published, and it is offered again.
				if (found.files.some((used, index) => {
					const result = results[index];
					if (used.scannedFingerprint === undefined || result === undefined || "reason" in result) return false;
					return !sameShareFingerprint(used.scannedFingerprint, result.fingerprint) || (used.scannedSha256 !== undefined && used.scannedSha256 !== result.sha256);
				})) return await changed();
				// In the page's order, as a local page's are.
				found.files.forEach((used, index) => {
					const result = results[index];
					if (!result) return;
					if ("reason" in result) {
						pageFiles?.skipped.push(result);
						if (result.relativePath && pageFiles) pageFiles.fingerprints[result.relativePath] = "";
						return;
					}
					pageFiles?.files.push({ path: used.path, snapshot: result });
					pageFiles?.referenced.set(used.path, used.referencedPath);
					const beside = found.outside.find((entry) => entry.referencedPath === used.referencedPath);
					if (beside) pageFiles?.outside?.push(beside);
					if (pageFiles) pageFiles.fingerprints[used.referencedPath] = hostPageFileVersion(used.file.relativePath, result.fingerprint);
				});
				pageFiles.limitedVideos = await limitedVideos(pageFiles.files);
				// The upload sends the snapshots as they downloaded, which may differ from the listed sizes.
				const downloadedBytes = pageFiles.files.reduce((sum, used) => sum + used.snapshot.size, 0);
				// What it loads from CDNs is copied in, and it and its files rewritten to load the copies.
				const libraries = await copyPageLibraries({ relativePath: pageBase, html, snapshot: taken, external: found.external, importMaps: found.importMaps }, pageFiles, features, {
					snapshotDir: deps.snapshotDir(), ...(deps.fetchLibrary ? { fetcher: deps.fetchLibrary } : {}), signal: controller.signal, made: fileSnapshots,
				});
				if (controller.signal.aborted) return { status: "cancelled" };
				upload = libraries.page;
				// Preparing is every download and copy made; uploading, the page and its files as they go, copies included.
				copied = base + downloadedBytes + libraries.bytes;
				total = copied + upload.size + pageFiles.files.reduce((sum, used) => sum + used.snapshot.size, 0);
			}
			const folder = path.posix.dirname(located.relativePath);
			const result = await uploadShare(deps, {
				baseUrl: file.baseUrl,
				snapshot: upload,
				name: located.name,
				project: file.projectId,
				feature: folder === "." ? file.sessionId : `${file.sessionId}/${folder}`,
				shareId: file.shareId,
				access: file.access,
				emails: file.emails,
				...(pageFiles ? { page: { files: pageFiles.files, batches: await pageFilesInBatches(features, pageFiles.files.length, Boolean(file.shareId)), ...(pageFiles.entryPath ? { entryPath: pageFiles.entryPath } : {}) } }
					// A page too large to look in is published alone: a link that served its files serves none now.
					: isSharePage(located.name) && file.shareId ? { page: { files: [] } } : {}),
			}, (sentBytes) => progress(copied + sentBytes, total), controller.signal);
			// A video refused now is offered again once the control plane takes it.
			const outcome = pageFiles ? pageFilesOutcome(pageFiles, result.pageFiles, (relativePath) => { pageFiles.fingerprints[relativePath] = ""; }) : isSharePage(located.name) ? UNSCANNED_PAGE_FILES : undefined;
			// The link serves the page's files only when the control plane took them.
			const served = pageFiles && result.pageFiles && !result.pageFiles.unsupported ? pageFiles.fingerprints : undefined;
			await deps.records.set(key, result.share.id, taken.fingerprint, artifactShareUrl(result.share), shareAccess(result.share), served, isSharePage(located.name) ? { pageSha256: taken.sha256, uploadedSha256: upload.sha256 } : undefined);
			contents.published(hostContent(file, { ...expected, fingerprint: taken.fingerprint }), taken);
			return { status: "published", share: result.share, replaced: result.replaced, ...(outcome ? { pageFiles: outcome } : {}) };
		} finally {
			// Each copy is removed on its own, and a failed removal never undoes a
			// publish: a copy left behind is cleared when the app next starts.
			for (const copy of [snapshot, ...fileSnapshots]) {
				if (copy) await fs.rm(copy.path, { force: true }).catch(() => undefined);
			}
		}
	};

	const inspectCanvas = async (file: CloudCanvasShareFile, linkOnly = false): Promise<CloudShareInspection> => {
		const key = canvasRecordKey(file.baseUrl, file.sessionId);
		const shareId = await deps.records.get(key);
		if (linkOnly) {
			return {
				name: CANVAS_SHARE_NAME,
				unsupported: false,
				fingerprint: "",
				...(shareId ? { shareId } : {}),
			};
		}
		const doc = await readCanvasForShare(deps.daemonDataDir(), file.sessionId);
		const publishedFingerprint = shareId ? await deps.records.publishedFingerprint(key) : undefined;
		return {
			name: CANVAS_SHARE_NAME,
			unsupported: false,
			fingerprint: doc.fingerprint,
			...(shareId ? { shareId } : {}),
			...(publishedFingerprint ? { publishedFingerprint } : {}),
		};
	};

	const publishCanvas = async (file: CloudCanvasShareFile, sender: IpcMainInvokeEvent["sender"], controller: AbortController): Promise<CloudSharePublishResult> => {
		if (!(await deps.getToken())) return { status: "signed_out" };
		const key = canvasRecordKey(file.baseUrl, file.sessionId);
		const shareId = await deps.records.get(key);
		const progress = (sentBytes: number, totalBytes: number) => {
			if (!sender.isDestroyed()) sender.send(CLOUD_SHARE_PROGRESS_CHANNEL, { sessionId: file.sessionId, path: file.path, sentBytes, totalBytes });
		};
		const changed = async (): Promise<CloudSharePublishResult> => {
			const now = await readCanvasForShare(deps.daemonDataDir(), file.sessionId);
			return {
				status: "changed",
				inspection: {
					name: CANVAS_SHARE_NAME,
					unsupported: false,
					fingerprint: now.fingerprint,
					...(shareId ? { shareId } : {}),
				},
			};
		};
		const doc = await readCanvasForShare(deps.daemonDataDir(), file.sessionId);
		if (!file.fingerprint || !sameShareFingerprint(doc.fingerprint, file.fingerprint)) return await changed();
		let frameFiles: Awaited<ReturnType<typeof resolveCanvasFrameFiles>>;
		try {
			frameFiles = await resolveCanvasFrameFiles(doc);
		} catch (error) {
			const missing = (error instanceof CloudShareError && error.code === "file_missing")
				|| (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
			if (missing) {
				const latest = await readCanvasForShare(deps.daemonDataDir(), file.sessionId);
				if (!sameShareFingerprint(latest.fingerprint, doc.fingerprint)) {
					return {
						status: "changed",
						inspection: {
							name: CANVAS_SHARE_NAME,
							unsupported: false,
							fingerprint: latest.fingerprint,
							...(shareId ? { shareId } : {}),
						},
					};
				}
				throw error instanceof CloudShareError ? error : new CloudShareError("file_missing", "A canvas frame is no longer available.");
			}
			throw error;
		}
		const manifest = buildSharedCanvasManifest(doc);
		const scanHtml = canvasFrameScanHtml(doc.frames);
		const manifestBytes = Buffer.byteLength(JSON.stringify(manifest), "utf8");
		const framesBytes = frameFiles.reduce((sum, entry) => sum + entry.file.size, 0);
		await ensureSnapshotRoom(deps.snapshotDir(), manifestBytes + framesBytes);
		let snapshot: ShareSnapshot | undefined;
		const fileSnapshots: ShareSnapshot[] = [];
		try {
			snapshot = await writeCanvasManifestSnapshot(manifest, deps.snapshotDir(), doc.fingerprint);
			if (controller.signal.aborted) return { status: "cancelled" };
			let copied = snapshot.size;
			let total = (snapshot.size + framesBytes) * 2;
			const copiedBytes = new Array<number>(frameFiles.length).fill(0);
			const snapshots = new Array<ShareSnapshot | undefined>(frameFiles.length);
			const base = copied;
			const report = () => progress(base + copiedBytes.reduce((sum, bytes) => sum + bytes, 0), total);
			let next = 0;
			let sourceChanged = false;
			let failed = false;
			const worker = async () => {
				while (!failed && !sourceChanged && !controller.signal.aborted && next < frameFiles.length) {
					const index = next++;
					const entry = frameFiles[index];
					try {
						const copy = await snapshotShareFile(entry.file, deps.snapshotDir(), {
							signal: controller.signal,
							onProgress: (bytes) => { copiedBytes[index] = Math.min(bytes, entry.file.size); report(); },
						});
						fileSnapshots.push(copy);
						snapshots[index] = copy;
					} catch (error) {
						if (sourceFileGone(error, entry.file.realPath)) {
							sourceChanged = true;
							return;
						}
						failed = true;
						throw error;
					}
					copiedBytes[index] = entry.file.size;
				}
			};
			const settled = await Promise.allSettled(Array.from({ length: Math.min(PAGE_FILE_SNAPSHOTS, frameFiles.length) }, worker));
			const failure = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
			if (failure) throw failure.reason;
			if (controller.signal.aborted) return { status: "cancelled" };
			if (sourceChanged) return await changed();

			const byRelativePath = new Map(frameFiles.map((entry) => [entry.file.relativePath, entry.file]));
			const snapshotByRelativePath = new Map<string, ShareSnapshot>();
			frameFiles.forEach((entry, index) => {
				const copy = snapshots[index];
				if (copy) snapshotByRelativePath.set(entry.file.relativePath, copy);
			});

			const features = pageFeaturesOnce(deps, file.baseUrl, controller.signal);
			const found = await findPageFiles(
				CANVAS_SHARE_PATH,
				scanHtml,
				async (relative) => {
					const resolved = byRelativePath.get(relative);
					if (!resolved) throw new CloudShareError("file_missing", "The file is no longer available.");
					return resolved;
				},
				async (entry, limit) => {
					const copy = snapshotByRelativePath.get(entry.relativePath);
					if (!copy || copy.size > limit) return null;
					return { text: await fs.readFile(copy.path, "utf8") };
				},
				pageFileOptions(features, controller.signal),
			);
			if (controller.signal.aborted) return { status: "cancelled" };

			const files: PageFileSnapshot[] = [];
			const referenced = new Map<string, string>();
			for (const used of found.files) {
				const copy = snapshotByRelativePath.get(used.referencedPath);
				if (!copy) continue;
				files.push({ path: used.path, snapshot: copy });
				referenced.set(used.path, used.referencedPath);
			}

			const pageFiles: PageFilesTaken = {
				files,
				skipped: [...found.skipped],
				referenced,
			};
			const libraries = await copyPageLibraries(
				{ relativePath: CANVAS_SHARE_PATH, html: scanHtml, snapshot, external: found.external, importMaps: found.importMaps },
				pageFiles,
				features,
				{ snapshotDir: deps.snapshotDir(), ...(deps.fetchLibrary ? { fetcher: deps.fetchLibrary } : {}), signal: controller.signal, made: fileSnapshots },
			);
			if (controller.signal.aborted) return { status: "cancelled" };

			const upload = libraries.page;
			copied = base + files.reduce((sum, used) => sum + used.snapshot.size, 0) + libraries.bytes;
			total = copied + upload.size + pageFiles.files.reduce((sum, used) => sum + used.snapshot.size, 0);
			const result = await uploadShare(deps, {
				baseUrl: file.baseUrl,
				snapshot: upload,
				name: CANVAS_SHARE_NAME,
				project: file.projectId,
				feature: `${file.sessionId}/canvas`,
				shareId: file.shareId,
				access: file.access,
				emails: file.emails,
				page: {
					files: pageFiles.files,
					batches: await pageFilesInBatches(features, pageFiles.files.length, Boolean(file.shareId)),
					requireFiles: true,
				},
			}, (sentBytes) => progress(copied + sentBytes, total), controller.signal);
			const outcome = pageFilesOutcome(pageFiles, result.pageFiles);
			await deps.records.set(key, result.share.id, doc.fingerprint, artifactShareUrl(result.share), shareAccess(result.share));
			return { status: "published", share: result.share, replaced: result.replaced, ...(outcome ? { pageFiles: outcome } : {}) };
		} finally {
			for (const copy of [snapshot, ...fileSnapshots]) {
				if (copy) await fs.rm(copy.path, { force: true }).catch(() => undefined);
			}
		}
	};

	// What the panel and the Publish button show: the file's link, whether the
	// file changed since it was published there, and the fingerprint a publish
	// names. Read from this computer's record and the file's metadata (a cloud
	// file's listed SHA-256): the file itself is never read.
	// linkOnly reads the link alone, for a delete that unpublishes it: whether
	// the page's files changed is not looked up. published also compares the
	// file's bytes with what its link serves.
	deps.ipcMain.handle("cloudShare:inspect", async (event, value: unknown, options?: unknown): Promise<CloudShareInspection> => {
		requireMainFrame(event);
		const file = shareFileArgument(value);
		const linkOnly = (options as { linkOnly?: unknown } | undefined)?.linkOnly === true;
		const published = publishedContentArgument(options);
		if (isCloudFile(file)) return inspectCloudFile(file, false, linkOnly, published);
		if (isHostFile(file)) return inspectHostFile(file, linkOnly, published);
		if (isCanvasFile(file)) return inspectCanvas(file, linkOnly);
		const resolved = await resolveShareFile(deps.daemonDataDir(), file.sessionId, file.path);
		const key = await recordKey(deps.records, file.baseUrl, file.sessionId, resolved.relativePath, file.artifactId);
		const shareId = await deps.records.get(key);
		const publishedFingerprint = shareId ? await deps.records.publishedFingerprint(key) : undefined;
		const pageFiles = (shareId || published) && !linkOnly ? await deps.records.publishedPageFiles(key) : undefined;
		const fingerprint = await statShareFile(resolved);
		return {
			name: resolved.name,
			size: resolved.size,
			unsupported: isUnplayableShareVideo(resolved.name),
			fingerprint,
			...(published ? await contents.matches(published, localContent(resolved, fingerprint), await deps.records.publishedPage(key), () => hashShareFile(resolved, AbortSignal.timeout(HOST_SHARE_TIMEOUTS.download))) : {}),
			...(shareId ? { shareId } : {}),
			...(publishedFingerprint ? { publishedFingerprint } : {}),
			...(await pageFilesNow(pageFiles, (recorded) => pageFilesChanged(deps.daemonDataDir(), file.sessionId, recorded))),
		};
	});

	deps.ipcMain.handle("cloudShare:available", async (_event, value: unknown): Promise<boolean | null> =>
		shareLinksAvailable(deps, baseUrlArgument(value)));

	deps.ipcMain.handle("cloudShare:list", async (_event, value: unknown): Promise<CloudShareLinks> => {
		const baseUrl = baseUrlArgument(value);
		// A write made while the list was in flight wins over the older list.
		const since = await deps.records.generation();
		const links = await listShareLinks(deps, baseUrl).catch((error: unknown) => {
			if ((error instanceof CloudShareError && error.code === "timeout" && error.status === 0) || (!(error instanceof CloudShareError) && isUnreachableFetchError(chromiumFetchError(error)))) {
				throw new ExpectedIpcError((error as Error).message, { cause: error });
			}
			throw error;
		});
		await deps.records.syncLinks(baseUrl, links.shares, since);
		return links;
	});

	// The links this computer published remote hosts' files to. Their daemons
	// have no copy of the records, so the renderer marks their files from these.
	deps.ipcMain.handle("cloudShare:hostLinks", async (_event, value: unknown): Promise<HostShareLink[]> =>
		hostShareLinks(await deps.records.list(), baseUrlArgument(value)));

	deps.ipcMain.handle("cloudShare:canvasLinks", async (_event, value: unknown): Promise<string[]> =>
		canvasShareSessionIds(await deps.records.list(), baseUrlArgument(value)));

	deps.ipcMain.handle("cloudShare:unpublish", async (event, value: unknown): Promise<void> => {
		requireMainFrame(event);
		const shareId = shareIdArgument(value);
		await unpublishShareLink(deps, baseUrlArgument(value), shareId);
		await deps.records.forgetShare(shareId);
	});

	// Who a published link opens for. Like publishing, only the app's own
	// window may change it: making a link public is the person's decision.
	deps.ipcMain.handle("cloudShare:setAccess", async (event, value: unknown): Promise<CloudShareLink> => {
		requireMainFrame(event);
		const access = accessArgument((value as { access?: unknown } | null)?.access);
		if (!access) throw new CloudShareError("invalid_request", "Not who a link opens for.");
		const share = await setShareLinkAccess(deps, baseUrlArgument(value), shareIdArgument(value), access);
		// The daemon serves the artifact's access from the record, so every list marks it at once.
		await deps.records.setAccess(share.id, shareAccess(share));
		return share;
	});

	deps.ipcMain.handle("cloudShare:grants", async (_event, value: unknown): Promise<CloudShareGrants> =>
		listShareGrants(deps, baseUrlArgument(value), shareIdArgument(value)));

	deps.ipcMain.handle("cloudShare:invite", async (event, value: unknown): Promise<CloudShareGrants> => {
		requireMainFrame(event);
		const invite = inviteArgument(value);
		if ((invite.emails?.length ?? 0) === 0 && (invite.teamIds?.length ?? 0) === 0 && !invite.workspace) {
			throw new CloudShareError("invalid_request", "Not a list of emails.");
		}
		return inviteShareGrants(deps, baseUrlArgument(value), shareIdArgument(value), invite);
	});

	deps.ipcMain.handle("cloudShare:removeGrant", async (event, value: unknown): Promise<void> => {
		requireMainFrame(event);
		const grantId = (value as { grantId?: unknown } | null)?.grantId;
		if (typeof grantId !== "string") throw new CloudShareError("invalid_request", "Not someone the link is shared with.");
		await removeShareGrant(deps, baseUrlArgument(value), shareIdArgument(value), grantId);
	});

	deps.ipcMain.handle("cloudShare:cancel", (event) => {
		inFlight.get(event.sender.id)?.abort();
	});

	deps.ipcMain.handle("cloudShare:publish", async (event, value: unknown): Promise<CloudSharePublishResult> => {
		requireMainFrame(event);
		const file = shareFileArgument(value);
		const sender = event.sender;
		if (inFlight.has(sender.id)) return { status: "error", message: "Another file is being shared." };
		// Hold the window's slot before anything waits, so a second Publish
		// is refused rather than racing this one.
		const controller = new AbortController();
		inFlight.set(sender.id, controller);
		if (isCloudFile(file)) {
			try {
				return await publishCloudFile(file);
			} catch (error) {
				return refusal(error);
			} finally {
				inFlight.delete(sender.id);
			}
		}
		if (isHostFile(file)) {
			try {
				return await publishHostFile(file, sender, controller);
			} catch (error) {
				if (controller.signal.aborted) return { status: "cancelled" };
				return refusal(error);
			} finally {
				inFlight.delete(sender.id);
			}
		}
		if (isCanvasFile(file)) {
			try {
				return await publishCanvas(file, sender, controller);
			} catch (error) {
				if (controller.signal.aborted) return { status: "cancelled" };
				return refusal(error);
			} finally {
				inFlight.delete(sender.id);
			}
		}
		let snapshot: ShareSnapshot | undefined;
		const fileSnapshots: ShareSnapshot[] = [];
		try {
			const resolved = await resolveShareFile(deps.daemonDataDir(), file.sessionId, file.path);
			if (isUnplayableShareVideo(resolved.name)) return { status: "unsupported", message: UNPLAYABLE_VIDEO_MESSAGE };
			if (!(await deps.getToken())) return { status: "signed_out" };
			const progress = (sentBytes: number, totalBytes: number) => {
				if (!sender.isDestroyed()) sender.send(CLOUD_SHARE_PROGRESS_CHANNEL, { sessionId: file.sessionId, path: file.path, sentBytes, totalBytes });
			};
			const key = await recordKey(deps.records, file.baseUrl, file.sessionId, resolved.relativePath, file.artifactId);
			const shareId = await deps.records.get(key);
			// The file as it is now, for the panel to show and publish again.
			const changed = async (): Promise<CloudSharePublishResult> => {
				const now = await fs.stat(resolved.realPath);
				return {
					status: "changed",
					inspection: {
						name: resolved.name,
						size: now.size,
						unsupported: false,
						fingerprint: shareFileFingerprint(now),
						...(shareId ? { shareId } : {}),
					},
				};
			};
			// An HTML page's files go with it. They are found before it is
			// copied, so the progress knows every byte from the start. A page
			// rewritten after this is refused below, as any changed file is, so
			// what is found is what the copy uses.
			const features = pageFeaturesOnce(deps, file.baseUrl, controller.signal);
			const html = isSharePage(resolved.name) ? await readShareFileText(resolved, MAX_SCANNED_PAGE) : null;
			const found = html === null ? undefined : await collectPageFiles(deps.daemonDataDir(), file.sessionId, resolved.relativePath, html, pageFileOptions(features, controller.signal));
			if (controller.signal.aborted) return { status: "cancelled" };
			// Preparing the snapshots is the first half of the progress, uploading them the second.
			const filesSize = found?.files.reduce((sum, used) => sum + used.file.size, 0) ?? 0;
			let total = (resolved.size + filesSize) * 2;
			// Several copies are made at once: they must all fit, with the page.
			if (found && found.files.length > 0) await ensureSnapshotRoom(deps.snapshotDir(), resolved.size + filesSize);
			try {
				snapshot = await snapshotShareFile(resolved, deps.snapshotDir(), {
					signal: controller.signal,
					onProgress: (copied) => progress(copied, total),
				});
			} catch (error) {
				// Written to while it was copied: nothing is published, and the newest version is offered.
				if (error instanceof CloudShareError && error.code === "source_changed") return await changed();
				throw error;
			}
			const taken = snapshot;
			// Publish only the file as the panel showed it: one rewritten since is offered again.
			if (!file.fingerprint || !sameShareFingerprint(taken.fingerprint, file.fingerprint)) return await changed();
			if (controller.signal.aborted) return { status: "cancelled" };
			let copied = taken.size;
			// The page as uploaded: rewritten to load the copies of its libraries, if any.
			let upload = taken;
			let pageFiles: (PageFilesTaken & { fingerprints: Record<string, string> }) | undefined;
			if (found) {
				const files: PageFileSnapshot[] = [];
				const skipped = [...found.skipped];
				// What each file held as it was copied, and what was missing, so a later change shows.
				const fingerprints: Record<string, string> = {};
				// Which file the page names by each included path.
				const referenced = new Map<string, string>();
				for (const skip of found.skipped) if (skip.relativePath) fingerprints[skip.relativePath] = "";
				// A few are copied at once; progress is the bytes of every one so far.
				const results = new Array<ShareSnapshot | "missing" | undefined>(found.files.length);
				const copiedBytes = new Array<number>(found.files.length).fill(0);
				const base = copied;
				const report = () => progress(base + copiedBytes.reduce((sum, bytes) => sum + bytes, 0), total);
				let next = 0;
				let stopped = false;
				let rewritten = false;
				const worker = async () => {
					while (!stopped && !controller.signal.aborted && next < found.files.length) {
						const index = next++;
						const used = found.files[index];
						try {
							const copy = await snapshotShareFile(used.file, deps.snapshotDir(), {
								signal: controller.signal,
								// A file that grew since it was looked up counts no more than it was, so progress never passes the total.
								onProgress: (bytes) => { copiedBytes[index] = Math.min(bytes, used.file.size); report(); },
							});
							fileSnapshots.push(copy);
							results[index] = copy;
							// Rewritten since it was read, its copy may use files that were not looked for: nothing is published, and it is offered again.
							if (used.scannedFingerprint !== undefined && (!sameShareFingerprint(used.scannedFingerprint, copy.fingerprint) || (used.scannedSha256 !== undefined && used.scannedSha256 !== copy.sha256))) {
								rewritten = true;
								stopped = true;
							}
						} catch (error) {
							// A file gone or rewritten while it was copied is left out, not the page.
							if (!sourceFileGone(error, used.file.realPath)) {
								stopped = true;
								throw error;
							}
							results[index] = "missing";
						}
						copiedBytes[index] = used.file.size;
					}
				};
				// Every copy settles before a failure is thrown, so each one made is cleaned up.
				const settled = await Promise.allSettled(Array.from({ length: Math.min(PAGE_FILE_SNAPSHOTS, found.files.length) }, worker));
				const failure = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
				if (failure) throw failure.reason;
				if (controller.signal.aborted) return { status: "cancelled" };
				if (rewritten) return await changed();
				// In the page's order, as it found them.
				found.files.forEach((used, index) => {
					const result = results[index];
					if (result === undefined) return;
					if (result === "missing") {
						skipped.push({ reference: used.path, reason: "missing", relativePath: used.referencedPath });
						fingerprints[used.referencedPath] = "";
						return;
					}
					files.push({ path: used.path, snapshot: result });
					referenced.set(used.path, used.referencedPath);
					fingerprints[used.referencedPath] = pageFileVersion(used.file, result.fingerprint);
				});
				copied = base + filesSize;
				// What went beyond the page's folder, of what was copied.
				const copiedPaths = new Set(referenced.values());
				const outside = found.outside.filter((used) => copiedPaths.has(used.referencedPath));
				pageFiles = { files, skipped, fingerprints, referenced, outside, limitedVideos: await limitedVideos(files), ...(found.entryPath ? { entryPath: found.entryPath } : {}) };
				// What it loads from CDNs is copied in, and it and its files rewritten to load the copies.
				const libraries = await copyPageLibraries({ relativePath: resolved.relativePath, html: html ?? "", snapshot: taken, external: found.external, importMaps: found.importMaps }, pageFiles, features, {
					snapshotDir: deps.snapshotDir(), ...(deps.fetchLibrary ? { fetcher: deps.fetchLibrary } : {}), signal: controller.signal, made: fileSnapshots,
				});
				if (controller.signal.aborted) return { status: "cancelled" };
				upload = libraries.page;
				// Preparing is every copy made; uploading, the page and its files as they go, copies included.
				copied += libraries.bytes;
				total = copied + upload.size + pageFiles.files.reduce((sum, used) => sum + used.snapshot.size, 0);
			}
			// The document is the file's path in its session's artifacts, in its project.
			const folder = path.posix.dirname(resolved.relativePath);
			const result = await uploadShare(deps, {
				baseUrl: file.baseUrl,
				snapshot: upload,
				name: resolved.name,
				project: file.projectId,
				feature: folder === "." ? file.sessionId : `${file.sessionId}/${folder}`,
				shareId: file.shareId,
				access: file.access,
				emails: file.emails,
				...(pageFiles ? { page: { files: pageFiles.files, batches: await pageFilesInBatches(features, pageFiles.files.length, Boolean(file.shareId)), ...(pageFiles.entryPath ? { entryPath: pageFiles.entryPath } : {}) } }
					// A page too large to look in is published alone: a link that served its files serves none now.
					: isSharePage(resolved.name) && file.shareId ? { page: { files: [] } } : {}),
			}, (sentBytes) => progress(copied + sentBytes, total), controller.signal);
			// A video refused now is offered again once the control plane takes it.
			const outcome = pageFiles ? pageFilesOutcome(pageFiles, result.pageFiles, (relativePath) => { pageFiles.fingerprints[relativePath] = ""; }) : isSharePage(resolved.name) ? UNSCANNED_PAGE_FILES : undefined;
			// The link serves the page's files only when the control plane took them.
			const served = pageFiles && result.pageFiles && !result.pageFiles.unsupported ? pageFiles.fingerprints : undefined;
			await deps.records.set(key, result.share.id, taken.fingerprint, artifactShareUrl(result.share), shareAccess(result.share), served, isSharePage(resolved.name) ? { pageSha256: taken.sha256, uploadedSha256: upload.sha256 } : undefined);
			contents.published(localContent(resolved, taken.fingerprint), taken);
			return { status: "published", share: result.share, replaced: result.replaced, ...(outcome ? { pageFiles: outcome } : {}) };
		} catch (error) {
			if (controller.signal.aborted) return { status: "cancelled" };
			return refusal(error);
		} finally {
			inFlight.delete(sender.id);
			// Each copy is removed on its own, and a failed removal never undoes a
			// publish: a copy left behind is cleared when the app next starts.
			for (const copy of [snapshot, ...fileSnapshots]) {
				if (copy) await fs.rm(copy.path, { force: true }).catch(() => undefined);
			}
		}
	});
}
