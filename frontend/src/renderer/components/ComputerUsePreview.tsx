import { useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";
import { useReducedMotion } from "motion/react";
import { useTranslation } from "react-i18next";
import { MousePointerClick } from "@/components/app-icons";
import type { ComputerUseTimelineEntry } from "../hooks/useComputerUseTimeline";
import { mediaCrossOrigin } from "../lib/file-media";
import { FLOATING_CARD_SPRING, stepSpring, type SpringState } from "../lib/motion";
import { computerUseSteps } from "./ComputerUsePanel";
import { QUICK_DETAILS_INSET_PX } from "./SessionQuickDetails";
import { CloseButton } from "./ui/close-button";
import { Pressable } from "./ui/pressable";

type Point = { x: number; y: number };
type Box = Point & { w: number; h: number };

const DRAG_THRESHOLD_PX = 3;
/** A release carries the card on by its speed times this. */
const THROW_SECONDS = 0.18;
const MAX_THROW_SPEED = 4000;
const SPEED_WINDOW_MS = 100;
const MIN_WIDTH_PX = 240;
const MAX_WIDTH_PX = 720;
/** The screenshot's shape, width over height. */
const PREVIEW_ASPECT = 16 / 10;

/** Where the user last left the card, from the layer's right edge, so the next run's card shows there too. */
let userSpot: Point | null = null;
/** The width the user last gave the card; it starts as wide as Quick Details. */
let userWidth: number | null = null;

function layout(card: HTMLElement) {
	const layer = card.parentElement!;
	const probe = document.createElement("div");
	probe.style.cssText = "position:absolute;visibility:hidden;height:var(--size-toolbar)";
	layer.appendChild(probe);
	const toolbar = probe.offsetHeight;
	probe.remove();
	const w = card.offsetWidth;
	const h = card.offsetHeight;
	const bounds = {
		minX: QUICK_DETAILS_INSET_PX,
		minY: toolbar + QUICK_DETAILS_INSET_PX,
		maxX: Math.max(QUICK_DETAILS_INSET_PX, layer.clientWidth - QUICK_DETAILS_INSET_PX - w),
		maxY: Math.max(toolbar + QUICK_DETAILS_INSET_PX, layer.clientHeight - QUICK_DETAILS_INSET_PX - h),
	};
	const details = layer.parentElement?.querySelector<HTMLElement>(':scope > [data-slot="quick-details-card"]');
	const detailsBox: Box | null = details
		? { x: details.offsetLeft - layer.offsetLeft, y: details.offsetTop - layer.offsetTop, w: details.offsetWidth, h: details.offsetHeight }
		: null;
	return { layerWidth: layer.clientWidth, w, h, bounds, detailsBox };
}

type Layout = ReturnType<typeof layout>;

/** Shows the user's width, made smaller when the layer is too small for it. */
function fitWidth(card: HTMLElement) {
	if (userWidth === null) return;
	const layer = card.parentElement!;
	const chrome = card.offsetHeight - card.offsetWidth / PREVIEW_ASPECT;
	const room = layer.clientWidth - 2 * QUICK_DETAILS_INSET_PX;
	const tallest = (layer.clientHeight - 2 * QUICK_DETAILS_INSET_PX - chrome) * PREVIEW_ASPECT;
	card.style.width = `${Math.round(Math.max(MIN_WIDTH_PX, Math.min(userWidth, room, tallest)))}px`;
}

function clamp(point: Point, { bounds }: Layout): Point {
	return {
		x: Math.min(Math.max(point.x, bounds.minX), bounds.maxX),
		y: Math.min(Math.max(point.y, bounds.minY), bounds.maxY),
	};
}

function overlaps(point: Point, { w, h }: Layout, box: Box): boolean {
	return point.x < box.x + box.w && point.x + w > box.x && point.y < box.y + box.h && point.y + h > box.y;
}

/** The point clamped into the layer and, when Quick Details is in the way, moved to the nearer free side of it: below or to its left. */
function settle(point: Point, geometry: Layout, avoid: boolean, preferBelow: boolean): Point {
	const spot = clamp(point, geometry);
	const box = avoid ? geometry.detailsBox : null;
	if (!box || !overlaps(spot, geometry, box)) return spot;
	const below = clamp({ x: spot.x, y: box.y + box.h + QUICK_DETAILS_INSET_PX }, geometry);
	const left = clamp({ x: box.x - QUICK_DETAILS_INSET_PX - geometry.w, y: spot.y }, geometry);
	const free = [below, left].filter((candidate) => !overlaps(candidate, geometry, box));
	if (free.length === 0) return left;
	if (preferBelow && free.includes(below)) return below;
	const distance = (candidate: Point) => Math.hypot(candidate.x - spot.x, candidate.y - spot.y);
	return free.reduce((best, candidate) => (distance(candidate) < distance(best) ? candidate : best));
}

/** Where the card rests: the user's spot, or Quick Details' corner (under the card when it is open). */
function restingSpot(geometry: Layout, avoid: boolean): Point {
	const home = userSpot
		? { x: geometry.layerWidth - userSpot.x, y: userSpot.y }
		: { x: geometry.bounds.maxX, y: geometry.bounds.minY };
	return settle(home, geometry, avoid, userSpot === null);
}

/**
 * A live thumbnail of a computer-use run, floating on the Quick Details card's
 * surface where Quick Details sits, or out of its way. It can be thrown around
 * the session; clicking it opens the Computer use tab.
 */
export function ComputerUsePreview({
	entries,
	sessionId,
	avoidQuickDetails,
	onOpen,
	onDismiss,
}: {
	entries: ComputerUseTimelineEntry[];
	sessionId: string;
	/** Quick Details is open: the card keeps out of its way. */
	avoidQuickDetails: boolean;
	onOpen: () => void;
	onDismiss: () => void;
}) {
	const { t } = useTranslation();
	const reducedMotion = useReducedMotion();
	const cardRef = useRef<HTMLElement>(null);
	const position = useRef<Point>({ x: 0, y: 0 });
	const frame = useRef(0);
	const drag = useRef<{ pointerX: number; pointerY: number; from: Point; moved: boolean; samples: { t: number; x: number; y: number }[] } | null>(null);
	const draggedRef = useRef(false);
	const resize = useRef<{ corner: "left" | "right"; pointerX: number; pointerY: number; from: Point; width: number; height: number; chrome: number } | null>(null);
	const avoidRef = useRef(avoidQuickDetails);
	const reducedRef = useRef(reducedMotion);
	const steps = computerUseSteps(entries, sessionId);
	const shown = steps.find((step) => step.screenshot) ?? steps[0];
	const latest = steps[0];

	const place = (point: Point) => {
		position.current = point;
		if (cardRef.current) cardRef.current.style.transform = `translate3d(${point.x}px, ${point.y}px, 0)`;
	};
	const stop = () => {
		cancelAnimationFrame(frame.current);
		frame.current = 0;
	};
	const glide = (target: Point, velocity: Point = { x: 0, y: 0 }) => {
		stop();
		if (reducedRef.current) {
			place(target);
			return;
		}
		const x: SpringState = { x: position.current.x, v: velocity.x };
		const y: SpringState = { x: position.current.y, v: velocity.y };
		let last = performance.now();
		const tick = (now: number) => {
			const dt = (now - last) / 1000;
			last = now;
			const landedX = stepSpring(x, target.x, dt, FLOATING_CARD_SPRING);
			const landedY = stepSpring(y, target.y, dt, FLOATING_CARD_SPRING);
			place({ x: x.x, y: y.x });
			frame.current = landedX && landedY ? 0 : requestAnimationFrame(tick);
		};
		frame.current = requestAnimationFrame(tick);
	};
	const rest = (animated: boolean) => {
		const card = cardRef.current;
		if (!card?.parentElement || drag.current?.moved || resize.current) return;
		fitWidth(card);
		const target = restingSpot(layout(card), avoidRef.current);
		if (animated) glide(target);
		else {
			stop();
			place(target);
		}
	};

	useLayoutEffect(() => {
		reducedRef.current = reducedMotion;
	}, [reducedMotion]);

	// Shows at once where it rests; the layer's size changing (the window, the
	// sidebar) moves it at once too.
	useLayoutEffect(() => {
		const layer = cardRef.current?.parentElement;
		if (!layer) return;
		rest(false);
		if (typeof ResizeObserver === "undefined") return stop;
		const observer = new ResizeObserver(() => rest(false));
		observer.observe(layer);
		return () => {
			observer.disconnect();
			stop();
		};
	}, []);

	// Quick Details opening, closing or growing moves the card out of its way, or back.
	useLayoutEffect(() => {
		const changed = avoidRef.current !== avoidQuickDetails;
		avoidRef.current = avoidQuickDetails;
		if (changed) rest(true);
		const details = cardRef.current?.parentElement?.parentElement?.querySelector<HTMLElement>(':scope > [data-slot="quick-details-card"]');
		if (!avoidQuickDetails || !details || typeof ResizeObserver === "undefined") return;
		let first = true;
		const observer = new ResizeObserver(() => {
			if (first) first = false;
			else rest(true);
		});
		observer.observe(details);
		return () => observer.disconnect();
	}, [avoidQuickDetails]);

	// A press that never became a drag lets a card it caught mid-glide go on to where it rests.
	const cancelPress = () => {
		drag.current = null;
		rest(true);
	};
	const handlePointerDown = (event: ReactPointerEvent<HTMLElement>) => {
		if (event.button !== 0) return;
		stop();
		draggedRef.current = false;
		drag.current = { pointerX: event.clientX, pointerY: event.clientY, from: position.current, moved: false, samples: [{ t: event.timeStamp, x: event.clientX, y: event.clientY }] };
	};
	const handlePointerMove = (event: ReactPointerEvent<HTMLElement>) => {
		const current = drag.current;
		const card = cardRef.current;
		if (!current || !card) return;
		if (!current.moved && (event.buttons & 1) === 0) {
			cancelPress();
			return;
		}
		const dx = event.clientX - current.pointerX;
		const dy = event.clientY - current.pointerY;
		if (!current.moved) {
			if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
			current.moved = true;
			draggedRef.current = true;
			stop();
			card.setPointerCapture(event.pointerId);
			card.setAttribute("data-dragging", "");
		}
		place(clamp({ x: current.from.x + dx, y: current.from.y + dy }, layout(card)));
		current.samples.push({ t: event.timeStamp, x: event.clientX, y: event.clientY });
		while (current.samples.length > 2 && event.timeStamp - current.samples[0].t > SPEED_WINDOW_MS) current.samples.shift();
	};
	const handlePointerEnd = (event: ReactPointerEvent<HTMLElement>) => {
		const current = drag.current;
		const card = cardRef.current;
		drag.current = null;
		if (current && !current.moved) rest(true);
		if (!current?.moved || !card) return;
		card.removeAttribute("data-dragging");
		if (card.hasPointerCapture(event.pointerId)) card.releasePointerCapture(event.pointerId);
		const first = current.samples[0];
		const last = current.samples.at(-1)!;
		const seconds = Math.max((last.t - first.t) / 1000, 0.001);
		const speed = (value: number) => Math.max(-MAX_THROW_SPEED, Math.min(MAX_THROW_SPEED, value / seconds));
		const velocity = event.timeStamp - last.t > SPEED_WINDOW_MS ? { x: 0, y: 0 } : { x: speed(last.x - first.x), y: speed(last.y - first.y) };
		const geometry = layout(card);
		const thrown = { x: position.current.x + velocity.x * THROW_SECONDS, y: position.current.y + velocity.y * THROW_SECONDS };
		const target = settle(thrown, geometry, avoidRef.current, false);
		userSpot = { x: geometry.layerWidth - target.x, y: target.y };
		glide(target, velocity);
	};

	const handleResizeStart = (corner: "left" | "right") => (event: ReactPointerEvent<HTMLElement>) => {
		const card = cardRef.current;
		if (event.button !== 0 || !card) return;
		event.stopPropagation();
		stop();
		draggedRef.current = true;
		const width = card.offsetWidth;
		const height = card.offsetHeight;
		resize.current = { corner, pointerX: event.clientX, pointerY: event.clientY, from: position.current, width, height, chrome: height - width / PREVIEW_ASPECT };
		event.currentTarget.setPointerCapture(event.pointerId);
	};
	const handleResizeMove = (event: ReactPointerEvent<HTMLElement>) => {
		const current = resize.current;
		const card = cardRef.current;
		if (!current || !card?.parentElement) return;
		const dx = event.clientX - current.pointerX;
		const dy = event.clientY - current.pointerY;
		const fromX = current.width + (current.corner === "right" ? dx : -dx);
		const fromY = (current.height + dy - current.chrome) * PREVIEW_ASPECT;
		const layer = card.parentElement;
		const room = current.corner === "right"
			? layer.clientWidth - QUICK_DETAILS_INSET_PX - current.from.x
			: current.from.x + current.width - QUICK_DETAILS_INSET_PX;
		const tallest = (layer.clientHeight - QUICK_DETAILS_INSET_PX - current.from.y - current.chrome) * PREVIEW_ASPECT;
		const width = Math.round(Math.max(MIN_WIDTH_PX, Math.min(MAX_WIDTH_PX, room, tallest, Math.max(fromX, fromY))));
		card.style.width = `${width}px`;
		userWidth = width;
		place({ x: current.corner === "right" ? current.from.x : current.from.x + current.width - width, y: current.from.y });
	};
	const handleResizeEnd = (event: ReactPointerEvent<HTMLElement>) => {
		const card = cardRef.current;
		if (!resize.current || !card) return;
		resize.current = null;
		if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
		const geometry = layout(card);
		const target = settle(position.current, geometry, avoidRef.current, false);
		userSpot = { x: geometry.layerWidth - target.x, y: target.y };
		glide(target);
	};
	const resizeHandle = (corner: "left" | "right") => (
		<div
			aria-hidden="true"
			className={corner === "right" ? "absolute right-0 bottom-0 size-3 cursor-nwse-resize" : "absolute bottom-0 left-0 size-3 cursor-nesw-resize"}
			data-testid={`computer-use-preview-resize-${corner}`}
			onPointerCancel={handleResizeEnd}
			onPointerDown={handleResizeStart(corner)}
			onPointerMove={handleResizeMove}
			onPointerUp={handleResizeEnd}
		/>
	);

	return (
		<aside
			aria-label={t("inspector.computerUse")}
			className="pointer-events-auto absolute top-0 left-0 group flex w-74 cursor-grab touch-none flex-col overflow-hidden border border-border text-card-foreground shadow-md select-none data-[dragging]:cursor-grabbing"
			data-slot="computer-use-preview"
			data-testid="computer-use-preview"
			onDragStart={(event) => event.preventDefault()}
			onPointerCancel={handlePointerEnd}
			onPointerDown={handlePointerDown}
			onPointerLeave={() => {
				if (drag.current && !drag.current.moved) cancelPress();
			}}
			onPointerMove={handlePointerMove}
			onPointerUp={handlePointerEnd}
			ref={cardRef}
		>
			<div className="flex items-center justify-between gap-2 py-1 pr-1 pl-2.5">
				<div className="flex min-w-0 items-center gap-2 text-sm font-medium text-muted-foreground transition-colors duration-fast group-hover:text-foreground">
					<MousePointerClick aria-hidden="true" className="size-icon-sm shrink-0" />
					<span className="truncate">{latest?.label ?? t("inspector.computerUse")}</span>
				</div>
				<CloseButton
					aria-label={t("common.close")}
					className="shrink-0"
					data-testid="computer-use-preview-dismiss"
					onClick={(event) => {
						if (event.detail === 0 || !draggedRef.current) onDismiss();
					}}
					size="icon-xs"
				/>
			</div>
			<Pressable
				aria-label={t("computerUse.openPreview")}
				className="grid aspect-16/10 w-full cursor-grab place-items-center bg-background group-data-[dragging]:cursor-grabbing focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
				data-testid="computer-use-preview-open"
				onClick={(event) => {
					if (event.detail === 0 || !draggedRef.current) onOpen();
				}}
				title={shown?.label}
				type="button"
			>
				{shown?.screenshot ? (
					<img alt="" className="size-full object-cover object-top" crossOrigin={mediaCrossOrigin(shown.screenshot)} draggable={false} src={shown.screenshot} />
				) : (
					<MousePointerClick aria-hidden="true" className="size-icon-sm text-passive" />
				)}
			</Pressable>
			{resizeHandle("left")}
			{resizeHandle("right")}
		</aside>
	);
}
