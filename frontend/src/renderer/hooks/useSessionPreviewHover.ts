import { useCallback, useEffect, useMemo, useRef, useState, type FocusEvent, type PointerEvent } from "react";
import { closeWhenReleased } from "../lib/card-hold";

// Brief pointer-intent delay before mounting the hover preview portal so
// sweeping the cursor across sidebar rows paints CSS :hover on the first frame
// instead of mounting/unmounting a Radix HoverCard portal on every row crossed.
const OPEN_DELAY_MS = 140;
const WARM_OPEN_DELAY_MS = 50;
// For COOL_DOWN_MS after the last preview closes, re-entering a row uses the
// shorter warm delay.
const COOL_DOWN_MS = 300;
// One scroll gesture lasts until this long after its last scroll event.
const SCROLL_SETTLE_MS = 150;
// Time to cross the gap from the row to its card (or back) without closing it.
const LEAVE_GRACE_MS = 60;
// How long the pointer may sit in the safe triangle without getting closer to
// the card. Amazon's jQuery-menu-aim and Radix's submenu pointer grace both use 300.
const AIM_GRACE_MS = 300;
// Pushes the apex back from the exit point so the first moves off the row land
// inside the triangle (Floating UI's safePolygon buffer).
const AIM_APEX_BUFFER_PX = 4;
// Slack for hand jitter before a move counts as backing away from the card.
const AIM_BACKOFF_PX = 2;

// Shared by every row: true while a preview shows and for COOL_DOWN_MS after.
let warm = false;
let coolTimer: ReturnType<typeof setTimeout> | undefined;
// The row whose preview is showing, so opening another row's preview replaces
// it at once instead of waiting out the leave grace.
let activeHide: (() => void) | undefined;
let activePreviewRow: HTMLElement | undefined;
let pointerOverOtherNavRow = false;
// True while a sidebar reorder drag is in flight so previews stay hidden
// without re-rendering every sibling row in React.
let dragSuppressed = false;

function syncPreviewLit() {
	if (!activePreviewRow) return;
	if (pointerOverOtherNavRow) {
		activePreviewRow.removeAttribute("data-preview-lit");
	} else {
		activePreviewRow.setAttribute("data-preview-lit", "");
	}
}

function setActivePreviewRow(row: HTMLElement | undefined) {
	if (activePreviewRow && activePreviewRow !== row) {
		activePreviewRow.removeAttribute("data-preview-lit");
	}
	activePreviewRow = row;
	pointerOverOtherNavRow = Boolean(row && isPointerOverOtherNavRow(row));
	syncPreviewLit();
}

function isPointerOverOtherNavRow(row: Element): boolean {
	if (hoveredRow) return hoveredRow !== row;
	if (!lastPointer || typeof document === "undefined") return false;
	return isOtherNavRow(document.elementFromPoint(lastPointer.x, lastPointer.y), row);
}

function isOtherNavRow(relatedTarget: EventTarget | null, currentRow: Element): boolean {
	if (!(relatedTarget instanceof Element)) return false;
	const navRow = relatedTarget.closest(".group\\/nav-row");
	return Boolean(navRow && !currentRow.contains(navRow));
}

function syncLitFromTarget(target: EventTarget | null) {
	if (!activePreviewRow) return;
	const over = isOtherNavRow(target, activePreviewRow);
	if (over === pointerOverOtherNavRow) return;
	pointerOverOtherNavRow = over;
	syncPreviewLit();
}

export function setSessionPreviewDragSuppressed(active: boolean) {
	dragSuppressed = active;
	if (active) {
		activeHide?.();
		endAim();
	}
}

/** Immediately dismiss any open row preview without re-rendering other rows. */
export function hideActiveSessionPreview() {
	activeHide?.();
	endAim();
}

function markShowing() {
	clearTimeout(coolTimer);
	warm = true;
}

function markHidden() {
	clearTimeout(coolTimer);
	coolTimer = setTimeout(() => {
		warm = false;
	}, COOL_DOWN_MS);
}

type Point = { x: number; y: number };
type Box = { left: number; right: number; top: number; bottom: number };
export type Triangle = readonly [Point, Point, Point];

/**
 * The safe triangle from where the pointer left the row to the card's facing
 * edge: its apex is the exit point, its base the two card corners on that edge.
 * Works for a card on any side. Undefined when the exit point is on the card.
 */
export function safeTriangle(exit: Point, card: Box): Triangle | undefined {
	const { left, right, top, bottom } = card;
	const b = AIM_APEX_BUFFER_PX;
	if (exit.x <= left) return [{ x: exit.x - b, y: exit.y }, { x: left, y: top }, { x: left, y: bottom }];
	if (exit.x >= right) return [{ x: exit.x + b, y: exit.y }, { x: right, y: top }, { x: right, y: bottom }];
	if (exit.y <= top) return [{ x: exit.x, y: exit.y - b }, { x: left, y: top }, { x: right, y: top }];
	if (exit.y >= bottom) return [{ x: exit.x, y: exit.y + b }, { x: left, y: bottom }, { x: right, y: bottom }];
	return undefined;
}

export function inTriangle(p: Point, [a, b, c]: Triangle): boolean {
	const cross = (u: Point, v: Point) => (v.x - u.x) * (p.y - u.y) - (v.y - u.y) * (p.x - u.x);
	const d1 = cross(a, b);
	const d2 = cross(b, c);
	const d3 = cross(c, a);
	return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

function inBox(p: Point, box: Box) {
	return p.x >= box.left && p.x <= box.right && p.y >= box.top && p.y <= box.bottom;
}

function distanceToBox(p: Point, box: Box) {
	return Math.hypot(Math.max(box.left - p.x, 0, p.x - box.right), Math.max(box.top - p.y, 0, p.y - box.bottom));
}

// The pointer on its way from a row to that row's card. While it lasts, rows it
// crosses do not open their own previews. Driven by the shared pointermove
// listener, with no React state per move.
type Aim = {
	owner: () => void;
	card: Box;
	triangle: Triangle;
	closest: number;
	timer: ReturnType<typeof setTimeout>;
	release: () => void;
};
let aim: Aim | undefined;

function endAim() {
	if (!aim) return;
	clearTimeout(aim.timer);
	aim = undefined;
}

function moveAim(p: Point) {
	if (!aim) return;
	if (inBox(p, aim.card)) {
		// On the card: its own pointerenter keeps it open from here.
		endAim();
		return;
	}
	if (!inTriangle(p, aim.triangle)) {
		aim.release();
		return;
	}
	const distance = distanceToBox(p, aim.card);
	// Backing away from the card is not aiming at it.
	if (distance > aim.closest + AIM_BACKOFF_PX) {
		aim.release();
		return;
	}
	if (distance >= aim.closest) return;
	// Still closing in: restart the grace. Stalling or drifting lets it run out.
	aim.closest = distance;
	clearTimeout(aim.timer);
	aim.timer = setTimeout(aim.release, AIM_GRACE_MS);
}

// Radix's HoverCard trigger and content run their own pointer enter/leave
// timers and report a close through onOpenChange after closeDelay, which would
// shut the card the moment the pointer left the row. This hook owns hover, so
// it marks those events handled; Radix skips its handler for a prevented event.
// Escape and outside presses still close through Radix.
function claimFromRadix(event: FocusEvent | PointerEvent) {
	event.preventDefault();
}

type RowController = { request: (immediate?: boolean, fromPointer?: boolean) => boolean; leave: () => void };
const rowControllers = new WeakMap<Element, RowController>();
let hoveredRow: Element | undefined;
let lastPointer: { x: number; y: number } | undefined;
let lastPointerTarget: Node | undefined;
let listening = false;

// While a list scrolls under a still pointer, the browser's own hover updates
// are not pointer intent. A card open when the scroll starts stays open and
// follows the row under the pointer; nothing opens from cold until it moves.
let awaitingPointerMove = false;
let scrollPreviewing = false;
let scrollSettleTimer: ReturnType<typeof setTimeout> | undefined;
let gestureScroller: Element | undefined;

const PREVIEW_ROW = "[data-session-preview-row]";
const PREVIEW_CARD = "[data-session-preview-card]";

function shownIn(row: Element, scroller: Element) {
	const r = row.getBoundingClientRect();
	const s = scroller.getBoundingClientRect();
	return r.bottom > s.top && r.top < s.bottom;
}

function elementUnderPointer() {
	if (!lastPointer || typeof document.elementFromPoint !== "function") return null;
	return document.elementFromPoint(lastPointer.x, lastPointer.y);
}

// Keeps the open card on the row under the pointer after the list moved.
function followPointer(scroller: Element) {
	const under = elementUnderPointer();
	if (under?.closest(PREVIEW_CARD)) {
		if (activePreviewRow && !shownIn(activePreviewRow, scroller)) activeHide?.();
		return;
	}
	const row = under && scroller.contains(under) ? under.closest(PREVIEW_ROW) : null;
	hoveredRow = row ?? undefined;
	if (row && row === activePreviewRow) return;
	if (!row || !rowControllers.get(row)?.request(true)) activeHide?.();
}

function listenForScroll() {
	if (listening || typeof window === "undefined") return;
	listening = true;
	window.addEventListener(
		"pointermove",
		(event) => {
			const moved = !lastPointer || lastPointer.x !== event.clientX || lastPointer.y !== event.clientY;
			lastPointer = { x: event.clientX, y: event.clientY };
			if (event.pointerType === "touch") return;
			lastPointerTarget = event.target instanceof Node ? event.target : undefined;
			syncLitFromTarget(event.target);
			if (aim) moveAim(lastPointer);
			if (!awaitingPointerMove || !moved) return;
			awaitingPointerMove = false;
			if (aim) return;
			const target = event.target instanceof Element ? event.target : null;
			const row = target?.closest(PREVIEW_ROW) ?? null;
			if (row) hoveredRow = row;
			if ((row && row === activePreviewRow) || target?.closest(PREVIEW_CARD)) return;
			if (row && rowControllers.get(row)?.request(false, true)) return;
			if (activePreviewRow) rowControllers.get(activePreviewRow)?.leave();
		},
		{ capture: true, passive: true },
	);
	document.addEventListener(
		"pointerout",
		(event) => {
			if (event.relatedTarget) return;
			lastPointer = undefined;
			lastPointerTarget = undefined;
		},
		{ capture: true, passive: true },
	);
	window.addEventListener(
		"scroll",
		(event) => {
			const scroller = event.target;
			if (!(scroller instanceof Element) || scroller.closest(PREVIEW_CARD)) return;
			const holdsCard = Boolean(activePreviewRow && scroller.contains(activePreviewRow));
			const holdsPointer = Boolean(lastPointerTarget && scroller.contains(lastPointerTarget));
			if (!holdsCard && !holdsPointer) return;
			if (!scrollSettleTimer || scroller !== gestureScroller) scrollPreviewing = holdsCard && !dragSuppressed;
			gestureScroller = scroller;
			clearTimeout(scrollSettleTimer);
			scrollSettleTimer = setTimeout(() => {
				scrollSettleTimer = undefined;
				gestureScroller = undefined;
				scrollPreviewing = false;
			}, SCROLL_SETTLE_MS);
			if (holdsPointer) awaitingPointerMove = true;
			endAim();
			if (scrollPreviewing) followPointer(scroller);
			else if (holdsCard) activeHide?.();
		},
		{ capture: true, passive: true },
	);
}

/** Test hook: start the next hover from cold. */
export function resetSessionPreviewWarmth() {
	clearTimeout(coolTimer);
	warm = false;
	activeHide = undefined;
	setActivePreviewRow(undefined);
	pointerOverOtherNavRow = false;
	hoveredRow = undefined;
	lastPointerTarget = undefined;
	dragSuppressed = false;
	clearTimeout(scrollSettleTimer);
	scrollSettleTimer = undefined;
	gestureScroller = undefined;
	scrollPreviewing = false;
	awaitingPointerMove = false;
	endAim();
}

export type SessionPreviewAnimation = "enter" | "none";

// A portal stays a React child of the row (the archive confirm does), so its
// focus and pointer events reach the row's handlers. Only the row's own DOM asks
// for a preview; otherwise the confirm opens the card on top of itself.
function isFromRow(event: FocusEvent | PointerEvent) {
	return event.currentTarget.contains(event.target as Node);
}

const pointedAt = (...elements: (HTMLElement | null)[]) => elements.some((element) => element?.matches(":hover"));

/**
 * Open state for one row's hover preview. The row owns its pointer and focus
 * events through `triggerProps`; the preview opens as soon as the pointer
 * enters the row.
 *
 * The card itself is hoverable (its PR links are clickable), so a showing
 * preview survives a short LEAVE_GRACE_MS off the row and stays open while the
 * pointer is on the card. Spread `contentProps` on the card for that.
 *
 * Heading for the card diagonally crosses other rows. Leaving the row starts a
 * safe triangle from the exit point to the card's near edge: while the pointer
 * stays inside it and keeps closing in, the card stays open and crossed rows
 * do not open theirs. Leaving the triangle, or AIM_GRACE_MS without progress,
 * hands over to whatever row is under the pointer, or closes the card.
 */
export function useSessionPreviewHover(suppressed: boolean) {
	const [state, setState] = useState<{ open: boolean; animation: SessionPreviewAnimation }>({
		open: false,
		animation: "enter",
	});
	const openRef = useRef(false);
	const suppressedRef = useRef(suppressed);
	suppressedRef.current = suppressed;
	const clickSuppressedRef = useRef(false);
	const openTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
	const leaveTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
	const rowElRef = useRef<HTMLElement | null>(null);
	const cardRef = useRef<HTMLElement | null>(null);

	const hide = useCallback(() => {
		clearTimeout(openTimerRef.current);
		clearTimeout(leaveTimerRef.current);
		if (aim?.owner === hide) endAim();
		if (activeHide === hide) activeHide = undefined;
		if (rowElRef.current && activePreviewRow === rowElRef.current) setActivePreviewRow(undefined);
		if (!openRef.current) return;
		openRef.current = false;
		markHidden();
		setState((current) => ({ ...current, open: false }));
	}, []);

	const show = useCallback(
		(animation: SessionPreviewAnimation) => {
			clearTimeout(openTimerRef.current);
			if (dragSuppressed || suppressedRef.current) return;
			if (activeHide && activeHide !== hide) activeHide();
			activeHide = hide;
			openRef.current = true;
			markShowing();
			setActivePreviewRow(rowElRef.current ?? undefined);
			setState({ open: true, animation });
		},
		[hide],
	);

	const request = useCallback((immediate = false, fromPointer = false): boolean => {
		if (fromPointer && awaitingPointerMove) return false;
		clearTimeout(leaveTimerRef.current);
		clearTimeout(openTimerRef.current);
		if (aim?.owner === hide) endAim();
		if (dragSuppressed || suppressedRef.current || clickSuppressedRef.current || openRef.current) return false;
		if (immediate) {
			show("none");
			return true;
		}
		const delay = warm || activeHide ? WARM_OPEN_DELAY_MS : OPEN_DELAY_MS;
		openTimerRef.current = setTimeout(() => {
			if (!fromPointer || !awaitingPointerMove) show("none");
		}, delay);
		return true;
	}, [hide, show]);

	// Off the row or off the card: cancel any pending open intent; a showing
	// preview closes after the grace unless the pointer reaches the other half.
	const leave = useCallback(() => {
		clearTimeout(openTimerRef.current);
		if (!openRef.current) return;
		clearTimeout(leaveTimerRef.current);
		leaveTimerRef.current = setTimeout(() => {
			if (!closeWhenReleased(() => { if (!pointedAt(rowElRef.current, cardRef.current)) leave(); })) hide();
		}, LEAVE_GRACE_MS);
	}, [hide]);

	const stay = useCallback(() => {
		clearTimeout(leaveTimerRef.current);
		if (aim?.owner === hide) endAim();
	}, [hide]);

	// Off the row toward the showing card: hold it open while the pointer aims at
	// it. False when there is no card to aim at, so the caller leaves normally.
	const beginAim = useCallback(
		(exit: Point) => {
			const card = cardRef.current?.getBoundingClientRect();
			if (!openRef.current || !card || card.width === 0) return false;
			const triangle = safeTriangle(exit, card);
			if (!triangle) return false;
			endAim();
			clearTimeout(leaveTimerRef.current);
			const release = () => {
				endAim();
				const next = hoveredRow ? rowControllers.get(hoveredRow) : undefined;
				// Another row under the pointer takes over at once after aim release.
				if (!next || next.request === request || !next.request(true, true)) leave();
			};
			aim = {
				owner: hide,
				card: { left: card.left, right: card.right, top: card.top, bottom: card.bottom },
				triangle,
				closest: distanceToBox(exit, card),
				timer: setTimeout(release, AIM_GRACE_MS),
				release,
			};
			return true;
		},
		[hide, leave, request],
	);

	// A drag in progress closes the preview and keeps it from coming back.
	useEffect(() => {
		if (suppressed) hide();
	}, [hide, suppressed]);
	useEffect(() => () => hide(), [hide]);

	useEffect(listenForScroll, []);
	const rowRef = useCallback(
		(node: HTMLElement | null) => {
			if (rowElRef.current && activePreviewRow === rowElRef.current && node !== rowElRef.current) {
				setActivePreviewRow(undefined);
			}
			rowElRef.current = node;
			if (node) {
				rowControllers.set(node, { request, leave });
				if (openRef.current) setActivePreviewRow(node);
			}
		},
		[leave, request],
	);

	const triggerProps = useMemo(
		() => ({
			"data-session-preview-row": "",
			// Pressing or clicking a row acts on it (opens the session, archives, etc.):
			// cancel any pending hover-intent timer and dismiss any open preview at once,
			// keeping it suppressed until the pointer leaves so the focus/click sequence
			// never flashes the hover card back open.
			onPointerDownCapture: (event: PointerEvent) => {
				if (!isFromRow(event) || event.button !== 0) return;
				clickSuppressedRef.current = true;
				hideActiveSessionPreview();
				hide();
			},
			onClick: (event: { currentTarget: EventTarget; target: EventTarget | null }) => {
				if (
					event.currentTarget instanceof Node &&
					event.target instanceof Node &&
					!event.currentTarget.contains(event.target)
				) {
					return;
				}
				clickSuppressedRef.current = true;
				hideActiveSessionPreview();
				hide();
			},
			// Focus moving within the row or into the card (a PR link being clicked)
			// must not reset suppression or close the preview before the click lands.
			onBlur: (event: FocusEvent) => {
				if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
				if (event.relatedTarget instanceof Element && event.relatedTarget.closest("[data-session-preview-card]")) {
					claimFromRadix(event);
					return;
				}
				clickSuppressedRef.current = false;
				if (!closeWhenReleased(() => { if (!pointedAt(rowElRef.current, cardRef.current)) leave(); })) hide();
			},
			// Focus moved here from another control previews the row. Focus from
			// nowhere is the archive confirm handing it back on close: with the pointer
			// elsewhere, nothing would ever close the card.
			onFocus: (event: FocusEvent) => {
				if (isFromRow(event) && event.relatedTarget) request();
			},
			onPointerEnter: (event: PointerEvent) => {
				claimFromRadix(event);
				if (!isFromRow(event)) return;
				clickSuppressedRef.current = false;
				hoveredRow = event.currentTarget;
				if (activePreviewRow) {
					pointerOverOtherNavRow = activePreviewRow !== event.currentTarget;
					syncPreviewLit();
				}
				if (event.pointerType === "touch") return;
				// Crossed on the way to another row's card: that card keeps the pointer.
				if (aim && aim.owner !== hide) return;
				request(false, true);
			},
			onPointerLeave: (event: PointerEvent) => {
				claimFromRadix(event);
				clickSuppressedRef.current = false;
				if (hoveredRow === event.currentTarget) hoveredRow = undefined;
				if (activePreviewRow) {
					pointerOverOtherNavRow = isOtherNavRow(event.relatedTarget, activePreviewRow);
					syncPreviewLit();
				}
				if (awaitingPointerMove) {
					// A scroll's hover update carries the still pointer's position; a real move does not.
					if (lastPointer?.x === event.clientX && lastPointer?.y === event.clientY) return;
					awaitingPointerMove = false;
				}
				if (event.pointerType !== "touch" && beginAim({ x: event.clientX, y: event.clientY })) return;
				leave();
			},
		}),
		[beginAim, hide, leave, request],
	);
	const setCard = useCallback((node: HTMLElement | null) => {
		cardRef.current = node;
	}, []);
	const contentProps = useMemo(
		() => ({
			"data-session-preview-card": "",
			ref: setCard,
			onPointerEnter: (event: PointerEvent) => {
				claimFromRadix(event);
				pointerOverOtherNavRow = false;
				syncPreviewLit();
				stay();
			},
			onPointerLeave: (event: PointerEvent) => {
				claimFromRadix(event);
				if (activePreviewRow && isOtherNavRow(event.relatedTarget, activePreviewRow)) {
					pointerOverOtherNavRow = true;
					syncPreviewLit();
				}
				leave();
			},
		}),
		[leave, setCard, stay],
	);

	return { open: state.open && !suppressed, animation: state.animation, hide, triggerProps, contentProps, rowRef };
}
