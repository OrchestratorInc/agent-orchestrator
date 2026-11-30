import { type RefObject, useEffect } from "react";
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

const INPUT_EVENTS = ["keydown", "pointerdown", "wheel"] as const;

/**
 * While a cloud session is on screen, the window is focused, and the person
 * has given input in the session's view (typed, clicked or scrolled, the
 * terminal included) within PRESENCE_ACTIVE_WINDOW_MS, tell the control plane
 * how long ago that input was, so reading an agent's output does not
 * idle-pause the session under the reader. A view left open with nobody using
 * it stops reporting, and the session pauses as any quiet one does. Opening
 * the session counts as input. It never wakes a paused session.
 *
 * `viewRef` is the session view's root: input outside it (another panel or
 * dialog) is not input in the session. Without it, any input in the window
 * counts.
 */
export function useCloudSessionPresence(
	orgId: string | undefined,
	sessionId: string | undefined,
	enabled: boolean,
	viewRef?: RefObject<HTMLElement | null>,
): void {
	const { client, ready } = useCloudCp();
	useEffect(() => {
		if (!enabled || !ready || !orgId || !sessionId) return;
		let controller: AbortController | null = null;
		const focused = () => document.visibilityState === "visible" && document.hasFocus();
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
		const onInput = (event: Event) => {
			const view = viewRef?.current;
			if (view && !(event.target instanceof Node && view.contains(event.target))) return;
			lastInputAt = Date.now();
			if (Date.now() - lastBeatAt >= PRESENCE_PROMPT_MS) beat();
		};
		beat();
		const timer = window.setInterval(beat, PRESENCE_INTERVAL_MS);
		const onFocus = () => beat();
		window.addEventListener("focus", onFocus);
		document.addEventListener("visibilitychange", onFocus);
		for (const type of INPUT_EVENTS) document.addEventListener(type, onInput, { capture: true, passive: true });
		return () => {
			window.clearInterval(timer);
			window.removeEventListener("focus", onFocus);
			document.removeEventListener("visibilitychange", onFocus);
			for (const type of INPUT_EVENTS) document.removeEventListener(type, onInput, { capture: true });
			controller?.abort();
		};
	}, [client, enabled, orgId, ready, sessionId, viewRef]);
}
