import { type CSSProperties, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCenterPanelBox } from "../../hooks/useCenterPanelBox";
import { useHarnessUpdateNoticeRect } from "../../hooks/useHarnessUpdateNoticeClearance";
import { useSwipeToDismiss } from "../../hooks/useSwipeToDismiss";
import type { NotificationBellAnchor } from "../../lib/notification-bell-anchor";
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

// The deck: the newest card in front, two more peeking above it, a little
// further while the pointer rests on it.
const PEEK_PX = 7;
const HOVER_PEEK_PX = 11;
const PEEK_SCALE = 0.05;
const MAX_PEEKING = 2;
const GAP_PX = 6;
// The deck's distance from the panel's bottom and right edges, and from what is above it.
const INSET_PX = 12;
// Beside the bell: the notifications panel's offset from it, and its distance from the window's edges.
const BELL_OFFSET_PX = 6;
const BELL_EDGE_PX = 8;
const DECK_WIDTH_PX = 360;

/**
 * Every toast in one deck. Given the bell (`anchor`), the deck comes out of it
 * where its notifications panel opens: above the sidebar's footer bell, beside
 * the rail's, below the top bar's. Without one it sits in the bottom-right
 * corner of the center panel. At rest only the newest card reads, with the
 * next two as edges behind it (above it, or below it under the top bar's bell).
 * - Pointing at the deck lets those edges peek out a little further.
 * - Clicking it fans every card out away from the bell, newest nearest it;
 *   leaving it folds them back. A list taller than the room it has (below the
 *   page's top bar and the agent update notice) scrolls, starting at the newest.
 * - Closed, the deck is one thing: a swipe toward the window edge it sits by
 *   (left beside the sidebar's bell, right otherwise; two fingers or a drag)
 *   clears every card. Open, a swipe or × clears just that card.
 * Anything being read (pointed at or open) does not time out.
 */
export function ToastStack({ items, label, expandLabel, anchor, onPausedChange, onDismissAll }: {
	items: ToastItem[];
	/** The bell the deck comes out of; without one, the center panel's corner. */
	anchor?: NotificationBellAnchor | null;
	label: string;
	/** The keyboard's way to fan the deck out, for a deck of more than one card. */
	expandLabel: string;
	onPausedChange?: (paused: boolean) => void;
	onDismissAll: () => void;
}) {
	const panel = useCenterPanelBox();
	const notice = useHarnessUpdateNoticeRect();
	const [hovered, setHovered] = useState(false);
	// Keyboard focus inside the deck holds the timers as hover does, so a focused
	// action never disappears while it is being read.
	const [focused, setFocused] = useState(false);
	const [expanded, setExpanded] = useState(false);
	const [heights, setHeights] = useState<Record<string, number>>({});
	const deckRef = useRef<HTMLElement>(null);
	const scrollRef = useRef<HTMLDivElement>(null);
	const pressRef = useRef<{ x: number; y: number } | null>(null);
	// Newest first.
	const ordered = items.slice().reverse();
	const open = expanded && ordered.length > 1;
	const paused = hovered || focused || open;
	const onPausedChangeRef = useRef(onPausedChange);
	onPausedChangeRef.current = onPausedChange;
	useEffect(() => onPausedChangeRef.current?.(paused), [paused]);
	const viewport = { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
	const area = anchor
		? { left: 0, top: 0, right: viewport.width, bottom: viewport.height, radius: "0px", topInset: 0 }
		: panel ?? { left: 0, top: 0, right: viewport.width, bottom: viewport.height, radius: "0px", topInset: 0 };
	// Under the top bar's bell the deck grows down; everywhere else it grows up.
	const down = anchor?.placement === "topbar";
	// Growing up, the top bar, or the agent update notice when it shows, is
	// where the deck has to stop.
	const topClear = notice ? Math.round(notice.bottom - area.top) + 8 : anchor ? BELL_EDGE_PX : area.topInset + INSET_PX;
	const peek = hovered ? HOVER_PEEK_PX : PEEK_PX;
	const peeking = Math.min(ordered.length - 1, MAX_PEEKING);
	const frontHeight = ordered.length ? (heights[ordered[0].id] ?? 48) : 0;
	// Cards are placed from the deck's top. Growing up: closed, the front card
	// sits at the bottom with the edges above it; open, the newest is at the
	// bottom and each older card stacks above. Growing down, the other way round.
	let offset = 0;
	const ends = ordered.map((item) => {
		offset += (heights[item.id] ?? 48) + GAP_PX;
		return offset - GAP_PX;
	});
	const fullHeight = open ? offset - GAP_PX : frontHeight + peeking * peek;
	const placed = ordered.map((item, index) => ({
		item,
		index,
		y: down
			? (open ? ends[index] - (heights[item.id] ?? 48) : Math.min(index, MAX_PEEKING) * peek)
			: (open ? fullHeight - ends[index] : (peeking - Math.min(index, MAX_PEEKING)) * peek),
	}));
	// Where the deck sits, and the room it has to grow into.
	const deckWidth = Math.min(DECK_WIDTH_PX, viewport.width - 2 * BELL_EDGE_PX);
	let position: CSSProperties | undefined;
	let space = area.bottom - area.top - INSET_PX - topClear;
	if (anchor) {
		// Lined up with the bell's far edge, as its panel is, and kept inside the window.
		const alignedLeft = Math.max(BELL_EDGE_PX, Math.min(anchor.right - deckWidth, viewport.width - BELL_EDGE_PX - deckWidth));
		if (anchor.placement === "rail") {
			const bottom = viewport.height - anchor.bottom;
			position = { left: Math.min(anchor.right + BELL_OFFSET_PX, viewport.width - BELL_EDGE_PX - deckWidth), bottom };
			space = anchor.bottom - topClear;
		} else if (down) {
			const top = anchor.bottom + BELL_OFFSET_PX;
			position = { left: alignedLeft, top };
			space = viewport.height - top - BELL_EDGE_PX;
		} else {
			const bottom = viewport.height - anchor.top + BELL_OFFSET_PX;
			position = { left: alignedLeft, bottom };
			space = anchor.top - BELL_OFFSET_PX - topClear;
		}
	}
	// Cards leave toward the window edge the deck sits by.
	const swipeDirection = typeof position?.left === "number" && position.left + deckWidth / 2 < viewport.width / 2 ? "left" : "right";
	// Closed, the deck swipes away as one; open, each card swipes on its own.
	useSwipeToDismiss(deckRef, onDismissAll, !open && ordered.length > 1, { fade: false, direction: swipeDirection });
	const room = Math.max(frontHeight, space);
	const scrolls = open && fullHeight > room;
	const deckHeight = scrolls ? room : fullHeight;
	// An open list that scrolls starts at its newest card, next to the bell.
	useLayoutEffect(() => {
		const list = scrollRef.current;
		if (scrolls && list) list.scrollTop = down ? 0 : list.scrollHeight;
	}, [down, scrolls]);

	if (ordered.length === 0) return null;

	return (
		<div className="pointer-events-none fixed isolate z-[calc(var(--z-overlay)+1)] overflow-hidden"
			style={{ left: area.left, top: area.top, width: area.right - area.left, height: area.bottom - area.top, borderRadius: area.radius }}>
			<section ref={deckRef} role="region" aria-label={label} data-toast-stack="" data-global-toast="" data-expanded={open || undefined}
				data-browser-native-overlay="true"
				data-toast-anchor={anchor?.placement}
				className={cn("toast-stack pointer-events-auto absolute touch-pan-y select-none", !position && "right-3 bottom-3 w-[min(360px,calc(100%-24px))]")}
				style={{ WebkitAppRegion: "no-drag", height: deckHeight, ...(position ? { ...position, width: deckWidth } : null) } as CSSProperties}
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
						className={cn("sr-only focus-visible:not-sr-only focus-visible:absolute focus-visible:right-0", down ? "focus-visible:top-full focus-visible:mt-1" : "focus-visible:bottom-full focus-visible:mb-1",
							"focus-visible:z-50 focus-visible:rounded-(--radius-control) focus-visible:bg-popover focus-visible:px-2 focus-visible:py-1 focus-visible:text-label focus-visible:text-foreground focus-visible:shadow-(--shadow-popover)")}>
						{expandLabel}
					</button>
				) : null}
				{/* The cards scroll inside the deck, so the control above it is never clipped by the scroll. */}
				<div ref={scrollRef} className={cn("absolute inset-0", scrolls && "overflow-y-auto overscroll-contain")}>
					{/* Gives an open list that scrolls its full height at once, while the cards are still moving. */}
					{scrolls ? <div aria-hidden="true" style={{ height: fullHeight }} /> : null}
					{placed.map(({ item, index, y }) => {
						const behind = !open && index > 0;
						const hidden = !open && index > MAX_PEEKING;
						const scale = behind ? 1 - Math.min(index, MAX_PEEKING) * PEEK_SCALE : 1;
						// Closed, every card behind takes the front card's height, so the edges peek out evenly.
						const height = behind ? frontHeight : heights[item.id];
						return (
							<ToastSlot key={item.id} item={item} front={index === 0} behind={behind} hidden={hidden} height={height} swipe={open || ordered.length === 1} swipeDirection={swipeDirection} down={down}
								style={{ zIndex: ordered.length - index, transform: `translate3d(0, ${y}px, 0) scale(${scale})` }}
								onHeight={(height) => setHeights((current) => (current[item.id] === height ? current : { ...current, [item.id]: height }))} />
						);
					})}
				</div>
			</section>
		</div>
	);
}

function ToastSlot({ item, front, behind, hidden, height, swipe, swipeDirection, down, style, onHeight }: {
	item: ToastItem;
	swipeDirection: "left" | "right";
	/** The deck grows down, so a card behind shrinks toward its bottom edge, which peeks out below. */
	down: boolean;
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
			className={cn("toast-slot absolute inset-x-0 top-0", down ? "origin-bottom" : "origin-top", behind && "pointer-events-none")}
			style={style} aria-hidden={behind || undefined} inert={behind || undefined}>
			<ToastCard key={item.version ?? item.id} item={item} muted={behind} front={front} height={height} swipe={swipe} swipeDirection={swipeDirection} />
		</div>
	);
}

function ToastCard({ item, muted, front, height, swipe, swipeDirection }: {
	item: ToastItem;
	muted: boolean;
	front: boolean;
	height: number | undefined;
	swipe: boolean;
	swipeDirection: "left" | "right";
}) {
	const { t } = useTranslation();
	const ref = useRef<HTMLElement>(null);
	// Opaque all the way out, like the agent update notice: the card floats over
	// the chat, and the frame's clip is what hides it.
	const leave = useSwipeToDismiss(ref, item.onDismiss, swipe && !muted, { fade: false, direction: swipeDirection });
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
