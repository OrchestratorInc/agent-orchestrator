import { useSyncExternalStore } from "react";
import type { PaneDropResolution } from "./pane-drag";
import type { SplitSide } from "./pane-split";

/**
 * The session view on screen, as a place other sessions can be opened beside
 * (a split pane of their own). Menus outside that view, such as a session's row
 * in the sidebar, ask it here, so they never need to know its layout.
 */
export type SessionPaneTarget = {
	/** The session on screen, whose split takes the other session. */
	sessionId: string;
	/** Whether this session can be shown in a pane here. */
	canOpen: (sessionId: string) => boolean;
	/** Shows the session beside the pane in focus, or focuses it where it already is; its own id focuses its own pane again. */
	open: (sessionId: string, side: SplitSide) => void;
	/** Whether the session is a pane of the split on screen now. */
	showing: (sessionId: string) => boolean;
	/** The other session whose pane has focus, if one does. */
	focusedPaneSessionId: () => string | undefined;
	/** Where the session dragged to this point would open as a pane, if it can. */
	dropAt: (sessionId: string, x: number, y: number) => PaneDropResolution | null;
};

let current: SessionPaneTarget | null = null;
const listeners = new Set<() => void>();

function notify() {
	for (const listener of listeners) listener();
}

/** The view on screen registers while it takes sessions; returns the undo. */
export function registerSessionPaneTarget(target: SessionPaneTarget): () => void {
	current = target;
	notify();
	return () => {
		if (current !== target) return;
		current = null;
		notify();
	};
}

/** The view on screen calls this when a different pane takes focus. */
export function notifySessionPaneFocus(): void {
	notify();
}

/**
 * The other session whose pane has focus in `sessionId`'s view, if one does.
 * Shortcuts that act on the session on screen stand down meanwhile, so they
 * never act on a session other than the one underlined.
 */
export function focusedPaneSessionId(sessionId: string): string | undefined {
	return current?.sessionId === sessionId ? current.focusedPaneSessionId() : undefined;
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** `focusedPaneSessionId`, kept current for things that render from it, such as menu availability. */
export function useFocusedPaneSessionId(sessionId: string): string | undefined {
	return useSyncExternalStore(subscribe, () => focusedPaneSessionId(sessionId));
}

/** The target that can show `sessionId` in a pane right now, if any. */
export function sessionPaneTargetFor(sessionId: string): SessionPaneTarget | null {
	return current && current.sessionId !== sessionId && current.canOpen(sessionId) ? current : null;
}

/** A click on a session already in the split on screen focuses its pane; true when it did. */
export function focusShownSessionPane(session: { id: string; hostId?: string; cloud?: unknown }): boolean {
	if (session.hostId || session.cloud) return false;
	if (current?.sessionId === session.id) {
		if (!current.focusedPaneSessionId()) return false;
		current.open(session.id, "right");
		return true;
	}
	const target = sessionPaneTargetFor(session.id);
	if (!target?.showing(session.id)) return false;
	target.open(session.id, "right");
	return true;
}
