import { useEffect, useMemo, useRef } from "react";
import { CLOUD_SESSION_ACTIVE_WINDOW_MS, noteCloudSessionInput } from "../lib/cloud-session-use";
import { useCloudCp } from "./useCloudCp";

/** How often a visible session in use reports that someone is using it. */
export const PRESENCE_INTERVAL_MS = 60_000;

/**
 * How long after the person's last input a session they have on screen still
 * counts as in use: the control plane's idle threshold for billed sessions.
 * After it, the window stays open but the session may pause.
 */
export const PRESENCE_ACTIVE_WINDOW_MS = CLOUD_SESSION_ACTIVE_WINDOW_MS;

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

/** The person's last input in the session the view shows, kept across the view's reconnects. */
type SessionInput = { sessionId: string | undefined; inputAt: number; browserInputAt: number };

/**
 * While a cloud session is on screen, the window is focused, and the person
 * has given input in the session's view (typed, clicked or scrolled, the
 * terminal included) within PRESENCE_ACTIVE_WINDOW_MS, tell the control plane
 * how long ago that input was, so reading an agent's output does not
 * idle-pause the session under the reader. A view left open with nobody using
 * it stops reporting, and the session pauses as any quiet one does. It never
 * wakes a paused session.
 *
 * `sessionId` is the session the view shows (its route), even while the
 * session itself is not loaded or not reporting (`enabled` false): opening it
 * (the view coming to show it, focused) counts as input, and only that. The
 * view losing and regaining the session (a network drop, its list read again)
 * or the control plane client coming back is no open, so the input age then
 * reported is the true one, never a fresh 0.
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
 *
 * The input is also recorded for useCloudSessionInUse, so the session's views
 * read its workspace on a timer only while the person is using it.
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
	const inputRef = useRef<SessionInput>({ sessionId: undefined, inputAt: Number.NEGATIVE_INFINITY, browserInputAt: Number.NEGATIVE_INFINITY });
	// Opening the session (or the app coming up on it, focused) is input; the
	// view showing another session is a new open. Declared before the beat so
	// an open's first beat carries it.
	useEffect(() => {
		const opened = document.visibilityState === "visible" && document.hasFocus();
		inputRef.current = { sessionId, inputAt: opened ? Date.now() : Number.NEGATIVE_INFINITY, browserInputAt: Number.NEGATIVE_INFINITY };
		if (opened && sessionId) noteCloudSessionInput(sessionId);
	}, [sessionId]);
	useEffect(() => {
		if (!enabled || !ready || !orgId || !sessionId) return;
		let controller: AbortController | null = null;
		const input = () => inputRef.current.sessionId === sessionId ? inputRef.current : undefined;
		// Input relayed from the Browser tab's native view, which holds focus
		// while the person uses it (document.hasFocus() is then false).
		const focused = () =>
			document.visibilityState === "visible" &&
			(document.hasFocus() || Date.now() - (input()?.browserInputAt ?? Number.NEGATIVE_INFINITY) <= PRESENCE_ACTIVE_WINDOW_MS);
		let lastBeatAt = Number.NEGATIVE_INFINITY;
		const beat = () => {
			if (!focused()) return;
			const inputIdleMs = Date.now() - (input()?.inputAt ?? Number.NEGATIVE_INFINITY);
			if (inputIdleMs > PRESENCE_ACTIVE_WINDOW_MS) return;
			controller?.abort();
			controller = new AbortController();
			lastBeatAt = Date.now();
			client.touchSessionPresence(orgId, sessionId, { signal: controller.signal, inputIdleMs }).catch(() => {
				// Best effort: a missed beat only shortens the idle grace.
			});
		};
		const onInput = (browser = false) => {
			const now = Date.now();
			const current = input();
			if (current) {
				current.inputAt = now;
				if (browser) current.browserInputAt = now;
			}
			noteCloudSessionInput(sessionId, now, browser);
			if (now - lastBeatAt >= PRESENCE_PROMPT_MS) beat();
		};
		const noteInput = () => onInput();
		noteInputRef.current = noteInput;
		const offBrowserInput = window.ao?.browser?.onInputActivity?.((usedSessionId) => {
			if (usedSessionId !== sessionId || !browserShownRef.current) return;
			onInput(true);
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
			if (noteInputRef.current === noteInput) noteInputRef.current = () => {};
			controller?.abort();
		};
	}, [client, enabled, orgId, ready, sessionId]);
	return useMemo(() => {
		const note = () => noteInputRef.current();
		return { onKeyDownCapture: note, onPointerDownCapture: note, onWheelCapture: note };
	}, []);
}
