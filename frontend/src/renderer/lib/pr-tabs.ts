import { useCallback, useSyncExternalStore } from "react";
import { useUiStore, type InspectorView } from "../stores/ui-store";
import { samePRUrl } from "./pr-display";

/** The part of a PR's tab to show: its top (the description), its comments, or its changed files. */
export type PRTabSection = "summary" | "comments" | "files";

/**
 * A session's PR tabs, beside its chat and file tabs: the PRs open as tabs, the
 * one in front (none while another tab is), and the part each was last asked
 * to show. Keyed by the session's UI key. The inspector's PR card opens them;
 * the session view draws them.
 */
export type PRTabsState = {
	open: string[];
	active: string | null;
	/** What the last open asked to show, and a count so asking twice scrolls again. */
	request?: { url: string; section: PRTabSection; key: number };
	/** The PR last asked for in the right sidebar (the modular sidebar's home for PRs, one tab each), and what it was asked to show: `comment` is the anchor of the one a link names. */
	sidebar?: { url: string; section: PRTabSection; key: number; comment?: string };
};

const EMPTY: PRTabsState = { open: [], active: null };
const bySession = new Map<string, PRTabsState>();
const listeners = new Set<() => void>();
let requestKey = 0;
const notify = () => { for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => { listeners.delete(listener); };
};
const update = (sessionKey: string, next: PRTabsState) => {
	if (next.open.length === 0 && !next.active && !next.request && !next.sidebar) bySession.delete(sessionKey);
	else bySession.set(sessionKey, next);
	notify();
};

/** Where a PR's pane is drawn: as a tab beside the chat, or in the right sidebar. */
export type PRPanePlace = "tab" | "sidebar";

// The part of each PR its pane has on screen, as the reader last left it. A
// request only says what was asked for; the reader may have moved on since.
// The same PR can be open on both sides at once, each on its own part.
const shownSections = new Map<string, Record<PRPanePlace, Map<string, PRTabSection>>>();

/** A PR's pane reports the part it shows, so a tab moved to the other side opens on the same one. */
export function notePRTabSection(sessionKey: string, place: PRPanePlace, url: string, section: PRTabSection): void {
	let sections = shownSections.get(sessionKey);
	if (!sections) shownSections.set(sessionKey, (sections = { tab: new Map(), sidebar: new Map() }));
	// One entry per PR: an earlier report under another spelling of its URL goes.
	for (const shownUrl of [...sections[place].keys()]) if (shownUrl !== url && samePRUrl(shownUrl, url)) sections[place].delete(shownUrl);
	sections[place].set(url, section);
}

function shownPRTabSection(sessionKey: string, place: PRPanePlace, url: string): PRTabSection | undefined {
	for (const [shownUrl, section] of shownSections.get(sessionKey)?.[place] ?? []) if (samePRUrl(shownUrl, url)) return section;
	return undefined;
}

/** Opens a PR as a tab, or brings its tab forward, on the part asked for. */
export function openPRTab(sessionKey: string, url: string, section: PRTabSection = "summary"): void {
	const current = bySession.get(sessionKey) ?? EMPTY;
	update(sessionKey, {
		...current,
		open: current.open.includes(url) ? current.open : [...current.open, url],
		active: url,
		request: { url, section, key: ++requestKey },
	});
}

/** Shows a PR in the right sidebar's PR tab, on the part asked for. */
export function showPRInSidebar(sessionKey: string, url: string, section: PRTabSection = "summary", comment?: string): void {
	const current = bySession.get(sessionKey) ?? EMPTY;
	update(sessionKey, { ...current, sidebar: { url, section, key: ++requestKey, comment } });
}

export function openPR(sessionKey: string, url: string, section: PRTabSection = "summary", comment?: string): void {
	const ui = useUiStore.getState();
	// The same PR already open under another spelling of its URL keeps its tab.
	const view = ui.inspectorSessions[sessionKey]?.openTabs?.find((tab) => samePRUrl(prSidebarUrl(tab), url)) ?? prSidebarView(url);
	showPRInSidebar(sessionKey, prSidebarUrl(view)!, section, comment);
	ui.openInspectorTab(sessionKey, view);
	ui.setInspectorOpen(sessionKey, true);
}

/**
 * Moves a PR's tab from beside the chat into the right sidebar, in front of
 * the sidebar tab `before` (last when null), and opens the sidebar on it.
 */
export function movePRTabToSidebar(sessionKey: string, url: string, before: string | null = null): void {
	const ui = useUiStore.getState();
	const view = ui.inspectorSessions[sessionKey]?.openTabs?.find((tab) => samePRUrl(prSidebarUrl(tab), url)) ?? prSidebarView(url);
	// The tab keeps the part it was showing: read it before the tab closes.
	const request = bySession.get(sessionKey)?.request;
	const section = shownPRTabSection(sessionKey, "tab", url) ?? (request?.url === url ? request.section : "summary");
	closePRTab(sessionKey, url);
	showPRInSidebar(sessionKey, prSidebarUrl(view)!, section);
	ui.openInspectorTab(sessionKey, view);
	if (before !== view) {
		// A tab already open in the sidebar moves too: in front of `before`, or
		// last for a drop on the sidebar's body.
		const tabs = (useUiStore.getState().inspectorSessions[sessionKey]?.openTabs ?? []).filter((tab) => tab !== view);
		const at = before === null ? tabs.length : tabs.indexOf(before as InspectorView);
		if (at !== -1) {
			tabs.splice(at, 0, view);
			ui.reorderInspectorTabs(sessionKey, tabs);
		}
	}
	ui.setInspectorOpen(sessionKey, true);
}

/** Moves a PR's tab out of the right sidebar to a tab beside the chat, in front. */
export function movePRTabToCenter(sessionKey: string, url: string): void {
	const ui = useUiStore.getState();
	const view = ui.inspectorSessions[sessionKey]?.openTabs?.find((tab) => samePRUrl(prSidebarUrl(tab), url));
	// The tab keeps the part the sidebar was showing.
	const sidebar = bySession.get(sessionKey)?.sidebar;
	const section = shownPRTabSection(sessionKey, "sidebar", url) ?? (sidebar && samePRUrl(sidebar.url, url) ? sidebar.section : "summary");
	if (view) ui.closeInspectorTab(sessionKey, view);
	openPRTab(sessionKey, url, section);
}

/** The right sidebar's tab id for a PR: each PR opens in a tab of its own. */
export function prSidebarView(url: string): InspectorView {
	return `pr:${url}`;
}

/** The PR a right-sidebar tab shows, if it is a PR's tab. */
export function prSidebarUrl(view: InspectorView | undefined): string | undefined {
	return view?.startsWith("pr:") ? view.slice("pr:".length) : undefined;
}

export function activatePRTab(sessionKey: string, url: string): void {
	const current = bySession.get(sessionKey) ?? EMPTY;
	if ((!current.open.includes(url) && !tabChatId(url)) || current.active === url) return;
	update(sessionKey, { ...current, active: url });
}

/**
 * Another tab came forward: the PR tabs stay open behind it. With `only`, the
 * tab in front steps back only if it is still that one.
 */
export function deactivatePRTab(sessionKey: string, only?: string): void {
	const current = bySession.get(sessionKey);
	if (!current?.active) return;
	if (only !== undefined && current.active !== only) return;
	update(sessionKey, { ...current, active: null });
}

export function closePRTab(sessionKey: string, url: string): void {
	const current = bySession.get(sessionKey);
	if (!current?.open.includes(url)) return;
	update(sessionKey, {
		...current,
		open: current.open.filter((candidate) => candidate !== url),
		active: current.active === url ? null : current.active,
		request: current.request?.url === url ? undefined : current.request,
	});
}

export function usePRTabs(sessionKey: string): PRTabsState {
	const getSnapshot = useCallback(() => bySession.get(sessionKey) ?? EMPTY, [sessionKey]);
	return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY);
}

/** The tab strip's key for a PR's tab. */
export const prTabKey = (url: string) => `pr:${url}`;

export function prTabUrl(key: string | undefined): string | undefined {
	return key?.startsWith("pr:") ? key.slice("pr:".length) : undefined;
}

const TAB_CHAT_PREFIX = "chat:";

/** The id beside the chat of a chat the user opened in a tab. The daemon lists those, so they are never in `open`. */
export const tabChatTab = (sessionId: string) => `${TAB_CHAT_PREFIX}${sessionId}`;

export function tabChatId(tab: string | null | undefined): string | undefined {
	return tab?.startsWith(TAB_CHAT_PREFIX) ? tab.slice(TAB_CHAT_PREFIX.length) : undefined;
}

/** Test helper: closes every PR tab. */
export function resetPRTabs(): void {
	bySession.clear();
	shownSections.clear();
	notify();
}
