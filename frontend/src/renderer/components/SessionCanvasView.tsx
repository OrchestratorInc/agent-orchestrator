import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { type InfiniteData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Frame as FrameIcon, MessageSquarePlus, Minus, MousePointer2, Plus } from "@/components/app-icons";
import { Button } from "./ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuShortcut, ContextMenuTrigger } from "./ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import {
	addCanvasComment,
	canvasFrameUrl,
	type CanvasComment,
	type CanvasFrame,
	readCanvasFramePage,
	readCanvasFrameSource,
	resolveCanvasComments,
	saveCanvasFrameHtml,
	type SessionCanvas,
	storeCanvas,
} from "../hooks/useSessionCanvas";
import { CanvasDesignBar, type DesignChange } from "./CanvasDesignBar";
import { applyDesignEdit, type DesignEdit, mergeDesignEdits } from "../lib/canvas-design";
import { describeElement, type PickedElement, readPickedElement } from "../lib/canvas-comments";
import { applyFrameDesign, describeFrameElement, frameBody, frameElementAt, frameElementAtPoint, renderFrameDocument } from "../lib/canvas-frame-document";
import { apiClient, apiErrorCode, apiErrorMessage } from "../lib/api-client";
import { wheelZoomFactor } from "../lib/artifact-zoom";
import {
	areaOnFrame,
	boundsOf,
	type Camera,
	camerasEqual,
	canvasKeyAction,
	cycleFrame,
	fitCamera,
	MAX_CANVAS_ZOOM,
	nextCanvasFramePlace,
	type Point,
	type Rect,
	steppedCanvasZoom,
	wheelPanDelta,
	zoomAt,
	zoomTo,
} from "../lib/canvas-camera";
import { conversationQueryKey } from "../hooks/useConversation";
import { mcpToolArguments, mcpToolName } from "../lib/mcp-tool";
import type { ConversationSnapshot } from "../types/conversation";
import { isMacPlatform } from "../lib/platform";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";

const EMPTY_FRAMES: CanvasFrame[] = [];
const EMPTY_COMMENTS: CanvasComment[] = [];
const EMPTY_PENDING_FRAMES: PendingCanvasFrame[] = [];
const EMPTY_EDITING_IDS: ReadonlySet<string> = new Set();
const DEFAULT_PENDING_WIDTH = 720;
const DEFAULT_PENDING_HEIGHT = 520;

type PendingCanvasFrame = {
	id: string;
	title: string;
	x: number;
	y: number;
	width: number;
	height: number;
};

function usePendingCanvasDraws(
	sessionId: string,
	hostId: string | undefined,
	frames: readonly CanvasFrame[],
): { pendingFrames: PendingCanvasFrame[]; editingFrameIds: ReadonlySet<string> } {
	const queryClient = useQueryClient();
	const key = useMemo(() => conversationQueryKey(sessionId, hostId), [hostId, sessionId]);
	const data = useSyncExternalStore(
		useCallback((onChange) => queryClient.getQueryCache().subscribe(onChange), [queryClient]),
		() => queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(key),
	);

	return useMemo(() => {
		const pages = data?.pages;
		if (!pages || pages.length === 0) {
			return { pendingFrames: EMPTY_PENDING_FRAMES, editingFrameIds: EMPTY_EDITING_IDS };
		}
		const framesById = new Map(frames.map((frame) => [frame.id, frame]));
		const placed: Rect[] = frames.map((frame) => ({ x: frame.x, y: frame.y, width: frame.width, height: frame.height }));
		const lastFrame = frames[frames.length - 1];
		const defaultWidth = lastFrame?.width ?? DEFAULT_PENDING_WIDTH;
		const defaultHeight = lastFrame?.height ?? DEFAULT_PENDING_HEIGHT;

		const pendingFrames: PendingCanvasFrame[] = [];
		const editingFrameIds = new Set<string>();

		for (const page of pages) {
			for (const item of page.items) {
				if (item.kind !== "activity" || item.activityKind !== "mcp_tool") continue;
				if (item.status !== "running" && item.status !== "pending") continue;
				const { server, tool } = mcpToolName(item);
				if (server !== "ao") continue;
				const rawArgs = mcpToolArguments(item);
				const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
				// A frame written after this call started is this call's write,
				// already on the board: no skeleton for it, so nothing jumps.
				const startedAt = Date.parse(item.createdAt);
				const landed = (frame: CanvasFrame) => Number.isFinite(startedAt) && Date.parse(frame.updatedAt) >= startedAt;

				if (tool === "canvas_edit_frame") {
					const target = typeof args.id === "string" ? framesById.get(args.id) : undefined;
					if (target && !landed(target)) editingFrameIds.add(target.id);
					continue;
				}
				if (tool !== "canvas_put_frames") continue;

				const rawFrames = Array.isArray(args.frames) ? args.frames : [];
				if (rawFrames.length > 0) {
					for (let i = 0; i < rawFrames.length; i += 1) {
						const raw = rawFrames[i];
						const spec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
						const target = typeof spec.id === "string" ? framesById.get(spec.id) : undefined;
						if (target) {
							if (!landed(target) && (typeof spec.html === "string" || args.truncated === true)) editingFrameIds.add(target.id);
							continue;
						}
						const specTitle = typeof spec.title === "string" ? spec.title.trim() : "";
						if (specTitle && frames.some((frame) => frame.title === specTitle && landed(frame))) continue;
						const width = typeof spec.width === "number" && spec.width >= 32 ? spec.width : defaultWidth;
						const height = typeof spec.height === "number" && spec.height >= 32 ? spec.height : defaultHeight;
						// The canvas places a new frame itself and ignores the agent's x and y.
						const { x, y } = nextCanvasFramePlace(placed, width, height);
						const title = specTitle || "Drawing frame…";
						pendingFrames.push({ id: `pending:${item.id}:${i}`, title, x, y, width, height });
						placed.push({ x, y, width, height });
					}
				} else if (!frames.some(landed)) {
					const auto = nextCanvasFramePlace(placed, defaultWidth, defaultHeight);
					pendingFrames.push({
						id: `pending:${item.id}`,
						title: "Drawing frame…",
						x: auto.x,
						y: auto.y,
						width: defaultWidth,
						height: defaultHeight,
					});
					placed.push({ x: auto.x, y: auto.y, width: defaultWidth, height: defaultHeight });
				}
			}
		}

		return {
			pendingFrames: pendingFrames.length > 0 ? pendingFrames : EMPTY_PENDING_FRAMES,
			editingFrameIds: editingFrameIds.size > 0 ? editingFrameIds : EMPTY_EDITING_IDS,
		};
	}, [data, frames]);
}
/** How long a frame's page has to answer what is under a point. */
/** How long after the last design change it is saved into the frame. */
const DESIGN_SAVE_MS = 450;
/** Programmatic moves (fit, zoom buttons) glide; gestures follow the fingers 1:1. */
const ANIMATE_MS = 240;
const ANIMATE_EASE = "cubic-bezier(0.16, 1, 0.3, 1)";
/** A press that moves less than this is a click, not a pan. */
const DRAG_SLOP_PX = 3;
/** How long a frame the agent just rewrote stays outlined. */
const WRITE_FLASH_MS = 1200;

type ViewMemory = { camera: Camera; follow: boolean };
/** An element picked inside a frame, in that frame's own pixels. */
type ElementMark = { frameId: string; element: PickedElement };
/** A comment being written, pinned at a point of a frame. */
type CommentDraft = { frameId: string; x: number; y: number; width?: number; height?: number; element: PickedElement | null };
/** An area being dragged out, in board pixels: it may start off any frame. */
type Sketch = { x0: number; y0: number; x1: number; y1: number };
/** A drag shorter than this, in frame pixels, is a click on an element rather than an area. */
const MIN_AREA_PX = 6;

function sketchRect(sketch: Sketch) {
	return {
		x: Math.min(sketch.x0, sketch.x1),
		y: Math.min(sketch.y0, sketch.y1),
		width: Math.abs(sketch.x1 - sketch.x0),
		height: Math.abs(sketch.y1 - sketch.y0),
	};
}
const BOARD_ORIGIN = { x: 0, y: 0 };

/** Where each session's canvas was left, so switching tabs or sessions comes back to the same view. */
const viewMemory = new Map<string, ViewMemory>();

function exportFrame(sessionId: string, frameId: string) {
	return apiClient.POST("/api/v1/sessions/{sessionId}/canvas/export", {
		params: { path: { sessionId } },
		body: { ids: [frameId] },
	});
}

/** A Shift chord as the platform writes it: ⇧1 on macOS, Shift+1 elsewhere. */
function shiftKeys(mac: boolean, key: string): string {
	return mac ? `\u21e7${key}` : `Shift+${key}`;
}

function prefersReducedMotion(): boolean {
	return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

/** The frame a DOM node belongs to, and whether it is the frame's title. */
function frameTarget(target: EventTarget | null): { id: string | null; title: boolean } {
	const element = target instanceof Element ? target : null;
	const frame = element?.closest<HTMLElement>("[data-canvas-frame]");
	return { id: frame?.dataset.canvasFrame ?? null, title: Boolean(element?.closest("[data-canvas-title]")) };
}

/**
 * The frame at a screen point. Clicks and double-clicks after a press target
 * the board, which captured the pointer, so their own target names no frame.
 */
function frameAtPoint(clientX: number, clientY: number): { id: string | null; title: boolean } {
	for (const element of document.elementsFromPoint(clientX, clientY)) {
		const target = frameTarget(element);
		if (target.id) return target;
	}
	return { id: null, title: false };
}

/**
 * The design canvas: an infinite board of frames the agent draws, each a
 * sandboxed page at its own size. It moves like Figma or Paper: two-finger
 * scroll pans, pinch or Cmd/Ctrl+scroll zooms at the pointer, dragging the
 * board, Space+drag or a middle-button drag pans, and Shift+1 / Shift+2 /
 * Shift+0 zoom to fit, to the selection and to 100%. Frames never take the
 * pointer, so gestures over them move the board. Holding Cmd (Ctrl) outlines
 * the element under the pointer and Cmd+click selects it; C, or the toolbar,
 * drops comments, which wait above the chat composer until a message sends them.
 */
export const SessionCanvasView = memo(function SessionCanvasView({
	sessionId,
	hostId,
	canvas,
	onOpenArtifacts,
}: {
	sessionId: string;
	hostId?: string;
	canvas: SessionCanvas | undefined;
	onOpenArtifacts?: () => void;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const frames = canvas?.frames ?? EMPTY_FRAMES;
	const comments = canvas?.comments ?? EMPTY_COMMENTS;
	const { pendingFrames, editingFrameIds } = usePendingCanvasDraws(sessionId, hostId, frames);
	const layoutRects = useMemo<readonly Rect[]>(() => (pendingFrames.length > 0 ? [...frames, ...pendingFrames] : frames), [frames, pendingFrames]);
	const viewportRef = useRef<HTMLDivElement>(null);
	const worldRef = useRef<HTMLDivElement>(null);
	const zoomLabelRef = useRef<HTMLSpanElement>(null);
	const remembered = viewMemory.get(sessionId);
	const cameraRef = useRef<Camera>(remembered?.camera ?? { x: 0, y: 0, zoom: 1 });
	// Until the user moves the view, it keeps every frame in sight as the agent adds them.
	const followRef = useRef(remembered?.follow ?? true);
	const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const framesRef = useRef(frames);
	framesRef.current = frames;
	const layoutRectsRef = useRef(layoutRects);
	layoutRectsRef.current = layoutRects;
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [selectedMark, setSelectedMark] = useState<ElementMark | null>(null);
	const [hoverMark, setHoverMark] = useState<ElementMark | null>(null);
	const [modHeld, setModHeld] = useState(false);
	const [commenting, setCommenting] = useState(false);
	const [draft, setDraft] = useState<CommentDraft | null>(null);
	const [sketch, setSketch] = useState<Sketch | null>(null);
	// What the open draft card holds, so a drag never throws away a comment being written.
	const draftText = useRef("");
	const [spaceHeld, setSpaceHeld] = useState(false);
	const [panning, setPanning] = useState(false);
	const selectedRef = useRef(selectedId);
	selectedRef.current = selectedId;
	const drag = useRef<{ pointerId: number; startX: number; startY: number; camera: Camera; moved: boolean; frameId: string | null; title: boolean; mod: boolean; area: boolean } | null>(null);
	const mac = useMemo(isMacPlatform, []);
	// Cmd+click picks an element on macOS; Ctrl+click elsewhere (Ctrl+click is a right-click on a Mac).
	const modOf = useCallback((event: { metaKey: boolean; ctrlKey: boolean }) => (mac ? event.metaKey : event.ctrlKey), [mac]);
	const picking = modHeld || commenting;
	const pickingRef = useRef(picking);
	pickingRef.current = picking;

	// The zoom the screen-size parts (titles, pins, outlines) are drawn for. It
	// changes only once the view stops: changing it re-lays those parts out, and
	// doing that on every step of a pinch was what made the board lag.
	const committedZoom = useRef<number | null>(null);
	const zooming = useRef(false);
	const apply = useCallback((next: Camera, animate = false) => {
		cameraRef.current = next;
		viewMemory.set(sessionId, { camera: next, follow: followRef.current });
		const world = worldRef.current;
		const board = viewportRef.current;
		if (!world || !board) return;
		const glide = animate && !prefersReducedMotion();
		// Writes only on change: rewriting a style or the label on every step of a
		// pinch dirties the page and re-lays it out each frame.
		const transition = glide ? `transform ${ANIMATE_MS}ms ${ANIMATE_EASE}` : "none";
		if (world.style.transition !== transition) world.style.transition = transition;
		world.style.transform = `translate3d(${next.x}px, ${next.y}px, 0) scale(${next.zoom})`;
		if (committedZoom.current === null) {
			committedZoom.current = next.zoom;
			world.style.setProperty("--canvas-zoom", String(next.zoom));
		} else if (!zooming.current && Math.abs(next.zoom - committedZoom.current) > 1e-6) {
			// While it zooms, the screen-size parts hide until it stops (styles.css).
			zooming.current = true;
			board.dataset.zooming = "";
		}
		// One layer while moving so a pan stays smooth; dropped once still, so
		// the frames re-raster sharp at the new zoom instead of staying blurred.
		if (world.style.willChange !== "transform") world.style.willChange = "transform";
		clearTimeout(settleTimer.current);
		settleTimer.current = setTimeout(() => {
			const settledWorld = worldRef.current;
			const settledBoard = viewportRef.current;
			if (!settledWorld || !settledBoard) return;
			settledWorld.style.willChange = "auto";
			const zoom = cameraRef.current.zoom;
			if (zoom !== committedZoom.current) {
				committedZoom.current = zoom;
				settledWorld.style.setProperty("--canvas-zoom", String(zoom));
			}
			const label = `${Math.round(zoom * 100)}%`;
			if (zoomLabelRef.current && zoomLabelRef.current.textContent !== label) zoomLabelRef.current.textContent = label;
			zooming.current = false;
			delete settledBoard.dataset.zooming;
		}, glide ? ANIMATE_MS + 60 : 180);
	}, [sessionId]);

	useEffect(() => () => clearTimeout(settleTimer.current), []);

	const viewportSize = useCallback(() => {
		const rect = viewportRef.current?.getBoundingClientRect();
		return rect && rect.width > 0 && rect.height > 0 ? { width: rect.width, height: rect.height } : undefined;
	}, []);
	const viewportCenter = useCallback((): Point => {
		const size = viewportSize();
		return { x: (size?.width ?? 0) / 2, y: (size?.height ?? 0) / 2 };
	}, [viewportSize]);

	const fitTo = useCallback((rects: readonly Rect[], maxZoom: number, animate: boolean) => {
		const bounds = boundsOf(rects);
		const size = viewportSize();
		if (!bounds || !size) return;
		const next = fitCamera(bounds, size, maxZoom);
		if (!camerasEqual(next, cameraRef.current)) apply(next, animate);
	}, [apply, viewportSize]);

	const zoomToFit = useCallback((animate = true) => {
		followRef.current = true;
		// Remember follow mode even when the view already fits and nothing moves.
		viewMemory.set(sessionId, { camera: cameraRef.current, follow: true });
		fitTo(layoutRectsRef.current, 1, animate);
	}, [fitTo, sessionId]);
	const zoomToFrame = useCallback((frameId: string | null) => {
		const frame = framesRef.current.find((entry) => entry.id === frameId);
		if (!frame) {
			zoomToFit();
			return;
		}
		followRef.current = false;
		fitTo([frame], MAX_CANVAS_ZOOM, true);
	}, [fitTo, zoomToFit]);
	const zoomStep = useCallback((direction: 1 | -1, anchor?: Point) => {
		followRef.current = false;
		const camera = cameraRef.current;
		apply(zoomTo(camera, steppedCanvasZoom(camera.zoom, direction), anchor ?? viewportCenter()), true);
	}, [apply, viewportCenter]);
	const zoomToActualSize = useCallback(() => {
		followRef.current = false;
		apply(zoomTo(cameraRef.current, 1, viewportCenter()), true);
	}, [apply, viewportCenter]);

	// The first paint shows the remembered view, or fits the frames.
	useLayoutEffect(() => {
		apply(cameraRef.current);
		if (followRef.current) fitTo(layoutRectsRef.current, 1, false);
	}, [apply, fitTo]);

	// Follow the agent: while the user has not moved the view, a frame added,
	// moved or resized brings the whole canvas back into sight.
	const layoutKey = layoutRects.map((rect, index) => `${index}:${rect.x},${rect.y},${rect.width},${rect.height}`).join("|");
	const lastLayoutKey = useRef(layoutKey);
	useEffect(() => {
		if (lastLayoutKey.current === layoutKey) return;
		const hadFrames = lastLayoutKey.current !== "";
		lastLayoutKey.current = layoutKey;
		if (followRef.current) fitTo(layoutRectsRef.current, 1, hadFrames);
	}, [fitTo, layoutKey]);

	// A frame that is gone cannot stay selected or hold a mark or a draft; a
	// rewritten one may have moved its elements, so its marks go too.
	const lastRevisions = useRef(new Map<string, number>());
	const keepMarks = useRef(new Set<string>());
	// Revisions written by the canvas's own design saves ("frame:revision"): the
	// live page already shows the change, so the frame keeps it instead of reloading.
	const quietRevisions = useRef(new Set<string>());
	useEffect(() => {
		const previous = lastRevisions.current;
		const next = new Map(frames.map((frame) => [frame.id, frame.revision]));
		lastRevisions.current = next;
		// A rewrite by the canvas's own design save keeps the marks: it changed only the selected element's look.
		const changed = [...previous.keys()].filter((frameId) => next.has(frameId) && previous.get(frameId) !== next.get(frameId));
		const staleIds = new Set([...previous.keys()].filter((frameId) => !next.has(frameId)));
		for (const frameId of changed) {
			if (!keepMarks.current.delete(frameId)) staleIds.add(frameId);
		}
		const stale = (frameId: string) => staleIds.has(frameId);
		setSelectedId((id) => (id && !next.has(id) ? null : id));
		setSelectedMark((mark) => (mark && stale(mark.frameId) ? null : mark));
		setHoverMark((mark) => (mark && stale(mark.frameId) ? null : mark));
		setDraft((current) => (current && !next.has(current.frameId) ? null : current));
	}, [frames]);

	// Frames are drawn in this page (canvas-frame-document.ts), so picking and
	// design previews read and change their DOM directly. Both answer with the
	// element as it is now, in the shape readPickedElement reads.
	const frameParts = useCallback((frameId: string) => {
		const host = viewportRef.current?.querySelector<HTMLElement>(`[data-canvas-frame="${CSS.escape(frameId)}"] [data-canvas-frame-host]`);
		const frame = framesRef.current.find((entry) => entry.id === frameId);
		const body = host ? frameBody(host) : null;
		return host && body && frame ? { host, body, width: frame.width } : null;
	}, []);
	// What is under a point in a frame, by the artifact comments' rules for what is pickable.
	const probeAt = useCallback(async (frameId: string, point: Point): Promise<PickedElement | null> => {
		const parts = frameParts(frameId);
		if (!parts || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
		const hit = frameElementAtPoint(parts.host, parts.width, point.x, point.y);
		return hit ? readPickedElement(describeFrameElement(hit, parts.body, parts.host, parts.width)) : null;
	}, [frameParts]);
	// A style or text edit previewed on one element of a frame, found by its path.
	const previewDesign = useCallback((frameId: string, edit: DesignEdit): PickedElement | null => {
		const parts = frameParts(frameId);
		const element = parts ? frameElementAt(parts.body, edit.path) : null;
		if (!parts || !element) return null;
		applyFrameDesign(element, edit.style, edit.text);
		return readPickedElement(describeFrameElement(element, parts.body, parts.host, parts.width));
	}, [frameParts]);

	// Design edits on the selected element: previewed in its page at once
	// (previewDesign) and saved into the frame's source shortly after the last
	// change, one save at a time. The save rewrites the frame, which keeps its
	// selection (keepMarks, above).
	const selectedMarkRef = useRef(selectedMark);
	selectedMarkRef.current = selectedMark;
	const [designError, setDesignError] = useState<string | null>(null);
	// The frame revision an edit was made on: the save is refused when the
	// frame was rewritten since, so the edit never lands on another element.
	const pendingDesign = useRef<{ frameId: string; revision: number; edit: DesignEdit } | null>(null);
	// The canvas's own saves, "frame:revision saved from" → revision saved:
	// an edit made before one of them returned still belongs to the page it wrote.
	const ownSaves = useRef(new Map<string, number>());
	// Puts a frame back to its saved page after a save did not go through,
	// keeping a newer edit still waiting to be saved on top of it.
	const restoreFrame = useCallback(async (frameId: string, html?: string) => {
		const frame = framesRef.current.find((entry) => entry.id === frameId);
		const host = viewportRef.current?.querySelector<HTMLElement>(`[data-canvas-frame="${CSS.escape(frameId)}"] [data-canvas-frame-host]`);
		if (!frame || !host) return;
		try {
			const source = html ?? (await readCanvasFramePage(sessionId, frameId)).html;
			if (!(await renderFrameDocument(host, source, canvasFrameUrl(sessionId, frame)))) return;
		} catch {
			return;
		}
		const pending = pendingDesign.current;
		if (pending?.frameId === frameId) previewDesign(frameId, pending.edit);
		const mark = selectedMarkRef.current;
		const parts = mark?.frameId === frameId ? frameParts(frameId) : null;
		const element = mark && parts ? frameElementAt(parts.body, mark.element.selector) : null;
		const picked = element && parts ? readPickedElement(describeFrameElement(element, parts.body, parts.host, parts.width)) : null;
		setSelectedMark((current) => (picked && current?.frameId === frameId && current.element.selector === picked.selector ? { frameId, element: picked } : current));
	}, [frameParts, previewDesign, sessionId]);
	const designTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const designSaving = useRef<Promise<void>>(Promise.resolve());
	const flushDesign = useCallback(() => {
		clearTimeout(designTimer.current);
		const next = pendingDesign.current;
		pendingDesign.current = null;
		if (!next) return;
		designSaving.current = designSaving.current.then(async () => {
			let page: { html: string; revision: number } | undefined;
			try {
				// The edit was made on one revision of the page; a rewrite since may
				// have moved its element, so the edit is refused, never re-aimed.
				// The save then names the revision it read, so an agent rewrite
				// while it is in flight is refused too, not overwritten.
				page = await readCanvasFramePage(sessionId, next.frameId);
				let base = next.revision;
				for (let saved = ownSaves.current.get(`${next.frameId}:${base}`); saved !== undefined; saved = ownSaves.current.get(`${next.frameId}:${base}`)) base = saved;
				if (page.revision !== base) {
					setDesignError(t("canvas.design.errorChanged"));
					await restoreFrame(next.frameId, page.html);
					return;
				}
				const result = applyDesignEdit(page.html, next.edit);
				if ("error" in result) {
					setDesignError(t(result.error === "markup" ? "canvas.design.errorMarkup" : "canvas.design.errorMissing"));
					await restoreFrame(next.frameId, page.html);
					return;
				}
				keepMarks.current.add(next.frameId);
				const saved = await saveCanvasFrameHtml(sessionId, next.frameId, result.html, page.revision);
				const savedFrame = saved.frames.find((frame) => frame.id === next.frameId);
				if (savedFrame) {
					quietRevisions.current.add(`${savedFrame.id}:${savedFrame.revision}`);
					ownSaves.current.set(`${savedFrame.id}:${page.revision}`, savedFrame.revision);
				}
				storeCanvas(queryClient, sessionId, saved);
				setDesignError(null);
			} catch (cause) {
				keepMarks.current.delete(next.frameId);
				const changed = apiErrorCode(cause instanceof Error ? cause.cause : cause) === "CANVAS_FRAME_CHANGED";
				setDesignError(t(changed ? "canvas.design.errorChanged" : "canvas.design.errorSave"));
				// A refused save means the page was rewritten after it was read:
				// the frame goes back to what is saved now, read again. Recovery
				// runs in the save queue, so the next save waits for it.
				await restoreFrame(next.frameId, changed ? undefined : page?.html);
			}
		});
	}, [queryClient, restoreFrame, sessionId, t]);
	useEffect(() => flushDesign, [flushDesign]);
	const selectedPath = selectedMark ? `${selectedMark.frameId} ${selectedMark.element.selector}` : null;
	useEffect(() => setDesignError(null), [selectedPath]);
	const editSelection = useCallback((change: DesignChange) => {
		const mark = selectedMarkRef.current;
		if (!mark) return;
		const edit: DesignEdit = { path: mark.element.selector, tag: mark.element.tag, style: change.style ?? {}, text: change.text };
		const revision = framesRef.current.find((frame) => frame.id === mark.frameId)?.revision;
		if (revision === undefined) return;
		const element = previewDesign(mark.frameId, edit);
		if (element) {
			setSelectedMark((current) => (current && current.frameId === mark.frameId && current.element.selector === element.selector ? { frameId: mark.frameId, element } : current));
		}
		// Another element's edit is saved first, then this one waits for the next pause.
		const pending = pendingDesign.current;
		if (pending && (pending.frameId !== mark.frameId || pending.edit.path !== edit.path)) flushDesign();
		// A merged edit keeps the revision its first change was made on.
		const merged = pendingDesign.current;
		pendingDesign.current = { frameId: mark.frameId, revision: merged?.revision ?? revision, edit: mergeDesignEdits(merged?.edit ?? null, edit) };
		clearTimeout(designTimer.current);
		designTimer.current = setTimeout(flushDesign, DESIGN_SAVE_MS);
	}, [flushDesign, previewDesign]);

	/** A screen point as a point on a frame's page, in its own pixels. */
	const framePoint = useCallback((frameId: string, clientX: number, clientY: number): Point | null => {
		const frame = framesRef.current.find((entry) => entry.id === frameId);
		const rect = viewportRef.current?.getBoundingClientRect();
		if (!frame || !rect) return null;
		const camera = cameraRef.current;
		return {
			x: Math.min(frame.width, Math.max(0, (clientX - rect.left - camera.x) / camera.zoom - frame.x)),
			y: Math.min(frame.height, Math.max(0, (clientY - rect.top - camera.y) / camera.zoom - frame.y)),
		};
	}, []);
	const boardPoint = useCallback((clientX: number, clientY: number, camera = cameraRef.current): Point | null => {
		const rect = viewportRef.current?.getBoundingClientRect();
		if (!rect) return null;
		return { x: (clientX - rect.left - camera.x) / camera.zoom, y: (clientY - rect.top - camera.y) / camera.zoom };
	}, []);

	// While Cmd is held or comment mode is on, the element under the pointer is
	// outlined. One probe is in flight at a time and only the latest point is
	// asked next, so a fast pointer never queues up a backlog.
	const pointer = useRef<{ clientX: number; clientY: number; frameId: string | null } | null>(null);
	const hoverBusy = useRef(false);
	const hoverQueued = useRef(false);
	const pumpHover = useCallback(() => {
		if (hoverBusy.current) {
			hoverQueued.current = true;
			return;
		}
		const at = pointer.current;
		const point = at?.frameId ? framePoint(at.frameId, at.clientX, at.clientY) : null;
		if (!at?.frameId || !point || !pickingRef.current) {
			setHoverMark(null);
			return;
		}
		const frameId = at.frameId;
		hoverBusy.current = true;
		void probeAt(frameId, point).then((element) => {
			hoverBusy.current = false;
			if (pickingRef.current && pointer.current?.frameId === frameId) {
				setHoverMark((mark) => (element ? (sameMark(mark, frameId, element) ? mark : { frameId, element }) : null));
			}
			if (hoverQueued.current) {
				hoverQueued.current = false;
				pumpHover();
			}
		});
	}, [framePoint, probeAt]);
	useEffect(() => {
		if (picking) pumpHover();
		else setHoverMark(null);
	}, [picking, pumpHover]);

	// Cmd can be pressed or let go anywhere, and a lost window focus never leaves it held.
	useEffect(() => {
		const isMod = (event: KeyboardEvent) => event.key === (mac ? "Meta" : "Control");
		const onDown = (event: KeyboardEvent) => {
			if (isMod(event)) setModHeld(true);
		};
		const onUp = (event: KeyboardEvent) => {
			if (isMod(event)) setModHeld(false);
		};
		const onBlur = () => setModHeld(false);
		window.addEventListener("keydown", onDown);
		window.addEventListener("keyup", onUp);
		window.addEventListener("blur", onBlur);
		return () => {
			window.removeEventListener("keydown", onDown);
			window.removeEventListener("keyup", onUp);
			window.removeEventListener("blur", onBlur);
		};
	}, [mac]);

	const openDraft = useCallback(async (frameId: string, point: Point, known?: PickedElement | null) => {
		const element = known === undefined ? await probeAt(frameId, point) : known;
		setSelectedId(frameId);
		setSelectedMark(null);
		setDraft({ frameId, x: Math.round(point.x), y: Math.round(point.y), element });
	}, [probeAt]);
	const startComment = useCallback(() => {
		// With an element selected, C comments on it straight away.
		const mark = selectedMark;
		if (mark) {
			const { rect } = mark.element;
			void openDraft(mark.frameId, { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }, mark.element);
			return;
		}
		setCommenting(true);
	}, [openDraft, selectedMark]);
	// The selection's Comment button: on an element, a comment pinned to it; on
	// a whole frame, a comment over all of it, so the agent knows which frame.
	const commentOnSelection = useCallback(() => {
		if (selectedMark) {
			startComment();
			return;
		}
		const frame = framesRef.current.find((item) => item.id === selectedRef.current);
		if (!frame) return;
		setDraft({ frameId: frame.id, x: 0, y: 0, width: frame.width, height: frame.height, element: null });
	}, [selectedMark, startComment]);

	const postDraft = useCallback(async (text: string): Promise<boolean> => {
		const current = draft;
		if (!current || !text.trim()) return false;
		try {
			const next = await addCanvasComment(sessionId, {
				frameId: current.frameId,
				x: current.x,
				y: current.y,
				...(current.width && current.height ? { width: current.width, height: current.height } : {}),
				text,
				...(current.element ? { element: { selector: current.element.selector, tag: current.element.tag, text: current.element.text } } : {}),
			});
			storeCanvas(queryClient, sessionId, next);
			setDraft(null);
			viewportRef.current?.focus({ preventScroll: true });
			return true;
		} catch (cause) {
			useUiStore.getState().showGlobalToast(t("canvas.commentFailed"), cause instanceof Error ? cause.message : undefined, "error");
			return false;
		}
	}, [draft, queryClient, sessionId, t]);
	const resolveComment = useCallback(async (commentId: string) => {
		try {
			storeCanvas(queryClient, sessionId, await resolveCanvasComments(sessionId, [commentId]));
		} catch (cause) {
			useUiStore.getState().showGlobalToast(t("canvas.resolveFailed"), cause instanceof Error ? cause.message : undefined, "error");
		}
	}, [queryClient, sessionId, t]);
	const contextPoint = useRef<{ clientX: number; clientY: number } | null>(null);
	const commentAtMenuPoint = useCallback((frameId: string) => {
		const at = contextPoint.current;
		const point = at ? framePoint(frameId, at.clientX, at.clientY) : null;
		void openDraft(frameId, point ?? { x: 0, y: 0 });
	}, [framePoint, openDraft]);

	useEffect(() => {
		const viewport = viewportRef.current;
		if (!viewport || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => {
			if (followRef.current) fitTo(framesRef.current, 1, false);
		});
		observer.observe(viewport);
		return () => observer.disconnect();
	}, [fitTo]);

	// Wheel: pinch (Chromium reports it as Ctrl+wheel) and Cmd/Ctrl+scroll zoom
	// at the pointer; plain two-finger scroll and the mouse wheel pan. Native and
	// non-passive so the page never scrolls or zooms instead.
	useEffect(() => {
		const viewport = viewportRef.current;
		if (!viewport) return;
		const onWheel = (event: WheelEvent) => {
			event.preventDefault();
			followRef.current = false;
			const rect = viewport.getBoundingClientRect();
			const camera = cameraRef.current;
			if (event.ctrlKey || event.metaKey) {
				apply(zoomAt(camera, wheelZoomFactor(event), { x: event.clientX - rect.left, y: event.clientY - rect.top }));
				return;
			}
			const delta = wheelPanDelta(event, rect.height);
			apply({ ...camera, x: camera.x - delta.x, y: camera.y - delta.y });
		};
		viewport.addEventListener("wheel", onWheel, { passive: false });
		return () => viewport.removeEventListener("wheel", onWheel);
	}, [apply]);

	// Space can be let go anywhere, and a lost window focus never leaves the hand stuck.
	useEffect(() => {
		if (!spaceHeld) return;
		const release = (event?: KeyboardEvent) => {
			if (!event || event.key === " ") setSpaceHeld(false);
		};
		const onBlur = () => release();
		window.addEventListener("keyup", release);
		window.addEventListener("blur", onBlur);
		return () => {
			window.removeEventListener("keyup", release);
			window.removeEventListener("blur", onBlur);
		};
	}, [spaceHeld]);

	const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
		// React bubbles events from portals (a frame's menu) up the component
		// tree; only presses on the board itself start a pan or a click.
		if (!event.currentTarget.contains(event.target as Node)) return;
		if (event.button !== 0 && event.button !== 1) return;
		if ((event.target as Element).closest?.("[data-canvas-chrome]")) return;
		const target = frameTarget(event.target);
		event.preventDefault();
		viewportRef.current?.focus({ preventScroll: true });
		// A plain drag draws an area to comment on, from anywhere on the board;
		// Cmd (Ctrl), Space or the middle button pans instead.
		const area = event.button === 0 && !spaceHeld && !modOf(event);
		// A press during an animated zoom or fit stops the view where it is on
		// screen, so the drag starts from what the user sees, not the target.
		const world = worldRef.current;
		// Only while a transition runs: the transition style stays set after one
		// ends, and the computed transform is rounded, so snapping then would
		// read as a zoom change and flash the titles and pins.
		if (world && typeof world.getAnimations === "function" && world.getAnimations().length > 0 && typeof DOMMatrixReadOnly !== "undefined") {
			const shown = getComputedStyle(world).transform;
			if (shown && shown !== "none") {
				const matrix = new DOMMatrixReadOnly(shown);
				apply({ x: matrix.e, y: matrix.f, zoom: matrix.a });
			}
		}
		drag.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, camera: cameraRef.current, moved: false, frameId: target.id, title: target.title, mod: modOf(event), area };
		event.currentTarget.setPointerCapture(event.pointerId);
	};
	const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
		const current = drag.current;
		const inside = event.currentTarget.contains(event.target as Node) && !(event.target as Element).closest?.("[data-canvas-chrome]");
		pointer.current = { clientX: event.clientX, clientY: event.clientY, frameId: inside && !current?.moved ? frameTarget(event.target).id : null };
		if (modOf(event) !== modHeld) setModHeld(modOf(event));
		if (pickingRef.current) pumpHover();
		if (!current || current.pointerId !== event.pointerId) return;
		const dx = event.clientX - current.startX;
		const dy = event.clientY - current.startY;
		if (current.area) {
			if (!current.moved && Math.hypot(dx, dy) < DRAG_SLOP_PX) return;
			current.moved = true;
			// The start stays where it was pressed, even if the wheel pans mid-drag.
			const start = boardPoint(current.startX, current.startY, current.camera);
			const end = boardPoint(event.clientX, event.clientY);
			if (start && end) setSketch({ x0: start.x, y0: start.y, x1: end.x, y1: end.y });
			return;
		}
		if (!current.moved) {
			if (Math.hypot(dx, dy) < DRAG_SLOP_PX) return;
			current.moved = true;
			followRef.current = false;
			setPanning(true);
		}
		apply({ ...current.camera, x: current.camera.x + dx, y: current.camera.y + dy });
	};
	const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
		const current = drag.current;
		if (!current || current.pointerId !== event.pointerId) return;
		drag.current = null;
		setPanning(false);
		if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
		if (current.area && current.moved) {
			const drawn = sketch;
			setSketch(null);
			if (!drawn || event.type === "pointercancel") return;
			const landed = areaOnFrame(framesRef.current, sketchRect(drawn));
			if (!landed || (draft && draftText.current.trim())) return;
			const { frame, rect } = landed;
			if (rect.width >= MIN_AREA_PX && rect.height >= MIN_AREA_PX) {
				setSelectedId(frame.id);
				setSelectedMark(null);
				// Rounds the edges, not the size, so the area never pokes past the frame.
				const left = Math.round(rect.x);
				const top = Math.round(rect.y);
				setDraft({ frameId: frame.id, x: left, y: top, width: Math.round(rect.x + rect.width) - left, height: Math.round(rect.y + rect.height) - top, element: null });
			}
			return;
		}
		if (current.moved || event.type === "pointercancel" || event.button !== 0) return;
		const frameId = current.frameId;
		const point = frameId && !current.title ? framePoint(frameId, event.clientX, event.clientY) : null;
		if (commenting) {
			// In comment mode a click on a page drops a comment; one elsewhere drops the draft.
			if (frameId && point) void openDraft(frameId, point);
			else setDraft(null);
			return;
		}
		setDraft(null);
		if (current.mod && frameId && point) {
			// Cmd+click selects the element under the pointer inside the frame.
			setSelectedId(frameId);
			void probeAt(frameId, point).then((element) => setSelectedMark(element ? { frameId, element } : null));
			return;
		}
		// A click selects the frame under it; one on the board clears the selection.
		setSelectedId(frameId);
		setSelectedMark(null);
	};
	const onDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
		if (!event.currentTarget.contains(event.target as Node)) return;
		if ((event.target as Element).closest?.("[data-canvas-chrome]") || commenting) return;
		const target = frameAtPoint(event.clientX, event.clientY);
		if (!target.id) return;
		// Double-clicking a frame zooms to it.
		setSelectedId(target.id);
		zoomToFrame(target.id);
	};

	const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		if (event.target !== event.currentTarget) return;
		const action = canvasKeyAction(event, commenting || Boolean(draft), Boolean(selectedRef.current));
		if (!action) return;
		if (action.kind === "cycle") {
			const next = cycleFrame(framesRef.current, selectedRef.current, action.direction);
			// Past the last frame, Tab moves focus on as usual.
			if (!next) return;
			event.preventDefault();
			setSelectedId(next.id);
			setSelectedMark(null);
			followRef.current = false;
			fitTo([next], 1, true);
			return;
		}
		event.preventDefault();
		event.stopPropagation();
		switch (action.kind) {
			case "space":
				if (!event.repeat) setSpaceHeld(true);
				return;
			case "fit":
				zoomToFit();
				return;
			case "selection":
				zoomToFrame(selectedRef.current);
				return;
			case "actual":
				zoomToActualSize();
				return;
			case "zoom":
				zoomStep(action.direction);
				return;
			case "comment":
				if (!event.repeat) startComment();
				return;
			case "exitComment":
			case "move":
				setDraft(null);
				setSketch(null);
				setCommenting(false);
				return;
			case "deselect":
				setSelectedId(null);
				setSelectedMark(null);
				return;
			case "menu": {
				// Opens the selected frame's menu, as a right-click on its middle would.
				const element = viewportRef.current?.querySelector<HTMLElement>(`[data-canvas-frame="${CSS.escape(selectedRef.current ?? "")}"]`);
				const rect = element?.getBoundingClientRect();
				if (element && rect) {
					element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 }));
				}
				return;
			}
			case "pan": {
				followRef.current = false;
				const camera = cameraRef.current;
				apply({ ...camera, x: camera.x + action.dx, y: camera.y + action.dy }, true);
				return;
			}
		}
	};

	const keepAsArtifact = useCallback(async (frameId: string) => {
		const { showGlobalToast } = useUiStore.getState();
		let result: Awaited<ReturnType<typeof exportFrame>>;
		try {
			result = await exportFrame(sessionId, frameId);
		} catch (cause) {
			showGlobalToast(t("canvas.keepFailed"), cause instanceof Error ? cause.message : undefined, "error");
			return;
		}
		const { data, error } = result;
		if (error || !data) {
			showGlobalToast(t("canvas.keepFailed"), apiErrorMessage(error), "error");
			return;
		}
		showGlobalToast(t("canvas.kept"), data.files[0]?.path, {
			tone: "success",
			...(onOpenArtifacts ? { action: { label: t("canvas.openArtifacts"), run: onOpenArtifacts } } : {}),
		});
	}, [onOpenArtifacts, sessionId, t]);

	const shortcut = (keys: string) => <DropdownMenuShortcut>{keys}</DropdownMenuShortcut>;
	const cursor = panning ? "grabbing" : spaceHeld ? "grab" : commenting ? "crosshair" : undefined;
	const setTool = (annotate: boolean) => {
		setDraft(null);
		setSketch(null);
		setCommenting(annotate);
		viewportRef.current?.focus({ preventScroll: true });
	};
	const frameById = useMemo(() => new Map(frames.map((frame) => [frame.id, frame])), [frames]);
	const hoverShown = hoverMark && !(selectedMark && sameMark(selectedMark, hoverMark.frameId, hoverMark.element)) ? hoverMark : null;
	const draftFrame = draft ? frameById.get(draft.frameId) : undefined;

	return (
		// The pane fills the inspector: the tools in a row on top, the board under
		// them. Under Interface v2 styles.css fits the pane inside the rail
		// panel's edge and corners (.session-canvas).
		<div className="session-canvas h-full">
			<div className="session-canvas__pane flex h-full flex-col overflow-hidden">
				{frames.length > 0 ? (
					// The tools, as in Figma's toolbar: Move pans and selects; Annotate
					// outlines elements on hover, comments on a click and on a dragged area.
					<div
						className="flex shrink-0 flex-wrap items-center gap-0.5 border-b border-border p-(--canvas-tool-inset)"
						data-canvas-chrome=""
						role="toolbar"
						aria-label={t("canvas.tools")}
					>
						<ToolButton active={!commenting} icon={<MousePointer2 />} keys="V" label={t("canvas.toolMove")} onClick={() => setTool(false)} />
						<ToolButton active={commenting} icon={<MessageSquarePlus />} keys="C" label={t("canvas.toolAnnotate")} onClick={() => setTool(!commenting)} />
						{selectedMark && !draft ? (
							<>
								<div aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-border" />
								<CanvasDesignBar element={selectedMark.element} onChange={editSelection} />
							</>
						) : null}
						{designError ? (
							<span className="ml-auto min-w-0 truncate pl-2 text-xs text-destructive" role="status">
								{designError}
							</span>
						) : null}
					</div>
				) : null}
				<div
					ref={viewportRef}
					aria-label={t("canvas.aria")}
					className="session-canvas__board relative min-h-0 w-full flex-1 touch-none select-none overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
					data-no-swipe-nav=""
					data-telemetry-surface="inspector_canvas"
					onDoubleClick={onDoubleClick}
					onKeyDown={onKeyDown}
					onKeyUp={(event) => {
						if (event.key === " ") setSpaceHeld(false);
					}}
					onContextMenuCapture={(event) => {
						contextPoint.current = { clientX: event.clientX, clientY: event.clientY };
					}}
					onLostPointerCapture={() => {
						drag.current = null;
						setPanning(false);
						setSketch(null);
					}}
					onPointerCancel={endDrag}
					onPointerDown={onPointerDown}
					onPointerLeave={() => {
						pointer.current = null;
						setHoverMark(null);
					}}
					onPointerMove={onPointerMove}
					onPointerUp={endDrag}
					role="application"
					style={{ cursor }}
					tabIndex={0}
				>
					<div ref={worldRef} className="absolute left-0 top-0 origin-top-left" style={{ "--canvas-zoom": "1" } as CSSProperties}>
						{frames.map((frame) => (
							<CanvasFrameView
								editing={editingFrameIds.has(frame.id)}
								frame={frame}
								key={frame.id}
								onComment={commentAtMenuPoint}
								onKeep={keepAsArtifact}
								onSelect={setSelectedId}
								onZoomTo={zoomToFrame}
								quiet={quietRevisions.current.has(`${frame.id}:${frame.revision}`)}
								selected={selectedId === frame.id}
								titleRoom={selectedId === frame.id && !selectedMark && !draft}
								sessionId={sessionId}
							/>
						))}
						{pendingFrames.map((pending) => (
							<PendingCanvasFrameView frame={pending} key={pending.id} />
						))}
						{hoverShown ? <ElementOutline frame={frameById.get(hoverShown.frameId)} mark={hoverShown} /> : null}
						{selectedMark ? (
						<ElementOutline frame={frameById.get(selectedMark.frameId)} mark={selectedMark} onComment={draft ? undefined : commentOnSelection} selected />
					) : null}
					{!draft && !selectedMark && selectedId ? <FrameSelectionBar frame={frameById.get(selectedId)} onComment={commentOnSelection} /> : null}
						{draft?.element ? <ElementOutline frame={draftFrame} mark={{ frameId: draft.frameId, element: draft.element }} selected /> : null}
						{sketch ? <AreaOutline frame={BOARD_ORIGIN} rect={sketchRect(sketch)} /> : null}
						{draft && draftFrame && draft.width && draft.height ? (
							<AreaOutline frame={draftFrame} rect={{ x: draft.x, y: draft.y, width: draft.width, height: draft.height }} />
						) : null}
						{comments.map((comment, index) => {
							const frame = frameById.get(comment.frameId);
							if (!frame) return null;
							return (
								<CommentPin
									comment={comment}
									frame={frame}
									key={comment.id}
									number={index + 1}
									onResolve={resolveComment}
								/>
							);
						})}
						{draft && draftFrame ? (
							<CommentDraftCard
								draft={draft}
								frame={draftFrame}
								offset={draftCardOffset(draftFrame, draft, cameraRef.current, viewportSize())}
								key={`${draft.frameId}:${draft.x},${draft.y}`}
								number={comments.length + 1}
								onTextChange={(text) => {
									draftText.current = text;
								}}
								onCancel={() => {
									setDraft(null);
									viewportRef.current?.focus({ preventScroll: true });
								}}
								onPost={postDraft}
							/>
						) : null}
					</div>

					{canvas && frames.length === 0 && pendingFrames.length === 0 ? (
						<div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 px-8 text-center">
							<FrameIcon className="size-icon-display text-muted-foreground" aria-hidden="true" />
							<p className="text-heading-sm text-foreground">{t("canvas.empty.title")}</p>
							<p className="max-w-72 text-xs text-muted-foreground">{t("canvas.empty.body")}</p>
						</div>
					) : null}

					{frames.length > 0 ? (
						<div
							className="absolute bottom-3 right-3 flex items-center gap-px rounded-[calc(var(--canvas-tool-radius)+2px)] border border-(--color-border-overlay) bg-overlay p-0.5 shadow-(--shadow-popover)"
							data-canvas-chrome=""
							onDoubleClick={(event) => event.stopPropagation()}
						>
							<Tooltip>
								<TooltipTrigger asChild>
									<Button aria-label={t("canvas.zoomOut")} className="rounded-(--canvas-tool-radius)" onClick={() => zoomStep(-1)} size="icon-xs" variant="ghost">
										<Minus />
									</Button>
								</TooltipTrigger>
								<TooltipContent>{t("canvas.zoomOut")}</TooltipContent>
							</Tooltip>
							<DropdownMenu>
								<DropdownMenuTrigger asChild>
									<Button aria-label={t("canvas.zoomMenu")} className="min-w-12 rounded-(--canvas-tool-radius) px-1.5 tabular-nums" size="xs" variant="ghost">
										<span ref={zoomLabelRef}>{`${Math.round(cameraRef.current.zoom * 100)}%`}</span>
									</Button>
								</DropdownMenuTrigger>
								<DropdownMenuContent align="end" side="top" sideOffset={6}>
									<DropdownMenuItem onSelect={() => zoomStep(1)}>{t("canvas.zoomIn")}{shortcut("+")}</DropdownMenuItem>
									<DropdownMenuItem onSelect={() => zoomStep(-1)}>{t("canvas.zoomOut")}{shortcut("−")}</DropdownMenuItem>
									<DropdownMenuSeparator />
									<DropdownMenuItem onSelect={() => zoomToFit()}>{t("canvas.zoomToFit")}{shortcut(shiftKeys(mac, "1"))}</DropdownMenuItem>
									<DropdownMenuItem disabled={!selectedId} onSelect={() => zoomToFrame(selectedRef.current)}>{t("canvas.zoomToSelection")}{shortcut(shiftKeys(mac, "2"))}</DropdownMenuItem>
									<DropdownMenuItem onSelect={zoomToActualSize}>{t("canvas.zoomTo100")}{shortcut(shiftKeys(mac, "0"))}</DropdownMenuItem>
								</DropdownMenuContent>
							</DropdownMenu>
							<Tooltip>
								<TooltipTrigger asChild>
									<Button aria-label={t("canvas.zoomIn")} className="rounded-(--canvas-tool-radius)" onClick={() => zoomStep(1)} size="icon-xs" variant="ghost">
										<Plus />
									</Button>
								</TooltipTrigger>
								<TooltipContent>{t("canvas.zoomIn")}</TooltipContent>
							</Tooltip>
						</div>
					) : null}
				</div>
			</div>
		</div>
	);
});

/** A tool in the top toolbar: pressed while it is the one in use. */
function ToolButton({ active, icon, keys, label, onClick }: { active: boolean; icon: ReactNode; keys: string; label: string; onClick: () => void }) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button
					aria-label={label}
					aria-pressed={active}
					className="rounded-(--canvas-tool-radius)"
					onClick={onClick}
					size="icon-sm"
					variant="ghost"
				>
					{icon}
				</Button>
			</TooltipTrigger>
			<TooltipContent>
				{label}
				<span className="ml-2 text-muted-foreground">{keys}</span>
			</TooltipContent>
		</Tooltip>
	);
}

/** A blue box over an area of a frame: one being drawn, or one a comment marks. */
function AreaOutline({ frame, rect, faint = false }: { frame: Point; rect: Rect; faint?: boolean }) {
	return (
		<div
			aria-hidden="true"
			className="pointer-events-none absolute"
			data-canvas-overlay=""
			style={{
				left: frame.x + rect.x,
				top: frame.y + rect.y,
				width: rect.width,
				height: rect.height,
				boxShadow: `0 0 0 calc(${faint ? 1 : 1.5}px / var(--canvas-zoom)) var(--color-brand-logo)`,
				background: `color-mix(in oklab, var(--color-brand-logo) ${faint ? 6 : 10}%, transparent)`,
			}}
		/>
	);
}

/** Where a comment's pin points: its spot, or the top-right corner of its area. */
function pinPoint(comment: { x: number; y: number; width?: number; height?: number }): Point {
	return comment.width && comment.height ? { x: comment.x + comment.width, y: comment.y } : { x: comment.x, y: comment.y };
}

/** Whether a mark already outlines this element, so a hover does not re-render. */
function sameMark(mark: ElementMark | null, frameId: string, element: PickedElement): boolean {
	if (!mark || mark.frameId !== frameId) return false;
	const a = mark.element.rect;
	const b = element.rect;
	return mark.element.selector === element.selector && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

const counterScale: CSSProperties = { transform: "scale(calc(1 / var(--canvas-zoom)))" };

const PendingCanvasFrameView = memo(function PendingCanvasFrameView({ frame }: { frame: PendingCanvasFrame }) {
	return (
		<div
			className="pointer-events-none absolute"
			style={{ left: frame.x, top: frame.y, width: frame.width, height: frame.height, "--frame-w": `${frame.width}px` } as CSSProperties}
		>
			<div
				className="absolute bottom-full left-0 origin-bottom-left truncate pb-1 text-caption leading-none text-(--color-brand-logo-text)"
				data-canvas-overlay=""
				style={{ ...counterScale, maxWidth: "calc(var(--frame-w) * var(--canvas-zoom))" }}
			>
				{frame.title}
			</div>
			<div className="canvas-frame-skeleton absolute inset-0 overflow-hidden [box-shadow:0_0_0_calc(1.5px/var(--canvas-zoom))_var(--color-brand-logo)]" />
		</div>
	);
});

/**
 * One frame: its name above it at a constant screen size, as in Figma, and
 * its page, drawn in this page (CanvasFrameDocument). Hovering or selecting a
 * frame outlines it and its name in blue.
 */
const CanvasFrameView = memo(function CanvasFrameView({
	sessionId,
	frame,
	selected,
	editing,
	quiet,
	onSelect,
	onZoomTo,
	onComment,
	onKeep,
	titleRoom,
}: {
	sessionId: string;
	frame: CanvasFrame;
	selected: boolean;
	editing: boolean;
	/** The revision is the canvas's own design save, already shown live: keep the page, no reload or flash. */
	quiet: boolean;
	/** The frame's Comment chip shares the title's line, so the title stops short of it. */
	titleRoom: boolean;
	onSelect: (id: string) => void;
	onZoomTo: (id: string) => void;
	onComment: (id: string) => void;
	onKeep: (id: string) => void;
}) {
	const { t } = useTranslation();
	const mac = useMemo(isMacPlatform, []);
	const [writing, setWriting] = useState(false);
	const firstRevision = useRef(frame.revision);
	useEffect(() => {
		if (frame.revision === firstRevision.current || quiet) return;
		setWriting(true);
		const timer = setTimeout(() => setWriting(false), WRITE_FLASH_MS);
		return () => clearTimeout(timer);
	}, [frame.revision, quiet]);

	const highlighted = selected || writing || editing;

	return (
		<ContextMenu>
			<ContextMenuTrigger asChild>
				<div
					className="group/frame absolute"
					data-canvas-frame={frame.id}
					style={{ left: frame.x, top: frame.y, width: frame.width, height: frame.height, "--frame-w": `${frame.width}px` } as CSSProperties}
				>
					<div
						className={cn(
							"absolute bottom-full left-0 origin-bottom-left truncate pb-1 text-caption leading-none transition-colors",
							highlighted ? "text-(--color-brand-logo-text)" : "text-muted-foreground group-hover/frame:text-(--color-brand-logo-text)",
						)}
						data-canvas-overlay=""
						data-canvas-title=""
						style={{ ...counterScale, maxWidth: titleRoom ? "calc(var(--frame-w) * var(--canvas-zoom) - 104px)" : "calc(var(--frame-w) * var(--canvas-zoom))" }}
					>
						{frame.title}
					</div>
					<div
						className={cn(
							"absolute inset-0 overflow-hidden bg-white",
							highlighted
								? "[box-shadow:0_0_0_calc(1.5px/var(--canvas-zoom))_var(--color-brand-logo)]"
								: "[box-shadow:0_0_0_calc(1px/var(--canvas-zoom))_var(--color-border)] group-hover/frame:[box-shadow:0_0_0_calc(1.5px/var(--canvas-zoom))_var(--color-brand-logo)]",
						)}
					>
						<CanvasFrameDocument editing={editing} frame={frame} quiet={quiet} sessionId={sessionId} />
					</div>
					{selected ? (
						<div className="pointer-events-none absolute left-1/2 top-full flex justify-center" data-canvas-overlay="" style={{ transform: "translateX(-50%)" }}>
							<div className="mt-1.5 origin-top whitespace-nowrap rounded-sm bg-(--color-brand-logo) px-1.5 py-0.5 text-caption leading-none text-(--color-brand-logo-foreground) tabular-nums" style={counterScale}>
								{`${frame.width} × ${frame.height}`}
							</div>
						</div>
					) : null}
				</div>
			</ContextMenuTrigger>
			<ContextMenuContent>
				<ContextMenuItem onSelect={() => { onSelect(frame.id); onZoomTo(frame.id); }}>
					{t("canvas.zoomToFrame")}
					<ContextMenuShortcut>{shiftKeys(mac, "2")}</ContextMenuShortcut>
				</ContextMenuItem>
				<ContextMenuItem onSelect={() => onComment(frame.id)}>
					{t("canvas.addComment")}
					<ContextMenuShortcut>C</ContextMenuShortcut>
				</ContextMenuItem>
				<ContextMenuSeparator />
				<ContextMenuItem onSelect={() => void onKeep(frame.id)}>{t("canvas.keepAsArtifact")}</ContextMenuItem>
			</ContextMenuContent>
		</ContextMenu>
	);
});

/**
 * A frame's page, cleaned of anything that runs (canvas-frame-document.ts) and
 * drawn in a shadow root sized to the frame. A rewrite builds beside the page
 * shown and swaps in once its styles and fonts have loaded, so the agent's
 * edits never flash it blank. A revision from the canvas's own design save is
 * already on screen (previewed in place), so it is not redrawn.
 */
function CanvasFrameDocument({ sessionId, frame, editing, quiet }: { sessionId: string; frame: CanvasFrame; editing: boolean; quiet: boolean }) {
	const hostRef = useRef<HTMLDivElement>(null);
	const drawn = useRef(false);
	const [ready, setReady] = useState(false);
	const { data: html } = useQuery({
		queryKey: ["session-canvas-frame-source", sessionId, frame.id, frame.revision],
		queryFn: () => readCanvasFrameSource(sessionId, frame.id),
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: 30_000,
		retry: 1,
	});
	const baseUrl = canvasFrameUrl(sessionId, frame);
	useEffect(() => {
		const host = hostRef.current;
		if (!host || html === undefined || (quiet && drawn.current)) return;
		drawn.current = true;
		let cancelled = false;
		void renderFrameDocument(host, html, baseUrl).then((rendered) => {
			if (!cancelled && rendered) setReady(true);
		});
		return () => {
			cancelled = true;
		};
	}, [baseUrl, html, quiet]);
	return (
		<>
			<div ref={hostRef} aria-label={frame.title} className="pointer-events-none absolute inset-0" data-canvas-frame-host="" role="img" />
			{!ready ? (
				<div aria-hidden="true" className="canvas-frame-skeleton pointer-events-none absolute inset-0" />
			) : editing ? (
				<div aria-hidden="true" className="canvas-frame-skeleton canvas-frame-skeleton--overlay pointer-events-none absolute inset-0" />
			) : null}
		</>
	);
}

/** The selection's Comment action, a chip like its size and tag labels. */
function CommentChip({ onComment }: { onComment: () => void }) {
	const { t } = useTranslation();
	return (
		<Button
			className="pointer-events-auto whitespace-nowrap"
			data-canvas-chrome=""
			onClick={onComment}
			onDoubleClick={(event) => event.stopPropagation()}
			size="xs"
			type="button"
			variant="accent"
		>
			<MessageSquarePlus aria-hidden="true" className="size-icon-xs" />
			{t("canvas.addComment")}
		</Button>
	);
}

/** A selected frame's Comment chip, on its title's line at the right. */
function FrameSelectionBar({ frame, onComment }: { frame: CanvasFrame | undefined; onComment: () => void }) {
	if (!frame) return null;
	return (
		<div className="absolute" data-canvas-overlay="" style={{ left: frame.x + frame.width, top: frame.y }}>
			<div className="absolute bottom-0 right-0 origin-bottom-right pb-1" style={counterScale}>
				<CommentChip onComment={onComment} />
			</div>
		</div>
	);
}

/** The blue box around an element picked inside a frame, drawn on the board. */
function ElementOutline({
	frame,
	mark,
	selected = false,
	onComment,
}: {
	frame: CanvasFrame | undefined;
	mark: ElementMark;
	selected?: boolean;
	onComment?: () => void;
}) {
	if (!frame) return null;
	// The page may report a box that runs past its frame; the frame clips it.
	const left = Math.max(0, mark.element.rect.x);
	const top = Math.max(0, mark.element.rect.y);
	const right = Math.min(frame.width, mark.element.rect.x + mark.element.rect.width);
	const bottom = Math.min(frame.height, mark.element.rect.y + mark.element.rect.height);
	if (right <= left || bottom <= top) return null;
	return (
		<div
			className="pointer-events-none absolute"
			data-canvas-overlay=""
			style={{
				left: frame.x + left,
				top: frame.y + top,
				width: right - left,
				height: bottom - top,
				boxShadow: `0 0 0 calc(${selected ? 1.5 : 1}px / var(--canvas-zoom)) var(--color-brand-logo)`,
				background: selected ? undefined : "color-mix(in oklab, var(--color-brand-logo) 8%, transparent)",
			}}
		>
			{selected ? (
				<div className="absolute bottom-full left-0 flex origin-bottom-left items-center gap-1 pb-1" style={counterScale}>
					<span aria-hidden="true" className="block whitespace-nowrap rounded-sm bg-(--color-brand-logo) px-1.5 py-0.5 text-caption leading-none text-(--color-brand-logo-foreground)">
						{mark.element.tag}
					</span>
					{onComment ? <CommentChip onComment={onComment} /> : null}
				</div>
			) : null}
		</div>
	);
}

/** Where a comment points: the bottom-left tip of its pin sits on the spot. */
function pinStyle(frame: CanvasFrame, x: number, y: number): CSSProperties {
	return { left: frame.x + x, top: frame.y + y };
}

/** The pin's teardrop: round with its tip at the bottom-left, on the spot it marks. */
const PIN_BUTTON_CLASS = "rounded-full rounded-bl-none text-caption font-medium tabular-nums";
const PIN_CLASS =
	"flex size-6 items-center justify-center rounded-full rounded-bl-none bg-(--color-brand-logo) text-caption font-medium leading-none text-(--color-brand-logo-foreground) tabular-nums shadow-(--shadow-popover) ring-2 ring-white";

/** A numbered pin for an open comment; clicking it shows the comment. */
function CommentPin({ comment, frame, number, onResolve }: { comment: CanvasComment; frame: CanvasFrame; number: number; onResolve: (id: string) => void }) {
	const { t } = useTranslation();
	return (
		<>
		{comment.width && comment.height ? <AreaOutline faint frame={frame} rect={{ x: comment.x, y: comment.y, width: comment.width, height: comment.height }} /> : null}
		<div className="absolute" data-canvas-chrome="" data-canvas-overlay="" style={pinStyle(frame, pinPoint(comment).x, pinPoint(comment).y)}>
			<div className="absolute bottom-0 left-0 origin-bottom-left" style={counterScale}>
				<Popover>
					<PopoverTrigger asChild>
						<Button
							aria-label={t("canvas.commentNumber", { number })}
							className={PIN_BUTTON_CLASS}
							onDoubleClick={(event) => event.stopPropagation()}
							size="icon-xs"
							type="button"
							variant="accent"
						>
							{number}
						</Button>
					</PopoverTrigger>
					<PopoverContent align="start" className="w-64 p-3" side="right" sideOffset={8}>
						{comment.element ? <p className="mb-1 truncate text-caption text-muted-foreground">{describeElement(comment.element)}</p> : null}
						<p className="whitespace-pre-wrap break-words text-sm text-foreground">{comment.text}</p>
						<div className="mt-3 flex justify-end">
							<Button onClick={() => onResolve(comment.id)} size="xs" variant="secondary">
								{t("canvas.resolve")}
							</Button>
						</div>
					</PopoverContent>
				</Popover>
			</div>
		</div>
		</>
	);
}

const DRAFT_CARD_WIDTH = 256;
const DRAFT_CARD_HEIGHT = 150;
const DRAFT_CARD_MARGIN = 8;

/**
 * Where the draft card sits from its pin, in screen pixels: to the pin's
 * right, but moved back inside the board when that would run off it, as it
 * does in a narrow inspector.
 */
function draftCardOffset(frame: CanvasFrame, draft: CommentDraft, camera: Camera, viewport: { width: number; height: number } | undefined): Point {
	const preferred = { x: 32, y: -24 };
	if (!viewport) return preferred;
	const pin = pinPoint(draft);
	const pinX = (frame.x + pin.x) * camera.zoom + camera.x;
	const pinY = (frame.y + pin.y) * camera.zoom + camera.y;
	const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));
	const left = clamp(pinX + preferred.x, DRAFT_CARD_MARGIN, viewport.width - DRAFT_CARD_WIDTH - DRAFT_CARD_MARGIN);
	// A card that had to move over its pin drops below it instead of hiding it.
	const covering = left < pinX + 28 && left + DRAFT_CARD_WIDTH > pinX - 4;
	const top = clamp(covering ? pinY + 12 : pinY + preferred.y, DRAFT_CARD_MARGIN, viewport.height - DRAFT_CARD_HEIGHT - DRAFT_CARD_MARGIN);
	return { x: left - pinX, y: top - pinY };
}

/** The card a new comment is written in, beside its pin. Enter posts, Esc cancels. */
function CommentDraftCard({
	draft,
	frame,
	offset,
	number,
	onPost,
	onCancel,
	onTextChange,
}: {
	draft: CommentDraft;
	frame: CanvasFrame;
	offset: Point;
	number: number;
	onPost: (text: string) => Promise<boolean>;
	onCancel: () => void;
	onTextChange: (text: string) => void;
}) {
	const { t } = useTranslation();
	const [text, setText] = useState("");
	useEffect(() => {
		onTextChange(text);
	}, [onTextChange, text]);
	const [posting, setPosting] = useState(false);
	const post = async () => {
		if (posting || !text.trim()) return;
		setPosting(true);
		const posted = await onPost(text);
		if (!posted) setPosting(false);
	};
	return (
		<div className="absolute" data-canvas-chrome="" data-canvas-overlay="" style={pinStyle(frame, pinPoint(draft).x, pinPoint(draft).y)}>
			<div className="absolute bottom-0 left-0 origin-bottom-left" style={counterScale}>
				<div className={PIN_CLASS}>{number}</div>
			</div>
			<div className="absolute left-0 top-0 origin-top-left" style={counterScale}>
				<div
					className="absolute w-64 rounded-lg border border-(--color-border-overlay) bg-overlay p-2 shadow-(--shadow-popover)"
					onDoubleClick={(event) => event.stopPropagation()}
					style={{ left: offset.x, top: offset.y }}
				>
					{draft.element ? <p className="mb-1.5 truncate px-1 text-caption text-muted-foreground">{describeElement(draft.element)}</p> : null}
					<textarea
						aria-label={t("canvas.commentPlaceholder")}
						autoFocus
						className="min-h-16 w-full resize-none rounded-md border border-transparent bg-input/50 px-2 py-1.5 text-sm leading-5 outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30"
						disabled={posting}
						maxLength={4000}
						onChange={(event) => setText(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Escape") {
								event.preventDefault();
								event.stopPropagation();
								onCancel();
							} else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
								event.preventDefault();
								void post();
							}
						}}
						placeholder={t("canvas.commentPlaceholder")}
						value={text}
					/>
					<div className="mt-1.5 flex justify-end gap-1">
						<Button onClick={onCancel} size="xs" variant="ghost">
							{t("canvas.commentCancel")}
						</Button>
						<Button disabled={posting || !text.trim()} onClick={() => void post()} size="xs">
							{t("canvas.commentPost")}
						</Button>
					</div>
				</div>
			</div>
		</div>
	);
}
