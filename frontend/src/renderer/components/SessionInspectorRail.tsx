import { useCallback, useLayoutEffect, useRef, type CSSProperties, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useResizable } from "../hooks/useResizable";
import { INSPECTOR_SEPARATOR_RESERVE_PX, inspectorMaxWidthPx } from "../lib/inspector-width";
import { isMacPlatform } from "../lib/platform";
import { cn } from "../lib/utils";
import type { InspectorView } from "../stores/ui-store";
import { ResizeHandle } from "./ResizeHandle";

const inspectorWidthVar = "--ao-inspector-w";
const noDragStyle = isMacPlatform() ? ({ WebkitAppRegion: "no-drag" } as CSSProperties) : undefined;
export const INSPECTOR_SPRING_MS = 300;
export const INSPECTOR_SPRING_EASING = "linear(0, 0.333 12.5%, 0.642 25%, 0.813 37.5%, 0.902 50%, 0.949 62.5%, 0.974 75%, 0.986 87.5%, 1)";

export type InspectorSizing = {
	chatMinWidth: number;
	defaultWidth: number;
	minWidth: number;
	maxPercent: number;
	mode: "utility" | "files";
	storageKey: string;
};

export function inspectorSizing(view: InspectorView): InspectorSizing {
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
	sessionKey: _sessionKey,
	children,
	isOpen,
	onCloseAnimationComplete,
	quickDetails,
	floatingPreview,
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
	/** Floats over the session, in a layer that ends at the open sidebar's edge. */
	floatingPreview?: ReactNode;
	sizing: InspectorSizing;
	settledClosed: boolean;
	splitRef: RefObject<HTMLDivElement | null>;
}) {
	const { t } = useTranslation();
	const gapRef = useRef<HTMLDivElement>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	const previewLayerRef = useRef<HTMLDivElement>(null);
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
	const getResizeTargets = useCallback(() => [gapRef.current, panelRef.current, previewLayerRef.current], []);
	const { onPointerDown, onDoubleClick, onKeyDown, widthRange } = useResizable({
		cssVar: inspectorWidthVar,
		getCssTargets: getResizeTargets,
		storageKey: sizing.storageKey,
		defaultWidth: sizing.defaultWidth,
		min: minWidth,
		max: maxWidth,
		edge: "left",
		// Restore the preferred width after a narrow window or zoom level widens again.
		reclampOnWindowResize: true,
	});
	// Right sidebar open/close is instant: no spring sweep, so the layout lands
	// in a single frame with zero per-frame reflow or clip-path animation.
	const motionMode = "instant" as const;
	const inspectorHidden = !isOpen && settledClosed;
	const containerHidden = !railExpanded && settledClosed;
	const inspectorWidth = `var(${inspectorWidthVar}, ${sizing.defaultWidth}px)`;
	const gapWidth = isOpen ? inspectorWidth : "0px";
	const panelWidth = inspectorWidth;
	const railMode = isOpen ? "inspector" : "closed";
	const widthCapped = isOpen;

	// Settle a full-inspector close before paint.
	useLayoutEffect(() => {
		if (isOpen || settledClosed || !onCloseAnimationComplete) return;
		onCloseAnimationComplete();
	}, [isOpen, onCloseAnimationComplete, settledClosed]);
	// Publish rail state onto `.session-split` and `.center-panel-surface` so CSS
	// can match plain attributes instead of ancestor `:has()` selectors that
	// otherwise re-evaluate across the entire chat on every DOM insert.
	const inspectorUnsettled = !settledClosed;
	useLayoutEffect(() => {
		const split = splitRef.current ?? gapRef.current?.closest(".session-split");
		if (!split) return;
		split.toggleAttribute("data-inspector-expanded", isOpen);
		split.toggleAttribute("data-inspector-unsettled", inspectorUnsettled);
		const surface = split.closest(".center-panel-surface");
		surface?.toggleAttribute("data-inspector-unsettled", inspectorUnsettled);
	}, [inspectorUnsettled, isOpen, splitRef]);
	useLayoutEffect(() => {
		const split = splitRef.current ?? gapRef.current?.closest(".session-split");
		if (!split) return;
		const surface = split.closest(".center-panel-surface");
		return () => {
			split.removeAttribute("data-inspector-expanded");
			split.removeAttribute("data-inspector-unsettled");
			surface?.removeAttribute("data-inspector-unsettled");
		};
	}, [splitRef]);

	// The rail clips to its box except 2px past its left edge: the resize line is
	// centered on the divider, which can be the session column's last pixel just
	// outside the rail, and overflow-hidden would cut the line in half.
	return <>
		{/* Before the rail so the sidebar, one layer up, sweeps open over the card. */}
		{quickDetails}
		<div
			className="pointer-events-none absolute inset-y-0 left-0"
			data-slot="inspector-floating-preview"
			ref={previewLayerRef}
			// oxlint-disable-next-line shadcn/no-inline-styles -- ends at the rail's width variable, one layer under it like Quick Details
			style={{ right: isOpen ? `min(${inspectorWidth}, var(--session-inspector-max-width, 100%))` : 0, zIndex: "calc(var(--z-chrome) - 1)" }}
		>
			{floatingPreview}
		</div>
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
			<ResizeHandle aria-label={t("inspector.aria")} className={!isOpen ? "hidden" : undefined} data-testid="inspector-resize-handle" edge={inspectorEdge} lineCenter={inspectorLineCenter} span={inspectorSpan} onDoubleClick={onDoubleClick} onKeyDown={onKeyDown} onPointerDown={onPointerDown} side="left" style={noDragStyle} widthRange={widthRange} />
		</div>
	</>;
}
