import type { ConversationItem } from "../types/conversation";
import { nextCanvasFramePlace, type Rect } from "./canvas-camera";
import { mcpToolArguments, mcpToolName } from "./mcp-tool";

/** A frame an agent call is still drawing: where it will land, at the size it asked for. */
export type PendingCanvasFrame = Rect & {
	id: string;
	/** The title the call gave the frame, once its arguments have arrived. */
	title?: string;
};

/** What the pending draws need of a frame already on the canvas. */
export type PlacedCanvasFrame = Rect & { id: string; title: string; updatedAt: string };

export type PendingCanvasDraws = {
	pendingFrames: PendingCanvasFrame[];
	editingFrameIds: ReadonlySet<string>;
};

/** The size of a new frame whose arguments have not arrived yet, on an empty canvas. */
const DEFAULT_WIDTH = 720;
const DEFAULT_HEIGHT = 520;
const MIN_FRAME_SIZE = 32;

const EMPTY_PENDING: PendingCanvasFrame[] = [];
const EMPTY_EDITING: ReadonlySet<string> = new Set();

/**
 * The canvas writes the agent has in flight: a skeleton where each new frame
 * will land (the same place canvas.nextPlace gives it, since the canvas ignores
 * an agent's x and y for a new frame), and the frames being rewritten.
 *
 * Only calls in a running turn count: a turn that was interrupted or failed can
 * leave its tool row marked running, and its skeleton must not stay. A frame
 * written after a call started is that call's write, already on the board, so
 * it gets no skeleton and the canvas does not jump.
 */
export function pendingCanvasDraws(
	items: readonly ConversationItem[],
	runningTurnIds: ReadonlySet<string>,
	frames: readonly PlacedCanvasFrame[],
): PendingCanvasDraws {
	if (runningTurnIds.size === 0) return { pendingFrames: EMPTY_PENDING, editingFrameIds: EMPTY_EDITING };
	const framesById = new Map(frames.map((frame) => [frame.id, frame]));
	const placed: Rect[] = frames.map(({ x, y, width, height }) => ({ x, y, width, height }));
	const lastFrame = frames[frames.length - 1];
	const defaultWidth = lastFrame?.width ?? DEFAULT_WIDTH;
	const defaultHeight = lastFrame?.height ?? DEFAULT_HEIGHT;
	const pendingFrames: PendingCanvasFrame[] = [];
	const editingFrameIds = new Set<string>();

	const place = (id: string, width: number, height: number, title?: string) => {
		const { x, y } = nextCanvasFramePlace(placed, width, height);
		pendingFrames.push({ id, title, x, y, width, height });
		placed.push({ x, y, width, height });
	};

	for (const item of items) {
		if (item.kind !== "activity" || item.activityKind !== "mcp_tool") continue;
		if (item.status !== "running" && item.status !== "pending") continue;
		if (!item.turnId || !runningTurnIds.has(item.turnId)) continue;
		const { server, tool } = mcpToolName(item);
		if (server !== "ao" || (tool !== "canvas_put_frames" && tool !== "canvas_edit_frame")) continue;
		const rawArgs = mcpToolArguments(item);
		const args = isRecord(rawArgs) ? rawArgs : {};
		const startedAt = Date.parse(item.createdAt);
		const landed = (frame: PlacedCanvasFrame) => Number.isFinite(startedAt) && Date.parse(frame.updatedAt) >= startedAt;

		if (tool === "canvas_edit_frame") {
			const target = typeof args.id === "string" ? framesById.get(args.id) : undefined;
			if (target && !landed(target)) editingFrameIds.add(target.id);
			continue;
		}

		const specs = Array.isArray(args.frames) ? args.frames : [];
		if (specs.length === 0) {
			// The arguments stream in only once the page is written: until then
			// the call is one new frame the size of the last one.
			if (!frames.some(landed)) place(`pending:${item.id}`, defaultWidth, defaultHeight);
			continue;
		}
		specs.forEach((raw, index) => {
			const spec = isRecord(raw) ? raw : {};
			const target = typeof spec.id === "string" ? framesById.get(spec.id) : undefined;
			if (target) {
				// A long page can arrive truncated, without its html.
				if (!landed(target) && (typeof spec.html === "string" || args.truncated === true)) editingFrameIds.add(target.id);
				return;
			}
			const title = typeof spec.title === "string" ? spec.title.trim() : "";
			if (title && frames.some((frame) => frame.title === title && landed(frame))) return;
			const width = typeof spec.width === "number" && spec.width >= MIN_FRAME_SIZE ? spec.width : defaultWidth;
			const height = typeof spec.height === "number" && spec.height >= MIN_FRAME_SIZE ? spec.height : defaultHeight;
			place(`pending:${item.id}:${index}`, width, height, title || undefined);
		});
	}

	return {
		pendingFrames: pendingFrames.length > 0 ? pendingFrames : EMPTY_PENDING,
		editingFrameIds: editingFrameIds.size > 0 ? editingFrameIds : EMPTY_EDITING,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
