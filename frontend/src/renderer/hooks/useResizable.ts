import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

/** Same step as the sidebar's section divider. */
const KEYBOARD_STEP_PX = 24;

type ResizableConstraint = number | (() => number);

interface UseResizableOptions {
	/** CSS custom property to drive, e.g. "--ao-sidebar-w". */
	cssVar: string;
	/**
	 * Limits custom-property invalidation to the elements that consume the
	 * width. Defaults to :root for callers that do not provide local targets.
	 */
	getCssTargets?: () => ReadonlyArray<HTMLElement | null>;
	/** localStorage key to persist the width. */
	storageKey: string;
	defaultWidth: number;
	min: ResizableConstraint;
	cacheMinDuringDrag?: boolean;
	max: ResizableConstraint;
	/**
	 * Which edge the drag handle sits on relative to the panel it resizes.
	 * "right" (sidebar handle) grows with rightward drag; "left" (inspector
	 * handle) grows with leftward drag.
	 */
	edge: "left" | "right";
	/** Called once when a collapsed rail drag should reopen the owner. */
	onExpand?: () => void;
	/**
	 * Grow a width clamped by a live `max` (a restore or reset in a narrow window
	 * or zoom) back toward the preferred width when the window resizes. Grow
	 * only: narrowing leaves the var to the consumer's CSS max-width, so a later
	 * split widening (e.g. collapsing a sidebar) still recovers. Only window
	 * resizes count: a sibling panel's spring must not resize this one per frame.
	 */
	reclampOnWindowResize?: boolean;
	/** Pointer movement needed before a collapsed rail drag expands. */
	expandDragThreshold?: number;
}

/**
 * Pointer-driven panel resize, cloned from agent-orchestrator's useResizable.
 * Persists the width to localStorage and applies it via a CSS custom property
 * to the nearest consuming layout elements. Keeping a high-frequency custom
 * property off :root avoids invalidating unrelated renderer subtrees.
 *
 * Single owner of clamped width (do not regress):
 * - `apply` is write-only: clamp with `min`/`max` only. Callers (esp. inspector)
 *   must pass a live `max` callback — never cache a loose placeholder like
 *   `defaultWidth * 2` as the drag ceiling. The unclamped preference is kept
 *   separately so a window resize can grow a narrow-clamped width back.
 * - On pointerdown, seed the drag from the painted box when it disagrees with
 *   the var (CSS max-width can hold paint below the custom property). Nothing is
 *   written or persisted until the width actually changes.
 * - Drag applies once per frame.
 * - Dragging never auto-collapses: clamp at `min`; collapse stays on explicit UI.
 */
export function useResizable({
	cssVar,
	getCssTargets,
	storageKey,
	defaultWidth,
	min,
	cacheMinDuringDrag = false,
	max,
	edge,
	onExpand,
	reclampOnWindowResize = false,
	expandDragThreshold = 8,
}: UseResizableOptions) {
	const widthRef = useRef(defaultWidth);
	// The width the user asked for, before the live clamp.
	const preferredWidthRef = useRef(defaultWidth);
	const frameRef = useRef<number | null>(null);
	const pendingWidthRef = useRef<number | null>(null);
	const appliedTargetsRef = useRef(new Set<HTMLElement>());
	const activeDragCleanupRef = useRef<(() => void) | null>(null);
	// A re-clamp asked for during a drag, run when the drag ends.
	const reclampAfterDragRef = useRef(false);
	const dragMinRef = useRef<number | null>(null);
	const minValue = useCallback(() => {
		if (dragMinRef.current !== null) return dragMinRef.current;
		const value = typeof min === "function" ? min() : min;
		if (cacheMinDuringDrag && activeDragCleanupRef.current) dragMinRef.current = value;
		return value;
	}, [cacheMinDuringDrag, min]);
	const maxValue = useCallback(() => (typeof max === "function" ? max() : max), [max]);
	const cssTargets = useCallback(
		() =>
			getCssTargets
				? getCssTargets().filter((target): target is HTMLElement => target !== null)
				: [document.documentElement],
		[getCssTargets],
	);

	const paintedWidth = useCallback(
		() =>
			cssTargets()
				.map((target) => target.getBoundingClientRect().width)
				.find((width) => width > 0),
		[cssTargets],
	);

	const apply = useCallback(
		(next: number) => {
			const clamped = Math.min(maxValue(), Math.max(minValue(), next));
			widthRef.current = clamped;
			const targets = cssTargets();
			for (const target of targets) {
				if (target.style.getPropertyValue(cssVar) !== `${clamped}px`) {
					target.style.setProperty(cssVar, `${clamped}px`);
			}
				appliedTargetsRef.current.add(target);
			}
		},
		[cssTargets, cssVar, maxValue, minValue],
	);

	const applyOnFrame = useCallback(
		(next: number) => {
			pendingWidthRef.current = next;
			if (frameRef.current !== null) return;
			frameRef.current = window.requestAnimationFrame(() => {
				frameRef.current = null;
				const pending = pendingWidthRef.current;
				pendingWidthRef.current = null;
				if (pending !== null) apply(pending);
			});
		},
		[apply],
	);

	const flushPending = useCallback(() => {
		if (frameRef.current !== null) {
			window.cancelAnimationFrame(frameRef.current);
			frameRef.current = null;
		}
		const pending = pendingWidthRef.current;
		pendingWidthRef.current = null;
		if (pending !== null) apply(pending);
	}, [apply]);

	// Restore persisted width before first paint so the sidebar does not appear
	// at the default width on reload and then jump/animate to the stored width.
	useLayoutEffect(() => {
		const saved = Number(window.localStorage.getItem(storageKey));
		preferredWidthRef.current = Number.isFinite(saved) && saved > 0 ? saved : defaultWidth;
		apply(preferredWidthRef.current);
		return () => {
			activeDragCleanupRef.current?.();
			if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
			for (const target of appliedTargetsRef.current) target.style.removeProperty(cssVar);
			appliedTargetsRef.current.clear();
		};
	}, [apply, cssVar, defaultWidth, storageKey]);

	// Grow the width back toward the preferred one, and up to a `min` that rose
	// (a measured floor), within `max`. Grow only, as on a window resize.
	const reclamp = useCallback(() => {
		// A drag owns the width until it ends; the check runs then.
		if (activeDragCleanupRef.current) {
			dragMinRef.current = null;
			reclampAfterDragRef.current = true;
			return;
		}
		reclampAfterDragRef.current = false;
		const desired = Math.max(minValue(), preferredWidthRef.current);
		if (desired <= widthRef.current + 0.5) return;
		const next = Math.min(maxValue(), desired);
		if (next > widthRef.current + 0.5) apply(next);
	}, [apply, maxValue, minValue]);

	useEffect(() => {
		if (!reclampOnWindowResize) return;
		let frame: number | null = null;
		const onResize = () => {
			if (frame !== null) return;
			frame = window.requestAnimationFrame(() => {
				frame = null;
				reclamp();
			});
		};
		window.addEventListener("resize", onResize);
		return () => {
			window.removeEventListener("resize", onResize);
			if (frame !== null) window.cancelAnimationFrame(frame);
		};
	}, [reclamp, reclampOnWindowResize]);

	const onPointerDown = useCallback(
		(event: React.PointerEvent<HTMLElement>) => {
			activeDragCleanupRef.current?.();
			event.preventDefault();
			const pointerId = event.pointerId;
			const captureTarget = event.currentTarget;
			captureTarget.setPointerCapture?.(pointerId);
			const startX = event.clientX;
			// Seed from the painted box when CSS max-width holds width below the var.
			const visualWidth = paintedWidth();
			const seedWidth =
				visualWidth !== undefined && Math.abs(visualWidth - widthRef.current) > 0.5 ? visualWidth : widthRef.current;
			const floor = minValue();
			if (cacheMinDuringDrag) dragMinRef.current = floor;
			const startWidth = Math.min(maxValue(), Math.max(floor, seedWidth));
			const sign = edge === "right" ? 1 : -1;
			// Nothing is written or persisted until the width actually changes: a
			// press, or a drag in a window too narrow to resize, must not pin the
			// panel at its narrow-window width.
			let changed = false;
			document.body.classList.add("is-resizing-x");

			const finish = () => {
				window.removeEventListener("pointermove", onMove);
				window.removeEventListener("pointerup", onEnd);
				window.removeEventListener("pointercancel", onEnd);
				window.removeEventListener("blur", finish);
				flushPending();
				dragMinRef.current = null;
				document.body.classList.remove("is-resizing-x");
				if (captureTarget.hasPointerCapture?.(pointerId)) captureTarget.releasePointerCapture(pointerId);
				if (activeDragCleanupRef.current === finish) activeDragCleanupRef.current = null;
				if (changed) {
					preferredWidthRef.current = widthRef.current;
					window.localStorage.setItem(storageKey, String(widthRef.current));
				}
				if (reclampAfterDragRef.current && !activeDragCleanupRef.current) reclamp();
			};
			const onEnd = (e: PointerEvent) => {
				if (e.pointerId === pointerId) finish();
			};
			// Keep only the newest pointer position for the next paint.
			// Collapse stays on explicit controls — `apply` clamps at `min`.
			const onMove = (e: PointerEvent) => {
				if (e.pointerId !== pointerId) return;
				const next = Math.min(maxValue(), Math.max(minValue(), startWidth + sign * (e.clientX - startX)));
				if (!changed && Math.abs(next - startWidth) < 0.5) return;
				changed = true;
				applyOnFrame(next);
			};
			window.addEventListener("pointermove", onMove);
			window.addEventListener("pointerup", onEnd);
			window.addEventListener("pointercancel", onEnd);
			window.addEventListener("blur", finish);
			activeDragCleanupRef.current = finish;
		},
		[applyOnFrame, cacheMinDuringDrag, edge, flushPending, maxValue, minValue, paintedWidth, reclamp, storageKey],
	);

	const onCollapsedPointerDown = useCallback(
		(event: React.PointerEvent<HTMLElement>) => {
			activeDragCleanupRef.current?.();
			const pointerId = event.pointerId;
			const captureTarget = event.currentTarget;
			captureTarget.setPointerCapture?.(pointerId);
			const startX = event.clientX;
			const sign = edge === "right" ? 1 : -1;
			let expanded = false;
			document.body.classList.add("is-resizing-x");

			const finish = () => {
				window.removeEventListener("pointermove", onMove);
				window.removeEventListener("pointerup", onEnd);
				window.removeEventListener("pointercancel", onEnd);
				window.removeEventListener("blur", finish);
				flushPending();
				dragMinRef.current = null;
				document.body.classList.remove("is-resizing-x");
				if (captureTarget.hasPointerCapture?.(pointerId)) captureTarget.releasePointerCapture(pointerId);
				if (activeDragCleanupRef.current === finish) activeDragCleanupRef.current = null;
				if (expanded) {
					preferredWidthRef.current = widthRef.current;
					window.localStorage.setItem(storageKey, String(widthRef.current));
				}
				if (reclampAfterDragRef.current && !activeDragCleanupRef.current) reclamp();
			};
			const onEnd = (e: PointerEvent) => {
				if (e.pointerId === pointerId) finish();
			};
			const onMove = (e: PointerEvent) => {
				if (e.pointerId !== pointerId) return;
				const delta = sign * (e.clientX - startX);
				if (delta < expandDragThreshold) return;
				if (!expanded) {
					expanded = true;
					onExpand?.();
				}
				applyOnFrame(minValue() + delta);
			};
			window.addEventListener("pointermove", onMove);
			window.addEventListener("pointerup", onEnd);
			window.addEventListener("pointercancel", onEnd);
			window.addEventListener("blur", finish);
			activeDragCleanupRef.current = finish;
		},
		[applyOnFrame, edge, expandDragThreshold, flushPending, minValue, onExpand, reclamp, storageKey],
	);

	const liveWidth = useCallback(() => {
		const floor = minValue();
		const ceiling = maxValue();
		// CSS can hold an over-wide panel slightly above the drag limit after the window narrows.
		const painted = widthRef.current > ceiling ? paintedWidth() : undefined;
		const now = painted ?? Math.min(ceiling, Math.max(floor, widthRef.current));
		return { now, min: floor, max: Math.max(ceiling, now) };
	}, [maxValue, minValue, paintedWidth]);

	const widthRange = useCallback(() => {
		const { now, min: floor, max: ceiling } = liveWidth();
		return { now: Math.round(now), min: Math.round(floor), max: Math.round(Number.isFinite(ceiling) ? ceiling : now) };
	}, [liveWidth]);

	const onKeyDown = useCallback(
		(event: React.KeyboardEvent<HTMLElement>) => {
			if (activeDragCleanupRef.current || event.altKey || event.ctrlKey || event.metaKey) return;
			const { now, min: floor, max: ceiling } = liveWidth();
			const towardWider = edge === "right" ? KEYBOARD_STEP_PX : -KEYBOARD_STEP_PX;
			const targets: Record<string, number> = { ArrowLeft: now - towardWider, ArrowRight: now + towardWider, Home: floor, End: ceiling };
			const next = targets[event.key];
			if (next === undefined) return;
			event.preventDefault();
			// A key that cannot resize must not pin the panel at its narrow-window width.
			if (Math.min(ceiling, Math.max(floor, next)) === now) return;
			apply(next);
			preferredWidthRef.current = widthRef.current;
			window.localStorage.setItem(storageKey, String(widthRef.current));
		},
		[apply, edge, liveWidth, storageKey],
	);

	/** Double-click the handle to reset to the default width. */
	const onDoubleClick = useCallback(() => {
		preferredWidthRef.current = defaultWidth;
		apply(defaultWidth);
		window.localStorage.setItem(storageKey, String(defaultWidth));
	}, [apply, defaultWidth, storageKey]);

	return { onPointerDown, onCollapsedPointerDown, onDoubleClick, onKeyDown, reclamp, widthRange };
}
