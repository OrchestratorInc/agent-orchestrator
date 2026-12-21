import { Directory, File, Paths } from "expo-file-system";
import { useEffect, useRef, useState } from "react";
import { inlineArtifactPage, LOCAL_PAGE_LIMITS, type ArtifactAssetLoader } from "./artifactPageInliner";
import { localAssetName, manifestStamps, MAX_PAGE_FOLDERS_BYTES, PAGE_FOLDERS_DIRECTORY, PAGE_MANIFEST, pageFolderEntry, pageManifestCurrent, parsePageManifest, STAMP_PREFIX, type PageManifest } from "./artifactPageFolderModel";
import { artifactCacheEvictions, type CachedArtifactFile } from "./artifacts";
import type { ArtifactsBackend } from "./artifactsBackend";

/**
 * An HTML artifact page kept on the phone with the files it links beside it,
 * for the viewer: the web view loads the page from its folder and its images
 * and media from the copies there, by themselves. Nothing the page links is
 * ever held as text in the app. Writing them into the page as `data:` URIs
 * made a page of screenshots and a video tens of megabytes of text, copied
 * several times over on its way into the web view (the Android one as UTF-16
 * Java strings), and the app ran out of memory and closed; the desktop never
 * had that problem because its web view reads each file itself.
 *
 * The files are downloaded by the platform (File.downloadFileAsync) with the
 * connection's credential, as a PDF or an image is (artifactDownload.ts). A
 * page loaded from a folder needs no cookie, so Android's sandboxed preview
 * pages (which lose theirs) show their images too.
 */

/** A kept page: its folder, and the page with its links pointed at the copies there. */
export type LocalPage = { folder: string; html: string };
/** A kept page held for whoever asked for it: eviction leaves its folder until `release`. */
export type HeldPage = LocalPage & { release: () => void };

const building = new Map<string, Promise<LocalPage>>();
/** Folders a mounted viewer page is showing, which eviction leaves alone. */
const shown = new Map<string, number>();

function root(): Directory {
	const directory = new Directory(Paths.cache, PAGE_FOLDERS_DIRECTORY);
	if (!directory.exists) directory.create({ intermediates: true, idempotent: true });
	return directory;
}

/**
 * The page at `path`, kept on the phone. `version` (the page's modified time)
 * keeps one build per version of the page; `versionOf` gives each linked
 * file's, so a kept page whose files the agent rewrote is built again. Without
 * a version the page is built afresh each time (a file the session does not
 * list, or a saved version: `html` gives that page's own text).
 */
export function localArtifactPage({ backend, sessionId, path, version, versionOf, html }: {
	backend: ArtifactsBackend;
	sessionId: string;
	path: string;
	version?: string;
	versionOf: (path: string) => string | undefined;
	/** The page's text, when it is not the file as it is now (a saved version). */
	html?: () => Promise<string>;
}): Promise<HeldPage> {
	const fresh = !version;
	const entry = pageFolderEntry(backend.key, sessionId, path, version || `fresh-${Date.now()}-${Math.random()}`);
	const build = () => {
		const task = building.get(entry.name) ?? buildPage({ backend, sessionId, path, versionOf, html, entry });
		return task.then((page) => ({ ...page, release: holdFolder(page.folder) }));
	};
	if (fresh) return build();
	return keptPage(entry.name, versionOf, (file) => stampOf(backend, sessionId, file)).then((kept) => kept ?? build());
}

/** The machine's stamp for a file, if it gives one. */
function stampOf(backend: ArtifactsBackend, sessionId: string, path: string): Promise<string | undefined> {
	return backend.stamp ? backend.stamp(sessionId, path) : Promise.resolve(undefined);
}

/** Builds a page into its folder (see localArtifactPage); one build per folder name at a time. */
function buildPage({ backend, sessionId, path, versionOf, html, entry }: {
	backend: ArtifactsBackend;
	sessionId: string;
	path: string;
	versionOf: (path: string) => string | undefined;
	html?: () => Promise<string>;
	entry: { prefix: string; name: string };
}): Promise<LocalPage> {
	const task = (async () => {
		const parent = root();
		const partial = new Directory(parent, `${entry.name}.part`);
		if (partial.exists) partial.delete();
		partial.create({ intermediates: true, idempotent: true });
		try {
			const page = await (html ? html() : backend.page(sessionId, path));
			const files: Record<string, string> = {};
			const build: FolderBuild = { files, copies: new Map(), incomplete: false };
			const loader = folderLoader(backend, sessionId, partial, versionOf, build);
			const result = await inlineArtifactPage(page, path, loader, sessionId, LOCAL_PAGE_LIMITS);
			dropUnusedCopies(build, result.html);
			// A page missing a file it could not fetch just now (cut off, offline) is
			// shown but not kept as whole: with no manifest the next open builds it again.
			if (!build.incomplete) {
				const manifest: PageManifest = { v: 1, html: result.html, files };
				new File(partial, PAGE_MANIFEST).writeSync(JSON.stringify(manifest));
			}
			// Renamed into place once whole: an interrupted build never leaves a page
			// that names files it does not have. A viewer showing this page as it was
			// keeps its folder; the new build goes beside it (another version of the
			// same page, trimmed once neither is shown), so each page only names
			// files in its own folder.
			let target = new Directory(parent, entry.name);
			if (target.exists && shown.has(entry.name)) target = new Directory(parent, `${entry.name}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`);
			else if (target.exists) target.delete();
			partial.rename(target.name);
			// Held through the trim and until every caller waiting on this build has
			// taken its own hold: those run as promise reactions, before any timer.
			const buildHold = holdFolder(target.uri);
			setTimeout(buildHold, 0);
			prune(parent, entry);
			return { folder: target.uri, html: result.html };
		} catch (cause) {
			try { if (partial.exists) partial.delete(); } catch { /* left for the next prune */ }
			throw cause;
		}
	})().finally(() => building.delete(entry.name));
	building.set(entry.name, task);
	return task;
}

/**
 * A page already kept for this version whose files are all as they are now,
 * held: its own folder, or one built beside it while a viewer showed that one.
 * Its unlisted files are checked against the machine's stamps; one the machine
 * cannot be asked about just now (offline) counts as unchanged, so the kept page
 * still opens.
 */
async function keptPage(name: string, versionOf: (path: string) => string | undefined, stamp: (path: string) => Promise<string | undefined>): Promise<HeldPage | undefined> {
	const current = (folder: Directory): PageManifest | undefined => {
		try {
			const file = new File(folder, PAGE_MANIFEST);
			if (!file.exists) return undefined;
			const manifest = parsePageManifest(file.textSync());
			return manifest && pageManifestCurrent(manifest, versionOf) ? manifest : undefined;
		} catch {
			// An unreadable page is built again.
			return undefined;
		}
	};
	const candidates: Directory[] = [];
	try {
		const parent = root();
		candidates.push(new Directory(parent, name));
		for (const item of parent.list()) if (item instanceof Directory && item.name.startsWith(`${name}-`)) candidates.push(item);
	} catch {
		// Kept pages that cannot be listed are built again.
	}
	for (const folder of candidates) {
		// Held, then read: a trim during an earlier candidate's stamp checks may
		// have taken this one, and none can take it while its own are checked.
		const release = holdFolder(folder.uri);
		const manifest = current(folder);
		if (!manifest) {
			release();
			continue;
		}
		const checks = await Promise.all(manifestStamps(manifest).map(({ path, stamp: kept }) =>
			stamp(path).then((now) => now === kept, (cause) => !settledFailure(cause))));
		if (checks.every(Boolean)) return { folder: folder.uri, html: manifest.html, release };
		release();
	}
	return undefined;
}

/** What a page's build has gathered: each file's version, the copies made, and whether any file failed for now. */
type FolderBuild = {
	/** The version of each file the page was built from, for the manifest. */
	files: Record<string, string>;
	/** Each copy made in the folder, by the path it was copied from. */
	copies: Map<string, File>;
	/** A file could not be fetched just now (as opposed to missing, refused or too large). */
	incomplete: boolean;
};

/** Cloud's answers that a file is gone, refused or not a file it can open. */
const SETTLED_CLOUD_CODES = new Set(["CLOUD_ARTIFACT_GONE", "CLOUD_ARTIFACT_REFUSED", "CLOUD_ARTIFACT_PATH_INVALID"]);

/**
 * Whether a failed read is the machine's answer about the file (missing,
 * refused), not a failure to reach it. The status is on the error (ApiError,
 * CloudError), in Cloud's code, or only in the text of a native download's
 * error: "HTTP 404" or "response has status: 404" on Android, "server returned
 * HTTP 404" or "response has status 404" on iOS. A timeout (408) or a "slow
 * down" (429) passes.
 */
export function settledFailure(cause: unknown): boolean {
	const error = cause as { status?: unknown; code?: unknown; message?: unknown } | null;
	if (typeof error?.code === "string" && SETTLED_CLOUD_CODES.has(error.code)) return true;
	const status = typeof error?.status === "number" ? error.status
		: typeof error?.message === "string" ? Number(/(?:\bHTTP|\bstatus:?)\s+(\d{3})\b/.exec(error.message)?.[1]) : NaN;
	return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/**
 * Copies the files a page links into its folder, by the platform's download,
 * and names each copy for the page to load. A file the machine says is over
 * the limit is not downloaded; one that turns out over it is deleted.
 * Stylesheets and scripts are small text, read and written into the page.
 * Every file read is recorded with its version, so the kept page is built
 * again when any of them changes.
 */
function folderLoader(backend: ArtifactsBackend, sessionId: string, folder: Directory, versionOf: (path: string) => string | undefined, build: FolderBuild): ArtifactAssetLoader {
	/**
	 * What tells a file's change later: its version in the session's list, or
	 * else the machine's stamp, asked before the file is read so a change in
	 * between shows as one. With neither, the page is built again on each open.
	 */
	const versionToKeep = async (path: string): Promise<string | undefined> => {
		const listed = versionOf(path);
		if (listed !== undefined) return listed;
		let stamp: string | undefined;
		try {
			stamp = await stampOf(backend, sessionId, path);
		} catch (cause) {
			// Missing or refused: its read says so too. Unreachable: built again on the next open.
			if (!settledFailure(cause)) build.incomplete = true;
			return undefined;
		}
		if (stamp) return `${STAMP_PREFIX}${stamp}`;
		build.incomplete = true;
		return undefined;
	};
	// A file read with nothing to tell its changes by is still recorded, as ""
	// (never current), so the kept page is built again rather than kept without it.
	const record = (path: string, version: string | undefined) => {
		build.files[path] = version ?? "";
	};
	return {
		// The backend's own read, not its page loader's, which hides why a read failed.
		text: async (path) => {
			try {
				const version = await versionToKeep(path);
				const body = await backend.text(sessionId, path);
				record(path, version);
				return body;
			} catch (cause) {
				if (!settledFailure(cause)) build.incomplete = true;
				return undefined;
			}
		},
		asset: async (path, maxBytes) => {
			try {
				const declared = backend.size ? await backend.size(sessionId, path) : undefined;
				if (declared !== undefined && declared > maxBytes) return { uri: "", bytes: declared };
				const version = await versionToKeep(path);
				const source = backend.streamSource(sessionId, path, versionOf(path));
				if (!source) return undefined;
				const name = localAssetName(path);
				const copy = await File.downloadFileAsync(source.uri, new File(folder, name), { headers: source.headers ?? {}, idempotent: true });
				const bytes = copy.size ?? 0;
				if (bytes > maxBytes) {
					copy.delete();
					return { uri: "", bytes };
				}
				record(path, version);
				build.copies.set(path, copy);
				return { uri: name, bytes, local: true };
			} catch (cause) {
				// Missing or refused: the page keeps the reference as written. Cut off or
				// unreachable: the same, and the page is built again on the next open.
				if (!settledFailure(cause)) build.incomplete = true;
				return undefined;
			}
		},
	};
}

/**
 * Deletes the copies the finished page does not use: files downloaded side by
 * side that together went past the page's budget are left out of the page,
 * and their copies should not stay in its folder.
 */
function dropUnusedCopies(build: FolderBuild, html: string): void {
	for (const [path, copy] of build.copies) {
		if (html.includes(copy.name)) continue;
		try { copy.delete(); } catch { /* removed with the folder */ }
		delete build.files[path];
	}
}

/**
 * Applies artifactCacheEvictions to the kept pages: the page's other versions,
 * then the least recently built others while over the cap. A page a viewer is
 * showing stays, and so does one being built.
 */
function prune(parent: Directory, keep: { prefix: string; name: string }): void {
	try {
		const folders = parent.list().filter((item): item is Directory => item instanceof Directory);
		const facts: CachedArtifactFile[] = folders.map((folder) => {
			const info = folder.info();
			return { name: folder.name, size: info.size ?? 0, modified: info.modificationTime ?? 0 };
		});
		const busy = (name: string) => shown.has(name) || building.has(name);
		const evicted = new Set(artifactCacheEvictions(facts, keep, busy, MAX_PAGE_FOLDERS_BYTES));
		for (const folder of folders) if (evicted.has(folder.name)) folder.delete();
	} catch {
		// Kept pages that cannot be listed or trimmed now are trimmed after the next build.
	}
}

/**
 * The file the web view opens: the kept page with AO's theme as it is now,
 * written beside its files (named for its contents, so a page already showing
 * is never rewritten under it). Undefined when the folder has gone (the OS
 * cleared the cache): the caller builds the page again.
 */
export function localPageFile(page: LocalPage, html: string): string | undefined {
	try {
		const folder = new Directory(page.folder);
		if (!folder.exists) return undefined;
		const { name } = pageFolderEntry("", "", "view", html);
		const file = new File(folder, `view-${name}.html`);
		if (!file.exists) file.writeSync(html);
		return file.uri;
	} catch {
		return undefined;
	}
}

/** Keeps a page's folder through eviction while a viewer shows it; returns its release. */
export function holdFolder(folder: string): () => void {
	const name = new Directory(folder).name;
	shown.set(name, (shown.get(name) ?? 0) + 1);
	let released = false;
	return () => {
		// Once only: a second call must not drop another viewer's hold.
		if (released) return;
		released = true;
		const count = (shown.get(name) ?? 1) - 1;
		if (count > 0) shown.set(name, count);
		else shown.delete(name);
	};
}

/**
 * The viewer's page, kept on the phone (see localArtifactPage). `failed` asks
 * the caller to fall back to the page's URL. `attempt` builds it again (the
 * folder went while it was shown).
 */
export function useLocalArtifactPage({ enabled, backend, sessionId, path, version, versionOf, attempt = 0 }: {
	enabled: boolean;
	backend: ArtifactsBackend | null | undefined;
	sessionId: string;
	path: string;
	version?: string;
	versionOf: (path: string) => string | undefined;
	attempt?: number;
}): { page?: LocalPage; failed: boolean } {
	const key = `${backend?.key ?? ""}|${sessionId}|${path}|${version ?? ""}|${attempt}`;
	const [state, setState] = useState<{ key: string; page?: HeldPage; failed: boolean }>({ key: "", failed: false });
	const active = enabled && Boolean(backend);
	const handed = useRef<HeldPage | undefined>(undefined);
	useEffect(() => {
		if (!active || !backend) return;
		let live = true;
		localArtifactPage({ backend, sessionId, path, version, versionOf })
			.then((page) => {
				if (!live) return page.release();
				handed.current = page;
				setState((before) => shownAfter(before, { key, page, failed: false }));
			})
			.catch(() => { if (live) setState((before) => shownAfter(before, { key, failed: true })); });
		// A page handed over but never shown (the screen closed first) lets go of
		// its folder; once shown, useShownPage holds it and this does nothing.
		return () => { live = false; handed.current?.release(); handed.current = undefined; };
		// versionOf changes with every artifact list; a file's change reaches `version` or the next open.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [active, backend, key, path, sessionId, version]);
	const current = active && state.key === key;
	// Only the page returned is held: one this page no longer shows can be trimmed.
	useShownPage(current ? state.page : undefined);
	if (!current) return { failed: false };
	return { page: state.page, failed: state.failed };
}

/** The next shown state, releasing the hold of a page replaced before it was shown (a no-op once it was). */
function shownAfter<T extends { page?: HeldPage }>(before: T, next: T): T {
	if (before.page && before.page !== next.page) before.page.release();
	return next;
}

/**
 * Holds a page's folder for as long as it is shown: the screen's own hold is
 * taken before the one the page was handed with is released, so the folder is
 * never unheld in between, and it lasts until the page shown changes or the
 * screen closes (a build started meanwhile for the same page cannot take it).
 */
export function useShownPage(page: HeldPage | undefined): void {
	useEffect(() => {
		if (!page) return;
		const shownHold = holdFolder(page.folder);
		page.release();
		return shownHold;
	}, [page]);
}
