import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { useReducedMotion } from "motion/react";
import { useResizable } from "../hooks/useResizable";
import { INSPECTOR_SEPARATOR_RESERVE_PX, INSPECTOR_SWEEP_END, INSPECTOR_SWEEP_START, inspectorMaxWidthPx } from "../lib/inspector-width";
import { CLASSIC_INSPECTOR_SPRING, SHELL_SPRING, stepSpring, type SpringState } from "../lib/motion";
import { newDesktopUiEnabled } from "../lib/new-desktop-ui";
import { isMacPlatform } from "../lib/platform";
import { beginShellSweep } from "../lib/shell-sweep";
import { cn } from "../lib/utils";
import { useUiStore, type InspectorView } from "../stores/ui-store";
import { RESIZE_LINE_WIDTH_PX, ResizeHandle } from "./ResizeHandle";

const inspectorWidthVar = "--ao-inspector-w";
const noDragStyle = isMacPlatform() ? ({ WebkitAppRegion: "no-drag" } as CSSProperties) : undefined;
export const INSPECTOR_SPRING_MS = 300;
/** A sweep's backstop: a hidden window runs no animation frames, so its spring never lands. */
const INSPECTOR_SWEEP_BACKSTOP_MS = 1_000;
export const INSPECTOR_SPRING_EASING = "linear(0, 0.333 12.5%, 0.642 25%, 0.813 37.5%, 0.902 50%, 0.949 62.5%, 0.974 75%, 0.986 87.5%, 1)";

export type InspectorSizing = {
	chatMinWidth: number;
	defaultWidth: number;
	minWidth: number;
	maxPercent: number;
	mode: "utility" | "browser" | "files";
	storageKey: string;
};

export function inspectorSizing(view: InspectorView): InspectorSizing {
	if (view === "browser") return {
		chatMinWidth: 440,
		defaultWidth: 900,
		minWidth: 460,
		maxPercent: 68,
		mode: "browser",
		storageKey: "ao.workspace.browser.canvasWidthPx",
	};
	return {
		chatMinWidth: 560,
		defaultWidth: 500,
		minWidth: view === "files" ? 460 : 340,
		maxPercent: 55,
		mode: view === "files" ? "files" : "utility",
		storageKey: "ao.inspector.widthPx",
	};
}

export function initialInspectorSize(sizing: InspectorSizing, availableWidth?: number): string {
	const raw = typeof window === "undefined" ? null : window.localStorage?.getItem(sizing.storageKey);
	const parsed = raw === null ? Number.NaN : Number(raw);
	const requestedWidth = Number.isFinite(parsed)
		? Math.max(sizing.minWidth, Math.round(parsed))
		: sizing.defaultWidth;
	const maxWidth = inspectorMaxWidthPx(availableWidth, sizing.maxPercent, sizing.chatMinWidth);
	return maxWidth === undefined ? `${requestedWidth}px` : `${Math.min(requestedWidth, maxWidth)}px`;
}

export function sizingGeometryEqual(a: InspectorSizing, b: InspectorSizing): boolean {
	return a.chatMinWidth === b.chatMinWidth && a.defaultWidth === b.defaultWidth &&
		a.minWidth === b.minWidth && a.maxPercent === b.maxPercent && a.storageKey === b.storageKey;
}

// The right-rail container for local, cloud, and remote sessions. The Quick
// Details card renders beside it as its own floating layer, stacked under the
// rail: it slides in and out on its own and takes no column, and the full
// right sidebar sweeps open over it.
export function SessionInspectorRail({
	sessionKey,
	children,
	isOpen,
	onCloseAnimationComplete,
	quickDetails,
	restoreMinWidth,
	sizing,
	settledClosed,
	splitRef,
}: {
	sessionKey: string;
	children: ReactNode;
	isOpen: boolean;
	onCloseAnimationComplete?: () => void;
	/** The floating Quick Details card, rendered under the rail so the sidebar opens over it. */
	quickDetails?: ReactNode;
	restoreMinWidth?: number;
	sizing: InspectorSizing;
	settledClosed: boolean;
	splitRef: RefObject<HTMLDivElement | null>;
}) {
	const prefersReducedMotion = useReducedMotion();
	const gapRef = useRef<HTMLDivElement>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	// The element that paints the line between the session and the inspector,
	// which the resize line traces: under the floating top bar the session
	// column draws it on its own last pixel (styles.css, "the session column
	// draws the line"), so the rail's border stays transparent; otherwise it is
	// the rail's own left border.
	const inspectorEdge = useCallback(() => {
		const panel = panelRef.current;
		if (!panel?.closest(".center-panel-shell--floating-topbar")) return panel;
		return panel.parentElement?.querySelector(":scope > [data-panel]:first-child") ?? panel;
	}, []);
	// The line runs along the session's visible pane, which starts under the
	// session's top bar when that bar sits in the same column.
	const inspectorSpan = useCallback(() => {
		const column = inspectorEdge();
		if (!column) return null;
		const box = column.getBoundingClientRect();
		const topbar = column.querySelector('[data-testid="session-topbar-host"]');
		return { top: topbar ? topbar.getBoundingClientRect().bottom : box.top, bottom: box.bottom };
	}, [inspectorEdge]);
	// Interface v2 splits the session and the inspector into two panels with a
	// gap (styles.css, --split-panel-gap): the rail's box starts that gap in from
	// its left edge, and the line runs down the middle of the gap.
	const inspectorLineCenter = useCallback(() => {
		const panel = panelRef.current;
		if (!panel) return null;
		const gap = Number.parseFloat(getComputedStyle(panel).getPropertyValue("--split-panel-gap"));
		return Number.isFinite(gap) && gap > 0 ? panel.getBoundingClientRect().left + gap / 2 : null;
	}, []);
	const railExpanded = isOpen;
	const minWidth = useCallback(() => {
		const split = splitRef.current;
		if (!split || split.clientWidth <= 0) return sizing.minWidth;
		const available = Math.max(0, split.clientWidth - INSPECTOR_SEPARATOR_RESERVE_PX);
		const max = inspectorMaxWidthPx(available, sizing.maxPercent, sizing.chatMinWidth) ?? sizing.defaultWidth;
		return Math.min(sizing.minWidth, max);
	}, [sizing.chatMinWidth, sizing.defaultWidth, sizing.maxPercent, sizing.minWidth, splitRef]);
	const maxWidth = useCallback(() => {
		const split = splitRef.current;
		if (!split || split.clientWidth <= 0) return Number.POSITIVE_INFINITY;
		const available = Math.max(0, split.clientWidth - INSPECTOR_SEPARATOR_RESERVE_PX);
		return inspectorMaxWidthPx(available, sizing.maxPercent, sizing.chatMinWidth) ?? sizing.defaultWidth;
	}, [sizing.chatMinWidth, sizing.defaultWidth, sizing.maxPercent, splitRef]);
	const getResizeTargets = useCallback(() => [gapRef.current, panelRef.current], []);
	const { onPointerDown, onDoubleClick } = useResizable({
		cssVar: inspectorWidthVar,
		getCssTargets: getResizeTargets,
		storageKey: sizing.storageKey,
		defaultWidth: sizing.defaultWidth,
		min: minWidth,
		max: maxWidth,
		edge: "left",
		restoreMin: restoreMinWidth,
		// Restore the preferred width after a narrow window or zoom level widens again.
		reclampOnWindowResize: true,
	});
	// Restore a destination session's layout in the same frame as the route
	// change. Only later open/close changes within that session animate. The
	// geometry is plain inline style (not a JS animation) so the first painted
	// frame of the destination already has its final inspector width: a JS
	// animation library applies even instant targets after paint.
	const [motionState, setMotionState] = useState({ sessionKey, isOpen, animate: false });
	if (motionState.sessionKey !== sessionKey || motionState.isOpen !== isOpen) {
		setMotionState({ sessionKey, isOpen, animate: motionState.sessionKey === sessionKey });
	}
	const [railSettledClosed, setRailSettledClosed] = useState(!railExpanded);
	if (railExpanded && railSettledClosed) setRailSettledClosed(false);
	// The toggle owns the geometry only until its spring lands, so later
	// width-var changes (window reclamp, view profile) never inherit it. The
	// backstop also settles a close in a hidden window, which runs no frames.
	const endMotion = useCallback((ended: typeof motionState) => {
		setMotionState((state) => (state === ended ? { ...state, animate: false } : state));
	}, []);
	useEffect(() => {
		if (!motionState.animate) return;
		const timer = window.setTimeout(() => endMotion(motionState), INSPECTOR_SWEEP_BACKSTOP_MS);
		return () => window.clearTimeout(timer);
	}, [endMotion, motionState]);
	const animate = !prefersReducedMotion && motionState.animate;
	const motionMode = animate ? "animated" : "instant";
	const inspectorHidden = !isOpen && settledClosed;
	const containerHidden = !railExpanded && settledClosed && railSettledClosed;
	const inspectorWidth = `var(${inspectorWidthVar}, ${sizing.defaultWidth}px)`;
	const gapWidth = isOpen ? inspectorWidth : "0px";
	const panelWidth = inspectorWidth;
	const railMode = isOpen ? "inspector" : "closed";
	// The width cap holds until a close has swept away: dropped on the toggle, a
	// saved width wider than the cap would jump the panel (and the sweep's start)
	// out toward the chat for the first frames of the close.
	const widthCapped = isOpen || !railSettledClosed;
	// The panel never moves: it sits at its open position and a clip sweeps
	// across it from the right, so the content is revealed in place like the
	// left sidebar's rail. Two springs run together frame by frame: the gap (the
	// column the session gives up) and the reveal (how much of the panel shows).
	// Their state outlives a toggle, so reversing mid-sweep keeps the velocity:
	// the rail slows, turns and lands, where a CSS transition would replay its
	// reversal in a fraction of its duration and snap.
	const springRef = useRef<{ gap: SpringState; reveal: SpringState } | null>(null);
	// Interface v2's sidebars sweep on the quicker shell spring; the classic
	// layout keeps its own. Read per frame, so a flip mid-sweep doesn't restart it.
	// Written on commit, not during render, so a discarded render can't leave the
	// ref on a mode the layout never showed.
	const sweepSpring = useUiStore(newDesktopUiEnabled) ? SHELL_SPRING : CLASSIC_INSPECTOR_SPRING;
	const springConfigRef = useRef<typeof SHELL_SPRING | typeof CLASSIC_INSPECTOR_SPRING>(sweepSpring);
	useLayoutEffect(() => {
		springConfigRef.current = sweepSpring;
	}, [sweepSpring]);
	const restOpenRef = useRef(isOpen);
	useLayoutEffect(() => {
		const gap = gapRef.current;
		const panel = panelRef.current;
		if (!gap || !panel) return;
		// A docked Quick Details card's room (styles.css pads the content while
		// the rail is closed). Across a handover the rail's column and that room
		// trade width frame by frame, so the chat's edge sits at whichever is
		// wider and moves once, instead of one shrinking while the other grows.
		const content = splitRef.current?.querySelector<HTMLElement>('[data-slot="session-content"]');
		if (!animate) {
			const sweeping = springRef.current !== null;
			springRef.current = null;
			restOpenRef.current = isOpen;
			gap.style.width = gapWidth;
			content?.style.removeProperty("padding-right");
			splitRef.current?.querySelector<HTMLElement>('[data-slot="quick-details-card"]')?.style.removeProperty("clip-path");
			panel.style.removeProperty("clip-path");
			panel.style.removeProperty("will-change");
			if (sweeping) gap.dispatchEvent(new Event(INSPECTOR_SWEEP_END, { bubbles: true }));
			return;
		}
		const full = panel.getBoundingClientRect().width;
		const target = isOpen ? full : 0;
		if (!springRef.current) {
			const rest = restOpenRef.current ? full : 0;
			springRef.current = { gap: { x: rest, v: 0 }, reveal: { x: rest, v: 0 } };
		}
		const springs = springRef.current;
		// Every retarget, so a long run of toggles keeps the page tracking.
		gap.dispatchEvent(new Event(INSPECTOR_SWEEP_START, { bubbles: true }));
		const splitGap = Number.parseFloat(getComputedStyle(panel).getPropertyValue("--split-panel-gap")) || 0;
		const reserve = content
			? Number.parseFloat(getComputedStyle(content).getPropertyValue("--quick-details-reserve")) || 0
			: 0;
		const card = splitRef.current?.querySelector<HTMLElement>('[data-slot="quick-details-card"]');
		const panelLeft = panel.getBoundingClientRect().left;
		const endSweep = beginShellSweep();
		panel.style.willChange = "clip-path";
		let paddingSet = false;
		let lastGapPx = -1;
		let lastPaddingPx = -1;
		let lastPanelClip = "";
		let lastCardClip = "";
		const paint = () => {
			// Skip the bounding-rect read when Quick Details is collapsed (the
			// common case): reading it on every frame forced extra layout work.
			const cardVisible = card && card.dataset.state !== "collapsed";
			const cardRight = cardVisible ? card.getBoundingClientRect().right : undefined;
			const gapPx = Math.round(springs.gap.x);
			if (gapPx !== lastGapPx) {
				gap.style.width = `${gapPx}px`;
				lastGapPx = gapPx;
			}
			if (card && cardRight !== undefined) {
				const railEdge = panelLeft + (full - springs.reveal.x) + splitGap;
				const hidden = cardRight - railEdge;
				const nextCardClip = hidden > 0 ? `inset(0 ${Math.round(hidden)}px 0 0)` : "";
				if (nextCardClip !== lastCardClip) {
					if (nextCardClip) card.style.clipPath = nextCardClip;
					else card.style.removeProperty("clip-path");
					lastCardClip = nextCardClip;
				}
			}
			// Read each frame: Quick Details turned off mid-sweep gives its room
			// back at once instead of holding it until the sweep lands.
			if (content?.hasAttribute("data-quick-details-docked")) {
				const nextPad = Math.round(Math.max(0, reserve - gapPx));
				if (nextPad !== lastPaddingPx) {
					content.style.paddingRight = `${nextPad}px`;
					lastPaddingPx = nextPad;
				}
				paddingSet = true;
			} else if (paddingSet) {
				content?.style.removeProperty("padding-right");
				lastPaddingPx = -1;
				paddingSet = false;
			}
			const covered = full - springs.reveal.x;
			const nextPanelClip = covered > 0.5 ? `inset(0 0 0 ${Math.round(covered + splitGap)}px)` : `inset(0 0 0 -${RESIZE_LINE_WIDTH_PX}px)`;
			if (nextPanelClip !== lastPanelClip) {
				panel.style.clipPath = nextPanelClip;
				lastPanelClip = nextPanelClip;
			}
		};
		paint();
		let frame = 0;
		let last: number | null = null;
		const tick = (now: number) => {
			const dt = last === null ? 1 / 60 : (now - last) / 1000;
			last = now;
			const spring = springConfigRef.current;
			const gapLanded = stepSpring(springs.gap, target, dt, spring);
			const revealLanded = stepSpring(springs.reveal, target, dt, spring);
			paint();
			if (gapLanded && revealLanded) {
				panel.style.removeProperty("will-change");
				endSweep();
				endMotion(motionState);
				return;
			}
			frame = window.requestAnimationFrame(tick);
		};
		frame = window.requestAnimationFrame(tick);
		return () => {
			window.cancelAnimationFrame(frame);
			panel.style.removeProperty("will-change");
			endSweep();
		};
	}, [animate, endMotion, gapWidth, isOpen, motionState, splitRef]);
	// Settle a full-inspector close before paint once its sweep has landed (or
	// when it is instant).
	useLayoutEffect(() => {
		if (isOpen || settledClosed || !onCloseAnimationComplete || animate) return;
		onCloseAnimationComplete();
	}, [animate, isOpen, onCloseAnimationComplete, settledClosed]);
	// Publish rail state onto `.session-split` and `.center-panel-surface` so CSS
	// can match plain attributes instead of ancestor `:has()` selectors that
	// otherwise re-evaluate across the entire chat on every DOM insert.
	const inspectorUnsettled = !settledClosed;
	useLayoutEffect(() => {
		const split = splitRef.current ?? gapRef.current?.closest(".session-split");
		if (!split) return;
		split.toggleAttribute("data-inspector-expanded", isOpen);
		split.toggleAttribute("data-inspector-animating", motionMode === "animated");
		split.toggleAttribute("data-inspector-unsettled", inspectorUnsettled);
		const surface = split.closest(".center-panel-surface");
		surface?.toggleAttribute("data-inspector-unsettled", inspectorUnsettled);
	}, [inspectorUnsettled, isOpen, motionMode, splitRef]);
	useLayoutEffect(() => {
		const split = splitRef.current ?? gapRef.current?.closest(".session-split");
		if (!split) return;
		const surface = split.closest(".center-panel-surface");
		return () => {
			split.removeAttribute("data-inspector-expanded");
			split.removeAttribute("data-inspector-animating");
			split.removeAttribute("data-inspector-unsettled");
			surface?.removeAttribute("data-inspector-unsettled");
		};
	}, [splitRef]);

	// Settle the shared container itself once it is swept completely closed.
	useLayoutEffect(() => {
		if (railExpanded || railSettledClosed || animate) return;
		setRailSettledClosed(true);
	}, [animate, railExpanded, railSettledClosed]);

	// The rail clips to its box except 2px past its left edge: the resize line is
	// centered on the divider, which can be the session column's last pixel just
	// outside the rail, and overflow-hidden would cut the line in half.
	return <>
		{/* Before the rail so the sidebar, one layer up, sweeps open over the card. */}
		{quickDetails}
		<div
			aria-hidden="true"
			className={cn("relative shrink-0", widthCapped && "max-w-(--session-inspector-max-width)")}
			data-motion={motionMode}
			data-rail-mode={railMode}
			data-slot="inspector-gap"
			ref={gapRef}
			style={{ width: gapWidth }}
		/>
		<div
			aria-hidden={containerHidden}
			className={cn(
				"absolute inset-y-0 right-0 z-chrome flex h-full flex-col overflow-visible [clip-path:inset(0_0_0_-2px)] border-l border-border-strong bg-background",
				widthCapped && "max-w-(--session-inspector-max-width)",
			)}
			data-motion={motionMode}
			data-panel=""
			data-rail-mode={railMode}
			data-rail-state={railExpanded ? "expanded" : "collapsed"}
			data-settled={settledClosed ? "true" : "false"}
			data-slot="inspector-container"
			data-state={isOpen ? "expanded" : "collapsed"}
			data-workspace-mode={sizing.mode}
			data-testid="panel-inspector"
			hidden={containerHidden}
			id="inspector"
			inert={containerHidden}
			ref={panelRef}
			style={{ width: panelWidth }}
		>
			<div
				aria-hidden={inspectorHidden}
				className="flex h-full min-h-0 min-w-0 flex-1 flex-col"
				data-slot="inspector-content"
				data-state={isOpen ? "expanded" : "collapsed"}
				hidden={inspectorHidden}
				inert={inspectorHidden}
			>
				{children}
			</div>
			{/* After the content: the handle reaches into the inspector's header,
			    which is a macOS window-drag region, and Electron applies drag and
			    no-drag in document order, so only a later no-drag punches through. */}
			<ResizeHandle className={!isOpen ? "hidden" : undefined} data-testid="inspector-resize-handle" edge={inspectorEdge} lineCenter={inspectorLineCenter} span={inspectorSpan} onDoubleClick={onDoubleClick} onPointerDown={onPointerDown} side="left" style={noDragStyle} />
		</div>
	</>;
}
