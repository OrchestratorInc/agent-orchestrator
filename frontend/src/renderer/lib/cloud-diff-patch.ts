// A Cloud review's diff batch answers one git patch for up to 100 files. Each
// file's diff view needs only its own part: handed the whole patch, every one
// of them parsed all of it (patch size × file count on the main thread), and
// its line lookup could match another file's row with the same number.

const FILE_HEADER = "diff --git ";

/** The parts of a batch patch, by every path a part names. */
export type SplitPatch = ReadonlyMap<string, string>;

/**
 * Splits a multi-file git patch into one patch per file, in one pass. A part
 * is found under its new path and, for a rename, copy or deletion, its old
 * path too. A path git quoted (unusual characters) is not named, so its file
 * falls back to the whole patch, as before.
 */
export function splitPatchByFile(patch: string): SplitPatch {
	const parts = new Map<string, string>();
	if (!patch) return parts;
	const starts: number[] = [];
	if (patch.startsWith(FILE_HEADER)) starts.push(0);
	for (let index = patch.indexOf(`\n${FILE_HEADER}`); index >= 0; index = patch.indexOf(`\n${FILE_HEADER}`, index + 1)) starts.push(index + 1);
	for (let index = 0; index < starts.length; index++) {
		const part = patch.slice(starts[index], index + 1 < starts.length ? starts[index + 1] : patch.length);
		for (const path of partPaths(part)) if (!parts.has(path)) parts.set(path, part);
	}
	return parts;
}

/** The paths one file's part names, from its header lines (never its hunks). */
function partPaths(part: string): string[] {
	const paths = new Set<string>();
	const lines = part.split("\n");
	const header = lines[0] ?? "";
	// "diff --git a/<path> b/<path>": unambiguous only when both halves name the
	// same path (no rename), which is when git prints no rename lines either.
	const both = header.slice(FILE_HEADER.length);
	if (both.startsWith("a/") && both.length % 2 === 1) {
		const half = (both.length - 1) / 2;
		const oldPath = both.slice(2, half);
		if (both.slice(half) === ` b/${oldPath}`) paths.add(oldPath);
	}
	for (const line of lines.slice(1)) {
		if (line.startsWith("@@") || line.startsWith("Binary files ")) break;
		const named = /^(?:--- a\/|\+\+\+ b\/|rename from |rename to |copy from |copy to )(.+)$/.exec(line);
		// git ends a ---/+++ path that has a space with a tab.
		if (named && !named[1].startsWith("\"")) paths.add(named[1].replace(/\t$/, ""));
	}
	return [...paths];
}

const MAX_CACHED_PATCHES = 32;
const splitCache = new Map<string, SplitPatch>();

/**
 * splitPatchByFile, kept for the last few batch patches: each batch is split
 * once however many of its files render, and again only when its patch
 * changes.
 */
export function cachedSplitPatch(patch: string): SplitPatch {
	const cached = splitCache.get(patch);
	if (cached) return cached;
	const split = splitPatchByFile(patch);
	splitCache.set(patch, split);
	if (splitCache.size > MAX_CACHED_PATCHES) {
		const oldest = splitCache.keys().next().value;
		if (oldest !== undefined) splitCache.delete(oldest);
	}
	return split;
}

/** The part of a batch patch for one file, or the whole patch when its part cannot be found. */
export function filePatch(patch: string, path: string, previousPath?: string): string {
	const split = cachedSplitPatch(patch);
	return split.get(path) ?? (previousPath ? split.get(previousPath) : undefined) ?? patch;
}
