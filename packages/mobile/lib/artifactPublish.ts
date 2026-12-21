import type { ArtifactSnapshot } from "./api";
import { formatArtifactSize } from "./artifacts";
import { formatVersionTime } from "./artifactVersions";
import { pageFileReferences, servedPath } from "../../shared/artifacts/page-files";
import { AoError } from "../../shared/telemetry/ao-error";
import { CloudError } from "./cloud/errors";
import type {
	CloudArtifactShare,
	CloudArtifactShareAccess,
	CloudArtifactShareCompletedPart,
	CloudArtifactSharePresignedPart,
	CloudArtifactSharePublishResult,
	CloudArtifactShareUpload,
	CloudSessionShareFile,
} from "./cloud/types";

// Publishing a machine's artifact as a share link from the phone. The work is
// split so the phone moves no file bytes and hashes nothing, and the machine
// never holds the person's Cloud sign-in:
//
//   machine: prepares a snapshot (copy + hash), hashes its parts, and PUTs them
//            to the presigned storage URLs it is handed;
//   phone:   starts the upload, presigns each part, and finalizes the link,
//            each with the person's own sign-in, after a tap on Publish.
//
// A presigned URL writes one part of one pending upload and storage checks
// the part's SHA-256 against the one signed; none of them can make a link go
// live. Only finalizing does, and only the phone can.

/** The Cloud calls publishing makes; the phone's CloudClient. */
export type PublishCloud = {
	startArtifactShareUpload(input: { name: string; size: number; sha256: string; project?: string; feature?: string; shareId?: string }, signal?: AbortSignal): Promise<CloudArtifactShareUpload>;
	startArtifactShareFileUpload(input: { uploadToken: string; path: string; size: number; sha256: string }, signal?: AbortSignal): Promise<CloudArtifactShareUpload>;
	presignArtifactShareParts(input: { uploadToken: string; parts: Array<{ partNumber: number; sha256: string }> }, signal?: AbortSignal): Promise<{ parts: CloudArtifactSharePresignedPart[] }>;
	completeArtifactShareFileUpload(input: { uploadToken: string; parts: CloudArtifactShareCompletedPart[] }, signal?: AbortSignal): Promise<{ fileToken: string }>;
	finalizeArtifactShare(input: { uploadToken: string; parts: CloudArtifactShareCompletedPart[]; access?: CloudArtifactShareAccess; files?: Array<{ fileToken: string }> }, signal?: AbortSignal): Promise<CloudArtifactSharePublishResult>;
	abortArtifactShareUpload(uploadToken: string): Promise<void>;
};

/** The machine's snapshot calls, bound to one snapshot. */
export type PublishMachine = {
	partHashes(file: string, partSize: number, signal?: AbortSignal): Promise<Array<{ partNumber: number; sha256: string }>>;
	upload(file: string, parts: CloudArtifactSharePresignedPart[], signal?: AbortSignal): Promise<ArtifactSnapshot>;
	get(signal?: AbortSignal): Promise<ArtifactSnapshot>;
};

export type PublishProgress = { sentBytes: number; totalBytes: number };

export type PublishOutcome = CloudArtifactSharePublishResult & {
	/** For an HTML page: how many of its files the link serves, and how many were left out. */
	pageFiles?: { included: number; skipped: number };
};

/** Parts presigned per request (the desktop's batch); a URL may expire before a long upload ends. */
const PRESIGN_BATCH = 8;
const POLL_MS = 400;

export function isSharePage(name: string): boolean {
	return /\.html?$/i.test(name);
}

/**
 * The document a link serves, as the desktop names it: the session's project,
 * the session (and the folder the file is in), and the file's name. Publishing
 * the same document again from either app updates its one link.
 */
export function shareDocument(projectId: string, sessionId: string, path: string): { project: string; feature: string } {
	const slash = path.lastIndexOf("/");
	const folder = slash > 0 ? path.slice(0, slash) : "";
	return { project: projectId, feature: folder ? `${sessionId}/${folder}` : sessionId };
}

function abortError(): Error {
	return Object.assign(new AoError("SHARE_CANCELLED", "Sharing was cancelled."), { name: "AbortError" });
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(abortError());
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", stop);
			resolve();
		}, ms);
		const stop = () => {
			clearTimeout(timer);
			reject(abortError());
		};
		signal?.addEventListener("abort", stop, { once: true });
	});
}

/**
 * Sends one file of the snapshot under `upload`: the machine hashes it in the
 * upload's parts, the phone presigns them in batches, and the machine PUTs
 * each batch. A failed part is presigned and sent once more before giving up.
 */
async function sendFile(
	cloud: PublishCloud,
	machine: PublishMachine,
	file: string,
	upload: CloudArtifactShareUpload,
	onProgress: ((progress: PublishProgress) => void) | undefined,
	signal: AbortSignal | undefined,
): Promise<CloudArtifactShareCompletedPart[]> {
	const hashes = await machine.partHashes(file, upload.partSize, signal);
	if (hashes.length !== upload.partCount) throw new AoError("SHARE_PART_COUNT_MISMATCH", "The machine split this file differently from the upload. Try again.");
	const completed: CloudArtifactShareCompletedPart[] = [];
	for (let first = 0; first < hashes.length; first += PRESIGN_BATCH) {
		const batch = hashes.slice(first, first + PRESIGN_BATCH);
		let pending = batch;
		for (let attempt = 0; pending.length; attempt++) {
			const { parts } = await cloud.presignArtifactShareParts({ uploadToken: upload.uploadToken, parts: pending }, signal);
			await machine.upload(file, parts, signal);
			const numbers = new Set(pending.map((part) => part.partNumber));
			let states: ArtifactSnapshot["uploads"][number]["parts"] = [];
			for (;;) {
				await wait(POLL_MS, signal);
				const snapshot = await machine.get(signal);
				onProgress?.({ sentBytes: snapshot.sentBytes, totalBytes: snapshot.totalBytes });
				states = snapshot.uploads.find((entry) => entry.file === file)?.parts.filter((part) => numbers.has(part.partNumber)) ?? [];
				if (states.length === numbers.size && states.every((part) => part.state === "done" || part.state === "failed")) break;
			}
			const failed = states.filter((part) => part.state === "failed");
			for (const part of states) {
				if (part.state !== "done" || !part.etag) continue;
				const signed = batch.find((hash) => hash.partNumber === part.partNumber)!;
				completed.push({ partNumber: part.partNumber, sha256: signed.sha256, etag: part.etag });
			}
			if (!failed.length) break;
			if (attempt >= 1) throw new AoError("SHARE_PART_UPLOAD_FAILED", `Uploading this file failed: ${failed[0]?.error ?? "storage refused a part"}.`);
			pending = batch.filter((hash) => failed.some((part) => part.partNumber === hash.partNumber));
		}
	}
	return completed.sort((a, b) => a.partNumber - b.partNumber);
}

/** Why the control plane left a page's file out, rather than failing the publish. */
function skipsPageFile(error: unknown): boolean {
	return error instanceof CloudError && (error.status === 413 || error.status === 415);
}

/**
 * Publishes a prepared machine snapshot as a share link. `shareId` updates
 * that link; `access` is sent only where the control plane offers private
 * links. Anything that fails before the link is finalized discards the upload.
 */
export async function publishMachineSnapshot(
	cloud: PublishCloud,
	machine: PublishMachine,
	input: {
		snapshot: ArtifactSnapshot;
		document: { project: string; feature: string };
		shareId?: string;
		access?: CloudArtifactShareAccess;
		onProgress?: (progress: PublishProgress) => void;
		signal?: AbortSignal;
	},
): Promise<PublishOutcome> {
	const { snapshot, signal, onProgress } = input;
	const start = await cloud.startArtifactShareUpload({
		name: snapshot.name,
		size: snapshot.size,
		sha256: snapshot.sha256,
		project: input.document.project,
		feature: input.document.feature,
		...(input.shareId ? { shareId: input.shareId } : {}),
	}, signal);
	try {
		const page = isSharePage(snapshot.name);
		// Null once the control plane says it predates a page's files: the page goes alone.
		let fileTokens: string[] | null = page ? [] : null;
		// A page with no files still names an empty list, which drops files an
		// earlier version had, but only where the control plane takes one: it
		// refuses fields it doesn't know. A request it refuses either way says
		// which, as on the desktop: an unknown route (404) or a path it checks (400).
		if (page && snapshot.files.length === 0) {
			try {
				await cloud.startArtifactShareFileUpload({ uploadToken: start.uploadToken, path: "", size: 0, sha256: "0".repeat(64) }, signal);
			} catch (error) {
				if (error instanceof CloudError && error.status === 404) fileTokens = null;
				else if (!(error instanceof CloudError && error.status === 400)) throw error;
			}
		}
		let refused = 0;
		for (const file of page ? snapshot.files : []) {
			let fileUpload: CloudArtifactShareUpload;
			try {
				fileUpload = await cloud.startArtifactShareFileUpload({ uploadToken: start.uploadToken, path: file.path, size: file.size, sha256: file.sha256 }, signal);
			} catch (error) {
				if (error instanceof CloudError && error.status === 404) {
					fileTokens = null;
					break;
				}
				if (skipsPageFile(error)) {
					refused += 1;
					continue;
				}
				throw error;
			}
			const parts = await sendFile(cloud, machine, file.path, fileUpload, onProgress, signal);
			const { fileToken } = await cloud.completeArtifactShareFileUpload({ uploadToken: fileUpload.uploadToken, parts }, signal);
			fileTokens?.push(fileToken);
		}
		const parts = await sendFile(cloud, machine, "", start, onProgress, signal);
		const result = await cloud.finalizeArtifactShare({
			uploadToken: start.uploadToken,
			parts,
			...(input.access ? { access: input.access } : {}),
			...(fileTokens ? { files: fileTokens.map((fileToken) => ({ fileToken })) } : {}),
		}, signal);
		if (!page) return result;
		const included = fileTokens?.length ?? 0;
		return { ...result, pageFiles: { included, skipped: snapshot.skipped.length + refused + (fileTokens ? 0 : snapshot.files.length) } };
	} catch (error) {
		// Never finalized: discard the parts. Aborting after a failed finalize is harmless.
		await cloud.abortArtifactShareUpload(start.uploadToken).catch(() => undefined);
		throw error;
	}
}

/** The most files a link serves beside its page (the control plane's limit). */
const MAX_PAGE_FILES = 200;

/**
 * The files a Cloud session's page uses, found in its markup and the
 * session's artifact list, as the desktop finds them: each inside the page's
 * folder, bound to the version listed (one committed again since is left out
 * by Cloud). `skipped` counts the references that can't go with the page.
 */
export function cloudPageFiles(pagePath: string, html: string, listed: ReadonlyArray<{ path: string; sha256?: string }>): { files: CloudSessionShareFile[]; skipped: number; missing: string[] } {
	const slash = pagePath.lastIndexOf("/");
	const folder = slash < 0 ? "" : pagePath.slice(0, slash + 1);
	const byPath = new Map(listed.map((file) => [file.path, file]));
	const files: CloudSessionShareFile[] = [];
	/** Served paths of files the page names that the session doesn't list. */
	const missing: string[] = [];
	const seen = new Set<string>();
	let skipped = 0;
	for (const { url, svgUse } of pageFileReferences(html)) {
		const served = servedPath(url);
		// A fragment, or an external or data URL: nothing of the page's to send.
		if (served === null) continue;
		const key = "path" in served ? `${svgUse ? "use" : "path"}:${served.path}` : `ref:${url}`;
		if (seen.has(key)) continue;
		seen.add(key);
		// A shared page is sandboxed, so an SVG <use> of another file's symbol never loads.
		if (!("path" in served) || svgUse) {
			skipped += 1;
			continue;
		}
		const artifactPath = folder + served.path;
		if (artifactPath === pagePath) continue;
		const sha256 = byPath.get(artifactPath)?.sha256;
		if (!sha256 || files.length >= MAX_PAGE_FILES) {
			if (!sha256) missing.push(served.path);
			skipped += 1;
			continue;
		}
		files.push({ path: served.path, artifactPath, sha256 });
	}
	return { files, skipped, missing };
}

/**
 * The link a publish made although it reported failing: Cloud may commit a
 * finalize whose answer never arrives, or one cancelled too late. Only a link
 * new since `before` (the person's list when they tapped Publish) with this
 * file's name and content counts, and only when it is the one such link.
 */
export function committedShare(before: readonly CloudArtifactShare[], after: readonly CloudArtifactShare[], file: { name: string; sha256: string }): CloudArtifactShare | undefined {
	const known = new Set(before.map((share) => share.id));
	const made = after.filter((share) => !known.has(share.id) && !share.revokedAt && share.name === file.name && share.sha256 === file.sha256);
	return made.length === 1 ? made[0] : undefined;
}

/** A link's address to give people: its viewer page (a private link's content URL never opens). */
export function shareLinkUrl(share: Pick<CloudArtifactShare, "viewerUrl" | "contentUrl">): string {
	return share.viewerUrl ?? share.contentUrl;
}

/**
 * The person's active link for a machine's file, or none. Only a link in the
 * person's own Cloud list counts: a link the phone recorded publishing
 * (`recordedShareId`), or the URL the machine reports (which the desktop
 * recorded there) when it is exactly one of those links. Anything else on the
 * machine could have written that URL, so it is never shown on its own.
 */
export function verifiedShareLink(
	shares: readonly CloudArtifactShare[],
	{ recordedShareId, machineUrl }: { recordedShareId?: string; machineUrl?: string },
): CloudArtifactShare | undefined {
	const active = shares.filter((share) => !share.revokedAt);
	if (recordedShareId) {
		const recorded = active.find((share) => share.id === recordedShareId);
		if (recorded) return recorded;
	}
	if (!machineUrl) return undefined;
	return active.find((share) => share.viewerUrl === machineUrl || share.contentUrl === machineUrl);
}

/**
 * A Cloud page's text, read from bytes that must be the version being
 * published (sha256): its files are found in that version's markup, never
 * another's sent under its hash.
 */
export async function cloudPageText(bytes: ArrayBuffer, sha256: string, digest: (bytes: ArrayBuffer) => Promise<string>): Promise<string> {
	if ((await digest(bytes)).toLowerCase() !== sha256.toLowerCase()) throw new AoError("SHARE_PAGE_CHANGED", "This page changed while it was being published. Try again.");
	return new TextDecoder().decode(bytes);
}
/**
 * The files a Cloud page was published with (published: served path to
 * SHA-256), as the session's list has them now; one gone from it has no hash.
 * While the page itself is unchanged it uses these same files.
 */
export function cloudPageFilesNow(pagePath: string, published: Record<string, string>, listed: ReadonlyArray<{ path: string; sha256?: string }>): Array<{ path: string; sha256: string }> {
	const slash = pagePath.lastIndexOf("/");
	const folder = slash < 0 ? "" : pagePath.slice(0, slash + 1);
	const byPath = new Map(listed.map((file) => [file.path, file.sha256]));
	return Object.keys(published).map((path) => ({ path, sha256: byPath.get(folder + path) ?? "" }));
}
/**
 * What a Cloud page was published with, by served path: each file's hash, and
 * "" for one it went without, named in the page but not listed (page.missing)
 * or not copied by Cloud (missingNow), as on the desktop. While such a file
 * stays absent the link is unchanged; once it is listed, Republish is offered.
 */
export function cloudPageFingerprints(page: { files: ReadonlyArray<{ path: string; sha256: string }>; missing: readonly string[] }, missingNow: readonly string[] = []): Record<string, string> {
	// A Map, so any file name (even "__proto__") becomes the record's own key.
	const fingerprints = new Map<string, string>(page.missing.map((path) => [path, ""]));
	for (const file of page.files) fingerprints.set(file.path, file.sha256);
	for (const path of missingNow) if (fingerprints.has(path)) fingerprints.set(path, "");
	return Object.fromEntries(fingerprints);
}
/** A page's files by path, each with its SHA-256: what a publish put beside the page. */
export function pageFileHashes(files: ReadonlyArray<{ path: string; sha256: string }>): Record<string, string> {
	return Object.fromEntries(files.map((file) => [file.path, file.sha256]));
}

/**
 * Whether the link serves an older version of the file, so Republish would
 * update it, as on the desktop: its content changed, it was renamed (a
 * machine's file; `name` omitted skips that check), or a file the page uses
 * changed since the phone published it (`publishedPageFiles`, unknown for a
 * link published elsewhere).
 */
export function linkOutdated(
	link: Pick<CloudArtifactShare, "name" | "sha256">,
	current: { sha256?: string; name?: string; pageFiles?: ReadonlyArray<{ path: string; sha256: string }> },
	publishedPageFiles?: Record<string, string>,
): boolean {
	if (current.sha256 && link.sha256 !== current.sha256) return true;
	if (current.name !== undefined && link.name !== current.name) return true;
	if (!publishedPageFiles || !current.pageFiles) return false;
	const now = pageFileHashes(current.pageFiles);
	return [...new Set([...Object.keys(now), ...Object.keys(publishedPageFiles)])].some((path) => now[path] !== publishedPageFiles[path]);
}

/**
 * The Share page's version rows: when the link's version went up (Cloud moves
 * a link's updatedAt only when a version is published), and, once the file
 * changed since, when it was last edited and its size then and now. An edit
 * older than the publish isn't shown: the change was a file the page uses, or
 * a rename, and the file's own time would read as older than the link's.
 */
export function shareVersionRows(
	link: Pick<CloudArtifactShare, "updatedAt" | "size"> | undefined,
	file: { updatedAt?: string; size: number },
	changed: boolean,
	now: Date = new Date(),
	locale?: string,
): { published?: string; current?: string; size: string } {
	const published = link?.updatedAt ? formatVersionTime(link.updatedAt, now, locale) || undefined : undefined;
	const editedAfter = changed && file.updatedAt && (!link?.updatedAt || Date.parse(file.updatedAt) > Date.parse(link.updatedAt));
	const current = editedAfter ? formatVersionTime(file.updatedAt!, now, locale) || undefined : undefined;
	const size = formatArtifactSize(file.size);
	const before = changed && link?.size !== undefined ? formatArtifactSize(link.size) : size;
	return {
		...(published ? { published } : {}),
		...(current ? { current } : {}),
		size: before === size ? size : `${before} → ${size}`,
	};
}

/**
 * When the version a machine's snapshot copied was last edited, from its
 * fingerprint ("<size>:<modified, Unix ms>"). The listing's time can be older:
 * the file may be edited between the list and the copy, and the copy is what
 * the link is compared with.
 */
export function snapshotEditedAt(fingerprint: string | undefined): string | undefined {
	const ms = Number(/^\d+:(\d+)$/.exec(fingerprint ?? "")?.[1]);
	return ms > 0 ? new Date(ms).toISOString() : undefined;
}
