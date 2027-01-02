import type { ArtifactRef, ConversationActivity, ConversationItem, MediaRef, RenderRef } from "../types/conversation";

export const RENDER_MIN_HEIGHT = 80;
export const RENDER_MAX_HEIGHT = 2000;
const RENDER_PATH = /^\/api\/v1\/sessions\/[^/]+\/renders\/[^/]+$/;
const MEDIA_PATH = /^\/api\/v1\/sessions\/[^/]+\/media\/[^/]+$/;
// A cloud session's render, served by its control plane (getSessionRender).
const CLOUD_RENDER_PATH = /^\/api\/cloud\/v1\/orgs\/([^/]+)\/sessions\/([^/]+)\/renders\/([^/]+)$/;
const MAX_MEASURED_WIDTHS = 16;

export function clampRenderHeight(height: number): number {
	return Math.min(RENDER_MAX_HEIGHT, Math.max(RENDER_MIN_HEIGHT, Math.round(height)));
}

/** The page a `render` activity points at, or undefined for anything malformed. */
/**
 * The page a `render` row points at, or undefined for anything malformed. A
 * daemon route by default; a cloud route only for a cloud session's chat
 * ("cloud"), whose surface keeps only rows naming that session's own pages
 * (readCloudRenderRef). A cloud path in any other chat is not framed.
 */
export function readRenderRef(detail: ConversationActivity["detail"], source: "daemon" | "cloud" = "daemon"): RenderRef | undefined {
	const render = detail?.event === "render" ? detail.render : undefined;
	if (
		!render ||
		typeof render.id !== "string" ||
		typeof render.title !== "string" ||
		typeof render.height !== "number" ||
		!Number.isFinite(render.height) ||
		typeof render.path !== "string" ||
		!(source === "cloud" ? CLOUD_RENDER_PATH : RENDER_PATH).test(render.path)
	) {
		return undefined;
	}
	const ref: RenderRef = { id: render.id, title: render.title, height: clampRenderHeight(render.height), path: render.path };
	// A malformed measurement costs only the measured first height, not the page.
	if (isMeasuredHeights(render.heights)) ref.heights = render.heights;
	return ref;
}

/** A photo, video or page the agent posted in the chat for the user to see. */
export const isPosted = (item: ConversationItem) =>
	item.kind === "activity" && item.activityKind === "system" && (item.detail?.event === "media" || item.detail?.event === "render");

/** The photo or video a `media` activity points at, or undefined for anything malformed. */
export function readMediaRef(detail: ConversationActivity["detail"]): MediaRef | undefined {
	const media = detail?.event === "media" ? detail.media : undefined;
	if (
		!media ||
		typeof media.id !== "string" ||
		media.id === "" ||
		(media.kind !== "image" && media.kind !== "video") ||
		typeof media.mimeType !== "string" ||
		typeof media.title !== "string" ||
		typeof media.bytes !== "number" ||
		!Number.isFinite(media.bytes) ||
		media.bytes < 0 ||
		typeof media.path !== "string" ||
		!MEDIA_PATH.test(media.path)
	) {
		return undefined;
	}
	const ref: MediaRef = {
		id: media.id,
		kind: media.kind,
		mimeType: media.mimeType,
		title: media.title,
		bytes: media.bytes,
		path: media.path,
	};
	if (typeof media.caption === "string" && media.caption.trim() !== "") ref.caption = media.caption;
	if (typeof media.filename === "string" && media.filename.trim() !== "") ref.filename = media.filename;
	if (isPixelSize(media.width) && isPixelSize(media.height)) {
		ref.width = media.width;
		ref.height = media.height;
	}
	return ref;
}

function isPixelSize(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/** Download file name for a posted photo or video, preserving its canonical extension. */
export function mediaFileName(media: Pick<MediaRef, "id" | "title" | "filename">): string {
	const dot = media.id.lastIndexOf(".");
	const ext = dot > 0 ? media.id.slice(dot) : "";
	const raw = media.title.trim() || media.filename?.trim() || "Media";
	const withoutExt = ext && raw.toLowerCase().endsWith(ext.toLowerCase()) ? raw.slice(0, -ext.length) : raw;
	const words = withoutExt.split(/[\s\p{Cc}\\/:*?"<>|]+/u).filter(Boolean);
	const name = Array.from(words.join(" ")).slice(0, MAX_FILE_NAME_CHARS).join("").trimEnd();
	return `${name || "Media"}${ext}`;
}

/** The cloud session and render a control-plane render path names. */
export interface CloudRenderTarget {
	orgId: string;
	sessionId: string;
	renderId: string;
}

/** The cloud render a path names, or undefined for a daemon render or anything else. */
export function cloudRenderTarget(path: string): CloudRenderTarget | undefined {
	const match = CLOUD_RENDER_PATH.exec(path);
	if (!match) return undefined;
	try {
		return { orgId: decodeURIComponent(match[1]!), sessionId: decodeURIComponent(match[2]!), renderId: decodeURIComponent(match[3]!) };
	} catch {
		return undefined;
	}
}

/**
 * The page a cloud session's `render` row points at, or undefined unless it
 * names a render of that very session. The worker in the session's sandbox can
 * write its own activity rows, so a row naming another session's page, or a
 * daemon route on this computer, is never framed.
 */
export function readCloudRenderRef(detail: ConversationActivity["detail"], orgId: string, sessionId: string): RenderRef | undefined {
	const ref = readRenderRef(detail, "cloud");
	const target = ref ? cloudRenderTarget(ref.path) : undefined;
	return target && target.orgId === orgId && target.sessionId === sessionId && target.renderId === ref!.id ? ref : undefined;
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

/** The longest link a framed page may ask to open. */
const MAX_LINK_LENGTH = 8192;

/**
 * A link a framed page asked to open, or undefined to drop it. The page can
 * send this with any URL, so it is trusted for nothing: only an absolute http
 * or https URL with a host and no user name or password opens, never
 * javascript:, data:, file: or another program's scheme. Returns the URL as
 * the parser reads it.
 */
export function readRenderLinkRequest(data: unknown): string | undefined {
	const raw = rpc(data, "ui/open-link")?.url;
	if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_LINK_LENGTH) return undefined;
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return undefined;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
	if (url.username || url.password || !url.hostname) return undefined;
	// Parsing can lengthen it (percent-encoding, punycode): bound what opens.
	if (url.href.length > MAX_LINK_LENGTH) return undefined;
	return url.href;
}

export function readRenderImageRequest(data: unknown): { src: string; alt: string } | undefined {
	const params = rpc(data, "ao/open-image");
	const src = params?.src;
	if (typeof src !== "string" || !/^data:image\//i.test(src)) return undefined;
	return { src, alt: typeof params?.alt === "string" ? params.alt : "" };
}

const MAX_CLIPBOARD_TEXT_LENGTH = 1_048_576;

export function readRenderClipboardWriteRequest(data: unknown): { id: string; text: string } | undefined {
	const params = rpc(data, "ao/clipboard-write");
	if (!params) return undefined;
	const id = (data as Record<string, unknown>).id;
	const text = params.text;
	if (typeof id !== "string" || !id || typeof text !== "string" || text.length > MAX_CLIPBOARD_TEXT_LENGTH) return undefined;
	return { id, text };
}

function canWriteHostClipboard(): boolean {
	return Boolean(
		(typeof window !== "undefined" && window.ao?.clipboard?.writeText)
		|| (typeof navigator !== "undefined" && navigator.clipboard?.writeText),
	);
}

export function handleRenderClipboardWrite(
	data: unknown,
	frame: HTMLIFrameElement,
	active: boolean,
	writeText: (text: string) => Promise<void>,
): boolean {
	const clipboard = readRenderClipboardWriteRequest(data);
	if (!clipboard) return false;
	if (!active) {
		frame.contentWindow?.postMessage({ jsonrpc: "2.0", id: clipboard.id, error: { code: -32000, message: "Clipboard write denied" } }, "*");
		return true;
	}
	if (!canWriteHostClipboard()) {
		frame.contentWindow?.postMessage({ jsonrpc: "2.0", id: clipboard.id, error: { code: -32000, message: "Clipboard write failed" } }, "*");
		return true;
	}
	void writeText(clipboard.text).then(
		() => frame.contentWindow?.postMessage({ jsonrpc: "2.0", id: clipboard.id, result: {} }, "*"),
		() => frame.contentWindow?.postMessage({ jsonrpc: "2.0", id: clipboard.id, error: { code: -32000, message: "Clipboard write failed" } }, "*"),
	);
	return true;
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
