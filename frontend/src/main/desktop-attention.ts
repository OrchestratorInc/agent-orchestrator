/**
 * Whether the person is using the desktop app right now ("attended"), so the
 * daemons it is connected to can hold back phone pushes the desktop already
 * shows them.
 *
 * Attended means all of: the main window is visible, not minimized and focused;
 * the computer has had keyboard or mouse input within IDLE_THRESHOLD_SECONDS;
 * and the screen is not locked and the machine is not asleep. A focused window
 * on a computer nobody is at must not keep the phone quiet, hence the idle and
 * lock checks.
 *
 * Presence is looser and has three levels. "away": nobody can see the app
 * (the window is hidden or minimized, the screen is locked or the machine is
 * asleep). "idle": the window is shown, focused or not, but there was no input
 * within PRESENT_IDLE_THRESHOLD_SECONDS; someone may be watching a long run.
 * "active": shown, with recent input. Away stops reading Cloud data on timers;
 * idle slows it down.
 */

/** Seconds without input after which the person counts as away. */
export const IDLE_THRESHOLD_SECONDS = 120;
/** Seconds without input after which a shown window counts as idle. */
export const PRESENT_IDLE_THRESHOLD_SECONDS = 600;
/** How often idle state is polled: Electron has no event for it. */
export const IDLE_POLL_MS = 15_000;

export type DesktopPresence = "active" | "idle" | "away";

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
	onChange: (attended: boolean) => void;
	/** Called with each change of presence(), never twice in a row with the same value. */
	onPresenceChange?: (presence: DesktopPresence) => void;
	setInterval?: (callback: () => void, ms: number) => unknown;
	clearInterval?: (handle: unknown) => void;
};

export type DesktopAttention = {
	/** Whether the person is using the app now. */
	attended(): boolean;
	/** Whether someone can see the app now, and whether they used the computer lately. */
	presence(): DesktopPresence;
	/** Re-read the window and idle state; call on window focus, blur, show, hide, minimize and restore. */
	refresh(): void;
	/**
	 * The person is at this window: call when it gains focus or gets input. An
	 * unlock or resume that was never announced is made up for here, so nothing
	 * stays paused until a restart.
	 */
	personReturned(): void;
	dispose(): void;
};

export function createDesktopAttention(deps: DesktopAttentionDeps): DesktopAttention {
	let locked = false;
	let asleep = false;
	let current = false;
	let presenceNow: DesktopPresence = "away";

	const computePresence = (): DesktopPresence => {
		if (locked || asleep) return "away";
		const window = deps.getWindow();
		if (!window || window.isDestroyed() || !window.isVisible() || window.isMinimized()) return "away";
		const state = deps.powerMonitor.getSystemIdleState(PRESENT_IDLE_THRESHOLD_SECONDS);
		if (state === "locked") return "away";
		// Where idle time cannot be read ("unknown") someone may be using the
		// app, so it counts as active.
		return state === "idle" ? "idle" : "active";
	};

	const compute = (): boolean => {
		if (locked || asleep) return false;
		const window = deps.getWindow();
		if (!window || window.isDestroyed() || !window.isVisible() || window.isMinimized() || !window.isFocused()) return false;
		// Only proof of recent input counts. Where idle time cannot be read
		// ("unknown", on some Linux desktops) a focused window on an empty desk
		// would otherwise keep the phone quiet, so the phone gets its push there.
		return deps.powerMonitor.getSystemIdleState(IDLE_THRESHOLD_SECONDS) === "active";
	};

	const refresh = () => {
		const nextPresence = computePresence();
		if (nextPresence !== presenceNow) {
			presenceNow = nextPresence;
			deps.onPresenceChange?.(nextPresence);
		}
		const next = compute();
		if (next === current) return;
		current = next;
		deps.onChange(next);
	};

	const onLock = () => { locked = true; refresh(); };
	// Nobody unlocks a sleeping machine, so an unlock also ends a sleep whose end was never announced.
	const onUnlock = () => { locked = false; asleep = false; refresh(); };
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
		attended: () => current,
		presence: () => presenceNow,
		refresh,
		personReturned: () => {
			if (!locked && !asleep) return;
			locked = false;
			asleep = false;
			refresh();
		},
		dispose: () => {
			stopTimer(timer);
			deps.powerMonitor.off("lock-screen", onLock);
			deps.powerMonitor.off("unlock-screen", onUnlock);
			deps.powerMonitor.off("suspend", onSuspend);
			deps.powerMonitor.off("resume", onResume);
		},
	};
}
