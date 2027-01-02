import type { WorkspaceFileSummary } from "../hooks/useSessionWorkspaceFiles";

/** For substring comparisons only: keep the original spelling when opening or keying a file. */
export function workspacePathSearchKey(value: string): string {
	return value.normalize("NFC").toLowerCase().normalize("NFC");
}

function normalizeWorkspacePath(path: string): string {
	return path.trim().replace(/^\.\//, "").replace(/\\/g, "/");
}

/** A path with its percent escapes decoded, or as it is when it holds a malformed one. */
export function decodePath(path: string): string {
	try {
		return decodeURIComponent(path);
	} catch {
		return path;
	}
}

export function isBareFileLineReference(reference: string): boolean {
	const name = /^([^/\\:]+):\d+(?::\d+)?$/.exec(reference)?.[1];
	if (!name) return false;
	const extension = /.\.([A-Za-z\d][A-Za-z\d_+-]*)$/.exec(name)?.[1];
	if (!extension) return false;
	// A bare hostname and port have the same shape. Require a familiar file
	// extension for hostname-shaped names. A ./ prefix disambiguates other files.
	return FILE_EXTENSIONS.has(extension.toLowerCase()) || !/^[\p{L}\d][\p{L}\d.-]*$/u.test(name);
}

function hasNonFileScheme(reference: string): boolean {
	const trimmed = reference.trim();
	return (
		trimmed.startsWith("//") ||
		(/^[A-Za-z][A-Za-z\d+.-]*:/.test(trimmed) &&
			!/^file:\/\//i.test(trimmed) &&
			!/^[a-z]:(?:[\\/]|%5c|%2f)/i.test(trimmed) &&
			!isBareFileLineReference(trimmed))
	);
}

/** Remove markdown/editor location syntax while retaining the referenced file. */
export function normalizeWorkspaceFileReference(reference: string): string {
	let path = reference.trim();
	if (/^file:\/\//i.test(path)) {
		try {
			path = new URL(path).pathname;
			// file:///C:/path is the URL form of a Windows drive path.
			if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
		} catch {
			return "";
		}
	}
	path = decodePath(path)
		.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i, "")
		.replace(/:\d+(?::\d+)?$/, "");
	return normalizeWorkspacePath(path);
}

/** Extract a line from a raw editor reference or from an href's path and fragment. */
export function workspaceFileReferenceLine(reference: string, fragment?: string): number | undefined {
	const decoded = decodePath(reference.trim());
	const hash = fragment === undefined ? decoded.slice(decoded.lastIndexOf("#")) : decodePath(fragment);
	const match = hash.match(/^#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i)
		?? decoded.match(/:(\d+)(?::\d+)?$/);
	if (!match) return undefined;
	const line = Number(match[1]);
	return Number.isSafeInteger(line) && line > 0 ? line : undefined;
}

function fileBasename(path: string): string {
	const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
	return slash >= 0 ? path.slice(slash + 1) : path;
}

function isValidPathPrefix(normalized: string, prefix: string): boolean {
	// Reject shell commands such as `vitest run src/a.tsx src/b.tsx`,
	// `vitest run ./src/a.ts`, `cat /repo/src/a.ts`, or space-separated
	// absolute paths while still allowing absolute paths whose parent
	// directories contain spaces.
	if (isAbsoluteFileReference(normalized)) {
		return !/\s(?:\/|\.{1,2}(?:\/|$)|~\/|[A-Za-z]:\/)/.test(prefix);
	}
	return !/\s/.test(prefix);
}

function matchesPathSuffix(normalized: string, candidate: string): boolean {
	if (candidate.endsWith(`/${normalized}`)) return true;
	if (!normalized.endsWith(`/${candidate}`)) return false;
	const prefix = normalized.slice(0, normalized.length - candidate.length);
	return isValidPathPrefix(normalized, prefix);
}

/** Equal spellings apart from case, without letting a case fold change the length. */
function sameIgnoringCase(left: string, right: string): boolean {
	return left === right || (left.length === right.length && left.toLowerCase() === right.toLowerCase());
}

function endsWithPathIgnoringCase(path: string, suffix: string): boolean {
	if (path.length <= suffix.length || path[path.length - suffix.length - 1] !== "/") return false;
	return sameIgnoringCase(path.slice(path.length - suffix.length), suffix);
}

function matchesPathSuffixIgnoringCase(normalized: string, candidate: string): boolean {
	if (endsWithPathIgnoringCase(candidate, normalized)) return true;
	if (!endsWithPathIgnoringCase(normalized, candidate)) return false;
	const prefix = normalized.slice(0, normalized.length - candidate.length);
	return isValidPathPrefix(normalized, prefix);
}

/** A workspace root on a Windows host: a drive path (C:/repo) or a UNC share (//host/share). */
export function isWindowsWorkspacePath(path: string | undefined): boolean {
	return Boolean(path && /^(?:[A-Za-z]:[\\/]|\\\\|[/]{2})/.test(path));
}

export function isWindowsFileSystemPlatform(platform: string | undefined): boolean {
	return platform?.toLowerCase() === "windows" || platform?.toLowerCase() === "win32";
}

export type WorkspaceFileMatchOptions = {
	/** Resolve a unique match that differs from the reference only in case (a Windows workspace). */
	caseInsensitive?: boolean;
};

function allowsBasenameFallback(normalized: string): boolean {
	const slash = normalized.lastIndexOf("/");
	return slash < 0 || isValidPathPrefix(normalized, normalized.slice(0, slash + 1));
}

/** Resolve a file reference only when it identifies a known workspace file. */
export function findWorkspaceFilePath(
	rawPath: string,
	paths: readonly string[],
	{ caseInsensitive = false }: WorkspaceFileMatchOptions = {},
): string | undefined {
	if (hasNonFileScheme(rawPath)) return undefined;
	const normalized = normalizeWorkspaceFileReference(rawPath);
	if (!normalized) return undefined;

	const exact = paths.find((path) => normalizeWorkspacePath(path) === normalized);
	if (exact) return exact;

	if (caseInsensitive) {
		const whole = paths.filter((path) => sameIgnoringCase(normalized, normalizeWorkspacePath(path)));
		if (whole.length > 0) return whole.length === 1 ? whole[0] : undefined;
	}

	const suffixes = paths.filter((path) => matchesPathSuffix(normalized, normalizeWorkspacePath(path)));
	if (suffixes.length === 1) return suffixes[0];

	if (caseInsensitive) {
		const folded = paths.filter((path) => matchesPathSuffixIgnoringCase(normalized, normalizeWorkspacePath(path)));
		if (folded.length === 1) return folded[0];
		// An ambiguous case-folded suffix stays ambiguous: the basename cannot
		// tell which of the matches the link meant.
		if (folded.length > 1) return undefined;
	}

	if (!allowsBasenameFallback(normalized)) return undefined;

	const base = fileBasename(normalized);
	const byBase = paths.filter((path) => fileBasename(normalizeWorkspacePath(path)) === base);
	if (byBase.length === 1) return byBase[0];
	if (!caseInsensitive) return undefined;

	const byBaseFolded = paths.filter((path) => sameIgnoringCase(fileBasename(normalizeWorkspacePath(path)), base));
	return byBaseFolded.length === 1 ? byBaseFolded[0] : undefined;
}

/** Reuse hits and misses for one immutable workspace catalog. */
export function createWorkspaceFileLookup(
	paths: readonly string[],
	{ caseInsensitive = false }: WorkspaceFileMatchOptions = {},
): (reference: string, inlineCode?: boolean) => string | undefined {
	const results = new Map<string, string | undefined>();
	let index: {
		exact: Map<string, string>;
		byBasename: Map<string, { path: string; normalized: string }[]>;
		byBasenameFolded: Map<string, { path: string; normalized: string }[]>;
	} | undefined;
	const resolve = (reference: string, inlineCode: boolean): string | undefined => {
		if (hasNonFileScheme(reference)) return undefined;
		const normalized = normalizeWorkspaceFileReference(reference);
		if (!normalized) return undefined;
		const fold = caseInsensitive && (!inlineCode || /[/.]/.test(normalized) || reference.trimStart().startsWith("./"));
		// Build on the first file reference, not for chats without any. A fresh
		// session mount must not normalize the whole catalog for every snippet.
		if (!index) {
			index = { exact: new Map(), byBasename: new Map(), byBasenameFolded: new Map() };
			for (const path of paths) {
				const candidate = normalizeWorkspacePath(path);
				if (!index.exact.has(candidate)) index.exact.set(candidate, path);
				const base = fileBasename(candidate);
				const entries = index.byBasename.get(base) ?? [];
				entries.push({ path, normalized: candidate });
				index.byBasename.set(base, entries);
				const foldedBase = base.toLowerCase();
				const foldedEntries = index.byBasenameFolded.get(foldedBase) ?? [];
				foldedEntries.push({ path, normalized: candidate });
				index.byBasenameFolded.set(foldedBase, foldedEntries);
			}
		}
		const exact = index.exact.get(normalized);
		if (exact) return exact;
		// Every suffix match shares the final path segment. Keep duplicates in
		// the bucket: they must remain ambiguous, just as in the linear lookup.
		const base = fileBasename(normalized);
		const candidates = index.byBasename.get(base) ?? [];
		const foldedCandidates = fold ? index.byBasenameFolded.get(base.toLowerCase()) ?? [] : [];
		if (foldedCandidates.length > 0) {
			const whole = foldedCandidates.filter(({ normalized: candidate }) => sameIgnoringCase(normalized, candidate));
			if (whole.length > 0) return whole.length === 1 ? whole[0]?.path : undefined;
		}
		const suffixes = candidates.filter(({ normalized: candidate }) => matchesPathSuffix(normalized, candidate));
		if (suffixes.length === 1) return suffixes[0]?.path;
		if (foldedCandidates.length > 0) {
			const folded = foldedCandidates.filter(({ normalized: candidate }) => matchesPathSuffixIgnoringCase(normalized, candidate));
			if (folded.length === 1) return folded[0]?.path;
			if (folded.length > 1) return undefined;
		}
		if (!allowsBasenameFallback(normalized)) return undefined;
		if (candidates.length === 1) return candidates[0]?.path;
		const foldedBase = foldedCandidates.filter(({ normalized: candidate }) => sameIgnoringCase(fileBasename(candidate), base));
		return foldedBase.length === 1 ? foldedBase[0]?.path : undefined;
	};
	return (reference, inlineCode = false) => {
		const key = inlineCode && caseInsensitive ? `inline:${reference}` : `path:${reference}`;
		if (results.has(key)) return results.get(key);
		const result = resolve(reference, inlineCode);
		// Streaming can produce arbitrarily many incomplete references.
		if (results.size >= 1024) results.clear();
		results.set(key, result);
		return result;
	};
}

/** A link-shaped local path can still target a new file absent from a stale catalog. */
export function explicitWorkspaceFilePath(reference: string): string | undefined {
	const trimmed = reference.trim();
	if (!trimmed || trimmed.startsWith("#") || hasNonFileScheme(trimmed)) return undefined;
	const normalized = normalizeWorkspaceFileReference(trimmed);
	if (!normalized) return undefined;
	if (
		trimmed.startsWith("./") ||
		/^\//.test(normalized) ||
		/^\.\.\//.test(normalized) ||
		/^~\//.test(normalized) ||
		/^[A-Za-z]:\//.test(normalized) ||
		normalized.includes("/") ||
		isBareFileLineReference(trimmed)
	) {
		return normalized;
	}
	return undefined;
}

/**
 * True for text holding a Markdown-escaped amount (`~\$235/mo`): an agent
 * escapes `$` so it does not open math, and a code span keeps the backslash.
 * That backslash is not a separator. One after a name (`docs\$2024\a.md`,
 * `C:\$Recycle.Bin\1`) or before another backslash is, and a bare `$` name
 * is untouched.
 */
export function escapesCurrency(text: string): boolean {
	return /(?:^|[^\w.\-/\\:])\\\$(?:\d[\d,]*(?:\.\d+)?|\.\d+)(?![\d,\\]|\.\d)/.test(text.trim());
}

/** True for a normalized reference that names a location by absolute path. */
export function isAbsoluteFileReference(path: string): boolean {
	return path.startsWith("/") || path === "~" || path.startsWith("~/") || /^[A-Za-z]:\//.test(path);
}

/**
 * The path to hand to the file opener for a reference the file list matched to
 * `matched`. An absolute reference is kept as written: its tail matching a
 * workspace file does not mean it is that file, so the daemon decides.
 */
export function workspaceFileOpenTarget(reference: string, matched: string): string {
	if (hasNonFileScheme(reference)) return matched;
	const normalized = normalizeWorkspaceFileReference(reference);
	return isAbsoluteFileReference(normalized) ? normalized : matched;
}

/**
 * Map a chat/turn path onto the workspace-relative path the Files API expects.
 * Turn diffs often carry basenames or absolute worktree paths; the workspace
 * file list carries repo-relative paths. For an absolute path this is a guess
 * from its tail, so callers resolve absolute references through the daemon
 * instead.
 */
export function matchWorkspaceFilePath(
	rawPath: string,
	files: readonly WorkspaceFileSummary[],
): string {
	const normalized = normalizeWorkspaceFileReference(rawPath);
	if (!normalized) return rawPath;

	const exact = files.find((file) => normalizeWorkspacePath(file.path) === normalized);
	if (exact) return exact.path;

	const suffix = files.find((file) => {
		const candidate = normalizeWorkspacePath(file.path);
		return normalized.endsWith(`/${candidate}`) || candidate.endsWith(`/${normalized}`);
	});
	if (suffix) return suffix.path;

	const base = fileBasename(normalized);
	const byBase = files.filter((file) => fileBasename(normalizeWorkspacePath(file.path)) === base);
	if (byBase.length === 1) return byBase[0]!.path;

	return normalized;
}

/** Reuse one set of every folder that holds a workspace file, built on first use. */
export function createWorkspaceDirLookup(paths: readonly string[]): (reference: string) => boolean {
	let dirs: Set<string> | undefined;
	return (reference) => {
		const normalized = normalizeWorkspaceFileReference(reference).replace(/\/+$/, "");
		if (!normalized) return false;
		if (!dirs) {
			dirs = new Set();
			for (const path of paths) {
				const parts = normalizeWorkspacePath(path).split("/");
				for (let end = 1; end < parts.length; end += 1) dirs.add(parts.slice(0, end).join("/"));
			}
		}
		return dirs.has(normalized);
	};
}

/**
 * Extensions that make a bare name read as a file. A list rather than "any dot":
 * `process.env`, `arr.map` and `user.name` are code, not files. A name with a
 * folder in it (`tasks/b6x6u8ikl.output`) counts with any extension.
 */
const FILE_EXTENSIONS = new Set([
	"ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "json", "jsonc", "json5", "md", "mdx", "txt", "rst",
	"css", "scss", "sass", "less", "html", "htm", "vue", "svelte", "astro",
	"go", "py", "pyi", "rb", "rs", "java", "kt", "kts", "swift", "c", "h", "cc", "cpp", "hpp", "cs", "php",
	"scala", "dart", "lua", "ex", "exs", "erl", "hs", "zig", "clj", "sql", "prisma", "graphql", "gql", "proto",
	"sh", "bash", "zsh", "fish", "ps1", "bat", "yml", "yaml", "toml", "ini", "cfg", "conf", "xml", "plist",
	"svg", "png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "bmp", "pdf", "mp4", "mov", "webm", "mp3", "wav",
	"woff", "woff2", "ttf", "otf", "lock", "log", "csv", "tsv", "tf", "wasm", "zip", "tar", "gz",
]);

/**
 * Extensions that are also common member names in code: `console.log`, `res.json`,
 * `node.js`, `mu.Lock`. A bare name ending in one is a file only when it reads as a
 * file name, not a property access.
 */
const CODE_MEMBER_EXTENSIONS = new Set(["log", "json", "js", "lock", "c", "h", "map", "env", "next"]);
/** Bare names with one of those extensions that are files whatever their shape. */
const KNOWN_BARE_FILES = new Set([
	"package.json", "package-lock.json", "tsconfig.json", "jsconfig.json", "composer.json", "manifest.json",
	"deno.json", "vercel.json", "renovate.json", "turbo.json", "nx.json", "lerna.json", "app.json",
	"yarn.lock", "pnpm-lock.yaml", "bun.lock", "cargo.lock", "composer.lock", "gemfile.lock", "poetry.lock", "flake.lock",
	"index.js", "main.js", "app.js", "server.js", "main.c", "main.h",
]);
const DOT_FOLDERS = new Set([".github", ".vscode", ".idea", ".git", ".ao", ".claude", ".cursor", ".husky", ".changeset", ".devcontainer", ".storybook", ".next", ".turbo", ".cache", ".venv"]);
const DOT_FILES = new Set([".gitignore", ".gitattributes", ".gitmodules", ".npmrc", ".nvmrc", ".editorconfig", ".dockerignore", ".prettierignore", ".eslintignore", ".env", ".DS_Store", ".htaccess", ".mailmap"]);

/** Whether a name with no folder in it reads as a file name rather than code. */
function isBareFileName(base: string, extension: string): boolean {
	// `mu.Lock`: an extension is all one case.
	if (extension !== extension.toLowerCase() && extension !== extension.toUpperCase()) return false;
	if (!CODE_MEMBER_EXTENSIONS.has(extension.toLowerCase())) return true;
	if (KNOWN_BARE_FILES.has(base.toLowerCase())) return true;
	const stem = base.slice(0, base.length - extension.length - 1);
	// `cart-page.js`, `server_2.log`, `app.config.json`: a name an identifier can't be.
	return /[-_\d]/.test(stem) || stem.includes(".");
}

export type NamedPath = { kind: "file"; iconPath: string } | { kind: "dir"; name: string };

/**
 * Whether inline code names a file or a folder, opened or not: the icon a chat
 * chip draws for it. `isDir` answers for a name that holds a folder but no
 * extension (`public/catalog`). A name an agent cut short keeps its extension
 * after the ellipsis (`photo-1416…jpg`), so its icon still matches.
 */
export function namedPath(
	text: string,
	isDir: (reference: string) => boolean = () => false,
	{ known = false }: {
		/** The text is known to be a path (a step's target), so a bare name is never read as code. */
		known?: boolean;
	} = {},
): NamedPath | undefined {
	const raw = text.trim();
	if (!raw || raw.length > 260 || /\s/.test(raw) || raw.startsWith("-")) return undefined;
	if (/[(){}[\]<>=,;'"`*?|$&!^+]/.test(raw)) return undefined;
	const located = raw.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i, "").replace(/:\d+(?::\d+)?$/, "");
	// After the position is gone, so `cart.js:42` is not read as a `cart.js:` scheme.
	if (hasNonFileScheme(located)) return undefined;
	// A Windows path (`src\cart.js`) reads like its slash-separated twin.
	const reference = located.replace(/\\/g, "/");
	if (/\/$/.test(reference)) {
		const name = fileBasename(reference.replace(/\/+$/, ""));
		return name && name !== "." && name !== ".." ? { kind: "dir", name } : undefined;
	}
	const base = fileBasename(reference);
	if (!base) return undefined;
	const extension = /(?:\.|…)([A-Za-z0-9]{1,10})$/.exec(base)?.[1];
	const iconPath = base.replace(/…(?=[A-Za-z0-9]+$)/, "….");
	if (/^\.(?=[\w.-]*[A-Za-z])[\w.-]+$/.test(base)) {
		// A dot-name: a folder when the workspace or the name says so (`.github`), a file
		// when it reads as one (`.env`, `.eslintrc.json`), else code (`.then`, `.length`).
		if (isDir(reference) || DOT_FOLDERS.has(base)) return { kind: "dir", name: base };
		if (known || DOT_FILES.has(base) || /^\.env(?:\.|$)/.test(base) || /rc$/.test(base) || /^\.[\w-]+\.[\w.-]+$/.test(base)) return { kind: "file", iconPath };
		return undefined;
	}
	if (extension && FILE_EXTENSIONS.has(extension.toLowerCase())) {
		if (!known && !reference.includes("/") && !isBareFileName(base, extension)) return undefined;
		// A folder can carry a file's extension (`packages/socket.js`).
		if (isDir(reference)) return { kind: "dir", name: base };
		return { kind: "file", iconPath };
	}
	if (!reference.includes("/")) return undefined;
	if (isDir(reference)) return { kind: "dir", name: base };
	return extension && /[A-Za-z]/.test(extension) ? { kind: "file", iconPath } : undefined;
}
