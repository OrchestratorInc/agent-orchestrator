import { useEffect, useMemo, useRef } from "react";
import { useCloudCp } from "./useCloudCp";

/** How often a visible session in use reports that someone is using it. */
export const PRESENCE_INTERVAL_MS = 60_000;

/**
 * How long after the person's last input a session they have on screen still
 * counts as in use: the control plane's idle threshold for billed sessions.
 * After it, the window stays open but the session may pause.
 */
export const PRESENCE_ACTIVE_WINDOW_MS = 15 * 60_000;

/**
 * Input after a quiet spell this long is reported at once instead of at the
 * next beat, so a session about to pause hears of it in time. The control
 * plane takes at most one beat per session in this interval.
 */
export const PRESENCE_PROMPT_MS = 30_000;

/** Capture handlers for the session view's root that report the person's input in it. */
export interface CloudSessionPresenceInput {
	onKeyDownCapture: () => void;
	onPointerDownCapture: () => void;
	onWheelCapture: () => void;
}

/**
 * While a cloud session is on screen, the window is focused, and the person
 * has given input in the session's view (typed, clicked or scrolled, the
 * terminal included) within PRESENCE_ACTIVE_WINDOW_MS, tell the control plane
 * how long ago that input was, so reading an agent's output does not
 * idle-pause the session under the reader. A view left open with nobody using
 * it stops reporting, and the session pauses as any quiet one does. Opening
 * the session counts as input. It never wakes a paused session.
 *
 * Spread the returned handlers on the session view's root. They are React
 * events, which reach it from everything the view renders, portaled content
 * included (the maximized Files view, its dialogs), as React propagates
 * events through portals; input elsewhere in the window (another panel) is
 * not input in the session.
 *
 * The session's Browser tab is a native view whose input the window never
 * sees: the main process relays its use (throttled), and while `browserShown`
 * (the session's Browser tab is the one shown, or popped out) that counts as
 * input in the session too. Focus is then in that view, not this document.
 */
export function useCloudSessionPresence(
	orgId: string | undefined,
	sessionId: string | undefined,
	enabled: boolean,
	browserShown = false,
): CloudSessionPresenceInput {
	const { client, ready } = useCloudCp();
	const noteInputRef = useRef<() => void>(() => {});
	const browserShownRef = useRef(browserShown);
	browserShownRef.current = browserShown;
	useEffect(() => {
		if (!enabled || !ready || !orgId || !sessionId) return;
		let controller: AbortController | null = null;
		// Input relayed from the Browser tab's native view, which holds focus
		// while the person uses it (document.hasFocus() is then false).
		let lastBrowserInputAt = Number.NEGATIVE_INFINITY;
		const focused = () =>
			document.visibilityState === "visible" &&
			(document.hasFocus() || Date.now() - lastBrowserInputAt <= PRESENCE_ACTIVE_WINDOW_MS);
		// Opening the session (or the app coming up on it, focused) is input.
		let lastInputAt = focused() ? Date.now() : Number.NEGATIVE_INFINITY;
		let lastBeatAt = Number.NEGATIVE_INFINITY;
		const beat = () => {
			if (!focused()) return;
			const inputIdleMs = Date.now() - lastInputAt;
			if (inputIdleMs > PRESENCE_ACTIVE_WINDOW_MS) return;
			controller?.abort();
			controller = new AbortController();
			lastBeatAt = Date.now();
			client.touchSessionPresence(orgId, sessionId, { signal: controller.signal, inputIdleMs }).catch(() => {
				// Best effort: a missed beat only shortens the idle grace.
			});
		};
		const onInput = () => {
			lastInputAt = Date.now();
			if (Date.now() - lastBeatAt >= PRESENCE_PROMPT_MS) beat();
		};
		noteInputRef.current = onInput;
		const offBrowserInput = window.ao?.browser?.onInputActivity?.((usedSessionId) => {
			if (usedSessionId !== sessionId || !browserShownRef.current) return;
			lastBrowserInputAt = Date.now();
			onInput();
		});
		beat();
		const timer = window.setInterval(beat, PRESENCE_INTERVAL_MS);
		const onFocus = () => beat();
		window.addEventListener("focus", onFocus);
		document.addEventListener("visibilitychange", onFocus);
		return () => {
			window.clearInterval(timer);
			window.removeEventListener("focus", onFocus);
			document.removeEventListener("visibilitychange", onFocus);
			offBrowserInput?.();
			if (noteInputRef.current === onInput) noteInputRef.current = () => {};
			controller?.abort();
		};
	}, [client, enabled, orgId, ready, sessionId]);
	return useMemo(() => {
		const note = () => noteInputRef.current();
		return { onKeyDownCapture: note, onPointerDownCapture: note, onWheelCapture: note };
	}, []);
}
