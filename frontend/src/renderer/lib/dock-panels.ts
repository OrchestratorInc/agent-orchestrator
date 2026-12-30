import { useCallback, useSyncExternalStore } from "react";

/**
 * Sidebar panels docked in the center pane.
 *
 * A panel dragged out of the right sidebar becomes a tab beside the chat. It
 * is one of the session's center tabs (lib/pr-tabs.ts keeps the list, under
 * `panel:<view>`), and its content stays where it is built, in the session
 * inspector, which draws it into the host element the center pane offers
 * here. So a panel is written once and shows on either side.
 */

/**
 * Panels that can be docked in the center pane. Summary stays in the sidebar:
 * it is the session's overview, beside the chat. The rest hold on to the
 * sidebar's own toolbar or a native view.
 */
export const DOCKABLE_PANELS: ReadonlySet<string> = new Set(["reviews", "artifacts", "canvas", "sideChat", "subagents", "computerUse"]);

export function isDockableView(view: string): boolean {
	return DOCKABLE_PANELS.has(view) || view.startsWith("session:");
}

const PANEL_TAB_PREFIX = "panel:";

/** The center tab id of a docked panel. */
export const panelTabId = (view: string): string => `${PANEL_TAB_PREFIX}${view}`;

/** The panel a center tab shows, if it is a docked panel's tab. */
export function panelTabView(id: string | undefined | null): string | undefined {
	return id?.startsWith(PANEL_TAB_PREFIX) ? id.slice(PANEL_TAB_PREFIX.length) : undefined;
}

type Hosts = ReadonlyMap<string, HTMLElement>;
const NO_HOSTS: Hosts = new Map();
const hostsBySession = new Map<string, Hosts>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
};

/** The center pane offers (or, with null, takes back) the element a docked panel is drawn into. */
export function setDockPanelHost(sessionKey: string, view: string, element: HTMLElement | null): void {
	const current = hostsBySession.get(sessionKey) ?? NO_HOSTS;
	if ((current.get(view) ?? null) === element) return;
	const next = new Map(current);
	if (element) next.set(view, element);
	else next.delete(view);
	if (next.size === 0) hostsBySession.delete(sessionKey);
	else hostsBySession.set(sessionKey, next);
	for (const listener of listeners) listener();
}

export function useDockPanelHosts(sessionKey: string): Hosts {
	const getSnapshot = useCallback(() => hostsBySession.get(sessionKey) ?? NO_HOSTS, [sessionKey]);
	return useSyncExternalStore(subscribe, getSnapshot, () => NO_HOSTS);
}

type CloseSidebarTab = (view: string) => void;
const closers = new Map<string, CloseSidebarTab>();

/** The session inspector offers its own way of closing a tab, which steps to a neighbour and handles the last one. */
export function registerSidebarTabCloser(sessionKey: string, close: CloseSidebarTab): () => void {
	closers.set(sessionKey, close);
	return () => {
		if (closers.get(sessionKey) === close) closers.delete(sessionKey);
	};
}

/** Closes a sidebar tab the inspector's way; false when no inspector is mounted for the session. */
export function closeSidebarTab(sessionKey: string, view: string): boolean {
	const close = closers.get(sessionKey);
	close?.(view);
	return Boolean(close);
}
