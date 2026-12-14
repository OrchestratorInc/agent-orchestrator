/**
 * The files a shared HTML page uses: the images and other files it refers to
 * by relative path, which its share link serves beside it, each at the path
 * the browser asks for once it resolves the page's relative URL. A page is
 * served at its link's root, so "images/a.png" in the page is served at
 * /images/a.png and read from images/a.png next to the page in the session's
 * artifacts folder.
 *
 * Only files inside the page's own folder can be included: one a page
 * reaches with "..", or by an absolute path, would be asked for at another
 * path than the one it has here. Video is not included yet: the share domain
 * goes through a CDN whose terms do not allow serving video. Anything not
 * included is reported, so the person knows the shared page will miss it.
 * External URLs (http:, data: and the like) are left alone: the shared page
 * never loads them.
 */

import path from "node:path";
import { decodeHTMLAttribute } from "entities/decode";
import { isUnplayableShareVideo } from "../shared/cloud-share";
import { pageFileReferences as scanPageFileReferences, servedPath } from "../../../packages/shared/artifacts/page-files";
import { CloudShareError, resolveShareFile, type ResolvedShareFile } from "./cloud-share";

export { servedPath, type PageReference } from "../../../packages/shared/artifacts/page-files";

export function pageFileReferences(html: string) {
	return scanPageFileReferences(html, decodeHTMLAttribute);
}

/** The most files a link serves beside its own (the control plane's limit). */
export const MAX_PAGE_FILES = 200;

/**
 * The most files a page's lookups ask about, found or not: each may be a
 * request to a remote host, so a page naming thousands of missing images
 * stops here rather than asking about every one.
 */
export const MAX_PAGE_LOOKUPS = 1000;

/** Why a file the page uses is not included. */
export type PageFileSkipReason =
	/** A video the control plane refused: it does not serve videos yet. */
	| "video"
	/** A video in a format browsers do not play (isUnplayableShareVideo). */
	| "video_format"
	/** A video over the control plane's size limit. */
	| "too_large"
	/** Outside the page's folder, by "..", or an absolute path. */
	| "outside"
	/** Not a file in the session's artifacts. */
	| "missing"
	/** A path the share host keeps for itself, or that it cannot serve. */
	| "unservable"
	/** Past MAX_PAGE_FILES, or MAX_PAGE_LOOKUPS. */
	| "limit"
	/**
	 * An SVG <use> of another file's symbol: a shared page is sandboxed, so
	 * its origin is opaque and the browser never loads another file's symbol
	 * into it.
	 */
	| "svg_use"
	/**
	 * On a remote host too old to say which file a path resolves to, so it
	 * cannot be kept to the page's folder. Updating the host includes it.
	 */
	| "host_outdated";

export interface PageFile<T = ResolvedShareFile> {
	/** Where the link serves it, relative to its root. */
	path: string;
	/**
	 * The path the page names it by in the session's artifacts, before any
	 * symlink is followed: file is what it resolves to now.
	 */
	referencedPath: string;
	file: T;
}

export interface PageFileSkip {
	/** The reference as the page writes it. */
	reference: string;
	reason: PageFileSkipReason;
	/**
	 * For a missing file, or one on an outdated host, its path in the
	 * session's artifacts: a later change to it offers the page again.
	 */
	relativePath?: string;
}

/** Whether a file is shared as a page whose files go with it. */
export function isSharePage(name: string): boolean {
	return /\.html?$/i.test(name);
}

/**
 * The files the page at pageRelativePath (slash-separated, in the session's
 * artifacts, as resolveShareFile names it once symlinks are followed) uses,
 * each resolved strictly inside the page's folder, symlinks followed too, and
 * what it uses that cannot be included.
 * Each served path is listed once, in the order the page first uses it.
 */
export async function collectPageFiles(
	dataDir: string,
	sessionId: string,
	pageRelativePath: string,
	html: string,
): Promise<{ files: PageFile[]; skipped: PageFileSkip[] }> {
	return findPageFiles(pageRelativePath, html, (relative) => resolveShareFile(dataDir, sessionId, relative));
}

/** How many of a page's files are looked up at once: a remote host's are each a round trip. */
const RESOLVE_CONCURRENCY = 8;

/**
 * Why a page's file cannot be looked up, when that is about the file: it is
 * left out. Any other failure, such as a remote host that stopped answering,
 * fails the whole publish.
 */
const FILE_ERRORS: Record<string, PageFileSkipReason> = { file_missing: "missing", invalid_file: "outside", host_unsupported: "host_outdated" };

/**
 * collectPageFiles for files found by resolve, which names each by its path
 * in the session's artifacts as relativePath (a local file once its symlinks
 * are followed, a remote host's as asked for) and throws a CloudShareError
 * file_missing or invalid_file for one it cannot include.
 */
export async function findPageFiles<T extends { relativePath: string }>(
	pageRelativePath: string,
	html: string,
	resolve: (relative: string) => Promise<T>,
): Promise<{ files: PageFile<T>[]; skipped: PageFileSkip[] }> {
	const folder = path.posix.dirname(pageRelativePath);
	// In the page's order: what is skipped as written, and what is looked up.
	const found: Array<{ skip: PageFileSkip } | { reference: string; served: string; relative: string }> = [];
	const seen = new Set<string>();
	for (const { url: reference, svgUse } of pageFileReferences(html)) {
		const result = servedPath(reference);
		// A fragment alone names a symbol in the page itself, which works.
		if (result === null) continue;
		const key = "path" in result ? `${svgUse ? "use" : "path"}:${result.path}` : `ref:${reference}`;
		if (seen.has(key)) continue;
		seen.add(key);
		if ("skip" in result) {
			found.push({ skip: { reference, reason: result.skip } });
			continue;
		}
		if (svgUse) {
			found.push({ skip: { reference, reason: "svg_use" } });
			continue;
		}
		const served = result.path;
		// A playable video goes to the control plane, which may still refuse it.
		if (isUnplayableShareVideo(served)) {
			found.push({ skip: { reference, reason: "video_format" } });
			continue;
		}
		const relative = folder === "." ? served : `${folder}/${served}`;
		if (relative === pageRelativePath) continue;
		found.push({ reference, served, relative });
	}
	const lookups = found.filter((entry): entry is { reference: string; served: string; relative: string } => "relative" in entry);
	const resolved = new Map<string, T | PageFileSkipReason>();
	const inFolder = (file: T) => folder === "." || file.relativePath.startsWith(`${folder}/`);
	let next = 0;
	let failed = false;
	// Lookups stop once a link's worth of files resolved: each may be a request to a remote host.
	let includable = 0;
	const worker = async () => {
		while (!failed && includable < MAX_PAGE_FILES && next < Math.min(lookups.length, MAX_PAGE_LOOKUPS)) {
			const { relative } = lookups[next++];
			try {
				const file = await resolve(relative);
				resolved.set(relative, file);
				if (inFolder(file)) includable += 1;
			} catch (error) {
				const reason = error instanceof CloudShareError ? FILE_ERRORS[error.code] : undefined;
				if (!reason) {
					failed = true;
					throw error;
				}
				resolved.set(relative, reason);
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(RESOLVE_CONCURRENCY, lookups.length) }, worker));
	const files: PageFile<T>[] = [];
	const skipped: PageFileSkip[] = [];
	for (const entry of found) {
		if ("skip" in entry) {
			skipped.push(entry.skip);
			continue;
		}
		const { reference, served, relative } = entry;
		const file = resolved.get(relative);
		// Not looked up: a link's worth of files had already resolved, or the lookups ran out.
		if (file === undefined) {
			skipped.push({ reference, reason: "limit" });
			continue;
		}
		if (typeof file === "string") {
			skipped.push(file === "missing" || file === "host_outdated" ? { reference, reason: file, relativePath: relative } : { reference, reason: file });
			continue;
		}
		// A symlink in the page's folder may lead out of it: only what is in it goes.
		if (!inFolder(file)) {
			skipped.push({ reference, reason: "outside" });
			continue;
		}
		if (files.length >= MAX_PAGE_FILES) {
			skipped.push({ reference, reason: "limit" });
			continue;
		}
		files.push({ path: served, referencedPath: relative, file });
	}
	return { files, skipped };
}
