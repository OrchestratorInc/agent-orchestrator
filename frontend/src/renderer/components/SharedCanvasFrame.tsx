import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { Minus, Plus } from "@/components/app-icons";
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
	type Rect,
	steppedCanvasZoom,
	wheelPanDelta,
	zoomAt,
	zoomTo,
} from "../lib/canvas-camera";
import { isMacPlatform } from "../lib/platform";
import { cn } from "../lib/utils";
import { PanelMessage } from "./WorkspaceDiffView";
import { Button } from "./ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger } from "./ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

const CANVAS_SHARE_NAME = "Canvas.json";
const CANVAS_FORMAT = "orchestrator-canvas";
const CANVAS_VERSION = 1;
const FRAME_ID_PATTERN = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
const MAX_FRAMES = 500;
const MAX_COORDINATE = 1_000_000;
const MAX_FRAME_SIZE = 100_000;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MANIFEST_TIMEOUT_MS = 10_000;
const ANIMATE_MS = 240;
const ANIMATE_EASE = "cubic-bezier(0.16, 1, 0.3, 1)";
const DRAG_SLOP_PX = 3;

interface SharedCanvasFrameEntry {
	id: string;
	title: string;
	x: number;
	y: number;
	width: number;
	height: number;
	url: string;
}

export function isCanvasShareName(name: string | undefined): boolean {
	return typeof name === "string" && name.trim().toLowerCase() === CANVAS_SHARE_NAME.toLowerCase();
}

function canvasShareRoot(contentUrl: string): string {
	const url = new URL(contentUrl);
	const token = url.searchParams.get("vt");
	return token ? `${url.origin}/~vt/${encodeURIComponent(token)}/` : `${url.origin}/`;
}

function finite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function parseSharedCanvasManifest(value: unknown, root: string): SharedCanvasFrameEntry[] | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const manifest = value as Record<string, unknown>;
	if (manifest.format !== CANVAS_FORMAT || manifest.version !== CANVAS_VERSION || !Array.isArray(manifest.frames)) return undefined;
	const seen = new Set<string>();
	const frames: SharedCanvasFrameEntry[] = [];
	for (const entry of manifest.frames) {
		if (frames.length >= MAX_FRAMES) break;
		if (typeof entry !== "object" || entry === null) continue;
		const { id, title, x, y, width, height, path } = entry as Record<string, unknown>;
		if (typeof id !== "string" || !FRAME_ID_PATTERN.test(id) || seen.has(id)) continue;
		if (path !== `frames/${id}.html`) continue;
		if (!finite(x) || !finite(y) || Math.abs(x) > MAX_COORDINATE || Math.abs(y) > MAX_COORDINATE) continue;
		if (!finite(width) || !finite(height) || width <= 0 || height <= 0 || width > MAX_FRAME_SIZE || height > MAX_FRAME_SIZE) continue;
		seen.add(id);
		frames.push({
			id,
			title: typeof title === "string" && title.trim() ? title.trim() : id,
			x,
			y,
			width,
			height,
			url: `${root}frames/${encodeURIComponent(id)}.html`,
		});
	}
	return frames;
}

function prefersReducedMotion(): boolean {
	return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

function shiftKeys(mac: boolean, key: string): string {
	return mac ? `\u21e7${key}` : `Shift+${key}`;
}

function frameIdAtPoint(clientX: number, clientY: number): string | null {
	for (const element of document.elementsFromPoint(clientX, clientY)) {
		const frame = element.closest<HTMLElement>("[data-shared-canvas-frame]");
		if (frame?.dataset.sharedCanvasFrame) return frame.dataset.sharedCanvasFrame;
	}
	return null;
}

function applyFrameGeometry(frame: SharedCanvasFrameEntry) {
	return (element: HTMLDivElement | null) => {
		if (!element) return;
		element.style.setProperty("--frame-x", `${frame.x}px`);
		element.style.setProperty("--frame-y", `${frame.y}px`);
		element.style.setProperty("--frame-w", `${frame.width}px`);
		element.style.setProperty("--frame-h", `${frame.height}px`);
	};
}

export function SharedCanvasFrame({
	contentUrl,
	title,
	onShown,
	onFallback,
}: {
	contentUrl: string;
	title: string;
	onShown?: () => void;
	onFallback: () => void;
}) {
	const { t } = useTranslation();
	const [frames, setFrames] = useState<SharedCanvasFrameEntry[] | null>(null);
	const onShownRef = useRef(onShown);
	onShownRef.current = onShown;
	const onFallbackRef = useRef(onFallback);
	onFallbackRef.current = onFallback;

	useEffect(() => {
		let cancelled = false;
		setFrames(null);
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), MANIFEST_TIMEOUT_MS);
		void (async () => {
			try {
				const root = canvasShareRoot(contentUrl);
				const response = await fetch(`${root}raw`, {
					mode: "cors",
					cache: "no-store",
					credentials: "omit",
					referrerPolicy: "no-referrer",
					headers: { Accept: "application/json" },
					signal: controller.signal,
				});
				if (!response.ok) {
					if (!cancelled) onFallbackRef.current();
					return;
				}
				const text = await response.text();
				if (text.length > MAX_MANIFEST_BYTES) {
					if (!cancelled) onFallbackRef.current();
					return;
				}
				const parsed = parseSharedCanvasManifest(JSON.parse(text), root);
				if (!parsed) {
					if (!cancelled) onFallbackRef.current();
					return;
				}
				if (!cancelled) {
					setFrames(parsed);
					onShownRef.current?.();
				}
			} catch {
				if (!cancelled) onFallbackRef.current();
			} finally {
				clearTimeout(timer);
			}
		})();
		return () => {
			cancelled = true;
			clearTimeout(timer);
			controller.abort();
		};
	}, [contentUrl]);

	if (frames === null) return <PanelMessage>{t("files.loading")}</PanelMessage>;
	return <SharedCanvasBoard frames={frames} title={title} />;
}

function SharedCanvasBoard({ frames, title }: { frames: readonly SharedCanvasFrameEntry[]; title: string }) {
	const { t } = useTranslation();
	const mac = useMemo(isMacPlatform, []);
	const viewportRef = useRef<HTMLDivElement>(null);
	const worldRef = useRef<HTMLDivElement>(null);
	const zoomLabelRef = useRef<HTMLSpanElement>(null);
	const cameraRef = useRef<Camera>({ x: 0, y: 0, zoom: 1 });
	const followRef = useRef(true);
	const committedZoom = useRef<number | null>(null);
	const zooming = useRef(false);
	const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const framesRef = useRef(frames);
	framesRef.current = frames;
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const selectedRef = useRef(selectedId);
	selectedRef.current = selectedId;
	const [spaceHeld, setSpaceHeld] = useState(false);
	const [panning, setPanning] = useState(false);
	const drag = useRef<{ pointerId: number; startX: number; startY: number; camera: Camera; moved: boolean; frameId: string | null; middle: boolean } | null>(null);

	const apply = useCallback((next: Camera, animate = false) => {
		cameraRef.current = next;
		const world = worldRef.current;
		const board = viewportRef.current;
		if (!world || !board) return;
		const glide = animate && !prefersReducedMotion();
		const transition = glide ? `transform ${ANIMATE_MS}ms ${ANIMATE_EASE}` : "none";
		if (world.style.transition !== transition) world.style.transition = transition;
		world.style.transform = `translate3d(${next.x}px, ${next.y}px, 0) scale(${next.zoom})`;
		if (committedZoom.current === null) {
			committedZoom.current = next.zoom;
			world.style.setProperty("--canvas-zoom", String(next.zoom));
			if (zoomLabelRef.current) zoomLabelRef.current.textContent = `${Math.round(next.zoom * 100)}%`;
		} else if (!zooming.current && Math.abs(next.zoom - committedZoom.current) > 1e-6) {
			zooming.current = true;
			board.dataset.zooming = "";
		}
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
	}, []);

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
		fitTo(framesRef.current, 1, animate);
	}, [fitTo]);
	const zoomToFrame = useCallback((frameId: string | null) => {
		const frame = framesRef.current.find((entry) => entry.id === frameId);
		if (!frame) {
			zoomToFit();
			return;
		}
		followRef.current = false;
		fitTo([frame], MAX_CANVAS_ZOOM, true);
	}, [fitTo, zoomToFit]);
	const zoomStep = useCallback((direction: 1 | -1) => {
		followRef.current = false;
		const camera = cameraRef.current;
		apply(zoomTo(camera, steppedCanvasZoom(camera.zoom, direction), viewportCenter()), true);
	}, [apply, viewportCenter]);
	const zoomToActualSize = useCallback(() => {
		followRef.current = false;
		apply(zoomTo(cameraRef.current, 1, viewportCenter()), true);
	}, [apply, viewportCenter]);

	useLayoutEffect(() => {
		const bounds = boundsOf(framesRef.current);
		const size = viewportSize();
		const initial = bounds && size ? fitCamera(bounds, size, 1) : cameraRef.current;
		apply(initial, false);
	}, [apply, viewportSize]);

	useEffect(() => {
		const viewport = viewportRef.current;
		if (!viewport || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(() => {
			if (followRef.current) fitTo(framesRef.current, 1, false);
		});
		observer.observe(viewport);
		return () => observer.disconnect();
	}, [fitTo]);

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
		if (event.button !== 0 && event.button !== 1) return;
		if ((event.target as Element).closest?.("[data-canvas-chrome]")) return;
		event.preventDefault();
		viewportRef.current?.focus({ preventScroll: true });
		drag.current = {
			pointerId: event.pointerId,
			startX: event.clientX,
			startY: event.clientY,
			camera: cameraRef.current,
			moved: false,
			frameId: frameIdAtPoint(event.clientX, event.clientY),
			middle: event.button === 1,
		};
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
		if (!current.moved && event.type !== "pointercancel" && !current.middle && !spaceHeld) {
			setSelectedId(current.frameId);
		}
	};

	const onDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
		if ((event.target as Element).closest?.("[data-canvas-chrome]")) return;
		const frameId = frameIdAtPoint(event.clientX, event.clientY);
		if (!frameId) return;
		setSelectedId(frameId);
		zoomToFrame(frameId);
	};

	const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		if (event.target !== event.currentTarget) return;
		const action = canvasKeyAction(event, false, Boolean(selectedRef.current));
		if (!action) return;
		if (action.kind === "cycle") {
			const next = cycleFrame(framesRef.current, selectedRef.current, action.direction);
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
			case "deselect":
				setSelectedId(null);
				return;
			case "pan": {
				followRef.current = false;
				const camera = cameraRef.current;
				apply({ ...camera, x: camera.x + action.dx, y: camera.y + action.dy }, true);
				return;
			}
		}
	};

	const shortcut = (keys: string) => <DropdownMenuShortcut>{keys}</DropdownMenuShortcut>;

	return (
		<div
			ref={viewportRef}
			aria-label={title || t("canvas.aria")}
			className={cn(
				"session-canvas__board relative h-full w-full touch-none select-none overflow-hidden bg-background outline-none",
				panning ? "cursor-grabbing" : spaceHeld ? "cursor-grab" : undefined,
			)}
			data-no-swipe-nav=""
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
			tabIndex={0}
		>
			<div ref={worldRef} className="shared-canvas-world absolute left-0 top-0 origin-top-left">
				{frames.map((frame) => {
					const selected = selectedId === frame.id;
					return (
						<div
							className="shared-canvas-frame group/frame absolute"
							data-selected={selected ? "" : undefined}
							data-shared-canvas-frame={frame.id}
							key={frame.id}
							ref={applyFrameGeometry(frame)}
						>
							<div
								className={cn(
									"shared-canvas-frame__title absolute bottom-full left-0 origin-bottom-left truncate pb-1 text-caption leading-none transition-colors",
									selected ? "text-(--color-brand-logo-text)" : "text-muted-foreground group-hover/frame:text-(--color-brand-logo-text)",
								)}
								data-canvas-overlay=""
							>
								{frame.title}
							</div>
							<div className="shared-canvas-frame__surface absolute inset-0 overflow-hidden bg-background">
								<iframe
									className="pointer-events-none block size-full border-0"
									loading="eager"
									referrerPolicy="no-referrer"
									sandbox=""
									src={frame.url}
									tabIndex={-1}
									title={frame.title}
								/>
							</div>
							{selected ? (
								<div className="pointer-events-none absolute left-1/2 top-full flex -translate-x-1/2 justify-center" data-canvas-overlay="">
									<div className="shared-canvas-frame__size mt-1.5 origin-top whitespace-nowrap rounded-sm bg-(--color-brand-logo) px-1.5 py-0.5 text-caption leading-none text-(--color-brand-logo-foreground) tabular-nums">
										{`${frame.width} × ${frame.height}`}
									</div>
								</div>
							) : null}
						</div>
					);
				})}
			</div>

			{frames.length > 0 ? (
				<div
					className="absolute bottom-3 right-3 flex items-center gap-px rounded-md border border-(--color-border-overlay) bg-overlay p-0.5 shadow-(--shadow-popover)"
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
							<Button aria-label={t("canvas.zoomMenu")} className="min-w-12" size="xs" variant="ghost">
								<span className="tabular-nums" ref={zoomLabelRef}>{`${Math.round(cameraRef.current.zoom * 100)}%`}</span>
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
	);
}
