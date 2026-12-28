import { hideDropLine, setRowDragCursor, showDropLine, type DropAxis, type DropEdge } from "@aoagents/product-ui";
import type { ClientRect } from "./pane-split";

/**
 * Dragging a tab out of a tab strip to split the center pane.
 *
 * A tab press starts its strip's own reorder drag. Once the pointer leaves the
 * strip vertically (or sideways, when a target takes tabs that way), or the
 * press is held still for a moment, the tab lifts out (so a held tab can also
 * be moved sideways onto another tab to merge): the strip's reorder stops, the
 * tab stays dimmed where it is, the cursor turns to grabbing (not-allowed where
 * nothing takes it), and the area a new pane would take is highlighted (or, in
 * a strip, the drop line marks the slot). Nothing follows the pointer, and
 * React renders nothing until the drop commits.
 */

export type PaneDropResolution = {
	/** Where a tab lands in a strip: the drop line against a tab or the strip's end. */
	line?: { target: Element; edge: DropEdge; axis: DropAxis };
	/** Where a new pane opens: the part of the screen it will take, highlighted, and the screen it is in. */
	area?: ClientRect & { within?: Element };
	commit: () => void;
};

let areaElement: HTMLElement | null = null;

/** Shows where a drop lands: the area a new pane takes, or the drop line in a strip. */
export function showPaneDrop(resolution: PaneDropResolution | null | undefined): void {
	const area = resolution?.area;
	if (area) {
		if (!areaElement?.isConnected) areaElement = document.body.appendChild(Object.assign(document.createElement("div"), { className: "pane-drop-area" }));
		areaElement.style.transform = `translate3d(${area.left}px, ${area.top}px, 0)`;
		areaElement.style.width = `${area.width}px`;
		areaElement.style.height = `${area.height}px`;
		areaElement.style.borderRadius = panelCorners(area);
	} else {
		areaElement?.remove();
		areaElement = null;
	}
	if (resolution?.line) showDropLine(resolution.line.target, resolution.line.edge, resolution.line.axis);
	else hideDropLine();
}

/** Rounds only the corners of the area that sit on the rounded corners of the panel around it. */
function panelCorners(area: ClientRect & { within?: Element }): string {
	let panel = area.within ?? null;
	while (panel && panel !== document.body && getComputedStyle(panel).borderTopLeftRadius === "0px") panel = panel.parentElement;
	if (!panel || panel === document.body) return "0";
	const frame = panel.getBoundingClientRect();
	const radius = getComputedStyle(panel).borderTopLeftRadius;
	const near = (a: number, b: number) => Math.abs(a - b) <= 1;
	const top = near(area.top, frame.top);
	const bottom = near(area.top + area.height, frame.bottom);
	const left = near(area.left, frame.left);
	const right = near(area.left + area.width, frame.right);
	return [top && left, top && right, bottom && right, bottom && left].map((round) => (round ? radius : "0")).join(" ");
}

export function hidePaneDrop(): void {
	showPaneDrop(null);
}

export type PaneDropTarget = {
	/** Whether this tab can leave its strip at all. */
	canDrag: (key: string) => boolean;
	resolve: (key: string, x: number, y: number) => PaneDropResolution | null;
	/** Targets are asked highest first; the first to resolve a point takes it. */
	priority?: number;
	/** Its tabs also lift when pulled out of the strip's left or right end. */
	sideways?: boolean;
};

/** A line against a tab, or against the visible end of its strip when the strip has scrolled the tab out of view. */
export function tabDropLine(tab: Element, edge: DropEdge): PaneDropResolution["line"] {
	let strip: Element | null = tab.parentElement;
	while (strip && strip !== document.body && !/^(auto|scroll|hidden|clip)$/.test(getComputedStyle(strip).overflowX)) strip = strip.parentElement;
	if (strip && strip !== document.body) {
		const box = tab.getBoundingClientRect();
		const view = strip.getBoundingClientRect();
		if (view.width > 0 && box.right <= view.left) return { target: strip, edge: "before", axis: "x" };
		if (view.width > 0 && box.left >= view.right) return { target: strip, edge: "after", axis: "x" };
	}
	return { target: tab, edge, axis: "x" };
}

const dropTargets: PaneDropTarget[] = [];

/**
 * Anything that can take a dropped tab registers itself while it can: the
 * session view for splits, the tab dock for moves between the center pane and
 * the right sidebar. A target is only asked about tabs it says it can drag.
 */
export function registerPaneDropTarget(target: PaneDropTarget): () => void {
	dropTargets.push(target);
	dropTargets.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
	return () => {
		const index = dropTargets.indexOf(target);
		if (index !== -1) dropTargets.splice(index, 1);
	};
}

function canDragKey(key: string): boolean {
	return dropTargets.some((target) => target.canDrag(key));
}

function leavesSideways(key: string): boolean {
	return dropTargets.some((target) => target.sideways && target.canDrag(key));
}

function resolveDrop(key: string, x: number, y: number): PaneDropResolution | null {
	for (const target of dropTargets) {
		if (!target.canDrag(key)) continue;
		const resolution = target.resolve(key, x, y);
		if (resolution) return resolution;
	}
	return null;
}

/** Distance past the strip's edge before a tab lifts out of it. */
const DETACH_DISTANCE_PX = 14;
/** A press held this long without moving lifts the tab out in place. */
const HOLD_MS = 320;
/** Movement within this distance still counts as holding still. */
const HOLD_SLOP_PX = 5;
/** How far a pane header moves before it lifts. */
const LIFT_DISTANCE_PX = 4;

type ActiveDrag = {
	key: string;
	pointerId: number;
	source: HTMLElement;
	strip: DOMRect;
	detached: boolean;
	x: number;
	y: number;
	startX: number;
	startY: number;
	/** What the press landed on; a slow click is replayed there. */
	pressTarget: EventTarget | null;
	holdTimer: number | null;
	frame: number | null;
	sideways: boolean;
	onDetach?: () => void;
	/** A pane header lifts on the first real movement, not at the strip's edge. */
	immediate: boolean;
	cleanup: () => void;
};

let active: ActiveDrag | null = null;

export function isPaneTabDragging(): boolean {
	return Boolean(active?.detached);
}

/**
 * Call from a tab's pointerdown. `source` is the tab, dimmed while it is
 * dragged. `onDetach` stops the strip's own drag.
 */
export function beginPaneTabDrag(
	event: { pointerId: number; clientX: number; clientY: number; button: number; target?: EventTarget | null },
	key: string,
	source: HTMLElement,
	onDetach?: () => void,
	options?: { immediate?: boolean },
): void {
	if (event.button !== 0 || active) return;
	if (!canDragKey(key)) return;
	const strip = (source.closest("[role=tablist], [data-tab-strip]") ?? source).getBoundingClientRect();
	const drag: ActiveDrag = {
		key,
		pointerId: event.pointerId,
		source,
		strip,
		detached: false,
		x: event.clientX,
		y: event.clientY,
		startX: event.clientX,
		startY: event.clientY,
		pressTarget: event.target ?? null,
		holdTimer: null,
		frame: null,
		sideways: !options?.immediate && leavesSideways(key),
		onDetach,
		immediate: Boolean(options?.immediate),
		cleanup: () => {},
	};
	const onMove = (moveEvent: PointerEvent) => {
		if (moveEvent.pointerId !== drag.pointerId) return;
		drag.x = moveEvent.clientX;
		drag.y = moveEvent.clientY;
		if (!drag.detached) {
			// Moving off the spot first makes this a reorder, not a hold.
			if (drag.holdTimer !== null && Math.hypot(drag.x - drag.startX, drag.y - drag.startY) > HOLD_SLOP_PX) {
				window.clearTimeout(drag.holdTimer);
				drag.holdTimer = null;
			}
			const outside = drag.immediate
				? Math.hypot(drag.x - drag.startX, drag.y - drag.startY) > LIFT_DISTANCE_PX
				: drag.y > drag.strip.bottom + DETACH_DISTANCE_PX || drag.y < drag.strip.top - DETACH_DISTANCE_PX
					|| (drag.sideways && (drag.x > drag.strip.right + DETACH_DISTANCE_PX || drag.x < drag.strip.left - DETACH_DISTANCE_PX));
			if (!outside) return;
			detach(drag);
		}
		schedule(drag);
	};
	const onUp = (upEvent: PointerEvent) => {
		if (upEvent.pointerId !== drag.pointerId) return;
		drag.x = upEvent.clientX;
		drag.y = upEvent.clientY;
		finish(drag, true);
	};
	const onCancel = (cancelEvent: PointerEvent) => {
		if (cancelEvent.pointerId !== drag.pointerId) return;
		finish(drag, false);
	};
	const onKey = (keyEvent: KeyboardEvent) => {
		if (keyEvent.key !== "Escape" || !drag.detached) return;
		keyEvent.preventDefault();
		keyEvent.stopPropagation();
		finish(drag, false);
	};
	const onBlur = () => finish(drag, false);
	window.addEventListener("pointermove", onMove, true);
	window.addEventListener("pointerup", onUp, true);
	window.addEventListener("pointercancel", onCancel, true);
	window.addEventListener("keydown", onKey, true);
	window.addEventListener("blur", onBlur);
	drag.cleanup = () => {
		window.removeEventListener("pointermove", onMove, true);
		window.removeEventListener("pointerup", onUp, true);
		window.removeEventListener("pointercancel", onCancel, true);
		window.removeEventListener("keydown", onKey, true);
		window.removeEventListener("blur", onBlur);
	};
	// A pane header lifts by moving; a press that stays put is just a click.
	if (!drag.immediate) drag.holdTimer = window.setTimeout(() => {
		drag.holdTimer = null;
		if (active !== drag || drag.detached) return;
		detach(drag);
		schedule(drag);
	}, HOLD_MS);
	active = drag;
}

function detach(drag: ActiveDrag): void {
	drag.detached = true;
	drag.onDetach?.();
	// Keep the pointer stream even over iframes and native-feeling surfaces.
	try {
		drag.source.setPointerCapture(drag.pointerId);
	} catch {
		// The pointer may already be released; pointerup ends the drag anyway.
	}
	drag.source.setAttribute("data-pane-drag-source", "");
	setRowDragCursor("none");
}

function schedule(drag: ActiveDrag): void {
	if (drag.frame !== null) return;
	drag.frame = requestAnimationFrame(() => {
		drag.frame = null;
		if (active !== drag || !drag.detached) return;
		paint(drag);
	});
}

function paint(drag: ActiveDrag): void {
	const resolution = resolveDrop(drag.key, drag.x, drag.y);
	showPaneDrop(resolution);
	setRowDragCursor(resolution ? "grabbing" : "none");
}

function finish(drag: ActiveDrag, commit: boolean): void {
	if (active !== drag) return;
	active = null;
	drag.cleanup();
	if (drag.holdTimer !== null) window.clearTimeout(drag.holdTimer);
	if (drag.frame !== null) cancelAnimationFrame(drag.frame);
	if (!drag.detached) return;
	// The release lands on the captured tab, not what was pressed; that click
	// must not act.
	const swallowClick = (clickEvent: MouseEvent) => {
		clickEvent.stopPropagation();
		clickEvent.preventDefault();
	};
	window.addEventListener("click", swallowClick, true);
	// A tab lifted by holding and released where it was pressed was a slow
	// click: put it down and replay the click on what was pressed, so it still
	// selects the tab.
	const stayedPut = Math.hypot(drag.x - drag.startX, drag.y - drag.startY) <= HOLD_SLOP_PX;
	window.setTimeout(() => {
		window.removeEventListener("click", swallowClick, true);
		if (commit && stayedPut && drag.pressTarget instanceof HTMLElement && drag.pressTarget.isConnected) drag.pressTarget.click();
	}, 0);
	// Resolve against the final pointer position, not the last painted frame.
	const resolution = commit && !stayedPut ? resolveDrop(drag.key, drag.x, drag.y) : null;
	drag.source.removeAttribute("data-pane-drag-source");
	hidePaneDrop();
	setRowDragCursor(null);
	resolution?.commit();
}
