// Whether the person is using a cloud session they have on screen: the window
// is shown and focused (or they are using the session's Browser tab, whose
// native view holds focus), and they gave input in the session's view within
// CLOUD_SESSION_ACTIVE_WINDOW_MS. The session view's presence
// (useCloudSessionPresence) records that input here; the views that read the
// session's workspace on a timer read it, so a window left open with nobody
// at it stops asking the session's worker for anything.

import { useMemo, useSyncExternalStore } from "react";

/**
 * How long after the person's last input a session they have on screen still
 * counts as in use: the control plane's idle threshold for billed sessions.
 */
export const CLOUD_SESSION_ACTIVE_WINDOW_MS = 15 * 60_000;

type SessionUse = {
	/** The person's last input in the session's view (opening it included). */
	inputAt: number;
	/** Their last use of the session's Browser tab, which holds focus outside this document. */
	browserInputAt: number;
};

const uses = new Map<string, SessionUse>();
const listeners = new Set<() => void>();

function notify() {
	for (const listener of listeners) listener();
}

function focused(use: SessionUse | undefined, now: number): boolean {
	if (typeof document === "undefined" || document.visibilityState !== "visible") return false;
	return document.hasFocus() || (use !== undefined && now - use.browserInputAt <= CLOUD_SESSION_ACTIVE_WINDOW_MS);
}

/** Whether the person is using the session now (see the module comment). */
export function cloudSessionInUse(sessionId: string | undefined, now = Date.now()): boolean {
	if (!sessionId) return false;
	const use = uses.get(sessionId);
	return use !== undefined && focused(use, now) && now - use.inputAt <= CLOUD_SESSION_ACTIVE_WINDOW_MS;
}

/**
 * Records the person's input in the session's view, or (browser) in its
 * Browser tab. Readers hear of it when it makes the session in use again.
 */
export function noteCloudSessionInput(sessionId: string, at = Date.now(), browser = false): void {
	const wasInUse = cloudSessionInUse(sessionId, at);
	const use = uses.get(sessionId) ?? { inputAt: Number.NEGATIVE_INFINITY, browserInputAt: Number.NEGATIVE_INFINITY };
	uses.set(sessionId, { inputAt: Math.max(use.inputAt, at), browserInputAt: browser ? Math.max(use.browserInputAt, at) : use.browserInputAt });
	if (!wasInUse && cloudSessionInUse(sessionId, at)) notify();
}

function subscribeFor(sessionId: string | undefined) {
	return (onChange: () => void) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		// Wakes the reader when the session's active window ends, so it stops.
		const schedule = () => {
			if (timer) clearTimeout(timer);
			timer = undefined;
			const use = sessionId ? uses.get(sessionId) : undefined;
			if (!use) return;
			const left = use.inputAt + CLOUD_SESSION_ACTIVE_WINDOW_MS - Date.now();
			if (left >= 0) timer = setTimeout(() => { changed(); }, left + 1);
		};
		const changed = () => {
			schedule();
			onChange();
		};
		listeners.add(changed);
		window.addEventListener("focus", changed);
		window.addEventListener("blur", changed);
		document.addEventListener("visibilitychange", changed);
		schedule();
		return () => {
			if (timer) clearTimeout(timer);
			listeners.delete(changed);
			window.removeEventListener("focus", changed);
			window.removeEventListener("blur", changed);
			document.removeEventListener("visibilitychange", changed);
		};
	};
}

/** cloudSessionInUse as React state: it changes when the window's focus, the person's input or the active window does. */
export function useCloudSessionInUse(sessionId: string | undefined): boolean {
	const subscribe = useMemo(() => subscribeFor(sessionId), [sessionId]);
	return useSyncExternalStore(subscribe, () => cloudSessionInUse(sessionId));
}

/** Test hook: forgets every session's input. */
export function resetCloudSessionUseForTests(): void {
	uses.clear();
}
