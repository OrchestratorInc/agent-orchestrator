/**
 * An artifact file's version history, as the desktop's History menu shows it
 * (frontend ArtifactHistory). The daemon keeps up to 50 versions per file,
 * newest first; the first one is the file's current content.
 */

import { renderThemeRule, type RenderTheme } from "./chat/renderFrameModel";

/** One kept version of an artifact file. */
export type ArtifactVersionSummary = {
	version: number;
	size: number;
	/** Who wrote it: the agent, or the user through a save or restore. */
	source: "agent" | "user";
	/** The version a restore wrote back; absent otherwise. */
	restoredFrom?: number;
	/** Best effort: the agent running when the version was recorded. */
	harness?: string;
	/** The SHA-256 of the version's content, which tells which version a share link serves. */
	fingerprint?: string;
	createdAt: string;
};

/** One version with its text, cut to the first 256 KiB when `truncated`. */
export type ArtifactVersion = ArtifactVersionSummary & { content: string; truncated: boolean };

/** Reads the wire `versions` list, dropping anything malformed. */
export function parseVersionSummaries(raw: unknown): ArtifactVersionSummary[] {
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((item) => {
		const summary = parseVersionSummary(item);
		return summary ? [summary] : [];
	});
}

export function parseVersionSummary(raw: unknown): ArtifactVersionSummary | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const { version, size, source, restoredFrom, harness, fileFingerprint, createdAt } = raw as Record<string, unknown>;
	if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return undefined;
	return {
		version,
		size: typeof size === "number" && size >= 0 ? size : 0,
		source: source === "user" ? "user" : "agent",
		...(typeof restoredFrom === "number" && restoredFrom > 0 ? { restoredFrom } : {}),
		...(typeof harness === "string" && harness ? { harness } : {}),
		...(typeof fileFingerprint === "string" && fileFingerprint ? { fingerprint: fileFingerprint.toLowerCase() } : {}),
		createdAt: typeof createdAt === "string" ? createdAt : "",
	};
}

/** One version's text, from the version read route. */
export function parseVersion(raw: unknown): ArtifactVersion | undefined {
	const summary = parseVersionSummary(raw);
	if (!summary) return undefined;
	const { content, truncated } = raw as Record<string, unknown>;
	return { ...summary, content: typeof content === "string" ? content : "", truncated: truncated === true };
}

const DAY_MS = 86_400_000;

/**
 * "Today, 8:31 PM", "Yesterday, 8:31 PM", else "Oct 11, 8:31 PM" (with the
 * year when it is not this one). Written out rather than through
 * Intl.RelativeTimeFormat, which Hermes does not have.
 */
export function formatVersionTime(isoDate: string, now: Date = new Date(), locale?: string): string {
	const date = new Date(isoDate);
	if (Number.isNaN(date.getTime())) return "";
	const time = date.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
	const dayStart = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
	const days = Math.round((dayStart(now) - dayStart(date)) / DAY_MS);
	const day = days === 0
		? "Today"
		: days === 1
			? "Yesterday"
			: date.toLocaleDateString(locale, { day: "numeric", month: "short", ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }) });
	return `${day}, ${time}`;
}

/**
 * "Restored from Today, 8:31 PM" for a version a restore wrote; the version it
 * came from may have been pruned since.
 */
export function restoredNote(version: ArtifactVersionSummary, versions: readonly ArtifactVersionSummary[], now?: Date, locale?: string): string | undefined {
	if (!version.restoredFrom) return undefined;
	const source = versions.find((candidate) => candidate.version === version.restoredFrom);
	return source ? `Restored from ${formatVersionTime(source.createdAt, now, locale)}` : "Restored from an earlier version";
}

/** Who wrote a version: the user, or an agent (the session's, when the version predates the record). */
export function versionAuthor(version: ArtifactVersionSummary, fallbackHarness?: string | null): { kind: "user" } | { kind: "agent"; harness?: string } {
	if (version.source === "user") return { kind: "user" };
	return { kind: "agent", harness: version.harness || fallbackHarness || undefined };
}

/**
 * The daemon's base page style (backend/internal/renderpage baseCSS), which
 * pages written for AO expect. The page's own CSS overrides it. A test reads
 * the Go constant and fails when the two drift apart.
 */
export const BASE_PAGE_CSS = "html{font:14px/1.5 var(--font-sans);color:var(--foreground);-webkit-font-smoothing:antialiased}body{margin:0}pre,code,kbd,samp{font-family:var(--font-mono)}html{scrollbar-width:none}html::-webkit-scrollbar{display:none}"
	+ ":root{--viz-series-1:var(--chart-1);--viz-series-2:var(--chart-2);--viz-series-3:var(--chart-3);--viz-series-4:var(--chart-4);--viz-series-5:var(--chart-5);--viz-series-6:var(--chart-6);--viz-text:var(--foreground);--viz-muted:var(--muted-foreground);--viz-bg:var(--background);--viz-panel:var(--card);--viz-border:var(--border);--viz-accent:var(--accent);--viz-accent-text:var(--accent-foreground);--viz-accent-bg:var(--muted);--viz-warning:var(--warning);--blue:var(--chart-1);--green:var(--success);--orange:var(--warning);--yellow:var(--chart-3);--purple:var(--chart-4);--red:var(--destructive)}";

export const THEME_CANVAS_CSS = "html{background:var(--background)}";
const PAGE_NOT_STYLE = /<script\b.*?<\/script\b[^>]*>|\/\*.*?\*\/|<!--.*?--!?>/gis;
const PAGE_CANVAS = /(?:(?:^|[\s,;}>])(?:html|body)|:root)(?:[.#][^\s,{}<>+~:[.#]*|\[[^\]]*\]|:[\w-]+(?:\([^)]*\))?)*\s*(?:,[^{}<>]*)?\{(?:[^{}]*[;\s])?background(?:-color)?\s*:|<(?:html|body)\b[^>]*\b(?:bgcolor\s*=|style\s*=\s*["'](?:[^"']*[;\s])?background|class\s*=\s*["'][^"']*\bbg-)/is;

// A BOM, whitespace and comments may precede the doctype.
const LEADING_DOCTYPE = /^\uFEFF?(?:\s|<!--[\s\S]*?-->)*<!doctype[^>]*>/i;
/** A <meta> whose name attribute is exactly viewport, in any letter case. */
const PAGE_VIEWPORT = /<meta\s(?:[^>]*?\s)?name\s*=\s*(?:"viewport"|'viewport'|viewport[\s/>])/i;

/**
 * A saved HTML version as a page, styled as the daemon serves the live file:
 * AO's theme variables (the app's own, as a frame gets them), the base style,
 * and a phone viewport when the page has none, written in after the doctype
 * (before it, the page would drop into quirks mode). A version is stored raw,
 * and the daemon only writes this in for the current file.
 */
export function versionPageHtml(content: string, theme: RenderTheme): string {
	const canvas = PAGE_CANVAS.test(content.replace(PAGE_NOT_STYLE, " ")) ? "" : THEME_CANVAS_CSS;
	const head = `<style id="ao-theme">${renderThemeRule(theme)}</style><style>${BASE_PAGE_CSS}${canvas}</style>`
		+ (PAGE_VIEWPORT.test(content) ? "" : '<meta name="viewport" content="width=device-width, initial-scale=1">');
	const doctype = LEADING_DOCTYPE.exec(content);
	return doctype ? doctype[0] + head + content.slice(doctype[0].length) : `<!doctype html>${head}${content}`;
}

/**
 * A file's version list, and whether its machine keeps versions of media files
 * too (`mediaVersions`): an older daemon serves the live file under a media
 * version's label and refuses its restore, so those files show no history.
 */
export function parseVersionHistory(raw: unknown): { versions: ArtifactVersionSummary[]; media: boolean } {
	const data = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
	return { versions: parseVersionSummaries(data.versions), media: data.mediaVersions === true };
}

/** The version a share link serves: the newest kept one with the link's content. */
export function publishedVersionOf(versions: readonly ArtifactVersionSummary[], sha256: string | undefined): number | undefined {
	const wanted = sha256?.toLowerCase();
	return wanted ? versions.find((version) => version.fingerprint?.toLowerCase() === wanted)?.version : undefined;
}

export type ShareVersionRow = ArtifactVersionSummary & { current: boolean; published: boolean };

/**
 * The versions the Share page lists: the newest `shown`, the first being the
 * file's current content, and the published one even when it is older.
 */
export function shareVersionList(versions: readonly ArtifactVersionSummary[], published: number | undefined, current: number | undefined, shown: number): { rows: ShareVersionRow[]; total: number } {
	const picked = versions.slice(0, shown);
	const old = published !== undefined && !picked.some((version) => version.version === published) ? versions.find((version) => version.version === published) : undefined;
	if (old) picked[picked.length - 1] = old;
	return { rows: picked.map((version) => ({ ...version, current: version.version === current, published: version.version === published })), total: versions.length };
}

/**
 * What a version opened from the Share page can be flipped to: the published
 * version, this one, and the file's current content, each named once. Empty
 * when there is nothing else to look at.
 */
export function versionCompareChoices(version: number, current: number | undefined, published: number | undefined): Array<{ version: number; label: string }> {
	const choices: Array<{ version: number; label: string }> = [];
	if (published !== undefined) choices.push({ version: published, label: "Published" });
	if (version !== published && version !== current) choices.push({ version, label: "This version" });
	if (current !== undefined && current !== published) choices.push({ version: current, label: "Current" });
	return choices.length > 1 ? choices : [];
}

/**
 * The kept version that is the file on screen: the newest, once its content
 * hash matches. A newest version that lags the file, or that has no hash on an
 * older machine, is not called current.
 */
export function currentVersionOf(versions: readonly ArtifactVersionSummary[], sha256: string | undefined): number | undefined {
	const newest = versions[0];
	return newest?.fingerprint && sha256 && newest.fingerprint === sha256.toLowerCase() ? newest.version : undefined;
}

let restores = 0;
/** Counts a restore made from the version screen, so a page behind it (Share) reloads once it is back. */
export function noteArtifactRestore(): void {
	restores += 1;
}
export function artifactRestores(): number {
	return restores;
}
