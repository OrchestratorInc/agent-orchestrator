import { type CSSProperties, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type CenterPanelBox, useCenterPanelBox } from "../../hooks/useCenterPanelBox";
import { useHarnessUpdateNoticeRect } from "../../hooks/useHarnessUpdateNoticeClearance";
import type { ViewportRect } from "../../hooks/useLiveBrowserViewportRect";
import { useSwipeToDismiss } from "../../hooks/useSwipeToDismiss";
import { LoaderCircle } from "@/components/app-icons";
import { cn } from "../../lib/utils";
import { Button } from "./button";
import { CloseButton } from "./close-button";
import { type ToastArt, ToastArtView, toneArt } from "./toast-art";

export type ToastTone = "info" | "success" | "error";

/**
 * One compact card on one row: a small picture of the data behind the message,
 * the title over one line of help, then the action and ×.
 */
export type ToastItem = {
	/** Stable across updates, so a toast that changes keeps its place and changes in place. */
	id: string;
	/** Changes when a toast is replaced under the same id: the card starts over (a close already under way is dropped) but keeps its place. */
	version?: string | number;
	title: string;
	help?: ReactNode;
	tone?: ToastTone;
	/** Without one, the card draws a rail in its tone. */
	art?: ToastArt;
	/** While `busy` it shows a spinner and the label, and cannot be pressed. */
	action?: { label: string; run: () => void; busy?: boolean };
	/** Pressing anywhere on the card runs this, such as opening the session a notification is about. */
	onOpen?: () => void;
	/** One line until hovered or focused: the help opens on hover or keyboard focus, and the action takes the ×'s place. */
	compact?: boolean;
	dismissLabel?: string;
	onDismiss: () => void;
};

const PEEK_PX = 7;
const HOVER_PEEK_PX = 11;
const PEEK_SCALE = 0.05;
const MAX_PEEKING = 2;
const GAP_PX = 6;

const EDGE_PX = 12;
const DECK_WIDTH_PX = 360;
const MIN_COLUMN_PX = 280;
const RIGHT_RAIL_SELECTOR = '[data-slot="inspector-container"][data-state="expanded"], [data-slot="quick-details-card"][data-state="expanded"]';
const RAIL_MOTION_SELECTOR = '[data-slot="inspector-container"], [data-slot="inspector-gap"], [data-slot="quick-details-card"]';
const LAYOUT_SELECTOR = `${RAIL_MOTION_SELECTOR}, [data-split-pane-header]`;
const EXPAND_CONTROL_PX = 28;

type ToastAnchor = { top: number; right: number; width: number; maxHeight: number };

function measureToastAnchor(panel: CenterPanelBox | null, notice: ViewportRect | null): ToastAnchor {
	const viewportWidth = document.documentElement.clientWidth;
	const viewportHeight = document.documentElement.clientHeight;
	const area = panel ?? { left: 0, top: 0, right: viewportWidth, bottom: viewportHeight, topInset: 0 };
	let right = area.right;
	const keepClear = (rect: Pick<ViewportRect, "left">) => {
		if (rect.left > area.left && rect.left < right && rect.left - area.left - 2 * EDGE_PX >= MIN_COLUMN_PX) right = rect.left;
	};
	for (const rail of document.querySelectorAll(RIGHT_RAIL_SELECTOR)) {
		const rect = rail.getBoundingClientRect();
		if (rect.width > 0) keepClear(rect);
	}
	if (notice) keepClear(notice);
	const width = Math.max(0, Math.min(DECK_WIDTH_PX, right - area.left - 2 * EDGE_PX));
	const left = right - EDGE_PX - width;
	let top = area.top + area.topInset;
	for (const header of document.querySelectorAll("[data-split-pane-header]")) {
		const rect = header.getBoundingClientRect();
		if (rect.height === 0 || rect.right <= left || rect.left >= right || rect.top > top + EDGE_PX) continue;
		top = Math.max(top, rect.bottom);
	}
	if (notice && notice.left < right - EDGE_PX && notice.right > left && notice.top <= top + 2 * EDGE_PX) top = Math.max(top, notice.bottom);
	top += EDGE_PX;
	return { top, right: viewportWidth - right + EDGE_PX, width, maxHeight: Math.max(0, area.bottom - top - EDGE_PX) };
}

function touchesLayout(nodes: NodeList): boolean {
	for (const node of nodes) {
		if (node instanceof Element && (node.matches(LAYOUT_SELECTOR) || node.querySelector(LAYOUT_SELECTOR))) return true;
	}
	return false;
}

function sameAnchor(a: ToastAnchor, b: ToastAnchor): boolean {
	return a.top === b.top && a.right === b.right && a.width === b.width && a.maxHeight === b.maxHeight;
}

export function useToastAnchor(): ToastAnchor {
	const panel = useCenterPanelBox();
	const notice = useHarnessUpdateNoticeRect();
	const [anchor, setAnchor] = useState(() => measureToastAnchor(panel, notice));
	useLayoutEffect(() => {
		let frame = 0;
		const resized = new Set<Element>();
		const schedule = () => {
			if (!frame) frame = requestAnimationFrame(measure);
		};
		const resizes = new ResizeObserver(schedule);
		const measure = () => {
			frame = 0;
			const next = measureToastAnchor(panel, notice);
			setAnchor((current) => (sameAnchor(current, next) ? current : next));
			for (const rail of resized) {
				if (rail.isConnected) continue;
				resized.delete(rail);
				resizes.unobserve(rail);
			}
			for (const rail of document.querySelectorAll(RAIL_MOTION_SELECTOR)) {
				if (resized.has(rail)) continue;
				resized.add(rail);
				resizes.observe(rail);
			}
		};
		const onTransitionEnd = (event: TransitionEvent) => {
			if (event.target instanceof Element && event.target.matches(RAIL_MOTION_SELECTOR)) schedule();
		};
		measure();
		const mutations = new MutationObserver((records) => {
			if (records.some((record) => record.type === "attributes" || touchesLayout(record.addedNodes) || touchesLayout(record.removedNodes))) schedule();
		});
		mutations.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-state"] });
		window.addEventListener("resize", schedule);
		document.addEventListener("transitionend", onTransitionEnd);
		return () => {
			if (frame) cancelAnimationFrame(frame);
			mutations.disconnect();
			resizes.disconnect();
			window.removeEventListener("resize", schedule);
			document.removeEventListener("transitionend", onTransitionEnd);
		};
	}, [notice, panel]);
	return anchor;
}

type ToastStackProps = {
	items: ToastItem[];
	label: string;
	/** The keyboard's way to fan the deck out, for a deck of more than one card. */
	expandLabel: string;
	onPausedChange?: (paused: boolean) => void;
	onDismissAll: () => void;
};

export function ToastStack({ items, label, expandLabel, onPausedChange, onDismissAll }: ToastStackProps) {
	const anchor = useToastAnchor();
	const [hovered, setHovered] = useState(false);
	// Keyboard focus inside the deck holds the timers as hover does, so a focused
	// action never disappears while it is being read.
	const [focused, setFocused] = useState(false);
	const [expanded, setExpanded] = useState(false);
	const [heights, setHeights] = useState<Record<string, number>>({});
	const deckRef = useRef<HTMLElement>(null);
	const pressRef = useRef<{ x: number; y: number } | null>(null);
	// Newest first.
	const ordered = items.slice().reverse();
	const open = expanded && ordered.length > 1;
	const paused = hovered || focused || open;
	const onPausedChangeRef = useRef(onPausedChange);
	onPausedChangeRef.current = onPausedChange;
	useEffect(() => onPausedChangeRef.current?.(paused), [paused]);
	const peek = hovered ? HOVER_PEEK_PX : PEEK_PX;
	const peeking = Math.min(ordered.length - 1, MAX_PEEKING);
	const frontHeight = ordered.length ? (heights[ordered[0].id] ?? 48) : 0;
	let offset = 0;
	const starts = ordered.map((item) => {
		const start = offset;
		offset += (heights[item.id] ?? 48) + GAP_PX;
		return start;
	});
	const fullHeight = open ? offset - GAP_PX : frontHeight + peeking * peek;
	const placed = ordered.map((item, index) => ({
		item,
		index,
		y: open ? starts[index] : Math.min(index, MAX_PEEKING) * peek,
	}));
	// Closed, the deck swipes away as one; open, each card swipes on its own.
	useSwipeToDismiss(deckRef, onDismissAll, !open && ordered.length > 1, { fade: false, direction: "right" });
	if (ordered.length === 0) return null;

	return (
		<section ref={deckRef} role="region" aria-label={label} data-toast-stack="" data-global-toast="" data-expanded={open || undefined}
			data-browser-native-overlay="true"
			className="toast-stack fixed top-(--toast-top) right-(--toast-right) z-[calc(var(--z-overlay)+1)] w-(--toast-width) touch-pan-y select-none"
			style={{ WebkitAppRegion: "no-drag", "--toast-top": `${anchor.top}px`, "--toast-right": `${anchor.right}px`, "--toast-width": `${anchor.width}px`, height: fullHeight, maxHeight: Math.max(0, anchor.maxHeight - (ordered.length > 1 ? EXPAND_CONTROL_PX : 0)) } as CSSProperties}
			onPointerEnter={() => setHovered(true)}
			onPointerLeave={() => {
				setHovered(false);
				setExpanded(false);
			}}
			onFocus={() => setFocused(true)}
			onBlur={(event) => {
				if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
				setFocused(false);
				setExpanded(false);
			}}
			// Closed, a click (or Enter on the front card) opens the deck instead
			// of the card; × still clears the front card.
			onPointerDownCapture={(event) => {
				pressRef.current = { x: event.clientX, y: event.clientY };
			}}
			onClickCapture={(event) => {
				if (open || ordered.length < 2) return;
				// The click that ends a drag is a swipe, not a request to open.
				const press = pressRef.current;
				if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 6) return;
				if ((event.target as Element).closest("[data-toast-close], [data-toast-action], [data-toast-expand]")) return;
				event.preventDefault();
				event.stopPropagation();
				setExpanded(true);
			}}>
			{ordered.length > 1 ? (
				// Only the front card can be reached closed, so the keyboard fans the
				// deck out here; it shows only while focused.
				<button type="button" aria-expanded={open} data-toast-expand="" onClick={() => setExpanded((value) => !value)}
					className={cn("sr-only focus-visible:not-sr-only focus-visible:absolute focus-visible:right-0 focus-visible:top-full focus-visible:mt-1",
						"focus-visible:z-50 focus-visible:rounded-(--radius-control) focus-visible:bg-popover focus-visible:px-2 focus-visible:py-1 focus-visible:text-label focus-visible:text-foreground focus-visible:shadow-(--shadow-popover)")}>
					{expandLabel}
				</button>
			) : null}
			<div className={cn("absolute inset-0", open && "overflow-y-auto overscroll-contain")}>
				<div className="relative w-full shrink-0" style={{ height: fullHeight }}>
					{placed.map(({ item, index, y }) => {
						const behind = !open && index > 0;
						const hidden = !open && index > MAX_PEEKING;
						const scale = behind ? 1 - Math.min(index, MAX_PEEKING) * PEEK_SCALE : 1;
						// Closed, every card behind takes the front card's height, so the edges peek out evenly.
						const height = behind ? frontHeight : heights[item.id];
						return (
							<ToastSlot key={item.id} item={item} front={index === 0} behind={behind} hidden={hidden} height={height} swipe={open || ordered.length === 1}
								style={{ zIndex: ordered.length - index, transform: `translate3d(0, ${y}px, 0) scale(${scale})` }}
								onHeight={(height) => setHeights((current) => (current[item.id] === height ? current : { ...current, [item.id]: height }))} />
						);
					})}
				</div>
			</div>
		</section>
	);
}

function ToastSlot({ item, front, behind, hidden, height, swipe, style, onHeight }: {
	item: ToastItem;
	front: boolean;
	behind: boolean;
	hidden: boolean;
	height: number | undefined;
	swipe: boolean;
	style: CSSProperties;
	onHeight: (height: number) => void;
}) {
	const slotRef = useRef<HTMLDivElement>(null);
	const onHeightRef = useRef(onHeight);
	onHeightRef.current = onHeight;
	useLayoutEffect(() => {
		// The card's own height comes from its contents, not its box, which the
		// deck may have set to another card's height.
		const card = slotRef.current?.querySelector<HTMLElement>("[data-toast-card]");
		const body = card?.querySelector<HTMLElement>(".toast-body");
		if (!card || !body) return;
		const report = () => {
			const box = getComputedStyle(card);
			const chrome = ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"]
				.reduce((sum, key) => sum + (Number.parseFloat(box[key as "paddingTop"]) || 0), 0);
			onHeightRef.current(Math.round(body.offsetHeight + chrome));
		};
		const observer = new ResizeObserver(report);
		observer.observe(body);
		report();
		return () => observer.disconnect();
	}, [item.version]);
	return (
		// The slot carries the deck position; the card inside it carries the swipe.
		<div ref={slotRef} data-behind={behind || undefined} data-hidden={hidden || undefined}
			className={cn("toast-slot absolute inset-x-0 top-0 origin-bottom", behind && "pointer-events-none")}
			style={style} aria-hidden={behind || undefined} inert={behind || undefined}>
			<ToastCard key={item.version ?? item.id} item={item} muted={behind} front={front} height={height} swipe={swipe} />
		</div>
	);
}

function ToastCard({ item, muted, front, height, swipe }: {
	item: ToastItem;
	muted: boolean;
	front: boolean;
	height: number | undefined;
	swipe: boolean;
}) {
	const { t } = useTranslation();
	const ref = useRef<HTMLElement>(null);
	// Opaque all the way out, like the agent update notice: the card floats over
	// the chat, and the frame's clip is what hides it.
	const leave = useSwipeToDismiss(ref, item.onDismiss, swipe && !muted, { fade: false, direction: "right" });
	const error = item.tone === "error";
	const action = item.action;
	// Compact, the action is the × itself: pressing it acknowledges the notice.
	const actionAsClose = item.compact && action && !action.busy ? action : undefined;
	return (
		<article ref={ref} role={error ? "alert" : "status"} aria-label={item.title} data-toast-card="" data-front={front || undefined}
			data-compact={item.compact || undefined}
			data-telemetry-surface="toast"
			data-openable={item.onOpen ? "" : undefined}
			onClick={item.onOpen ? (event) => {
				// The title button opens the card itself (keyboard), so it is skipped here.
				if ((event.target as Element).closest("[data-toast-close], [data-toast-action], [data-toast-open]")) return;
				item.onOpen?.();
			} : undefined}
			className="toast-card toast-enter group relative touch-pan-y select-none overflow-hidden border shadow-(--shadow-popover)"
			style={height === undefined ? undefined : { height }}>
			{/* Behind cards show only their edges, so their contents step back once the deck has closed. */}
			<div className="toast-body flex items-center gap-2.5">
				<ToastArtView art={item.art ?? toneArt(item.tone ?? "info")} />
				<div className="min-w-0 flex-1">
					{item.onOpen ? (
						// The keyboard opens the card through its title; the pointer passes
						// through to the card, so a click anywhere opens it and a drag that
						// starts on the title still swipes.
						<button type="button" onClick={item.onOpen} data-toast-open=""
							className="pointer-events-none block w-full truncate text-left text-control leading-4 font-medium outline-none">
							{item.title}
						</button>
					) : (
						<p className="truncate text-control leading-4 font-medium">{item.title}</p>
					)}
					{item.help && item.compact ? (
						<div data-toast-body="" className="grid grid-rows-[0fr] transition-[grid-template-rows] duration-normal group-focus-within:grid-rows-[1fr] group-hover:grid-rows-[1fr] motion-reduce:transition-none">
							<div className="min-h-0 overflow-hidden">
								<p aria-live={error ? "assertive" : "polite"} className="mt-0.5 text-caption leading-4 text-pretty text-muted-foreground">{item.help}</p>
							</div>
						</div>
					) : item.help ? (
						<p aria-live={error ? "assertive" : "polite"} className="mt-0.5 line-clamp-2 text-caption leading-4 text-muted-foreground"
							title={typeof item.help === "string" ? item.help : undefined}>{item.help}</p>
					) : null}
				</div>
				{action && !actionAsClose ? (
					<Button size="xs" variant="secondary" className="relative z-10" aria-busy={action.busy || undefined} disabled={action.busy}
						onClick={action.busy ? undefined : action.run} data-toast-action="" data-telemetry-id="toast.action">
						{action.busy ? <LoaderCircle className="size-icon-xs animate-spin" aria-hidden="true" /> : null}
						{action.label}
					</Button>
				) : null}
				{actionAsClose ? (
					<CloseButton aria-label={actionAsClose.label} className="relative z-10" data-toast-close="" data-toast-action="" data-telemetry-id="toast.action" onClick={actionAsClose.run} size="icon-xs" />
				) : (
					<CloseButton aria-label={item.dismissLabel ?? t("shortcut.dismissNotification")} className="relative z-10" data-toast-close="" data-telemetry-id="toast.dismiss" onClick={leave} size="icon-xs" />
				)}
			</div>
		</article>
	);
}
