import { artifactCacheEntry, type ArtifactCacheEntry } from "./artifacts";

/**
 * The pure half of artifactPageFolder.ts: where a page and the files it links
 * are kept on the phone, when a kept page is still current, and which kept
 * pages go to make room.
 */

/** Under the app's cache directory: the OS may clear it, and a page is then built again. */
export const PAGE_FOLDERS_DIRECTORY = "artifact-pages";

/** Every kept page together, the one being built included. */
export const MAX_PAGE_FOLDERS_BYTES = 300 << 20;

/** The page as it was built, kept beside the files it links. */
export const PAGE_MANIFEST = "page.json";

/**
 * What a page's folder keeps: the page with its links pointed at the copies
 * beside it, and the version (modified time) of each file it copied, so a
 * file the agent rewrote is copied again even when the page itself is not.
 */
export type PageManifest = {
	v: 2;
	html: string;
	/**
	 * Each file the page was built from, by its path in the artifact folder: its
	 * version when the session lists it, or `stamp:` and the machine's stamp
	 * for it (its ETag) when the session does not.
	 */
	files: Record<string, string>;
};

/** Marks a manifest entry for a file the session does not list, which the machine's stamp tells apart. */
export const STAMP_PREFIX = "stamp:";

/**
 * A page version's folder: `prefix` names the page (machine, session, path),
 * `name` this version of it, so a rewritten page builds into a new folder and
 * its older ones go (artifactCacheEvictions).
 */
export function pageFolderEntry(machine: string, sessionId: string, path: string, version: string): ArtifactCacheEntry {
	const entry = artifactCacheEntry(machine, sessionId, `${path}\npage`, version);
	return { prefix: entry.prefix, name: entry.name.replace(/\.[^.]*$/, "") };
}

/**
 * The name a linked file is kept under in its page's folder: one flat name
 * per path, so the page links it relative to itself, with the file's own
 * extension, which the web view types it by (a video must stay `.mp4`).
 */
export function localAssetName(path: string): string {
	const { prefix } = artifactCacheEntry("", "", path, "");
	const ext = /\.([a-z0-9]{1,6})$/i.exec(path)?.[1]?.toLowerCase() ?? "bin";
	return `f-${prefix.slice(0, 24)}.${ext}`;
}

/**
 * Whether a kept page still shows the files it links as they are now, as far
 * as the session's list tells: a listed file at the same version, an unlisted
 * one still unlisted (its stamp is checked with the machine: manifestStamps).
 */
export function pageManifestCurrent(manifest: PageManifest, versionOf: (path: string) => string | undefined): boolean {
	return Object.entries(manifest.files).every(([path, version]) => {
		const listed = versionOf(path);
		return version.startsWith(STAMP_PREFIX) ? listed === undefined : version !== "" && listed === version;
	});
}

/** The unlisted files a kept page was built from, each with the machine's stamp for it then. */
export function manifestStamps(manifest: PageManifest): Array<{ path: string; stamp: string }> {
	return Object.entries(manifest.files)
		.filter(([, version]) => version.startsWith(STAMP_PREFIX))
		.map(([path, version]) => ({ path, stamp: version.slice(STAMP_PREFIX.length) }));
}

/** A kept page read back, or undefined for one cut short or from another build of the app. */
export function parsePageManifest(text: string): PageManifest | undefined {
	try {
		const value = JSON.parse(text) as Partial<PageManifest> | null;
		if (!value || value.v !== 2 || typeof value.html !== "string" || !value.files || typeof value.files !== "object") return undefined;
		const files = Object.entries(value.files).every(([, version]) => typeof version === "string");
		return files ? { v: 2, html: value.html, files: value.files } : undefined;
	} catch {
		return undefined;
	}
}
