import type { ArtifactRef, ConversationActivity, RenderRef, ReportCardRef } from "../types/conversation";

export const RENDER_MIN_HEIGHT = 80;
export const RENDER_MAX_HEIGHT = 2000;
const RENDER_PATH = /^\/api\/v1\/sessions\/[^/]+\/renders\/[^/]+$/;
const MAX_MEASURED_WIDTHS = 16;

export function clampRenderHeight(height: number): number {
	return Math.min(RENDER_MAX_HEIGHT, Math.max(RENDER_MIN_HEIGHT, Math.round(height)));
}

/** The page a `render` activity points at, or undefined for anything malformed. */
export function readRenderRef(detail: ConversationActivity["detail"]): RenderRef | undefined {
	const render = detail?.event === "render" ? detail.render : undefined;
	if (
		!render ||
		typeof render.id !== "string" ||
		typeof render.title !== "string" ||
		typeof render.height !== "number" ||
		!Number.isFinite(render.height) ||
		typeof render.path !== "string" ||
		!RENDER_PATH.test(render.path)
	) {
		return undefined;
	}
	const ref: RenderRef = { id: render.id, title: render.title, height: clampRenderHeight(render.height), path: render.path };
	// A malformed measurement costs only the measured first height, not the page.
	if (isMeasuredHeights(render.heights)) ref.heights = render.heights;
	return ref;
}

/** What the thread shows of a reported artifact: it names the file, and opens it by its path. */
export type ReportedArtifact = Pick<ArtifactRef, "path" | "name">;

/**
 * The HTML artifact an `artifact` activity points at, or undefined for anything
 * malformed. The thread never loads the page, so the event's `url` is not read.
 */
export function readArtifactRef(detail: ConversationActivity["detail"]): ReportedArtifact | undefined {
	const artifact = detail?.event === "artifact" ? detail.artifact : undefined;
	if (!artifact || typeof artifact.path !== "string" || !isRelativePath(artifact.path) || typeof artifact.name !== "string") {
		return undefined;
	}
	return { path: artifact.path, name: artifact.name };
}

/** Non-empty, not rooted or drive-lettered, and no `..` segment. */
function isRelativePath(path: string): boolean {
	return path !== "" && !/^([a-z]:|[\\/])/i.test(path) && !path.split(/[\\/]/).includes("..");
}

const isPositiveInteger = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value > 0;

/** 1-16 `[width, height]` pairs of positive integers, in increasing width. */
function isMeasuredHeights(heights: unknown): heights is Array<[number, number]> {
	return (
		Array.isArray(heights) &&
		heights.length > 0 &&
		heights.length <= MAX_MEASURED_WIDTHS &&
		heights.every(
			(pair, index) =>
				Array.isArray(pair) &&
				pair.length === 2 &&
				isPositiveInteger(pair[0]) &&
				isPositiveInteger(pair[1]) &&
				(index === 0 || pair[0] > heights[index - 1][0]),
		)
	);
}

/**
 * The page's height at a frame width, from the heights measured at other
 * widths. Between two measured widths a breakpoint could make the page as tall
 * as either, so it takes the taller; outside them, the nearest one.
 */
export function measuredRenderHeight(heights: Array<[number, number]>, width: number): number {
	let narrower = heights[0]!;
	let wider = heights[heights.length - 1]!;
	for (const pair of heights) {
		if (pair[0] <= width) narrower = pair;
		if (pair[0] >= width) {
			wider = pair;
			break;
		}
	}
	return Math.max(narrower[1], wider[1]);
}

/** Longest saved-render file name, in code points, before ".html". */
const MAX_FILE_NAME_CHARS = 120;

/**
 * The file a saved render is written to: the words of its title, split at
 * whitespace, control characters, and characters a file system refuses.
 * renderpage.FileName in the daemon names it the same way.
 */
export function renderFileName(title: string): string {
	const words = title.split(/[\s\p{Cc}\\/:*?"<>|]+/u).filter(Boolean);
	const name = Array.from(words.join(" ")).slice(0, MAX_FILE_NAME_CHARS).join("").trimEnd();
	return `${name || "Page"}.html`;
}

export interface RenderTheme {
	appearance: "light" | "dark";
	variables: Record<string, string>;
}

// Agent-facing names (documented in commands/render.md) -> AO's semantic tokens
// in frontend/src/styles/tokens.css. getComputedStyle resolves their var() chains.
const THEME_TOKENS: ReadonlyArray<readonly [string, string]> = [
	["--background", "--color-bg-primary"],
	["--foreground", "--color-text-primary"],
	["--muted", "--color-bg-tertiary"],
	["--muted-foreground", "--color-text-muted"],
	["--card", "--color-bg-secondary"],
	["--card-foreground", "--color-text-primary"],
	["--popover", "--color-bg-elevated"],
	["--border", "--color-border"],
	["--border-strong", "--color-border-strong"],
	["--primary", "--color-accent"],
	["--primary-foreground", "--color-accent-foreground"],
	["--accent", "--color-accent"],
	["--accent-foreground", "--color-accent-foreground"],
	["--success", "--color-success"],
	["--warning", "--color-warning"],
	["--destructive", "--color-danger"],
	["--code", "--color-text-markdown-code"],
	["--link", "--color-text-markdown-link"],
	["--chart-1", "--color-brand-logo"],
	["--font-sans", "--font-family-base"],
	["--font-mono", "--font-family-mono"],
	["--radius", "--radius-md"],
];

// ponytail: fixed categorical series for agent pages only (never AO chrome);
// AO's own --chart-* tokens are grayscale. Swap for tokens once design names some.
const CHART_SERIES = {
	dark: ["#2dd4bf", "#fbbf24", "#c084fc", "#fb7185", "#a3e635"],
	light: ["#0d9488", "#d97706", "#9333ea", "#e11d48", "#65a30d"],
} as const;

export function readRenderTheme(root: HTMLElement = document.documentElement): RenderTheme {
	const appearance = root.getAttribute("data-theme") === "light" ? "light" : "dark";
	const style = getComputedStyle(root);
	const variables: Record<string, string> = {};
	for (const [name, token] of THEME_TOKENS) {
		const value = style.getPropertyValue(token).trim();
		if (value) variables[name] = value;
	}
	CHART_SERIES[appearance].forEach((color, index) => {
		variables[`--chart-${index + 2}`] = color;
	});
	return { appearance, variables };
}

export function renderThemesEqual(left: RenderTheme, right: RenderTheme): boolean {
	return left.appearance === right.appearance && JSON.stringify(left.variables) === JSON.stringify(right.variables);
}

/** Where the page shows: inline in the thread, or expanded in the dialog. */
export type RenderDisplayMode = "inline" | "fullscreen";

/** The fragment a render reads its theme and wrapping choice from before first paint. */
export function renderThemeFragment(theme: RenderTheme, displayMode: RenderDisplayMode, wrapContent = false): string {
	return `#ao-theme=${encodeURIComponent(JSON.stringify({ ...theme, displayMode, wrapContent, openImages: true }))}`;
}

/** Live theme and wrapping updates; displayMode is the MCP Apps host-context field. */
export function renderThemeMessage(theme: RenderTheme, displayMode: RenderDisplayMode, wrapContent = false) {
	return {
		jsonrpc: "2.0",
		method: "ui/notifications/host-context-changed",
		params: { theme: theme.appearance, styles: { variables: theme.variables }, displayMode, wrapContent, openImages: true },
	} as const;
}

function rpc(data: unknown, method: string): Record<string, unknown> | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const message = data as Record<string, unknown>;
	if (message.jsonrpc !== "2.0" || message.method !== method) return undefined;
	return typeof message.params === "object" && message.params !== null ? (message.params as Record<string, unknown>) : undefined;
}

export function readRenderContentHeight(data: unknown): number | undefined {
	const height = rpc(data, "ui/notifications/size-changed")?.height;
	return typeof height === "number" && Number.isFinite(height) && height > 0 ? height : undefined;
}

export function readRenderLinkRequest(data: unknown): string | undefined {
	const url = rpc(data, "ui/open-link")?.url;
	return typeof url === "string" && /^https?:\/\//i.test(url) ? url : undefined;
}

export function readRenderImageRequest(data: unknown): { src: string; alt: string } | undefined {
	const params = rpc(data, "ao/open-image");
	const src = params?.src;
	if (typeof src !== "string" || !/^data:image\//i.test(src)) return undefined;
	return { src, alt: typeof params?.alt === "string" ? params.alt : "" };
}

export interface RenderRect {
	left: number;
	top: number;
	width: number;
	height: number;
}

export type RenderSelection = { text: "" } | { text?: string; first: RenderRect; extent: RenderRect };

function readRenderRect(value: unknown): RenderRect | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { left, top, width, height } = value as Record<string, unknown>;
	return [left, top, width, height].every((each) => typeof each === "number" && Number.isFinite(each))
		? { left, top, width, height } as RenderRect
		: undefined;
}

export function readRenderSelection(data: unknown): RenderSelection | undefined {
	const params = rpc(data, "ao/selection");
	const text = params?.text;
	if (!params || (text !== undefined && typeof text !== "string")) return undefined;
	if (text === "") return { text };
	const first = readRenderRect(params.first);
	const extent = readRenderRect(params.extent);
	return first && extent ? { ...(text === undefined ? {} : { text }), first, extent } : undefined;
}

const MAX_CARD_OPTIONS = 6;
const MAX_CARD_LINKS = 5;

function isHttpUrl(value: unknown): value is string {
	if (typeof value !== "string") return false;
	try {
		const { protocol } = new URL(value);
		return protocol === "http:" || protocol === "https:";
	} catch {
		return false;
	}
}

/**
 * The question card a `report.card` activity carries, or undefined for anything
 * malformed. Only http(s) links survive, and a recommendation survives only when
 * it names one of the options.
 */
export function readReportCard(detail: ConversationActivity["detail"]): ReportCardRef | undefined {
	const card = detail?.event === "report.card" ? detail.reportCard : undefined;
	if (!card || typeof card.question !== "string" || card.question.trim() === "") return undefined;
	const options = Array.isArray(card.options)
		? card.options.filter((option): option is string => typeof option === "string" && option.trim() !== "").slice(0, MAX_CARD_OPTIONS)
		: [];
	const links = Array.isArray(card.links) ? card.links.filter(isHttpUrl).slice(0, MAX_CARD_LINKS) : [];
	return {
		question: card.question,
		...(options.length > 0 ? { options } : {}),
		...(typeof card.recommended === "string" && options.includes(card.recommended) ? { recommended: card.recommended } : {}),
		...(typeof card.reason === "string" && card.reason.trim() !== "" ? { reason: card.reason } : {}),
		...(links.length > 0 ? { links } : {}),
	};
}
