import { isMacPlatform } from "./platform";
import type { InspectorView } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";

export function opensInPanel(session: Pick<WorkspaceSession, "cloud" | "mode">): boolean {
	return session.cloud ? session.mode !== "tui" : session.mode === "chat";
}

export const sessionTabView = (sessionId: string): InspectorView => `session:${sessionId}`;

export const sessionTabId = (view: string | undefined): string | undefined =>
	view?.startsWith("session:") ? view.slice("session:".length) : undefined;

export type SessionOpenOptions = { mainView?: boolean };

export function opensInMainView(event?: { metaKey: boolean; ctrlKey: boolean }): boolean {
	return Boolean(event && (isMacPlatform() ? event.metaKey : event.ctrlKey));
}
