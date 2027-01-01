import type { WebContents } from "electron";
import { MOTION_MS } from "../../renderer/lib/motion";
import { AGENT_CURSOR_CHANNEL, AGENT_CURSOR_HOST_ATTRIBUTE, type AgentCursorEvent } from "../../shared/browser-agent-cursor";
import type { AgentBrowserDebugger } from "./engine-contract";
import { withSendCommand } from "./person-input";
import { browserError } from "./utils";

const EVENT_KINDS = { mouseMoved: "move", mousePressed: "down", mouseReleased: "up" } as const;
const CAPTURE_WORLD_ID = 1014;
const HIDE_TIMEOUT_MS = 300;
const FADE_SETTLE_MS = MOTION_MS.slow + 100;
const WAIT_HIDDEN_JS = `(() => {
	const hide = () => { const h = document.querySelector("[${AGENT_CURSOR_HOST_ATTRIBUTE}]"); if (h) h.style.visibility = "hidden"; return Boolean(h); };
	const found = hide();
	return new Promise((done) => requestAnimationFrame(() => !found && !hide() ? done() : requestAnimationFrame(() => { hide(); done(); })));
})()`;

export type AgentCursorContents = Partial<Pick<WebContents, "send" | "executeJavaScriptInIsolatedWorld" | "isDestroyed">>;

export type AgentCursor = {
	/** The debugger to give the agent. */
	debugger: AgentBrowserDebugger;
	/** Hides the cursor immediately and drops queued frames and ripples. */
	clear: () => void;
	/** Fades the cursor out smoothly (for turn end). */
	fade: () => void;
	/** Runs a capture without the cursor in it; honors `signal` across both hiding and capture. */
	hiddenDuring: <T>(capture: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
};

const abortReason = (signal: AbortSignal): unknown =>
	signal.reason ?? browserError("BROWSER_COMMAND_CANCELED", "Browser command was canceled");

function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	if (signal.aborted) return Promise.reject(abortReason(signal));
	return new Promise<T>((resolve, reject) => {
		const onAbort = (): void => reject(abortReason(signal));
		signal.addEventListener("abort", onAbort, { once: true });
		void promise.then(
			(value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
			(error) => { signal.removeEventListener("abort", onAbort); reject(error); },
		);
	});
}

/**
 * Draws the agent's mouse input on its page (`agent-cursor-overlay.ts`). It only
 * watches: every command goes to `real` unchanged and at once, whatever happens
 * to the drawing.
 */
export function createAgentCursor(contents: AgentCursorContents, real: AgentBrowserDebugger, canShow: () => boolean): AgentCursor {
	let state: "hidden" | "shown" | "fading" = "hidden";
	let seq = 0;
	let hideDepth = 0;
	let hiding: Promise<void> | undefined;
	let fadeTimer: ReturnType<typeof setTimeout> | undefined;

	const send = (event: AgentCursorEvent): void => {
		try {
			if (!contents.isDestroyed?.()) contents.send?.(AGENT_CURSOR_CHANNEL, event);
		} catch { /* The page is going away, and its cursor with it. */ }
	};
	const clear = (): void => {
		clearTimeout(fadeTimer);
		fadeTimer = undefined;
		if (state === "hidden") return;
		state = "hidden";
		send({ seq: ++seq, kind: "clear" });
	};
	const fade = (): void => {
		if (state !== "shown") return;
		state = "fading";
		send({ seq: ++seq, kind: "fade" });
		clearTimeout(fadeTimer);
		fadeTimer = setTimeout(() => { fadeTimer = undefined; if (state === "fading") state = "hidden"; }, FADE_SETTLE_MS);
		fadeTimer.unref?.();
	};
	const draw = (params: Record<string, unknown> = {}): void => {
		const kind = EVENT_KINDS[params.type as keyof typeof EVENT_KINDS];
		const { x, y } = params;
		if (!kind || typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return;
		if (!canShow()) return clear();
		// A release alone is the tail of a press from before the cursor was cleared or faded.
		if (kind === "up" && state !== "shown") return;
		// Never reveal the cursor on any document (including after a mid-capture navigation) while a capture runs.
		if (hideDepth > 0) return;
		clearTimeout(fadeTimer);
		fadeTimer = undefined;
		state = "shown";
		send({ seq: ++seq, kind, x, y });
	};
	const waitHidden = async (): Promise<void> => {
		if (contents.isDestroyed?.() || typeof contents.executeJavaScriptInIsolatedWorld !== "function") return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const bounded = new Promise<void>((resolve) => { timer = setTimeout(resolve, HIDE_TIMEOUT_MS); timer.unref?.(); });
		const script = contents.executeJavaScriptInIsolatedWorld(CAPTURE_WORLD_ID, [{ code: WAIT_HIDDEN_JS }]);
		// If a timed-out rAF hides the host after capture resumed, restore visibility.
		void script.then(() => { if (hideDepth === 0) send({ seq: ++seq, kind: "suspend", hidden: false }); }, () => undefined);
		try {
			await Promise.race([script, bounded]);
		} catch { /* A capture with the cursor in it is better than no capture. */ } finally { clearTimeout(timer); }
	};
	const hiddenDuring = async <T>(capture: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
		if (signal?.aborted) throw abortReason(signal);
		const wasVisible = state !== "hidden";
		if (state === "fading") clear();
		if (++hideDepth === 1) {
			send({ seq: ++seq, kind: "suspend", hidden: true });
			hiding = wasVisible ? waitHidden() : undefined;
		} else if (wasVisible && !hiding) {
			hiding = waitHidden();
		}
		try {
			if (hiding) await raceSignal(hiding, signal);
			return await raceSignal(capture(), signal);
		} finally {
			if (--hideDepth === 0) {
				hiding = undefined;
				send({ seq: ++seq, kind: "suspend", hidden: false });
			}
		}
	};
	return {
		clear,
		fade,
		hiddenDuring,
		debugger: withSendCommand(real, (...args) => {
			const [method, params, childSessionId] = args;
			if (method === "Page.captureScreenshot") return hiddenDuring(() => real.sendCommand(...args));
			// A child session's points are relative to its own frame.
			if (method === "Input.dispatchMouseEvent" && !childSessionId) draw(params);
			return real.sendCommand(...args);
		}),
	};
}
