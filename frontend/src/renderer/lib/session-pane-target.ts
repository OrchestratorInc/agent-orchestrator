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
	/** Shows the session beside the pane in focus, or focuses it where it already is. */
	open: (sessionId: string, side: SplitSide) => void;
	/** Whether the session is a pane of the split on screen now. */
	showing: (sessionId: string) => boolean;
	/** The other session whose pane has focus, if one does. */
	focusedPaneSessionId: () => string | undefined;
};

let current: SessionPaneTarget | null = null;

/** The view on screen registers while it takes sessions; returns the undo. */
export function registerSessionPaneTarget(target: SessionPaneTarget): () => void {
	current = target;
	return () => {
		if (current === target) current = null;
	};
}

/**
 * The other session whose pane has focus in `sessionId`'s view, if one does.
 * Shortcuts that act on the session on screen stand down meanwhile, so they
 * never act on a session other than the one underlined.
 */
export function focusedPaneSessionId(sessionId: string): string | undefined {
	return current?.sessionId === sessionId ? current.focusedPaneSessionId() : undefined;
}

/** The target that can show `sessionId` in a pane right now, if any. */
export function sessionPaneTargetFor(sessionId: string): SessionPaneTarget | null {
	return current && current.sessionId !== sessionId && current.canOpen(sessionId) ? current : null;
}
