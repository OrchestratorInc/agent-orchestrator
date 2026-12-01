import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { useReducedMotion } from "motion/react";
import { useAncestorFlag } from "../hooks/useElementFlag";
import { useResizable } from "../hooks/useResizable";
import { INSPECTOR_SEPARATOR_RESERVE_PX, INSPECTOR_SWEEP_END, INSPECTOR_SWEEP_START, inspectorMaxWidthPx } from "../lib/inspector-width";
import { stepSpring, type SpringState } from "../lib/motion";
import { isMacPlatform } from "../lib/platform";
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

// One inspector layout for local, cloud, and remote sessions. The host only
// changes where the inspector's data comes from, not how its rail behaves.
export function SessionInspectorRail({
	sessionKey,
	children,
	isOpen,
	onCloseAnimationComplete,
	restoreMinWidth,
	sizing,
	settledClosed,
	splitRef,
}: {
	sessionKey: string;
	children: ReactNode;
	isOpen: boolean;
	onCloseAnimationComplete?: () => void;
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
	const [motionState, setMotionState] = useState({ sessionKey, isOpen, animate: false });
	if (motionState.sessionKey !== sessionKey || motionState.isOpen !== isOpen) {
		setMotionState({ sessionKey, isOpen, animate: motionState.sessionKey === sessionKey });
	}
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
	const hidden = !isOpen && settledClosed;
	const width = `var(${inspectorWidthVar}, ${sizing.defaultWidth}px)`;
	// The panel never moves: it sits at its open position and a clip sweeps
	// across it from the right, its left edge on the gap's edge, so the content
	// is revealed in place like the left sidebar's rail. One spring drives the
	// gap's width and the clip together, frame by frame. Its state outlives a
	// toggle, so reversing mid-sweep keeps the velocity: the rail slows, turns
	// and lands, where a CSS transition would replay its reversal in a fraction
	// of its duration and snap.
	const springRef = useRef<SpringState | null>(null);
	useLayoutEffect(() => {
		const gap = gapRef.current;
		const panel = panelRef.current;
		if (!gap || !panel) return;
		if (!animate) {
			const sweeping = springRef.current !== null;
			springRef.current = null;
			gap.style.width = isOpen ? width : "0px";
			panel.style.removeProperty("clip-path");
			if (sweeping) gap.dispatchEvent(new Event(INSPECTOR_SWEEP_END, { bubbles: true }));
			return;
		}
		const full = panel.getBoundingClientRect().width;
		const target = isOpen ? full : 0;
		const spring = springRef.current ?? { x: isOpen ? 0 : full, v: 0 };
		springRef.current = spring;
		// Every retarget, so a long run of toggles keeps the page tracking.
		gap.dispatchEvent(new Event(INSPECTOR_SWEEP_START, { bubbles: true }));
		const paint = () => {
			gap.style.width = `${spring.x}px`;
			const covered = full - spring.x;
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
			const landed = stepSpring(spring, target, dt);
			paint();
			if (landed) {
				endMotion(motionState);
				return;
			}
			frame = window.requestAnimationFrame(tick);
		};
		frame = window.requestAnimationFrame(tick);
		return () => window.cancelAnimationFrame(frame);
	}, [animate, endMotion, isOpen, motionState, width]);
	// Settle a close before paint once its sweep has landed (or when it is instant).
	useLayoutEffect(() => {
		if (isOpen || settledClosed || !onCloseAnimationComplete || animate) return;
		onCloseAnimationComplete();
	}, [animate, isOpen, onCloseAnimationComplete, settledClosed]);

	// The rail clips to its box except 2px past its left edge: the resize line is
	// centered on the divider, which can be the session column's last pixel just
	// outside the rail, and overflow-hidden would cut the line in half.
	return <>
		<div aria-hidden="true" className="relative max-w-(--session-inspector-max-width) shrink-0" data-motion={motionMode} data-slot="inspector-gap" ref={gapRef} style={{ width: isOpen ? width : 0 }} />
		<div
			aria-hidden={hidden}
			className="absolute inset-y-0 right-0 z-chrome flex h-full max-w-(--session-inspector-max-width) flex-col overflow-visible [clip-path:inset(0_0_0_-2px)] border-l border-border-strong bg-background"
			data-motion={motionMode}
			data-panel=""
			data-settled={settledClosed ? "true" : "false"}
			data-slot="inspector-container"
			data-state={isOpen ? "expanded" : "collapsed"}
			data-workspace-mode={sizing.mode}
			data-testid="panel-inspector"
			hidden={hidden}
			id="inspector"
			inert={hidden}
			ref={panelRef}
			style={{ width }}
		>
			<div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">{children}</div>
			{/* After the content: the handle reaches into the inspector's header,
			    which is a macOS window-drag region, and Electron applies drag and
			    no-drag in document order, so only a later no-drag punches through. */}
			<ResizeHandle className={!isOpen ? "hidden" : undefined} data-testid="inspector-resize-handle" edge={inspectorEdge} lineCenter={inspectorLineCenter} span={inspectorSpan} onDoubleClick={onDoubleClick} onPointerDown={onPointerDown} side="left" style={noDragStyle} />
		</div>
	</>;
}
