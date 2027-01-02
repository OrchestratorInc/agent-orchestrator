import { useDeferredValue, useEffect, useLayoutEffect, useRef, useState } from "react";
import { blurSessionWorkspace, SESSION_WORKSPACE_ID, setSessionSwitchHeld } from "./useSessionSwitchSnap";

export { SESSION_WORKSPACE_ID };
/** Longest a switch keeps the previous session before rendering the destination directly. */
export const SESSION_HOLD_LIMIT_MS = 500;
/** Longest a switch waits for the destination's history: the destination takes typing while it loads, the held session does not. */
export const HISTORY_HOLD_LIMIT_MS = 150;

/**
 * Route state reaches React as a synchronous store update. Deferring it lets
 * the sidebar answer a switch at once while the destination renders in
 * interruptible slices, so main-thread animations keep running. The session
 * already on screen stays painted, inert, until then. Entering from another
 * route has nothing to keep, so it renders directly.
 *
 * `destinationPending` says the destination's chat history is still on its
 * first read. The session on screen stays for that too, for HISTORY_HOLD_LIMIT_MS,
 * so the destination's first frame has its history instead of its chrome over
 * a loading chat that fills in a moment later. Past the limit it renders with
 * the chat's own loading state, as before.
 */
export function useHeldSession(liveSessionId: string | undefined, liveProjectId: string | undefined, destinationPending = false, linkScope?: "cloud" | "local") {
	const deferredSessionId = useDeferredValue(liveSessionId);
	// The read landing is an urgent store update; ending the hold through the
	// deferred copy keeps the destination's render interruptible, as above.
	const deferredPending = useDeferredValue(destinationPending);
	// A background render restarts on every urgent update. While the held
	// session streams, it may never finish, so past the limit the destination
	// renders the way it did before switches were deferred.
	const [forcedSessionId, setForcedSessionId] = useState<string | undefined>(undefined);
	// Only the session already on screen is kept. Returning from another route
	// before the deferred value caught up must not bring back an older session.
	// Never combine the held session's IDs with the next location's routing decision.
	const live = { sessionId: liveSessionId, projectId: liveProjectId, linkScope };
	const shown = useRef(live);
	const switching = Boolean(
		liveSessionId && shown.current.sessionId && shown.current.sessionId !== liveSessionId
		&& forcedSessionId !== liveSessionId
		&& (deferredSessionId === shown.current.sessionId || destinationPending || deferredPending),
	);
	const current = switching ? shown.current : live;
	useLayoutEffect(() => {
		shown.current = current;
	});
	useLayoutEffect(() => {
		setSessionSwitchHeld(switching);
		if (!switching) return;
		// The kept session is only a placeholder now: keystrokes and clicks
		// must not reach its composer or controls (keyboard switches leave focus
		// there). inert has no visual effect.
		const workspace = document.getElementById(SESSION_WORKSPACE_ID);
		blurSessionWorkspace(workspace);
		workspace?.setAttribute("inert", "");
		return () => workspace?.removeAttribute("inert");
	}, [switching]);
	useEffect(() => {
		if (!switching || !liveSessionId) return;
		const timer = window.setTimeout(() => setForcedSessionId(liveSessionId), destinationPending ? HISTORY_HOLD_LIMIT_MS : SESSION_HOLD_LIMIT_MS);
		return () => {
			window.clearTimeout(timer);
			// The shown session has moved on, so a stale force cannot affect a later switch.
			setForcedSessionId(undefined);
		};
	}, [switching, liveSessionId, destinationPending]);
	useEffect(() => () => setSessionSwitchHeld(false), []);
	return { ...current, switching };
}
