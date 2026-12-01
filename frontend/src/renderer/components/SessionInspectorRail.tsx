import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { useReducedMotion } from "motion/react";
import { useAncestorFlag } from "../hooks/useElementFlag";
import { useResizable } from "../hooks/useResizable";
import { INSPECTOR_SEPARATOR_RESERVE_PX, INSPECTOR_SWEEP_END, INSPECTOR_SWEEP_START, inspectorMaxWidthPx } from "../lib/inspector-width";
import { stepSpring, type SpringState } from "../lib/motion";
import { isMacPlatform } from "../lib/platform";
import { cn } from "../lib/utils";
import type { InspectorView } from "../stores/ui-store";
import { ResizeHandle } from "./ResizeHandle";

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

// One shared right-rail container for local, cloud, and remote sessions. Both
// the compact Quick Details panel and the full right sidebar share this single
// flex gap and container box so opening/closing between them morphs one width
// without two containers fighting over chat space.
export function SessionInspectorRail({
	sessionKey,
	children,
	isOpen,
	onCloseAnimationComplete,
	quickDetails,
	quickDetailsOpen = false,
	quickDetailsDocked = false,
	quickDetailsWidthPx = 316,
	restoreMinWidth,
	sizing,
	settledClosed,
	splitRef,
}: {
	sessionKey: string;
	children: ReactNode;
	isOpen: boolean;
	onCloseAnimationComplete?: () => void;
	/** Optional compact Quick Details panel hosted inside the shared right rail. */
	quickDetails?: ReactNode;
	quickDetailsOpen?: boolean;
	/** True when Quick Details should reserve horizontal width in the shared flex gap. */
	quickDetailsDocked?: boolean;
	quickDetailsWidthPx?: number;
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
	const railExpanded = isOpen || quickDetailsOpen;
	// Quick Details floats below the topbar, so only the full inspector takes a
	// column out of the session (topbar included). A docked Quick Details card
	// reserves its room on the content below the topbar instead (SessionView).
	useAncestorFlag(gapRef, ".session-split", "data-inspector-expanded", isOpen);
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
	const [motionState, setMotionState] = useState({
		sessionKey,
		isOpen,
		quickDetailsOpen,
		quickDetailsDocked,
		fromInspector: false,
		animate: false,
	});
	if (
		motionState.sessionKey !== sessionKey ||
		motionState.isOpen !== isOpen ||
		motionState.quickDetailsOpen !== quickDetailsOpen ||
		motionState.quickDetailsDocked !== quickDetailsDocked
	) {
		setMotionState({
			sessionKey,
			isOpen,
			quickDetailsOpen,
			quickDetailsDocked,
			// Sticky through a run of retargets until the motion lands.
			fromInspector: motionState.isOpen || (motionState.animate && motionState.fromInspector),
			animate: motionState.sessionKey === sessionKey,
		});
	}
	// Which mode the rail last opened in, so a closing rail keeps that mode's
	// width and chrome until it is swept away.
	const [lastOpenMode, setLastOpenMode] = useState<"inspector" | "quick-details">(
		isOpen ? "inspector" : "quick-details",
	);
	if (isOpen && lastOpenMode !== "inspector") setLastOpenMode("inspector");
	else if (!isOpen && quickDetailsOpen && lastOpenMode !== "quick-details") setLastOpenMode("quick-details");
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
	const quickDetailsWidth = `${quickDetailsWidthPx}px`;
	// Quick Details floats below the topbar, so only the full inspector takes a
	// column out of the session.
	const gapWidth = isOpen ? inspectorWidth : "0px";
	// A motion to or from the inspector keeps the inspector's box until it
	// lands: the Quick Details card is pinned to the box's right edge, so the
	// sweep simply narrows to it instead of the box snapping to the card's width.
	const panelWidth = isOpen || (animate && motionState.fromInspector)
		? inspectorWidth
		: quickDetailsOpen || lastOpenMode === "quick-details"
			? quickDetailsWidth
			: inspectorWidth;
	// A closing Quick Details keeps its transparent chrome until the sweep
	// lands; otherwise the container's background and border flash in mid-sweep.
	const railMode = isOpen
		? "inspector"
		: quickDetailsOpen || (lastOpenMode === "quick-details" && !railSettledClosed)
			? "quick-details"
			: "closed";
	// The panel never moves: it sits at its open position and a clip sweeps
	// across it from the right, so the content is revealed in place like the
	// left sidebar's rail. Two springs run together frame by frame: the gap (the
	// column the session gives up) and the reveal (how much of the panel shows).
	// They match for the full inspector; Quick Details reveals its card without
	// taking a column. Their state outlives a toggle, so reversing mid-sweep
	// keeps the velocity: the rail slows, turns and lands, where a CSS
	// transition would replay its reversal in a fraction of its duration and snap.
	const springRef = useRef<{ gap: SpringState; reveal: SpringState } | null>(null);
	const restModeRef = useRef<"inspector" | "quick-details" | "closed">(isOpen ? "inspector" : quickDetailsOpen ? "quick-details" : "closed");
	useLayoutEffect(() => {
		const gap = gapRef.current;
		const panel = panelRef.current;
		if (!gap || !panel) return;
		if (!animate) {
			const sweeping = springRef.current !== null;
			springRef.current = null;
			restModeRef.current = isOpen ? "inspector" : quickDetailsOpen ? "quick-details" : "closed";
			gap.style.width = gapWidth;
			panel.style.removeProperty("clip-path");
			if (sweeping) gap.dispatchEvent(new Event(INSPECTOR_SWEEP_END, { bubbles: true }));
			return;
		}
		const full = panel.getBoundingClientRect().width;
		const quick = Math.min(quickDetailsWidthPx, full);
		const gapTarget = isOpen ? full : 0;
		const revealTarget = isOpen ? full : quickDetailsOpen ? quick : 0;
		if (!springRef.current) {
			const rest = restModeRef.current;
			springRef.current = {
				gap: { x: rest === "inspector" ? full : 0, v: 0 },
				reveal: { x: rest === "inspector" ? full : rest === "quick-details" ? quick : 0, v: 0 },
			};
		}
		const springs = springRef.current;
		// Every retarget, so a long run of toggles keeps the page tracking.
		gap.dispatchEvent(new Event(INSPECTOR_SWEEP_START, { bubbles: true }));
		const paint = () => {
			gap.style.width = `${springs.gap.x}px`;
			const covered = full - springs.reveal.x;
			// Fully open, the class's clip (2px out for the resize line) applies.
			if (covered > 0.5) panel.style.clipPath = `inset(0 0 0 ${covered}px)`;
			else panel.style.removeProperty("clip-path");
		};
		paint();
		let frame = 0;
		let last: number | null = null;
		const tick = (now: number) => {
			const dt = last === null ? 1 / 60 : (now - last) / 1000;
			last = now;
			const gapLanded = stepSpring(springs.gap, gapTarget, dt);
			const revealLanded = stepSpring(springs.reveal, revealTarget, dt);
			paint();
			if (gapLanded && revealLanded) {
				endMotion(motionState);
				return;
			}
			frame = window.requestAnimationFrame(tick);
		};
		frame = window.requestAnimationFrame(tick);
		return () => window.cancelAnimationFrame(frame);
	}, [animate, endMotion, gapWidth, isOpen, motionState, quickDetailsOpen, quickDetailsWidthPx]);
	// Settle a full-inspector close before paint once its sweep has landed (or
	// when it is instant), whether it closed outright or handed over to Quick Details.
	useLayoutEffect(() => {
		if (isOpen || settledClosed || !onCloseAnimationComplete || animate) return;
		onCloseAnimationComplete();
	}, [animate, isOpen, onCloseAnimationComplete, settledClosed]);
	// Settle the shared container itself once it is swept completely closed.
	useLayoutEffect(() => {
		if (railExpanded || railSettledClosed || animate) return;
		setRailSettledClosed(true);
	}, [animate, railExpanded, railSettledClosed]);

	// The rail clips to its box except 2px past its left edge: the resize line is
	// centered on the divider, which can be the session column's last pixel just
	// outside the rail, and overflow-hidden would cut the line in half.
	return <>
		<div
			aria-hidden="true"
			className={cn("relative shrink-0", isOpen && "max-w-(--session-inspector-max-width)")}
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
				isOpen && "max-w-(--session-inspector-max-width)",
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
			{quickDetails}
			{/* After the content: the handle reaches into the inspector's header,
			    which is a macOS window-drag region, and Electron applies drag and
			    no-drag in document order, so only a later no-drag punches through. */}
			<ResizeHandle className={!isOpen ? "hidden" : undefined} data-testid="inspector-resize-handle" edge={inspectorEdge} lineCenter={inspectorLineCenter} span={inspectorSpan} onDoubleClick={onDoubleClick} onPointerDown={onPointerDown} side="left" style={noDragStyle} />
		</div>
	</>;
}
