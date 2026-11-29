// Picking elements inside canvas frames and handing comments to the agent.
import type { Rect } from "./canvas-camera";

/** An element inside a frame's page, as the page reported it. */
export type PickedElement = { rect: Rect; selector: string; tag: string; text: string };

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

const MAX_FIELD = 300;

const BLOCK_HEADING = "Comments on the design canvas:";
const BLOCK_FOOTER = "Update the frames for these, then resolve each comment with canvas_resolve_comments.";

/** One comment as a tile shows it: what it says, and where on which frame. */
export type CanvasCommentTileData = { id: string; text: string; frame: string; target?: string };

/**
 * The element a frame's page reported for a probe, or null. The page is the
 * agent's code, so every field is checked and shortened before it is used.
 */
export function readPickedElement(data: unknown): PickedElement | null {
	if (!data || typeof data !== "object") return null;
	const { rect, selector, tag, text } = data as Record<string, unknown>;
	if (!rect || typeof rect !== "object" || typeof selector !== "string" || typeof tag !== "string" || !selector) return null;
	const { x, y, width, height } = rect as Record<string, unknown>;
	const numbers = [x, y, width, height];
	if (!numbers.every((value) => typeof value === "number" && Number.isFinite(value))) return null;
	const [left, top, w, h] = numbers as number[];
	if (w <= 0 || h <= 0) return null;
	return {
		rect: { x: left, y: top, width: w, height: h },
		selector: selector.slice(0, MAX_FIELD),
		tag: tag.slice(0, 40).toLowerCase(),
		text: typeof text === "string" ? text.slice(0, MAX_FIELD) : "",
	};
}

/** A short name for an element: its tag and a few words of its text. */
export function describeElement(element: { tag: string; text?: string }): string {
	const text = element.text?.trim();
	if (!text) return `<${element.tag}>`;
	const words = text.length > 40 ? `${text.slice(0, 40).trimEnd()}…` : text;
	return `<${element.tag}> “${words}”`;
}

/** A comment as its tile shows it. */
export function canvasCommentTile(comment: CommentLike, frames: readonly { id: string; title: string }[]): CanvasCommentTileData {
	const frame = frames.find((item) => item.id === comment.frameId)?.title ?? comment.frameId;
	const target = comment.element
		? describeElement(comment.element)
		: comment.width && comment.height
			? `area ${comment.width}×${comment.height}`
			: undefined;
	return { id: comment.id, text: comment.text.replace(/\s*\n\s*/g, " "), frame, target };
}

const COMMENT_LINE = /^\d+\. \[([^\]]+)\] “(.+?)”(?: › (<[^>\s]+>(?: “.*?”)? \(`[^`]*`\)|area \d+×\d+ at \(-?\d+, -?\d+\)))?: (.*)$/;

/**
 * A sent message's text without the canvas comments it carried, and those
 * comments for its tiles. The block is the one formatCanvasComments writes;
 * a message without one comes back unchanged.
 */
export function splitCanvasComments(text: string): { text: string; comments: CanvasCommentTileData[] } {
	const start = text.startsWith(`${BLOCK_HEADING}\n`) ? 0 : text.indexOf(`\n\n${BLOCK_HEADING}\n`);
	if (start < 0) return { text, comments: [] };
	const block = text.slice(start).replace(/^\n\n/, "");
	const comments: CanvasCommentTileData[] = [];
	for (const line of block.split("\n").slice(1)) {
		const match = COMMENT_LINE.exec(line);
		if (!match) continue;
		const target = match[3]?.replace(/ \(`[^`]*`\)$/, "").replace(/ at \(-?\d+, -?\d+\)$/, "");
		comments.push({ id: match[1], frame: match[2], target, text: match[4] });
	}
	if (comments.length === 0) return { text, comments: [] };
	return { text: text.slice(0, start).trimEnd(), comments };
}

/**
 * The open comments as a message for the agent: one line per comment with
 * its frame and element, so it can find what each one is about.
 */
export function formatCanvasComments(comments: readonly CommentLike[], frames: readonly { id: string; title: string }[]): string {
	const titles = new Map(frames.map((frame) => [frame.id, frame.title]));
	const lines = comments.map((comment, index) => {
		const frame = titles.get(comment.frameId) ?? comment.frameId;
		const where = comment.element
			? ` › ${describeElement(comment.element)} (\`${comment.element.selector}\`)`
			: comment.width && comment.height
				? ` › area ${comment.width}×${comment.height} at (${comment.x ?? 0}, ${comment.y ?? 0})`
				: "";
		const text = comment.text.replace(/\s*\n\s*/g, " ");
		return `${index + 1}. [${comment.id}] “${frame}”${where}: ${text}`;
	});
	return [BLOCK_HEADING, ...lines, "", BLOCK_FOOTER].join("\n");
}
