import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { Frame as FrameIcon, Minus, Plus } from "@/components/app-icons";
import { Button } from "./ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuShortcut, ContextMenuTrigger } from "./ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { canvasFrameUrl, type CanvasFrame, type SessionCanvas } from "../hooks/useSessionCanvas";
import { apiClient, apiErrorMessage } from "../lib/api-client";
import { wheelZoomFactor } from "../lib/artifact-zoom";
import {
	boundsOf,
	type Camera,
	camerasEqual,
	canvasKeyAction,
	cycleFrame,
	fitCamera,
	MAX_CANVAS_ZOOM,
	type Point,
	steppedCanvasZoom,
	wheelPanDelta,
	zoomAt,
	zoomTo,
} from "../lib/canvas-camera";
import { isMacPlatform } from "../lib/platform";
import { readRenderTheme, renderThemeFragment } from "../lib/render-frame";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";

const EMPTY_FRAMES: CanvasFrame[] = [];
/** Programmatic moves (fit, zoom buttons) glide; gestures follow the fingers 1:1. */
const ANIMATE_MS = 240;
const ANIMATE_EASE = "cubic-bezier(0.16, 1, 0.3, 1)";
/** A press that moves less than this is a click, not a pan. */
const DRAG_SLOP_PX = 3;
/** How long a frame the agent just rewrote stays outlined. */
const WRITE_FLASH_MS = 1200;

type ViewMemory = { camera: Camera; follow: boolean };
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
 * The design canvas: an infinite board of frames the agent draws, each a
 * sandboxed page at its own size. It moves like Figma or Paper: two-finger
 * scroll pans, pinch or Cmd/Ctrl+scroll zooms at the pointer, dragging the
 * board, Space+drag or a middle-button drag pans, and Shift+1 / Shift+2 /
 * Shift+0 zoom to fit, to the selection and to 100%. Frames are not
 * interactive until double-clicked, so gestures over them move the board.
 */
export const SessionCanvasView = memo(function SessionCanvasView({
	sessionId,
	canvas,
	onOpenArtifacts,
}: {
	sessionId: string;
	canvas: SessionCanvas | undefined;
	onOpenArtifacts?: () => void;
}) {
	const { t } = useTranslation();
	const frames = canvas?.frames ?? EMPTY_FRAMES;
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
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [interactId, setInteractId] = useState<string | null>(null);
	const [spaceHeld, setSpaceHeld] = useState(false);
	const [panning, setPanning] = useState(false);
	const selectedRef = useRef(selectedId);
	selectedRef.current = selectedId;
	const drag = useRef<{ pointerId: number; startX: number; startY: number; camera: Camera; moved: boolean; frameId: string | null } | null>(null);
	const mac = useMemo(isMacPlatform, []);
	// Pages read the app theme before first paint, as renders in the thread do.
	const themeFragment = useMemo(() => renderThemeFragment(readRenderTheme(), "fullscreen"), []);

	const apply = useCallback((next: Camera, animate = false) => {
		cameraRef.current = next;
		viewMemory.set(sessionId, { camera: next, follow: followRef.current });
		const world = worldRef.current;
		if (!world) return;
		const glide = animate && !prefersReducedMotion();
		world.style.transition = glide ? `transform ${ANIMATE_MS}ms ${ANIMATE_EASE}` : "none";
		world.style.transform = `translate3d(${next.x}px, ${next.y}px, 0) scale(${next.zoom})`;
		world.style.setProperty("--canvas-zoom", String(next.zoom));
		// One layer while moving so a pan stays smooth; dropped once still, so
		// the frames re-raster sharp at the new zoom instead of staying blurred.
		world.style.willChange = "transform";
		clearTimeout(settleTimer.current);
		settleTimer.current = setTimeout(() => {
			if (worldRef.current) worldRef.current.style.willChange = "auto";
		}, glide ? ANIMATE_MS + 60 : 180);
		if (zoomLabelRef.current) zoomLabelRef.current.textContent = `${Math.round(next.zoom * 100)}%`;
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

	const fitTo = useCallback((rects: readonly CanvasFrame[], maxZoom: number, animate: boolean) => {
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
		fitTo(framesRef.current, 1, animate);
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
		if (followRef.current) fitTo(framesRef.current, 1, false);
	}, [apply, fitTo]);

	// Follow the agent: while the user has not moved the view, a frame added,
	// moved or resized brings the whole canvas back into sight.
	const layoutKey = frames.map((frame) => `${frame.id}:${frame.x},${frame.y},${frame.width},${frame.height}`).join("|");
	const lastLayoutKey = useRef(layoutKey);
	useEffect(() => {
		if (lastLayoutKey.current === layoutKey) return;
		const hadFrames = lastLayoutKey.current !== "";
		lastLayoutKey.current = layoutKey;
		if (followRef.current) fitTo(framesRef.current, 1, hadFrames);
	}, [fitTo, layoutKey]);

	// A frame that is gone cannot stay selected or interactive.
	useEffect(() => {
		if (selectedId && !frames.some((frame) => frame.id === selectedId)) setSelectedId(null);
		if (interactId && !frames.some((frame) => frame.id === interactId)) setInteractId(null);
	}, [frames, interactId, selectedId]);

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
		drag.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, camera: cameraRef.current, moved: false, frameId: target.id };
		event.currentTarget.setPointerCapture(event.pointerId);
	};
	const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
		const current = drag.current;
		if (!current || current.pointerId !== event.pointerId) return;
		const dx = event.clientX - current.startX;
		const dy = event.clientY - current.startY;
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
		if (current.moved || event.type === "pointercancel" || event.button !== 0) return;
		// A click selects the frame under it; one on the board clears the selection.
		setSelectedId(current.frameId);
		if (interactId && current.frameId !== interactId) setInteractId(null);
	};
	const onDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
		if (!event.currentTarget.contains(event.target as Node)) return;
		const target = frameTarget(event.target);
		if (!target.id) return;
		setSelectedId(target.id);
		// Double-clicking a frame's name frames it; double-clicking the page lets you use it.
		if (target.title) zoomToFrame(target.id);
		else setInteractId(target.id);
	};

	const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		if (event.target !== event.currentTarget) return;
		const action = canvasKeyAction(event, Boolean(interactId), Boolean(selectedRef.current));
		if (!action) return;
		if (action.kind === "cycle") {
			const next = cycleFrame(framesRef.current, selectedRef.current, action.direction);
			// Past the last frame, Tab moves focus on as usual.
			if (!next) return;
			event.preventDefault();
			setSelectedId(next.id);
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
			case "exitInteract":
				setInteractId(null);
				return;
			case "deselect":
				setSelectedId(null);
				return;
			case "interact":
				setInteractId(selectedRef.current);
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
	const cursor = panning ? "grabbing" : spaceHeld ? "grab" : undefined;

	return (
		// The board fills the inspector; under Interface v2 styles.css fits it
		// inside the rail panel's edge and corners (.session-canvas).
		<div className="session-canvas h-full">
			<div
				ref={viewportRef}
				aria-label={t("canvas.aria")}
				className="session-canvas__board relative h-full w-full touch-none select-none overflow-hidden bg-muted outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
				data-no-swipe-nav=""
				data-telemetry-surface="inspector_canvas"
				onDoubleClick={onDoubleClick}
				onKeyDown={onKeyDown}
				onKeyUp={(event) => {
					if (event.key === " ") setSpaceHeld(false);
				}}
				onLostPointerCapture={() => {
					drag.current = null;
					setPanning(false);
				}}
				onPointerCancel={endDrag}
				onPointerDown={onPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={endDrag}
				role="application"
				style={{ cursor }}
				tabIndex={0}
			>
				<div ref={worldRef} className="absolute left-0 top-0 origin-top-left" style={{ "--canvas-zoom": "1" } as CSSProperties}>
					{frames.map((frame) => (
						<CanvasFrameView
							frame={frame}
							interacting={interactId === frame.id && !spaceHeld}
							key={frame.id}
							onInteract={setInteractId}
							onKeep={keepAsArtifact}
							onSelect={setSelectedId}
							onZoomTo={zoomToFrame}
							selected={selectedId === frame.id}
							sessionId={sessionId}
							themeFragment={themeFragment}
						/>
					))}
				</div>

				{canvas && frames.length === 0 ? (
					<div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 px-8 text-center">
						<FrameIcon className="size-6 text-muted-foreground" aria-hidden="true" />
						<p className="text-heading-sm text-foreground">{t("canvas.empty.title")}</p>
						<p className="max-w-72 text-xs text-muted-foreground">{t("canvas.empty.body")}</p>
					</div>
				) : null}

				{frames.length > 0 ? (
					<div
						className="absolute bottom-3 right-3 flex items-center gap-px rounded-lg border border-(--color-border-overlay) bg-overlay p-0.5 shadow-(--shadow-popover)"
						data-canvas-chrome=""
						onDoubleClick={(event) => event.stopPropagation()}
					>
						<Tooltip>
							<TooltipTrigger asChild>
								<Button aria-label={t("canvas.zoomOut")} onClick={() => zoomStep(-1)} size="icon-xs" variant="ghost">
									<Minus />
								</Button>
							</TooltipTrigger>
							<TooltipContent>{t("canvas.zoomOut")}</TooltipContent>
						</Tooltip>
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button aria-label={t("canvas.zoomMenu")} className="min-w-12 px-1.5 tabular-nums" size="xs" variant="ghost">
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
								<Button aria-label={t("canvas.zoomIn")} onClick={() => zoomStep(1)} size="icon-xs" variant="ghost">
									<Plus />
								</Button>
							</TooltipTrigger>
							<TooltipContent>{t("canvas.zoomIn")}</TooltipContent>
						</Tooltip>
					</div>
				) : null}
			</div>
		</div>
	);
});

/**
 * One frame: its name above it at a constant screen size, as in Figma, and
 * its page. A rewrite loads in a hidden second frame and swaps in once it has
 * painted, so the agent's edits never flash the frame blank.
 */
const CanvasFrameView = memo(function CanvasFrameView({
	sessionId,
	frame,
	selected,
	interacting,
	themeFragment,
	onSelect,
	onInteract,
	onZoomTo,
	onKeep,
}: {
	sessionId: string;
	frame: CanvasFrame;
	selected: boolean;
	interacting: boolean;
	themeFragment: string;
	onSelect: (id: string) => void;
	onInteract: (id: string | null) => void;
	onZoomTo: (id: string) => void;
	onKeep: (id: string) => void;
}) {
	const { t } = useTranslation();
	const mac = useMemo(isMacPlatform, []);
	const [shownRevision, setShownRevision] = useState(frame.revision);
	const revisions = frame.revision === shownRevision ? [shownRevision] : [shownRevision, frame.revision];
	const [writing, setWriting] = useState(false);
	const firstRevision = useRef(frame.revision);
	useEffect(() => {
		if (frame.revision === firstRevision.current) return;
		setWriting(true);
		const timer = setTimeout(() => setWriting(false), WRITE_FLASH_MS);
		return () => clearTimeout(timer);
	}, [frame.revision]);

	const highlighted = selected || interacting || writing;
	const ring = highlighted
		? `0 0 0 calc(${interacting ? 2 : 1.5}px / var(--canvas-zoom)) var(--color-accent)`
		: undefined;
	const counterScale: CSSProperties = { transform: "scale(calc(1 / var(--canvas-zoom)))" };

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
							highlighted ? "text-(--color-accent)" : "text-muted-foreground group-hover/frame:text-foreground",
						)}
						data-canvas-title=""
						style={{ ...counterScale, maxWidth: "calc(var(--frame-w) * var(--canvas-zoom))" }}
					>
						{frame.title}
					</div>
					<div
						className="absolute inset-0 overflow-hidden bg-white [box-shadow:0_0_0_calc(1px/var(--canvas-zoom))_var(--color-border)] group-hover/frame:[box-shadow:0_0_0_calc(1.5px/var(--canvas-zoom))_var(--color-accent)]"
						style={ring ? { boxShadow: ring } : undefined}
					>
						{revisions.map((revision) => (
							<iframe
								className={cn("absolute inset-0 h-full w-full border-0 bg-transparent", revision !== shownRevision && "opacity-0")}
								key={revision}
								onLoad={revision !== shownRevision ? () => setShownRevision(revision) : undefined}
								sandbox="allow-scripts allow-forms"
								src={`${canvasFrameUrl(sessionId, { id: frame.id, revision })}${themeFragment}`}
								style={{ pointerEvents: interacting && revision === shownRevision ? "auto" : "none" }}
								tabIndex={interacting ? 0 : -1}
								title={frame.title}
							/>
						))}
					</div>
					{selected || interacting ? (
						<div className="absolute left-1/2 top-full flex justify-center" style={{ transform: "translateX(-50%)" }}>
							<div className="mt-1.5 origin-top whitespace-nowrap rounded-sm bg-(--color-accent) px-1.5 py-0.5 text-micro leading-none text-(--color-accent-foreground) tabular-nums" style={counterScale}>
								{interacting ? t("canvas.interacting") : `${frame.width} × ${frame.height}`}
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
				<ContextMenuItem onSelect={() => { onSelect(frame.id); onInteract(frame.id); }}>
					{t("canvas.interact")}
					<ContextMenuShortcut>↵</ContextMenuShortcut>
				</ContextMenuItem>
				<ContextMenuSeparator />
				<ContextMenuItem onSelect={() => void onKeep(frame.id)}>{t("canvas.keepAsArtifact")}</ContextMenuItem>
			</ContextMenuContent>
		</ContextMenu>
	);
});
