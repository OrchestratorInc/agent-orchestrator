import type { PaneDropTarget } from "./pane-drag";
import type { ClientRect } from "./pane-split";

/**
 * The tab dock: tabs moving between the center pane's strip and the right
 * sidebar's strip.
 *
 * Three parts, each standing alone:
 *
 * - Movers. Whatever owns a kind of tab (a PR's tab, a sidebar panel, later a
 *   file or a terminal) registers a mover that says whether its tab can live
 *   on the other side and moves it there. The dock knows nothing about what a
 *   tab shows.
 * - Geometry. Pure functions from the two strips' and bodies' boxes and a
 *   pointer position to where a drop would land.
 * - The drop target. It reads the boxes from the DOM, by data attributes the
 *   two strips carry, and plugs into lib/pane-drag.ts beside the split target,
 *   so a tab lifts, follows the pointer and lands the same way for both.
 */

export type DockSide = "center" | "sidebar";

export const otherDockSide = (side: DockSide): DockSide => (side === "center" ? "sidebar" : "center");

const SIDEBAR_KEY_PREFIX = "sidebar:";

/**
 * A center tab drags under its own key. A sidebar tab's id can equal a center
 * tab's (a PR's tab is `pr:<url>` on both sides), so it drags under this.
 */
export const sidebarDragKey = (tabId: string): string => `${SIDEBAR_KEY_PREFIX}${tabId}`;

export function parseDockDragKey(key: string): { side: DockSide; tabId: string } {
	return key.startsWith(SIDEBAR_KEY_PREFIX)
		? { side: "sidebar", tabId: key.slice(SIDEBAR_KEY_PREFIX.length) }
		: { side: "center", tabId: key };
}

export type DockMove = {
	tabId: string;
	from: DockSide;
	to: DockSide;
	/** Where among the destination strip's tabs it lands; null puts it last. */
	index: number | null;
	/** The destination tab it lands in front of, by that strip's own key; null puts it last. */
	before: string | null;
};

export type DockMover = {
	/** Whether this tab can live on the other side right now. */
	canMove: (tabId: string, from: DockSide) => boolean;
	move: (move: DockMove) => void;
};

const movers: DockMover[] = [];

export function registerDockMover(mover: DockMover): () => void {
	movers.push(mover);
	return () => {
		const index = movers.indexOf(mover);
		if (index !== -1) movers.splice(index, 1);
	};
}

export function dockMoverFor(tabId: string, from: DockSide): DockMover | undefined {
	return movers.find((mover) => mover.canMove(tabId, from));
}

// ── Geometry ────────────────────────────────────────────────────────────────

export type DockStrip = {
	/** The strip's own box: a pointer inside it (plus a little slop) drops onto the strip. */
	hit: ClientRect;
	/** Its tabs' boxes, in order. */
	tabs: ClientRect[];
	/** Its tabs' keys, in the same order. */
	keys?: string[];
	/** Where the first tab would start when it has none. */
	start: number;
	/** The element whose children are the tabs; it parts them for an incoming tab. */
	items?: HTMLElement | null;
};

export type DockSurface = {
	strip: DockStrip | null;
	/** The content area under the strip. */
	body: ClientRect | null;
};

export type DockLayout = {
	center: DockSurface;
	sidebar: DockSurface & { open: boolean };
};

export type DockDrop = {
	to: DockSide;
	index: number | null;
	before: string | null;
	rect: ClientRect;
	kind: "insert" | "pane";
	/** Onto the strip, onto the body, or onto the edge that opens a closed sidebar. */
	zone: "strip" | "body" | "edge";
	/** The strip a strip drop lands in. */
	strip?: DockStrip;
};

/** How far above or below a strip still counts as onto it. */
const STRIP_SLOP_PX = 8;
/** The band at the center pane's right edge that stands for a closed sidebar. */
const EDGE_ZONE_PX = 72;
/** The slab previewed for a closed sidebar: this wide, or this share of the center pane. */
const EDGE_PREVIEW_PX = 360;
const EDGE_PREVIEW_SHARE = 0.4;

const right = (rect: ClientRect) => rect.left + rect.width;
const bottom = (rect: ClientRect) => rect.top + rect.height;
const contains = (rect: ClientRect, x: number, y: number, slopY = 0) =>
	x >= rect.left && x <= right(rect) && y >= rect.top - slopY && y <= bottom(rect) + slopY;

/** The position a tab dropped at `x` takes: before the first tab whose middle is right of it. */
export function dockInsertIndex(tabs: readonly ClientRect[], x: number): number {
	const index = tabs.findIndex((tab) => x < tab.left + tab.width / 2);
	return index === -1 ? tabs.length : index;
}

/** Where a tab inserted at `index` lands: its left edge, at the strip's tab height. */
export function dockSlotRect(strip: DockStrip, index: number): ClientRect {
	const { tabs, hit } = strip;
	const before = tabs[index - 1];
	const after = tabs[index];
	const left = after ? after.left : before ? right(before) : strip.start;
	const like = after ?? before ?? hit;
	return { left, top: like.top, width: 0, height: like.height };
}

/**
 * Where a tab lifted from `from` would land at this point: between two tabs of
 * the other side's strip, anywhere on its body (last in the strip), or on the
 * center pane's right edge when the sidebar is closed (which opens it). Null
 * anywhere else, so the tab's own side keeps its split and reorder drops.
 */
export function resolveDockDrop(layout: DockLayout, from: DockSide, x: number, y: number): DockDrop | null {
	const to = otherDockSide(from);
	if (to === "sidebar" && !layout.sidebar.open) {
		const body = layout.center.body;
		if (!body || !contains(body, x, y) || x < right(body) - EDGE_ZONE_PX) return null;
		const width = Math.min(EDGE_PREVIEW_PX, body.width * EDGE_PREVIEW_SHARE);
		return { to, index: null, before: null, kind: "pane", zone: "edge", rect: { left: right(body) - width, top: body.top, width, height: body.height } };
	}
	const surface = layout[to];
	const strip = surface.strip;
	if (strip && contains(strip.hit, x, y, STRIP_SLOP_PX)) {
		const index = dockInsertIndex(strip.tabs, x);
		return { to, index, before: strip.keys?.[index] ?? null, kind: "insert", zone: "strip", strip, rect: dockSlotRect(strip, index) };
	}
	if (surface.body && contains(surface.body, x, y)) {
		return { to, index: null, before: null, kind: "pane", zone: "body", rect: surface.body };
	}
	return null;
}

// ── DOM ─────────────────────────────────────────────────────────────────────

/** A strip marks itself `data-tab-dock-strip="center|sidebar"`; the element whose children are its tabs, `data-tab-dock-items`. */
const stripSelector = (side: DockSide) => `[data-tab-dock-strip="${side}"]`;
/** The content area a strip belongs to marks itself `data-tab-dock-body="center|sidebar"`. */
const bodySelector = (side: DockSide) => `[data-tab-dock-body="${side}"]`;

const boxOf = (element: Element): ClientRect | null => {
	const { left, top, width, height } = element.getBoundingClientRect();
	return width > 0 && height > 0 ? { left, top, width, height } : null;
};

const isTab = (child: Element): child is HTMLElement =>
	child instanceof HTMLElement && child.hasAttribute("data-terminal-tab-key") && child.offsetWidth > 0;

function readSurface(root: ParentNode, side: DockSide): DockSurface {
	const stripElement = root.querySelector<HTMLElement>(stripSelector(side));
	const hit = stripElement ? boxOf(stripElement) : null;
	let strip: DockStrip | null = null;
	if (stripElement && hit) {
		const items = stripElement.matches("[data-tab-dock-items]") ? stripElement : stripElement.querySelector<HTMLElement>("[data-tab-dock-items]");
		const itemsBox = items?.getBoundingClientRect();
		const tabs: ClientRect[] = [];
		const keys: string[] = [];
		if (items && itemsBox) {
			for (const child of items.children) {
				if (!isTab(child)) continue;
				// From layout, not the painted box: a tab parted for an incoming one
				// still counts where it stands, so the gap does not chase the pointer.
				tabs.push({
					left: itemsBox.left + child.offsetLeft - items.offsetLeft,
					top: itemsBox.top,
					width: child.offsetWidth,
					height: itemsBox.height || hit.height,
				});
				keys.push(child.getAttribute("data-terminal-tab-key")!);
			}
		}
		strip = { hit, tabs, keys, start: itemsBox?.left ?? hit.left, items };
	}
	const bodyElement = root.querySelector<HTMLElement>(bodySelector(side));
	return { strip, body: bodyElement ? boxOf(bodyElement) : null };
}

export function readDockLayout(sidebarOpen: boolean, root: ParentNode = document): DockLayout {
	return { center: readSurface(root, "center"), sidebar: { ...readSurface(root, "sidebar"), open: sidebarOpen } };
}

/**
 * Opens a gap the width of the incoming tab at `index`: the tabs from there on
 * slide over, and what follows the strip (its new-tab button) is pushed along.
 * Returns the undo.
 */
export function partTabs(items: HTMLElement, index: number, width: number): () => void {
	const shifted: HTMLElement[] = [];
	let position = 0;
	for (const child of items.children) {
		if (!isTab(child)) continue;
		if (position++ < index) continue;
		child.style.setProperty("--dock-shift", `${width}px`);
		child.setAttribute("data-dock-shift", "");
		shifted.push(child);
	}
	items.style.marginInlineEnd = `${width}px`;
	return () => {
		for (const child of shifted) {
			child.removeAttribute("data-dock-shift");
			child.style.removeProperty("--dock-shift");
		}
		items.style.marginInlineEnd = "";
	};
}

export type DockDropLabels = { toSidebar: string; toCenter: string };

/** Boxes are read at most this often during a drag; a tab strip does not move faster than that. */
const LAYOUT_TTL_MS = 80;

/**
 * The dock's drop target for lib/pane-drag.ts. It ranks above the split
 * target, so a tab that can change sides does so where the other side is and
 * still splits anywhere else.
 */
export function createDockDropTarget(options: {
	sidebarOpen: () => boolean;
	labels: () => DockDropLabels;
	root?: ParentNode;
}): PaneDropTarget {
	let cached: { at: number; open: boolean; layout: DockLayout } | null = null;
	const layoutNow = () => {
		const open = options.sidebarOpen();
		const at = performance.now();
		if (cached && cached.open === open && at - cached.at < LAYOUT_TTL_MS) return cached.layout;
		cached = { at, open, layout: readDockLayout(open, options.root) };
		return cached.layout;
	};
	return {
		priority: 10,
		sideways: true,
		canDrag: (key) => {
			const { side, tabId } = parseDockDragKey(key);
			return Boolean(dockMoverFor(tabId, side));
		},
		resolve: (key, x, y) => {
			const { side, tabId } = parseDockDragKey(key);
			const mover = dockMoverFor(tabId, side);
			if (!mover) return null;
			const drop = resolveDockDrop(layoutNow(), side, x, y);
			if (!drop) return null;
			const labels = options.labels();
			const items = drop.strip?.items;
			const index = drop.index;
			return {
				rect: drop.rect,
				kind: drop.kind,
				id: `${drop.to}:${drop.zone}:${index ?? ""}`,
				show: items && index !== null ? (ghost) => partTabs(items, index, ghost.width) : undefined,
				label: drop.kind === "pane" ? (drop.to === "sidebar" ? labels.toSidebar : labels.toCenter) : undefined,
				commit: () => {
					cached = null;
					mover.move({ tabId, from: side, to: drop.to, index: drop.index, before: drop.before });
				},
			};
		},
	};
}
