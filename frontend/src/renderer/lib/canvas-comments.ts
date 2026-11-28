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
	return [
		"Comments on the design canvas:",
		...lines,
		"",
		"Update the frames for these, then resolve each comment with canvas_resolve_comments.",
	].join("\n");
}
