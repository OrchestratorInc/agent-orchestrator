/**
 * The one-time coachmark that teaches switching a chat's agent from the
 * composer's agent/model selector. Everything is kept on this computer
 * (localStorage, under Electron's userData in ~/.ao), so "once" is once per
 * install:
 *
 * - Active time: foreground, focused, recently used time, summed across
 *   launches (not wall clock since install).
 * - The switch signal: set by every agent switch this install makes (chat,
 *   terminal, Cloud) and by any switch a chat's own history shows when it is
 *   opened. Nothing install-wide recorded switches before this, so this is it.
 * - The coachmark's own state: once shown it never starts again; once
 *   dismissed (closed, selector opened, agent switched) it is gone for good.
 */

import { create } from "zustand";
import { reportNudgeClicked, reportNudgeDismissed, reportNudgeShown } from "./nudges/telemetry";
import type { AgentSwitchNudge } from "./nudges/rules";
import { skipIntroScreens } from "./skip-intro-screens";

const ACTIVE_KEY = "ao.activeTime.v1";
const SWITCHED_KEY = "ao.agentSwitch.used.v1";
const COACHMARK_KEY = "ao.agentSwitchCoachmark.v1";

/** Active use before the coachmark may show. */
export const COACHMARK_ACTIVE_MS = 30 * 60_000;
/** How often active time is counted (and the coachmark's gates read again). */
export const ACTIVE_TICK_MS = 15_000;
/** No input for this long and the app is open but not in use. */
export const IDLE_AFTER_MS = 5 * 60_000;

const NUDGE: AgentSwitchNudge = { kind: "agent_switch", key: "agent_switch" };

/** How long the tip stays up (while not hovered or focused) before it goes away for good. */
export const COACHMARK_SHOW_MS = 5_000;

export type CoachmarkDismissal = "close" | "open_selector" | "switched" | "timeout" | "show_me";

function storage(): Pick<Storage, "getItem" | "setItem"> | undefined {
	try {
		return window.localStorage;
	} catch {
		return undefined;
	}
}

function read(key: string): string | null {
	try {
		return storage()?.getItem(key) ?? null;
	} catch {
		return null;
	}
}

function write(key: string, value: string): void {
	try {
		storage()?.setItem(key, value);
	} catch {
		// Best effort: without storage the state holds until the app restarts.
	}
}

export function readActiveMs(): number {
	const value = Number(read(ACTIVE_KEY));
	return Number.isFinite(value) && value > 0 ? value : 0;
}

interface CoachmarkState {
	/** Active ms so far (this install). */
	activeMs: number;
	/** Bumped every tick, so gates read from the page (dialogs, visibility) are read again. */
	tick: number;
	/** This install has switched an agent. */
	switched: boolean;
	/** "shown": started once already; "dismissed": gone for good. */
	done?: "shown" | "dismissed";
	/** The chat surface showing it this launch; no other may. */
	owner?: string;
	/** Sessions it was seen in this launch, for the switched-after-seeing event. */
	seenIn: string[];
	/** Sessions whose switch after seeing it was already reported. */
	reportedSwitchIn: string[];
}

function loadState(): Pick<CoachmarkState, "activeMs" | "switched" | "done"> {
	const done = read(COACHMARK_KEY);
	return {
		activeMs: readActiveMs(),
		switched: read(SWITCHED_KEY) === "1",
		done: done === "shown" || done === "dismissed" ? done : undefined,
	};
}

export const useAgentSwitchCoachmarkStore = create<CoachmarkState>(() => ({ ...loadState(), tick: 0, seenIn: [], reportedSwitchIn: [] }));

/**
 * May it start now: never switched, not started before, enough active use.
 * Pure, the eligibility rule the tests pin.
 */
export function coachmarkMayStart(state: Pick<CoachmarkState, "switched" | "done" | "activeMs">): boolean {
	return !state.switched && state.done === undefined && state.activeMs >= COACHMARK_ACTIVE_MS;
}

/** May this surface show it: it started here this launch and nothing ended it, or it may start. */
export function coachmarkMayShow(state: Pick<CoachmarkState, "switched" | "done" | "activeMs" | "owner">, owner: string): boolean {
	if (skipIntroScreens || state.switched || state.done === "dismissed") return false;
	if (state.done === "shown") return state.owner === owner;
	return coachmarkMayStart(state) && (state.owner === undefined || state.owner === owner);
}

/** Records the start of its one showing, for this surface and session. */
export function markCoachmarkShown(owner: string, sessionId: string): void {
	const state = useAgentSwitchCoachmarkStore.getState();
	const seenIn = state.seenIn.includes(sessionId) ? state.seenIn : [...state.seenIn, sessionId];
	if (state.done === "shown" && state.owner === owner) {
		useAgentSwitchCoachmarkStore.setState({ seenIn });
		return;
	}
	if (!coachmarkMayShow(state, owner)) return;
	write(COACHMARK_KEY, "shown");
	useAgentSwitchCoachmarkStore.setState({ done: "shown", owner, seenIn });
	reportNudgeShown(NUDGE, "chat");
}

/** Ends it for good. Opening the selector or Show me is also reported as the coachmark's action. */
export function dismissCoachmark(reason: CoachmarkDismissal): void {
	const state = useAgentSwitchCoachmarkStore.getState();
	if (state.done === "dismissed") return;
	write(COACHMARK_KEY, "dismissed");
	useAgentSwitchCoachmarkStore.setState({ done: "dismissed" });
	reportNudgeDismissed(NUDGE, "chat", reason);
	if (reason === "open_selector" || reason === "show_me") reportNudgeClicked(NUDGE, "chat", reason);
}

/**
 * Records that this install switched an agent (sessionId: the session that
 * switched). A switch in a session where the coachmark was seen this launch is
 * reported once as its conversion, and a coachmark still up is dismissed.
 */
export function markAgentSwitched(sessionId?: string): void {
	const state = useAgentSwitchCoachmarkStore.getState();
	if (sessionId && state.seenIn.includes(sessionId) && !state.reportedSwitchIn.includes(sessionId)) {
		useAgentSwitchCoachmarkStore.setState({ reportedSwitchIn: [...state.reportedSwitchIn, sessionId] });
		reportNudgeClicked(NUDGE, "chat", "switch_agent");
	}
	if (state.done === "shown") dismissCoachmark("switched");
	if (state.switched) return;
	write(SWITCHED_KEY, "1");
	useAgentSwitchCoachmarkStore.setState({ switched: true });
}

/**
 * Counts active time: each tick credits the time since the window last became
 * active (focused, visible, with input within IDLE_AFTER_MS) or since the last
 * tick, whichever is later, so time spent unfocused or idle never counts. Only
 * one window has focus at a time, so windows never double count. It stops for
 * good once the tip can never show. Returns a stop.
 */
export function startActiveTimeTracker(target: Window = window): () => void {
	// Once the tip can never show (this install switched, or it was dismissed), nothing needs the time.
	const finished = () => {
		const state = useAgentSwitchCoachmarkStore.getState();
		return state.switched || state.done === "dismissed";
	};
	if (finished()) return () => {};
	let lastInput = Date.now();
	let lastTick = Date.now();
	// When the window last became active: focused, shown, or used again after going idle.
	let activeFrom = Date.now();
	const onInput = () => {
		const now = Date.now();
		if (now - lastInput >= IDLE_AFTER_MS) activeFrom = now;
		lastInput = now;
	};
	const onActive = () => { activeFrom = Date.now(); };
	const onVisibility = () => { if (target.document.visibilityState === "visible") onActive(); };
	const events = ["pointerdown", "pointermove", "keydown", "wheel"] as const;
	for (const name of events) target.addEventListener(name, onInput, { capture: true, passive: true });
	target.addEventListener("focus", onActive);
	target.document.addEventListener("visibilitychange", onVisibility);
	const timer = target.setInterval(() => {
		if (finished()) {
			stop();
			return;
		}
		const now = Date.now();
		const elapsed = Math.min(now - Math.max(lastTick, activeFrom), ACTIVE_TICK_MS * 2);
		lastTick = now;
		const doc = target.document;
		const active = doc.visibilityState === "visible" && doc.hasFocus() && now - lastInput < IDLE_AFTER_MS;
		const state = useAgentSwitchCoachmarkStore.getState();
		// ponytail: counting stops at the coachmark's threshold, its only reader; raise it if another needs more.
		if (active && elapsed > 0 && state.activeMs < COACHMARK_ACTIVE_MS) {
			// The larger of storage (another window's time) and this window's own count,
			// so neither is written over and a failed write still keeps counting here.
			const activeMs = Math.max(readActiveMs(), state.activeMs) + elapsed;
			write(ACTIVE_KEY, String(activeMs));
			useAgentSwitchCoachmarkStore.setState({ activeMs, tick: state.tick + 1 });
			return;
		}
		useAgentSwitchCoachmarkStore.setState({ tick: state.tick + 1 });
	}, ACTIVE_TICK_MS);
	const stop = () => {
		target.clearInterval(timer);
		for (const name of events) target.removeEventListener(name, onInput, { capture: true });
		target.removeEventListener("focus", onActive);
		target.document.removeEventListener("visibilitychange", onVisibility);
	};
	return stop;
}

// Another window's switch, dismissal or time shows here at once.
if (typeof window !== "undefined") {
	window.addEventListener("storage", (event) => {
		if (event.key === null || event.key === SWITCHED_KEY || event.key === COACHMARK_KEY || event.key === ACTIVE_KEY) {
			useAgentSwitchCoachmarkStore.setState(loadState());
		}
	});
}

/** Test seam: reads storage again and forgets this launch's showing. */
export function resetAgentSwitchCoachmarkForTest(): void {
	useAgentSwitchCoachmarkStore.setState({ ...loadState(), tick: 0, owner: undefined, seenIn: [], reportedSwitchIn: [] }, true);
}
