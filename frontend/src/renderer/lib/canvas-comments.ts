// Picking elements inside canvas frames and handing comments to the agent.
//
// Picking reads the frame's page, drawn in the app (canvas-frame-document.ts),
// with the artifact comments' rules for what is pickable. Comments go to the agent as
// one artifact comment batch on the "Design canvas" (artifact-comment-batch),
// so the agent reads them, and the chat reads them back, the way it does
// comments on an artifact.
import {
	type ArtifactCommentBatch,
	formatArtifactCommentsWithMessage,
	parseArtifactCommentMessage,
} from "../../shared/artifact-comment-batch";
import type { Rect } from "./canvas-camera";

/** The style properties the canvas shows and edits, as CSS names. */
export const DESIGN_PROPS = ["color", "background-color", "font-family", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "text-align", "text-decoration-line", "border-radius", "translate", "width", "height", "border-color", "border-width", "border-style", "opacity", "object-fit"] as const;
export type DesignProp = (typeof DESIGN_PROPS)[number];
export type DesignStyle = Partial<Record<DesignProp, string>>;

/** An element inside a frame's page, as the page reported it. */
export type PickedElement = {
	rect: Rect;
	/** Its path from <body> (body>main:1>h1:1), kept in a comment's `selector`. */
	selector: string;
	tag: string;
	text: string;
	/** Its computed style, for the design bar. */
	style: DesignStyle;
	/** Whether it holds text alone, which the design bar may then replace. */
	plainText: boolean;
};

type CommentLike = {
	id: string;
	frameId: string;
	x?: number;
	y?: number;
	width?: number;
	height?: number;
	text: string;
	element?: { selector: string; tag: string; text?: string };
};

/** The batch's file: not a path on disk, the canvas itself (the agent's guide says so). */
export const CANVAS_COMMENTS_PATH = "canvas";
const CANVAS_COMMENTS_NAME = "Design canvas";
const MAX_FIELD = 300;
const PATH_PATTERN = /^body(>[A-Za-z][A-Za-z0-9-]*:[1-9][0-9]*)*$/;

/** One comment as a tile shows it: what it says, and where on which frame. */
export type CanvasCommentTileData = { id: string; text: string; frame: string; target?: string };

function shortText(value: unknown, max: number): string {
	return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

/**
 * The element a frame's page reported for a probe, or null. The page is the
 * agent's code, so every field is checked and shortened before it is used.
 */
export function readPickedElement(data: unknown): PickedElement | null {
	if (!data || typeof data !== "object") return null;
	const { rect, path, tag, text, name, style, plainText } = data as Record<string, unknown>;
	if (!rect || typeof rect !== "object" || typeof path !== "string" || path.length > 2048 || !PATH_PATTERN.test(path)) return null;
	if (typeof tag !== "string" || !/^[a-z][a-z0-9-]{0,39}$/i.test(tag)) return null;
	const { x, y, w, h } = rect as Record<string, unknown>;
	const numbers = [x, y, w, h];
	if (!numbers.every((value) => typeof value === "number" && Number.isFinite(value))) return null;
	const [left, top, width, height] = numbers as number[];
	if (width <= 0 || height <= 0) return null;
	const styles: DesignStyle = {};
	if (style && typeof style === "object") {
		for (const prop of DESIGN_PROPS) {
			const value = (style as Record<string, unknown>)[prop];
			if (typeof value === "string" && value.length <= 200) styles[prop] = value;
		}
	}
	return {
		rect: { x: left, y: top, width, height },
		selector: path,
		tag: tag.toLowerCase(),
		text: shortText(text, MAX_FIELD) || shortText(name, MAX_FIELD),
		style: styles,
		plainText: plainText === true,
	};
}

/** A short name for an element: its tag and a few words of its text. */
export function describeElement(element: { tag: string; text?: string }): string {
	const text = element.text?.trim();
	if (!text) return `<${element.tag}>`;
	const words = text.length > 40 ? `${text.slice(0, 40).trimEnd()}…` : text;
	return `<${element.tag}> “${words}”`;
}

function frameTitle(frameId: string, frames: readonly { id: string; title: string }[]): string {
	return (frames.find((item) => item.id === frameId)?.title ?? frameId).replace(/[“”\n]/g, "'");
}

/** Where on its frame a comment is, without the frame. */
function commentTarget(comment: CommentLike): string | undefined {
	if (comment.element) return describeElement(comment.element);
	if (comment.width && comment.height) return `area ${comment.width}×${comment.height}`;
	return undefined;
}

/**
 * Where a comment is, in the batch's words: its id, its frame, and its
 * element (with its path) or area or point. One line; the tiles read it back.
 */
function commentWhere(comment: CommentLike, frames: readonly { id: string; title: string }[]): string {
	const frame = `[${comment.id}] frame “${frameTitle(comment.frameId, frames)}”`;
	if (comment.element) return `${frame} › ${describeElement(comment.element)} at ${comment.element.selector}`;
	if (comment.width && comment.height) return `${frame} › area ${comment.width}×${comment.height} at (${comment.x ?? 0}, ${comment.y ?? 0})`;
	return `${frame} › point (${comment.x ?? 0}, ${comment.y ?? 0})`;
}

/** A comment as its tile shows it. */
export function canvasCommentTile(comment: CommentLike, frames: readonly { id: string; title: string }[]): CanvasCommentTileData {
	return { id: comment.id, text: comment.text.replace(/\s*\n\s*/g, " "), frame: frameTitle(comment.frameId, frames), target: commentTarget(comment) };
}

/** The comments as one artifact comment batch on the design canvas. */
export function canvasCommentBatch(comments: readonly CommentLike[], frames: readonly { id: string; title: string }[]): ArtifactCommentBatch {
	return {
		path: CANVAS_COMMENTS_PATH,
		name: CANVAS_COMMENTS_NAME,
		comments: comments.map((comment) => ({ place: { kind: "described", where: commentWhere(comment, frames) }, feedback: comment.text })),
	};
}

/**
 * The comments, as many as fit from the first, with what the user typed after
 * them, as one message of at most `maxBytes`: the batch the chat reads back.
 * `ids` are the comments it carries. Null when not even one fits.
 */
export function formatCanvasCommentsWithMessage(
	comments: readonly CommentLike[],
	frames: readonly { id: string; title: string }[],
	typed: string,
	maxBytes: number,
): { message: string; ids: string[] } | null {
	if (comments.length === 0) return null;
	const formatted = formatArtifactCommentsWithMessage(canvasCommentBatch(comments, frames), typed, maxBytes);
	return formatted ? { message: formatted.message, ids: comments.slice(0, formatted.count).map((comment) => comment.id) } : null;
}

const WHERE = /^\[([^\]]+)\] frame “([^”]*)”(?: › (.*))?$/;

/**
 * A sent message's text without the canvas comments it carried, and those
 * comments for its tiles. A message that is not a canvas batch comes back
 * unchanged.
 */
export function splitCanvasComments(text: string): { text: string; comments: CanvasCommentTileData[] } {
	const carried = parseArtifactCommentMessage(text);
	if (!carried || carried.batch.path !== CANVAS_COMMENTS_PATH) return { text, comments: [] };
	const comments = carried.batch.comments.map((comment, index): CanvasCommentTileData => {
		const where = comment.place.kind === "described" ? WHERE.exec(comment.place.where) : null;
		if (!where) return { id: String(index), text: comment.feedback, frame: "" };
		const target = where[3]?.replace(/ at body(>[A-Za-z][A-Za-z0-9-]*:\d+)*$/, "").replace(/ at \(-?\d+, -?\d+\)$/, "");
		return { id: where[1]!, frame: where[2]!, target: target?.startsWith("point ") ? undefined : target, text: comment.feedback.replace(/\s*\n\s*/g, " ") };
	});
	return { text: carried.message, comments };
}
