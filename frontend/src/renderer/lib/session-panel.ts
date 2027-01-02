import { isMacPlatform } from "./platform";
import type { InspectorView } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";

export function opensInPanel(session: Pick<WorkspaceSession, "cloud" | "mode">): boolean {
	return session.cloud ? session.mode !== "tui" : session.mode === "chat";
}

export const sessionTabView = (sessionId: string): InspectorView => `session:${sessionId}`;

export const sessionTabId = (view: string | undefined): string | undefined =>
	view?.startsWith("session:") ? view.slice("session:".length) : undefined;

/** "loading": not known yet, so the tab stays. "gone": what is known says the session no longer has it. */
export type SidebarTabState = "loading" | "there" | "gone";

export const sidebarTabState = (present: boolean, known: boolean): SidebarTabState => present ? "there" : known ? "gone" : "loading";

/** The tab the sidebar shows: the chosen one unless it is gone, then its nearest neighbour; undefined when none is left. */
export function shownSidebarTab(chosen: InspectorView, tabs: readonly InspectorView[], stateOf: (tab: InspectorView) => SidebarTabState): InspectorView | undefined {
	if (stateOf(chosen) !== "gone") return chosen;
	const index = tabs.indexOf(chosen);
	return [...tabs.slice(0, Math.max(index, 0)).reverse(), ...tabs.slice(index + 1)].find((tab) => stateOf(tab) !== "gone");
}

export type SessionOpenOptions = { mainView?: boolean };

export function opensInMainView(event?: { metaKey: boolean; ctrlKey: boolean }): boolean {
	return Boolean(event && (isMacPlatform() ? event.metaKey : event.ctrlKey));
}
