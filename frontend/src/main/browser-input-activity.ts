import type { WebContents } from "electron";
import { BROWSER_INPUT_ACTIVITY_THROTTLE_MS } from "../shared/browser-input-activity";

/**
 * Input that is the person using the page: a key, a click or tap, a scroll.
 * Pointer movement is not (a page left under the cursor is not in use), and
 * neither are the releases and repeats that follow these.
 */
const USE_INPUT_TYPES: ReadonlySet<string> = new Set([
	"rawKeyDown",
	"keyDown",
	"mouseDown",
	"mouseWheel",
	"gestureScrollBegin",
	"touchStart",
]);

export type BrowserInputActivityRelay = {
	/**
	 * Watch a tab's page. sessionId names the browser session the tab belongs
	 * to now (undefined once it is closed or replaced).
	 */
	watch: (contents: Pick<WebContents, "on">, sessionId: () => string | undefined) => void;
};

/**
 * Relays "the person used this session's Browser tab" to the renderer, at
 * most once per session per BROWSER_INPUT_ACTIVITY_THROTTLE_MS across all its
 * tabs, so a cloud session's presence counts it like input in the session's
 * own view.
 */
export function createBrowserInputActivityRelay(
	send: (sessionId: string) => void,
	now: () => number = Date.now,
): BrowserInputActivityRelay {
	const lastSentAt = new Map<string, number>();
	return {
		watch(contents, sessionId) {
			contents.on("input-event", (_event, input) => {
				if (!USE_INPUT_TYPES.has(input.type)) return;
				const id = sessionId();
				if (!id) return;
				const at = now();
				const previous = lastSentAt.get(id);
				if (previous !== undefined && at - previous < BROWSER_INPUT_ACTIVITY_THROTTLE_MS) return;
				lastSentAt.set(id, at);
				send(id);
			});
		},
	};
}
