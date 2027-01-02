import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { isDialogOrMenuOpen } from "../lib/dom-selectors";
import { sessionUiKey } from "../lib/hosts";

// Local, scratchpad, and remote session routes.
const SESSION_PATH = /(?:\/host\/([^/]+)(?:\/project\/[^/]+)?)?\/sessions?\/([^/]+)\/?$/;
export const SESSION_SWITCHING_ATTR = "data-session-switching";
// Upper bound when a navigation never reports rendered (blocked or superseded).
const SNAP_TIMEOUT_MS = 1000;

/** The workspace element of the session on screen; a held switch makes it inert. */
export const SESSION_WORKSPACE_ID = "session-workspace";

/** Moves focus out of the session on screen, so keystrokes typed while a switch
 *  is under way never reach its composer. */
export function blurSessionWorkspace(workspace = document.getElementById(SESSION_WORKSPACE_ID)) {
	const active = document.activeElement;
	if (workspace && active instanceof HTMLElement && workspace.contains(active)) active.blur();
}

let early: { sessionId: string; text: string; rendered: boolean } | undefined;

/** What was typed since the switch to this session began, handed over once; undefined when there is nothing to take over. */
export function takeEarlyTyping(sessionId: string): string | undefined {
	if (early?.sessionId !== sessionId) return undefined;
	const { text } = early;
	early = undefined;
	return text;
}

const switchDoneListeners = new Set<() => void>();

/** Called as a switch ends: going back before the other session showed mounts no new composer to take the typing. */
export function onSessionSwitchDone(listener: () => void): () => void {
	switchDoneListeners.add(listener);
	return () => void switchDoneListeners.delete(listener);
}

/**
 * Keeps keys typed before the destination's composer takes over. They would go
 * to the clicked sidebar row, or to a chat still opening from an earlier click.
 * Once the destination is on screen, its own focused field (a terminal, a
 * question card) gets them.
 */
function keepEarlyKey(event: KeyboardEvent) {
	// 229 is a key an input method is handling.
	if (!early || event.metaKey || event.ctrlKey || event.isComposing || event.keyCode === 229 || isDialogOrMenuOpen()) return;
	const field = document.activeElement?.closest("input, textarea, [contenteditable]");
	if (field && ((early.rendered && !switchHeld) || !document.getElementById(SESSION_WORKSPACE_ID)?.contains(field))) return;
	if (event.key === "Backspace") early.text = early.text.slice(0, -1);
	else if (event.key.length === 1) early.text += event.key;
	else return;
	event.preventDefault();
}

let switchHeld = false;
let resumeAfterHold: (() => void) | undefined;

/** Keeps transitions off while the destination session is still rendering in the background. */
export function setSessionSwitchHeld(held: boolean) {
	switchHeld = held;
	if (!held) resumeAfterHold?.();
}

/**
 * A session switch paints the destination's chrome (topbar reserve, compact
 * labels) in its first frame. Those CSS transitions are for changes inside a
 * session, so suppress them from navigation start until two frames after the
 * route renders: frame one paints the final geometry with transitions off,
 * frame two re-enables them with nothing left to interpolate. Set before React
 * renders so no forced layout in a commit can start a transition early.
 */
export function useSessionSwitchSnap() {
	const router = useRouter();
	useEffect(() => {
		const root = document.documentElement;
		let frame = 0;
		let timer = 0;
		// The navigation the flag belongs to. During rapid switching, only its own
		// render may clear the flag, not an earlier one that lands late.
		let target: string | undefined;
		let targetPath = "";
		const cancel = () => {
			resumeAfterHold = undefined;
			window.cancelAnimationFrame(frame);
			window.clearTimeout(timer);
		};
		const clear = () => {
			cancel();
			target = undefined;
			early = undefined;
			root.removeAttribute(SESSION_SWITCHING_ATTR);
		};
		const finish = () => {
			for (const listener of switchDoneListeners) listener();
			clear();
		};
		const clearAfterTwoFrames = () => {
			resumeAfterHold = undefined;
			window.cancelAnimationFrame(frame);
			frame = window.requestAnimationFrame(() => {
				frame = window.requestAnimationFrame(() => {
					if (switchHeld) resumeAfterHold = clearAfterTwoFrames;
					else finish();
				});
			});
		};
		const offBeforeNavigate = router.subscribe("onBeforeNavigate", (event) => {
			// Going back before the other session loaded changes no path, yet ends that switch.
			if (!event.pathChanged && (target === undefined || event.toLocation.pathname === targetPath)) return;
			// A newer navigation away from sessions supersedes a pending switch.
			const session = SESSION_PATH.exec(event.toLocation.pathname);
			if (!session) {
				if (target !== undefined) clear();
				return;
			}
			cancel();
			// The router renders the destination after it resolves the route, so
			// keystrokes typed in between would still reach the old composer.
			blurSessionWorkspace();
			target = event.toLocation.href;
			targetPath = event.toLocation.pathname;
			early = { sessionId: sessionUiKey(decodeURIComponent(session[2]), session[1] && decodeURIComponent(session[1])), text: "", rendered: false };
			root.setAttribute(SESSION_SWITCHING_ATTR, "");
			timer = window.setTimeout(finish, SNAP_TIMEOUT_MS);
			if (!event.pathChanged) clearAfterTwoFrames();
		});
		const offRendered = router.subscribe("onRendered", (event) => {
			if (target === undefined || event.toLocation.href !== target) return;
			if (early) early.rendered = true;
			clearAfterTwoFrames();
		});
		window.addEventListener("keydown", keepEarlyKey, true);
		return () => {
			window.removeEventListener("keydown", keepEarlyKey, true);
			offBeforeNavigate();
			offRendered();
			clear();
		};
	}, [router]);
}
