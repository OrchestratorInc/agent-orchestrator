import type { ConversationItem, ConversationSnapshot } from "../types/conversation";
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
	// Where each frame on the canvas sits in placed, so a move or resize earlier
	// in a call shifts the skeletons after it, as the store applies it first.
	const placedIndex = new Map(frames.map((frame, index) => [frame.id, index]));
	const lastFrame = frames[frames.length - 1];
	const defaultWidth = lastFrame?.width ?? DEFAULT_WIDTH;
	const defaultHeight = lastFrame?.height ?? DEFAULT_HEIGHT;
	const pendingFrames: PendingCanvasFrame[] = [];
	const editingFrameIds = new Set<string>();

	// New frames the calls name by id, so a later entry that moves or resizes
	// one changes its skeleton, as the store applies it to the frame it made.
	const pendingById = new Map<string, PendingCanvasFrame>();

	const place = (id: string, width: number, height: number, title?: string) => {
		const { x, y } = nextCanvasFramePlace(placed, width, height);
		const pending: PendingCanvasFrame = { id, title, x, y, width, height };
		pendingFrames.push(pending);
		placed.push(pending);
		return pending;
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
			// The arguments arrive once the agent has written the call, before it
			// runs: until then it is one new frame the size of the last one. A
			// frame saved meanwhile is not this call's write, so it stays.
			place(`pending:${item.id}`, defaultWidth, defaultHeight);
			continue;
		}
		specs.forEach((raw, index) => {
			const spec = isRecord(raw) ? raw : {};
			const id = typeof spec.id === "string" ? spec.id.trim() : "";
			const target = id ? framesById.get(id) : undefined;
			if (target) {
				if (landed(target)) return;
				// A long page arrives without its html, marked truncated.
				if (typeof spec.html === "string" || args.truncated === true) editingFrameIds.add(target.id);
				const index = placedIndex.get(target.id);
				const rect = index === undefined ? undefined : placed[index];
				if (rect) applyGeometry(rect, spec);
				return;
			}
			const provisional = id ? pendingById.get(id) : undefined;
			if (provisional) {
				applyGeometry(provisional, spec);
				return;
			}
			const title = typeof spec.title === "string" ? spec.title.trim() : "";
			// A new frame named by id lands under that id (above); one named after
			// its title is matched by title.
			if (!id && title && frames.some((frame) => frame.title === title && landed(frame))) return;
			const width = typeof spec.width === "number" && spec.width >= MIN_FRAME_SIZE ? spec.width : defaultWidth;
			const height = typeof spec.height === "number" && spec.height >= MIN_FRAME_SIZE ? spec.height : defaultHeight;
			const pending = place(`pending:${item.id}:${index}`, width, height, title || undefined);
			if (id) pendingById.set(id, pending);
		});
	}

	return {
		pendingFrames: pendingFrames.length > 0 ? pendingFrames : EMPTY_PENDING,
		editingFrameIds: editingFrameIds.size > 0 ? editingFrameIds : EMPTY_EDITING,
	};
}

/** A later entry's move or resize, applied as the store applies it. */
function applyGeometry(rect: Rect, spec: Record<string, unknown>) {
	if (typeof spec.x === "number") rect.x = spec.x;
	if (typeof spec.y === "number") rect.y = spec.y;
	if (typeof spec.width === "number" && spec.width >= MIN_FRAME_SIZE) rect.width = spec.width;
	if (typeof spec.height === "number" && spec.height >= MIN_FRAME_SIZE) rect.height = spec.height;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const NO_PENDING_DRAWS: PendingCanvasDraws = { pendingFrames: EMPTY_PENDING, editingFrameIds: EMPTY_EDITING };

/**
 * The draws in a loaded conversation, newest page first. A turn or item can sit
 * on more than one page, and an older page may still hold a turn as running
 * after the live page (page 0) ended it: as mergePagesList does, the newest
 * copy wins.
 */
export function conversationCanvasDraws(
	pages: readonly Pick<ConversationSnapshot, "items" | "turns">[],
	frames: readonly PlacedCanvasFrame[],
): PendingCanvasDraws {
	if (pages.length === 0) return NO_PENDING_DRAWS;
	const turnStates = new Map<string, string>();
	for (let i = pages.length - 1; i >= 0; i--) {
		for (const turn of pages[i]!.turns) turnStates.set(turn.id, turn.state);
	}
	const runningTurnIds = new Set<string>();
	for (const [id, state] of turnStates) if (state === "running") runningTurnIds.add(id);
	if (runningTurnIds.size === 0) return NO_PENDING_DRAWS;
	if (pages.length === 1) return pendingCanvasDraws(pages[0]!.items, runningTurnIds, frames);
	const items = new Map<string, ConversationItem>();
	for (let i = pages.length - 1; i >= 0; i--) {
		for (const item of pages[i]!.items) items.set(`${item.kind}:${item.id}`, item);
	}
	return pendingCanvasDraws([...items.values()].sort((a, b) => a.sequence - b.sequence), runningTurnIds, frames);
}
