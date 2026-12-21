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
	v: 1;
	html: string;
	/** Each copied file's path in the artifact folder, to its version when copied ("" when not listed). */
	files: Record<string, string>;
};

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

/** Whether a kept page still shows the files it links as they are now. */
export function pageManifestCurrent(manifest: PageManifest, versionOf: (path: string) => string | undefined): boolean {
	return Object.entries(manifest.files).every(([path, version]) => (versionOf(path) ?? "") === version);
}

/** A kept page read back, or undefined for one cut short or from another build of the app. */
export function parsePageManifest(text: string): PageManifest | undefined {
	try {
		const value = JSON.parse(text) as Partial<PageManifest> | null;
		if (!value || value.v !== 1 || typeof value.html !== "string" || !value.files || typeof value.files !== "object") return undefined;
		const files = Object.entries(value.files).every(([, version]) => typeof version === "string");
		return files ? { v: 1, html: value.html, files: value.files } : undefined;
	} catch {
		return undefined;
	}
}
