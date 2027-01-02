/**
 * Where the person is right now, so the daemons this desktop is connected to
 * can hold back phone pushes it already shows them.
 *
 * They are at the computer ("computer") when it has had keyboard or mouse input
 * within IDLE_THRESHOLD_SECONDS, the screen is not locked and the machine is not
 * asleep, and using Orchestrator ("app") when its main window is also visible,
 * not minimized and focused. A focused window on a computer nobody is at must
 * not keep the phone quiet, hence the idle and lock checks.
 */

import type { Attention } from "../shared/attention";

/** Seconds without input after which the person counts as away. */
export const IDLE_THRESHOLD_SECONDS = 120;
/** How often idle state is polled: Electron has no event for it. */
export const IDLE_POLL_MS = 15_000;

export type AttentionWindow = {
	isDestroyed(): boolean;
	isVisible(): boolean;
	isMinimized(): boolean;
	isFocused(): boolean;
};

/** The slice of Electron's powerMonitor this module reads. */
export type AttentionPowerMonitor = {
	getSystemIdleState(idleThreshold: number): "active" | "idle" | "locked" | "unknown";
	on(event: "lock-screen" | "unlock-screen" | "suspend" | "resume", listener: () => void): unknown;
	off(event: "lock-screen" | "unlock-screen" | "suspend" | "resume", listener: () => void): unknown;
};

export type DesktopAttentionDeps = {
	getWindow: () => AttentionWindow | null;
	powerMonitor: AttentionPowerMonitor;
	/** Called with each change, never twice in a row with the same value. */
	onChange: (attention: Attention) => void;
	setInterval?: (callback: () => void, ms: number) => unknown;
	clearInterval?: (handle: unknown) => void;
};

export type DesktopAttention = {
	current(): Attention;
	/** Re-read the window and idle state; call on window focus, blur, show, hide, minimize and restore. */
	refresh(): void;
	dispose(): void;
};

export function createDesktopAttention(deps: DesktopAttentionDeps): DesktopAttention {
	let locked = false;
	let asleep = false;
	let current: Attention = "away";

	const compute = (): Attention => {
		// Only proof of recent input counts. Where idle time cannot be read
		// ("unknown", on some Linux desktops) a focused window on an empty desk
		// would otherwise keep the phone quiet, so the phone gets its push there.
		if (locked || asleep || deps.powerMonitor.getSystemIdleState(IDLE_THRESHOLD_SECONDS) !== "active") return "away";
		const window = deps.getWindow();
		return window && !window.isDestroyed() && window.isVisible() && !window.isMinimized() && window.isFocused() ? "app" : "computer";
	};

	const refresh = () => {
		const next = compute();
		if (next === current) return;
		current = next;
		deps.onChange(next);
	};

	const onLock = () => { locked = true; refresh(); };
	const onUnlock = () => { locked = false; refresh(); };
	const onSuspend = () => { asleep = true; refresh(); };
	const onResume = () => { asleep = false; refresh(); };
	deps.powerMonitor.on("lock-screen", onLock);
	deps.powerMonitor.on("unlock-screen", onUnlock);
	deps.powerMonitor.on("suspend", onSuspend);
	deps.powerMonitor.on("resume", onResume);
	const startTimer = deps.setInterval ?? ((callback, ms) => setInterval(callback, ms));
	const stopTimer = deps.clearInterval ?? ((handle) => clearInterval(handle as ReturnType<typeof setInterval>));
	const timer = startTimer(refresh, IDLE_POLL_MS);
	refresh();

	return {
		current: () => current,
		refresh,
		dispose: () => {
			stopTimer(timer);
			deps.powerMonitor.off("lock-screen", onLock);
			deps.powerMonitor.off("unlock-screen", onUnlock);
			deps.powerMonitor.off("suspend", onSuspend);
			deps.powerMonitor.off("resume", onResume);
		},
	};
}
