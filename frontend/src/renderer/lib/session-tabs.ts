import { useCallback, useSyncExternalStore } from "react";

/**
 * Other sessions open as tabs of a session's view, beside its chat, files and
 * PRs: a session's sidebar row dropped on the tab strip opens one. The tab
 * shows that session's live chat or terminal, as its pane in a split does,
 * and can be split like any other tab. Keyed by the view's UI key; like PR
 * tabs they last until the app reloads.
 */
export type SessionTabsState = {
	/** Session ids, in the order they were opened. */
	open: string[];
	/** The one in front, or null while another tab is. */
	active: string | null;
};

const EMPTY: SessionTabsState = { open: [], active: null };
const bySession = new Map<string, SessionTabsState>();
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
};
const update = (viewKey: string, next: SessionTabsState) => {
	const current = bySession.get(viewKey) ?? EMPTY;
	if (current.active === next.active && current.open.length === next.open.length && current.open.every((id, index) => id === next.open[index])) return;
	if (next.open.length === 0) bySession.delete(viewKey);
	else bySession.set(viewKey, next);
	notify();
};

/** Opens another session as a tab of this view, in front. */
export function openSessionTab(viewKey: string, sessionId: string): void {
	const current = bySession.get(viewKey) ?? EMPTY;
	update(viewKey, { open: current.open.includes(sessionId) ? current.open : [...current.open, sessionId], active: sessionId });
}

export function activateSessionTab(viewKey: string, sessionId: string): void {
	const current = bySession.get(viewKey) ?? EMPTY;
	if (!current.open.includes(sessionId)) return;
	update(viewKey, { ...current, active: sessionId });
}

/** Puts the session tab in front away, as selecting another tab does. */
export function deactivateSessionTab(viewKey: string): void {
	const current = bySession.get(viewKey);
	if (current?.active) update(viewKey, { ...current, active: null });
}

export function closeSessionTab(viewKey: string, sessionId: string): void {
	const current = bySession.get(viewKey);
	if (!current?.open.includes(sessionId)) return;
	update(viewKey, { open: current.open.filter((id) => id !== sessionId), active: current.active === sessionId ? null : current.active });
}

export function useSessionTabs(viewKey: string): SessionTabsState {
	const getSnapshot = useCallback(() => bySession.get(viewKey) ?? EMPTY, [viewKey]);
	return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY);
}

/** Test helper: closes every session tab. */
export function resetSessionTabs(): void {
	bySession.clear();
	notify();
}
