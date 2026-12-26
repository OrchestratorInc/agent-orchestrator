/**
 * Shared sidebar/inspector resize hit-strip.
 *
 * - On hover, and in the ring color on keyboard focus, a thin line is drawn over the panel edge, brightest in the middle and
 *   fading out at the top and bottom, stopping 20px inside the panel's top and bottom;
 *   it fades and grows in quickly and shrinks out the same way; not painted on click/drag, not always-visible.
 * - The line traces the edge it resizes exactly: on hover the strip measures `edge` (the
 *   panel whose 1px border is the visible boundary) and centers the line on the border
 *   nearest to it, so insets, paddings and the hit strip's own offset can never pull the
 *   line off the edge. It is wider than the hairline so it reads over it, and straddles
 *   it evenly. Without an edge it falls back to the strip's center.
 * - useResizable is the ONLY width integrator; this strip just forwards pointer and key events.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

type ResizeHandleProps = React.HTMLAttributes<HTMLDivElement> & {
	side: "left" | "right";
	/** The panel whose border the hover line traces. */
	edge?: () => Element | null;
	/** The panel's visible top and bottom, when they differ from `edge`'s box (a top bar over it). */
	span?: () => Pick<DOMRect, "top" | "bottom"> | null;
	/**
	 * Where the line's center goes, in viewport x, when the boundary is not a
	 * border, such as the middle of a gap between two panels. Wins over `edge`'s
	 * border; return null to fall back to it.
	 */
	lineCenter?: () => number | null;
	/** The panel's width and its limits, from useResizable, for assistive technology. */
	widthRange?: () => { now: number; min: number; max: number };
};

/** A panel's border is a 1px hairline. */
export const PANEL_BORDER_PX = 1;
/** The hover line, wider than the hairline so it shows over it. */
export const RESIZE_LINE_WIDTH_PX = 2;

/**
 * Where the line goes inside the strip: centered on the edge's border that is
 * nearest the strip, its left side if the strip sits nearer that, else its right.
 */
export function resizeLineLeft(handle: Pick<DOMRect, "left" | "width">, edge: Pick<DOMRect, "left" | "right">): number {
	const center = handle.left + handle.width / 2;
	const nearLeft = Math.abs(edge.left - center) <= Math.abs(edge.right - center);
	const borderStart = nearLeft ? edge.left : edge.right - PANEL_BORDER_PX;
	const borderCenter = borderStart + PANEL_BORDER_PX / 2;
	return borderCenter - RESIZE_LINE_WIDTH_PX / 2 - handle.left;
}

/** How far inside the panel's top and bottom the line stops. */
export const RESIZE_LINE_INSET_PX = 20;

/**
 * The line's top and bottom inside the strip: the panel's own height, less the
 * inset at each end, so it never runs past the panel into the window chrome.
 */
export function resizeLineSpan(handle: Pick<DOMRect, "top" | "bottom">, edge: Pick<DOMRect, "top" | "bottom">) {
	return {
		top: Math.max(edge.top, handle.top) - handle.top + RESIZE_LINE_INSET_PX,
		bottom: handle.bottom - Math.min(edge.bottom, handle.bottom) + RESIZE_LINE_INSET_PX,
	};
}

export function ResizeHandle({ className, side, edge, span: panelSpan, lineCenter, widthRange, onFocus, onKeyDown, onLostPointerCapture, onPointerEnter, ...props }: ResizeHandleProps) {
	const lineRef = useRef<HTMLSpanElement>(null);
	const [range, setRange] = useState({ now: 0, min: 0, max: 0 });
	const syncRange = useCallback(() => {
		const next = widthRange?.();
		if (next) setRange((current) => (current.now === next.now && current.min === next.min && current.max === next.max ? current : next));
	}, [widthRange]);
	useEffect(() => {
		syncRange();
		let panel = lineRef.current?.parentElement?.parentElement;
		while (panel && getComputedStyle(panel).display === "contents") panel = panel.parentElement;
		if (!panel) return;
		// Follows a window resize or a reset; a drag reports once, when it ends.
		const observer = new ResizeObserver(() => {
			if (!document.body.classList.contains("is-resizing-x")) syncRange();
		});
		observer.observe(panel);
		observer.observe(document.documentElement);
		return () => observer.disconnect();
	}, [syncRange]);
	const placeLine = (strip: HTMLElement) => {
		// Measured as the line appears, so it follows the edge wherever layout put it.
		const target = edge?.();
		const line = lineRef.current;
		if (!target || !line) return;
		const handle = strip.getBoundingClientRect();
		const panel = target.getBoundingClientRect();
		const span = resizeLineSpan(handle, panelSpan?.() ?? panel);
		const center = lineCenter?.();
		line.style.left = `${center == null ? resizeLineLeft(handle, panel) : center - RESIZE_LINE_WIDTH_PX / 2 - handle.left}px`;
		line.style.top = `${span.top}px`;
		line.style.bottom = `${span.bottom}px`;
	};
	return (
		<div
			aria-orientation="vertical"
			aria-valuemax={range.max}
			aria-valuemin={range.min}
			aria-valuenow={range.now}
			role="separator"
			tabIndex={0}
			data-side={side}
			data-slot="resize-handle"
			data-testid="resize-handle"
			className={cn(
				"group/resize absolute inset-y-0 z-[5] w-[length:var(--size-resize-handle)] cursor-col-resize touch-none",
				side === "right" && "right-[calc(-1*var(--size-resize-handle-offset))]",
				side === "left" && "left-[calc(-1*var(--size-resize-handle-offset))]",
				className,
			)}
			onPointerEnter={(event) => {
				placeLine(event.currentTarget);
				onPointerEnter?.(event);
			}}
			onFocus={(event) => {
				placeLine(event.currentTarget);
				syncRange();
				onFocus?.(event);
			}}
			onKeyDown={(event) => {
				onKeyDown?.(event);
				syncRange();
			}}
			onLostPointerCapture={(event) => {
				onLostPointerCapture?.(event);
				syncRange();
			}}
			{...props}
		>
			<span
				ref={lineRef}
				aria-hidden="true"
				data-resize-line=""
				// oxlint-disable-next-line ao/no-hover-motion, ao/no-decorative-gradient -- the grip's line (DESIGN.md §3): it grows in and fades out at both ends; it is an indicator, not a control that moves
				className="pointer-events-none absolute inset-y-5 left-[calc(50%-1px)] w-0.5 [--resize-line:color-mix(in_oklab,var(--color-foreground)_28%,transparent)] bg-[linear-gradient(to_bottom,transparent,var(--resize-line),transparent)] origin-center scale-y-90 opacity-0 transition-[opacity,scale] duration-fast ease-out group-hover/resize:scale-y-100 group-hover/resize:opacity-100 group-focus-visible/resize:scale-y-100 group-focus-visible/resize:opacity-100 motion-reduce:transition-none"
			/>
		</div>
	);
}
