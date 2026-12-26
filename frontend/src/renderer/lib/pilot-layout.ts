/**
 * The pilot workspace layout: a tree of panes. Each pane has a row of tabs and
 * shows one tab at a time. These functions are pure. The store in
 * `stores/pilot-layout-store.ts` holds the current value and saves it.
 *
 * A tab has one place in the layout. Its key identifies it, so a selection
 * shows the tab where it is and does not open a second copy.
 */

export type PilotTab =
	| { kind: "tasks"; project: string }
	| { kind: "memory"; project: string }
	| { kind: "chat"; project: string; session: string; host?: string }
	| { kind: "new"; project: string; host?: string }
	/** A local shell. `handle` is the id of the shell on the daemon. */
	| { kind: "terminal"; project: string; handle: string };

export type PilotPane = { type: "pane"; id: string; tabs: PilotTab[]; active?: string };
export type PilotSplit = { type: "split"; id: string; dir: SplitDir; children: PilotNode[]; sizes?: number[] };
export type PilotNode = PilotPane | PilotSplit;
export type SplitDir = "row" | "column";
export type PilotLayout = { root: PilotNode; focused: string };

/** One new-agent form at a time: the `/new` route has one URL. */
export function tabKey(tab: PilotTab): string {
	if (tab.kind === "tasks") return "tasks:" + tab.project;
	if (tab.kind === "memory") return "memory:" + tab.project;
	if (tab.kind === "chat") return "chat:" + (tab.host ?? "") + ":" + tab.session;
	if (tab.kind === "terminal") return "terminal:" + tab.handle;
	return "new";
}

/** A chat or the new-agent form. Its URL names it. A Tasks or Memory tab has no URL of its own. */
export function hasRoute(tab: PilotTab): tab is Extract<PilotTab, { kind: "chat" | "new" }> {
	return tab.kind === "chat" || tab.kind === "new";
}

export function emptyPane(id: string): PilotPane {
	return { type: "pane", id, tabs: [] };
}

export function initialLayout(project: string, id = newId()): PilotLayout {
	const tab: PilotTab = { kind: "tasks", project };
	return { root: { type: "pane", id, tabs: [tab], active: tabKey(tab) }, focused: id };
}

export function newId(): string {
	return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : Math.random().toString(36).slice(2);
}

export function panes(node: PilotNode): PilotPane[] {
	return node.type === "pane" ? [node] : node.children.flatMap(panes);
}

export function findPane(layout: PilotLayout, id: string): PilotPane | undefined {
	return panes(layout.root).find(pane => pane.id === id);
}

/** The pane that has the focus. If that pane is gone, the first pane. */
export function focusedPane(layout: PilotLayout): PilotPane {
	return findPane(layout, layout.focused) ?? panes(layout.root)[0];
}

export function activeTab(pane: PilotPane): PilotTab | undefined {
	return pane.tabs.find(tab => tabKey(tab) === pane.active) ?? pane.tabs[0];
}

export function findTab(layout: PilotLayout, key: string): { pane: PilotPane; tab: PilotTab } | undefined {
	for (const pane of panes(layout.root)) {
		const tab = pane.tabs.find(item => tabKey(item) === key);
		if (tab) return { pane, tab };
	}
	return undefined;
}

function mapPanes(node: PilotNode, update: (pane: PilotPane) => PilotPane): PilotNode {
	if (node.type === "pane") return update(node);
	return { ...node, children: node.children.map(child => mapPanes(child, update)) };
}

/**
 * The selection rule. If the tab is open, show it in its pane and focus that
 * pane. If not, add it after the active tab of the focused pane. No other pane
 * changes. An open new-agent form takes the project and host of `tab`.
 */
export function revealTab(layout: PilotLayout, tab: PilotTab): PilotLayout {
	const key = tabKey(tab);
	const found = findTab(layout, key);
	if (found) {
		return {
			focused: found.pane.id,
			root: mapPanes(layout.root, pane => pane.id !== found.pane.id ? pane :
				{ ...pane, active: key, tabs: pane.tabs.map(item => tabKey(item) === key ? tab : item) }),
		};
	}
	const target = focusedPane(layout);
	return {
		focused: target.id,
		root: mapPanes(layout.root, pane => {
			if (pane.id !== target.id) return pane;
			const at = pane.tabs.findIndex(item => tabKey(item) === pane.active);
			const tabs = [...pane.tabs];
			tabs.splice(at < 0 ? tabs.length : at + 1, 0, tab);
			return { ...pane, tabs, active: key };
		}),
	};
}

/** Puts `tab` in the place of the tab with key `previous`, for example when a new agent starts. */
export function replaceTab(layout: PilotLayout, previous: string, tab: PilotTab): PilotLayout {
	const found = findTab(layout, previous);
	const key = tabKey(tab);
	if (!found || findTab(layout, key)) return revealTab(layout, tab);
	return {
		focused: found.pane.id,
		root: mapPanes(layout.root, pane => pane.id !== found.pane.id ? pane :
			{ ...pane, active: key, tabs: pane.tabs.map(item => tabKey(item) === previous ? tab : item) }),
	};
}

export function activateTab(layout: PilotLayout, paneId: string, key: string): PilotLayout {
	if (!findPane(layout, paneId)?.tabs.some(tab => tabKey(tab) === key)) return layout;
	return { focused: paneId, root: mapPanes(layout.root, pane => pane.id === paneId ? { ...pane, active: key } : pane) };
}

export function focusPane(layout: PilotLayout, paneId: string): PilotLayout {
	return layout.focused === paneId || !findPane(layout, paneId) ? layout : { ...layout, focused: paneId };
}

/**
 * Splits a pane. The new pane is empty and gets the focus, so the next
 * selection opens there. A split in the direction of the parent split adds a
 * sibling and takes half of the pane's space. The new pane goes after the
 * pane, or before it when `before` is true.
 */
export function splitPane(layout: PilotLayout, paneId: string, dir: SplitDir, id = newId(), before = false): PilotLayout {
	if (!findPane(layout, paneId)) return layout;
	const created = emptyPane(id);
	const visit = (node: PilotNode): PilotNode => {
		if (node.type === "pane") {
			return node.id === paneId ? { type: "split", id: newId(), dir, children: before ? [created, node] : [node, created] } : node;
		}
		const at = node.children.findIndex(child => child.type === "pane" && child.id === paneId);
		if (at >= 0 && node.dir === dir) {
			const children = [...node.children];
			children.splice(before ? at : at + 1, 0, created);
			let sizes: number[] | undefined;
			if (node.sizes?.length === node.children.length) {
				sizes = [...node.sizes];
				const half = sizes[at] / 2;
				sizes.splice(at, 1, half, half);
			}
			return { ...node, children, sizes };
		}
		return { ...node, children: node.children.map(visit) };
	};
	return { root: visit(layout.root), focused: id };
}

/** The parts of a pane that a drop can name. An edge splits the pane. The middle adds a tab. */
export type DropZone = "left" | "right" | "top" | "bottom" | "middle";
/** `index` is a place in the tab row of the pane as it is before the drop. */
export type DropTarget = { pane: string; zone: DropZone; index?: number };

/**
 * Puts a tab where the user dropped it. The tab can be new, or it can be open
 * in a pane now. An open tab moves, so it keeps one place. An edge drop splits
 * the pane on that side and opens the tab in the new pane. A middle drop adds
 * the tab to the pane and shows it. The other tabs stay open. A pane that loses
 * its last tab closes. The pane of the drop gets the focus.
 */
export function dropTab(layout: PilotLayout, tab: PilotTab, target: DropTarget, id = newId()): PilotLayout {
	const key = tabKey(tab);
	const destination = findPane(layout, target.pane);
	if (!destination) return layout;
	const source = findTab(layout, key);
	const edge = target.zone !== "middle";
	// The only tab of a pane dropped on its own edge would leave an empty pane.
	if (edge && source?.pane.id === destination.id && destination.tabs.length === 1) return layout;
	const from = source ? source.pane.tabs.findIndex(item => tabKey(item) === key) : -1;
	let root = layout.root;
	if (source) {
		root = mapPanes(root, pane => {
			if (pane.id !== source.pane.id) return pane;
			const tabs = pane.tabs.filter(item => tabKey(item) !== key);
			const active = pane.active === key ? tabs[Math.min(from, tabs.length - 1)] : undefined;
			return { ...pane, tabs, active: active ? tabKey(active) : pane.active === key ? undefined : pane.active };
		});
	}
	let next: PilotLayout = { root, focused: layout.focused };
	let into = destination.id;
	let at = target.index;
	if (edge) {
		into = id;
		next = splitPane(next, destination.id, target.zone === "left" || target.zone === "right" ? "row" : "column", id, target.zone === "left" || target.zone === "top");
		at = 0;
	} else if (at !== undefined && source?.pane.id === destination.id && from < at) {
		at -= 1;
	}
	next = { ...next, root: mapPanes(next.root, pane => {
		if (pane.id !== into) return pane;
		const tabs = [...pane.tabs];
		const place = at ?? (source?.pane.id === destination.id ? tabs.length :
			tabs.findIndex(item => tabKey(item) === pane.active) + 1 || tabs.length);
		tabs.splice(Math.max(0, Math.min(place, tabs.length)), 0, tab);
		return { ...pane, tabs, active: key };
	}) };
	if (source && source.pane.id !== into) {
		const emptied = findPane(next, source.pane.id);
		if (emptied && !emptied.tabs.length) next = closePane(next, source.pane.id);
	}
	return { ...next, focused: into };
}

/** Moves a tab one place inside its row. The row does not change at its ends. */
export function moveTabBy(layout: PilotLayout, paneId: string, key: string, delta: -1 | 1): PilotLayout {
	const pane = findPane(layout, paneId);
	const at = pane?.tabs.findIndex(tab => tabKey(tab) === key) ?? -1;
	if (!pane || at < 0 || at + delta < 0 || at + delta >= pane.tabs.length) return layout;
	const tabs = [...pane.tabs];
	[tabs[at], tabs[at + delta]] = [tabs[at + delta], tabs[at]];
	return { ...layout, root: mapPanes(layout.root, item => item.id === paneId ? { ...item, tabs } : item) };
}

/** Removes the pane. A split with one child left becomes that child. */
function withoutPane(node: PilotNode, paneId: string): PilotNode | undefined {
	if (node.type === "pane") return node.id === paneId ? undefined : node;
	const kept: { child: PilotNode; size?: number }[] = [];
	node.children.forEach((child, index) => {
		const next = withoutPane(child, paneId);
		if (next) kept.push({ child: next, size: node.sizes?.[index] });
	});
	if (!kept.length) return undefined;
	if (kept.length === 1) return kept[0].child;
	const sizes = node.sizes?.length === node.children.length ? kept.map(item => item.size ?? 0) : undefined;
	return { ...node, children: kept.map(item => item.child), sizes };
}

/** Closes a pane. The last pane stays and becomes empty. */
export function closePane(layout: PilotLayout, paneId: string): PilotLayout {
	const all = panes(layout.root);
	const at = all.findIndex(pane => pane.id === paneId);
	if (at < 0) return layout;
	const root = withoutPane(layout.root, paneId);
	if (!root) return { root: emptyPane(paneId), focused: paneId };
	const neighbor = all[at - 1] ?? all[at + 1];
	return { root, focused: layout.focused === paneId ? neighbor.id : layout.focused };
}

/** Closes a tab. When the last tab of a pane closes, the pane closes too. */
export function closeTab(layout: PilotLayout, paneId: string, key: string): PilotLayout {
	const pane = findPane(layout, paneId);
	const at = pane?.tabs.findIndex(tab => tabKey(tab) === key) ?? -1;
	if (!pane || at < 0) return layout;
	const tabs = pane.tabs.filter((_, index) => index !== at);
	if (!tabs.length) return closePane(layout, paneId);
	const active = pane.active === key ? tabKey(tabs[Math.min(at, tabs.length - 1)]) : pane.active;
	return { ...layout, root: mapPanes(layout.root, item => item.id === paneId ? { ...item, tabs, active } : item) };
}

export function resizeSplit(layout: PilotLayout, splitId: string, sizes: number[]): PilotLayout {
	const visit = (node: PilotNode): PilotNode => node.type === "pane" ? node :
		node.id === splitId ? (node.children.length === sizes.length ? { ...node, sizes } : node) :
			{ ...node, children: node.children.map(visit) };
	return { ...layout, root: visit(layout.root) };
}

/**
 * Removes the tabs that `keep` rejects. Panes that become empty close. The
 * caller decides which tabs it can check: a host that has not answered yet
 * must keep its chats.
 */
export function pruneTabs(layout: PilotLayout, keep: (tab: PilotTab) => boolean): PilotLayout {
	let next = layout;
	for (const pane of panes(layout.root)) {
		for (const tab of pane.tabs) {
			if (!keep(tab)) next = closeTab(next, pane.id, tabKey(tab));
		}
	}
	return next;
}

function parseTab(value: unknown): PilotTab | undefined {
	if (!value || typeof value !== "object") return undefined;
	const raw = value as Record<string, unknown>;
	if (typeof raw.project !== "string" || !raw.project) return undefined;
	const host = typeof raw.host === "string" && raw.host ? raw.host : undefined;
	if (raw.kind === "tasks") return { kind: "tasks", project: raw.project };
	if (raw.kind === "memory") return { kind: "memory", project: raw.project };
	if (raw.kind === "chat" && typeof raw.session === "string" && raw.session) return { kind: "chat", project: raw.project, session: raw.session, host };
	if (raw.kind === "new") return { kind: "new", project: raw.project, host };
	if (raw.kind === "terminal" && typeof raw.handle === "string" && raw.handle) return { kind: "terminal", project: raw.project, handle: raw.handle };
	return undefined;
}

function parseNode(value: unknown, seenTabs: Set<string>, seenIds: Set<string>, depth: number): PilotNode | undefined {
	if (!value || typeof value !== "object" || depth > 16) return undefined;
	const raw = value as Record<string, unknown>;
	if (typeof raw.id !== "string" || !raw.id || seenIds.has(raw.id)) return undefined;
	seenIds.add(raw.id);
	if (raw.type === "pane") {
		const tabs = (Array.isArray(raw.tabs) ? raw.tabs : []).map(parseTab).filter((tab): tab is PilotTab => {
			if (!tab || seenTabs.has(tabKey(tab))) return false;
			seenTabs.add(tabKey(tab));
			return true;
		});
		const active = typeof raw.active === "string" && tabs.some(tab => tabKey(tab) === raw.active) ? raw.active : tabs[0] && tabKey(tabs[0]);
		return { type: "pane", id: raw.id, tabs, active };
	}
	if (raw.type === "split" && (raw.dir === "row" || raw.dir === "column") && Array.isArray(raw.children)) {
		const children = raw.children.map(child => parseNode(child, seenTabs, seenIds, depth + 1)).filter((child): child is PilotNode => !!child);
		if (!children.length) return undefined;
		if (children.length === 1) return children[0];
		const sizes = Array.isArray(raw.sizes) && raw.sizes.length === children.length && raw.sizes.every(size => typeof size === "number" && size > 0) ? raw.sizes as number[] : undefined;
		return { type: "split", id: raw.id, dir: raw.dir, children, sizes };
	}
	return undefined;
}

/** Reads a saved layout. Returns undefined for data that is not a usable layout. */
export function parseLayout(text: string | null | undefined): PilotLayout | undefined {
	if (!text) return undefined;
	try {
		const raw = JSON.parse(text) as Record<string, unknown>;
		const root = parseNode(raw?.root, new Set(), new Set(), 0);
		if (!root) return undefined;
		const all = panes(root);
		const focused = typeof raw.focused === "string" && all.some(pane => pane.id === raw.focused) ? raw.focused : all[0].id;
		return { root, focused };
	} catch {
		return undefined;
	}
}
