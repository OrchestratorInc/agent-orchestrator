// Photos and videos an agent posts with `media_post` / `ao media`. The daemon
// records each as a `system` activity whose detail is `{ event: "media", media }`
// and serves the file, Range requests included, from the session's media route.
// Mirrors readMediaRef in frontend/src/renderer/lib/render-frame.ts.
import type { ActivityDetail, ConversationActivity } from "./types";

export type MediaRef = {
	id: string;
	kind: "image" | "video";
	mimeType: string;
	title: string;
	bytes: number;
	path: string;
	caption?: string;
	filename?: string;
	/** A photo's size in pixels, when the daemon could read it. */
	width?: number;
	height?: number;
};

const MEDIA_PATH = /^\/api\/v1\/sessions\/[^/]+\/media\/[^/]+$/;

/** A path to one of a machine session's posted photos or videos. */
export function isMediaPath(path: string): boolean {
	return MEDIA_PATH.test(path);
}

/** The photo or video a `media` row points at, or undefined for anything malformed. */
export function readMediaRef(detail: ActivityDetail | undefined): MediaRef | undefined {
	const media = detail?.event === "media" ? detail.media as Record<string, unknown> | undefined : undefined;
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
		!isMediaPath(media.path)
	) {
		return undefined;
	}
	const ref: MediaRef = { id: media.id, kind: media.kind, mimeType: media.mimeType, title: media.title, bytes: media.bytes, path: media.path };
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

/** A loaded image's reported size: an SVG's may be fractional. */
function isDrawnSize(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** The tallest a photo is drawn in the thread; the viewer shows it whole. */
export const PHOTO_MAX_HEIGHT = 320;

/**
 * The box a photo is drawn in, set before it loads so it arrives in the space
 * it already holds: its own size, narrowed to the row and to the height cap.
 * A photo of unknown size gets a 4:3 box the width of the row until it loads
 * and its own size is known (see rememberMediaSize).
 */
export function photoBox(media: Pick<MediaRef, "width" | "height">, rowWidth: number): { width: number; height: number } {
	const { width, height } = media;
	if (!width || !height) {
		const boxWidth = Math.max(1, Math.floor(rowWidth));
		return { width: boxWidth, height: Math.min(PHOTO_MAX_HEIGHT, Math.round(boxWidth * 0.75)) };
	}
	const scale = Math.min(1, rowWidth / width, PHOTO_MAX_HEIGHT / height);
	// Kept at least a point each way: a very tall, thin photo still has a box to tap.
	return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

type PixelSize = { width: number; height: number };
const MAX_REMEMBERED_SIZES = 200;
const rememberedSizes = new Map<string, PixelSize>();

/**
 * The size a photo the daemon could not measure, an SVG most often, turned
 * out to have once it loaded. Kept by media id, which names the same bytes for
 * good, so a row drawn again starts in its own shape instead of the 4:3 box.
 */
export function rememberedMediaSize(mediaId: string): PixelSize | undefined {
	return rememberedSizes.get(mediaId);
}

/** Keeps a loaded photo's size; returns false when the size is unusable or already known. */
export function rememberMediaSize(mediaId: string, size: { width?: number; height?: number }): boolean {
	const { width, height } = size;
	if (!isDrawnSize(width) || !isDrawnSize(height)) return false;
	const known = rememberedSizes.get(mediaId);
	if (known && known.width === width && known.height === height) return false;
	rememberedSizes.delete(mediaId);
	rememberedSizes.set(mediaId, { width, height });
	if (rememberedSizes.size > MAX_REMEMBERED_SIZES) rememberedSizes.delete(rememberedSizes.keys().next().value!);
	return true;
}

/** "Video · MP4 · 12.4 MB": what the card says under the title. */
export function mediaDetails(media: Pick<MediaRef, "kind" | "mimeType" | "bytes">): string {
	const format = /\/(?:x-)?([a-z0-9.+-]+)$/i.exec(media.mimeType)?.[1];
	const label = format === "quicktime" ? "MOV" : format === "svg+xml" ? "SVG" : format?.toUpperCase();
	return [media.kind === "video" ? "Video" : "Photo", label, media.bytes > 0 ? formatMediaSize(media.bytes) : undefined].filter(Boolean).join(" · ");
}

function formatMediaSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const CLAUDE_MCP_NAME = /^mcp__(.+?)__(.+)$/;
const CODEX_MCP_SUMMARY = /^Called (\S+?)\/(\S+)$/;
const AGY_MCP_SUMMARY = /^Run mcp_([A-Za-z0-9-]+)_(\S+)$/;

/**
 * A finished `media_post` call needs no row: the photo or video it posted is
 * its own row right after, and the tool's answer is a note to the agent. A call
 * whose answer does not name the media it posted failed and keeps its row, as
 * one still running does. Mirrors the desktop's mediaPostView.
 */
export function isShownMediaPost(activity: ConversationActivity): boolean {
	if (activity.activityKind !== "mcp_tool" || activity.status !== "completed") return false;
	const detail = activity.detail;
	if (detail?.success === false || detail?.error) return false;
	const name = mcpToolName(activity);
	if (name?.server !== "ao" || name.tool !== "media_post") return false;
	const texts = mcpResultTexts(activity);
	return texts.length === 0 || texts.some((text) => /\(media [^)\s]+\)/.test(text));
}

function mcpToolName(activity: ConversationActivity): { server?: string; tool: string } | undefined {
	const detail = activity.detail;
	const server = detail?.server ?? detail?.namespace;
	if (detail?.toolName && server) return { tool: detail.toolName, server };
	for (const name of [detail?.providerToolName, detail?.toolName, activity.summary]) {
		const match = name ? CLAUDE_MCP_NAME.exec(name.trim()) : null;
		if (match) return { server: match[1], tool: match[2] };
	}
	const called = CODEX_MCP_SUMMARY.exec(activity.summary.trim()) ?? AGY_MCP_SUMMARY.exec(activity.summary.trim());
	return called ? { server: called[1], tool: called[2] } : undefined;
}

/** The text blocks a tool answered with: Codex under `result.content`, ACP in `content` items. */
function mcpResultTexts(activity: ConversationActivity): string[] {
	const detail = activity.detail;
	const texts: string[] = [];
	const collect = (block: unknown) => {
		if (!block || typeof block !== "object") return;
		const record = block as Record<string, unknown>;
		if (record.type === "content") return collect(record.content);
		if (record.type === "text" && typeof record.text === "string") texts.push(record.text);
	};
	const result = detail?.result;
	const resultContent = result && typeof result === "object" ? (result as Record<string, unknown>).content : undefined;
	if (Array.isArray(resultContent)) resultContent.forEach(collect);
	const content: unknown = detail?.content;
	if (Array.isArray(content)) content.forEach(collect);
	if (texts.length === 0 && typeof detail?.output === "string") texts.push(detail.output);
	return texts.map((text) => text.trim()).filter(Boolean);
}
