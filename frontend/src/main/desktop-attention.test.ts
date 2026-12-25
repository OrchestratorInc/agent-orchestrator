import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { createDesktopAttention, IDLE_POLL_MS, IDLE_THRESHOLD_SECONDS, PRESENT_IDLE_THRESHOLD_SECONDS, type AttentionWindow, type DesktopPresence } from "./desktop-attention";

function setup() {
	const window = { destroyed: false, visible: true, minimized: false, focused: true };
	const win: AttentionWindow = {
		isDestroyed: () => window.destroyed,
		isVisible: () => window.visible,
		isMinimized: () => window.minimized,
		isFocused: () => window.focused,
	};
	let idleState: "active" | "idle" | "locked" | "unknown" = "active";
	// When set, the state follows the threshold asked about, as Electron's does.
	let idleSeconds: number | undefined;
	const thresholds: number[] = [];
	const power = Object.assign(new EventEmitter(), {
		getSystemIdleState: (threshold: number) => {
			thresholds.push(threshold);
			if (idleSeconds !== undefined) return idleSeconds >= threshold ? "idle" : "active";
			return idleState;
		},
	});
	let tick: (() => void) | undefined;
	let interval = 0;
	let cleared = false;
	const changes: boolean[] = [];
	const presenceChanges: DesktopPresence[] = [];
	const attention = createDesktopAttention({
		getWindow: () => win,
		powerMonitor: power,
		onChange: (attended) => changes.push(attended),
		onPresenceChange: (presence) => presenceChanges.push(presence),
		setInterval: (callback, ms) => {
			tick = callback;
			interval = ms;
			return 1;
		},
		clearInterval: () => {
			cleared = true;
		},
	});
	return {
		attention,
		window,
		power,
		changes,
		presenceChanges,
		thresholds,
		setIdle: (state: typeof idleState) => {
			idleState = state;
			idleSeconds = undefined;
		},
		setIdleSeconds: (seconds: number) => {
			idleSeconds = seconds;
		},
		tick: () => tick?.(),
		interval: () => interval,
		cleared: () => cleared,
	};
}

describe("desktop attention", () => {
	it("is attended while the window is focused and the computer is in use", () => {
		const t = setup();
		expect(t.attention.attended()).toBe(true);
		expect(t.changes).toEqual([true]);
		expect(t.thresholds.at(-1)).toBe(IDLE_THRESHOLD_SECONDS);
	});

	it("ends on blur, minimize or hide and comes back on focus", () => {
		const t = setup();
		t.window.focused = false;
		t.attention.refresh();
		expect(t.attention.attended()).toBe(false);
		t.window.focused = true;
		t.window.minimized = true;
		t.attention.refresh();
		expect(t.attention.attended()).toBe(false);
		t.window.minimized = false;
		t.window.visible = false;
		t.attention.refresh();
		expect(t.attention.attended()).toBe(false);
		t.window.visible = true;
		t.attention.refresh();
		expect(t.changes).toEqual([true, false, true]);
	});

	it("ends when the person stops using the computer, checked on the idle poll", () => {
		const t = setup();
		expect(t.interval()).toBe(IDLE_POLL_MS);
		t.setIdle("idle");
		t.tick();
		expect(t.attention.attended()).toBe(false);
		t.setIdle("active");
		t.tick();
		expect(t.changes).toEqual([true, false, true]);
	});

	it("is not attended when idle time cannot be read, so the phone keeps its push", () => {
		const t = setup();
		t.setIdle("unknown");
		t.tick();
		expect(t.attention.attended()).toBe(false);
	});

	it("ends at once on screen lock and sleep", () => {
		const t = setup();
		t.power.emit("lock-screen");
		expect(t.attention.attended()).toBe(false);
		t.power.emit("unlock-screen");
		expect(t.attention.attended()).toBe(true);
		t.power.emit("suspend");
		expect(t.attention.attended()).toBe(false);
		t.power.emit("resume");
		expect(t.changes).toEqual([true, false, true, false, true]);
	});

	it("is not attended without a window", () => {
		const t = setup();
		t.window.destroyed = true;
		t.attention.refresh();
		expect(t.attention.attended()).toBe(false);
	});

	it("is active while the window is shown, focused or not, and away on minimize or hide", () => {
		const t = setup();
		expect(t.attention.presence()).toBe("active");
		t.window.focused = false;
		t.attention.refresh();
		expect(t.attention.presence()).toBe("active");
		t.window.minimized = true;
		t.attention.refresh();
		expect(t.attention.presence()).toBe("away");
		t.window.minimized = false;
		t.attention.refresh();
		t.window.visible = false;
		t.attention.refresh();
		expect(t.attention.presence()).toBe("away");
		expect(t.presenceChanges).toEqual(["active", "away", "active", "away"]);
	});

	it("turns idle, not away, after longer without input than attention allows", () => {
		const t = setup();
		t.setIdleSeconds(IDLE_THRESHOLD_SECONDS + 60);
		t.tick();
		expect(t.attention.attended()).toBe(false);
		expect(t.attention.presence()).toBe("active");
		t.setIdleSeconds(PRESENT_IDLE_THRESHOLD_SECONDS);
		t.tick();
		expect(t.attention.presence()).toBe("idle");
		// Hidden while idle is away.
		t.window.visible = false;
		t.attention.refresh();
		expect(t.attention.presence()).toBe("away");
		t.window.visible = true;
		t.setIdleSeconds(0);
		t.tick();
		expect(t.presenceChanges).toEqual(["active", "idle", "away", "active"]);
		expect(t.changes).toEqual([true, false, true]);
	});

	it("is active when idle time cannot be read, and away on screen lock or sleep", () => {
		const t = setup();
		t.setIdle("unknown");
		t.tick();
		expect(t.attention.presence()).toBe("active");
		t.power.emit("lock-screen");
		expect(t.attention.presence()).toBe("away");
		t.power.emit("unlock-screen");
		t.power.emit("suspend");
		expect(t.attention.presence()).toBe("away");
		t.power.emit("resume");
		t.setIdle("locked");
		t.tick();
		expect(t.attention.presence()).toBe("away");
		expect(t.presenceChanges).toEqual(["active", "away", "active", "away", "active", "away"]);
	});

	it("counts someone as back on focus or input when the unlock or the resume was never announced", () => {
		for (const event of ["lock-screen", "suspend"]) {
			const t = setup();
			t.power.emit(event);
			// The idle poll alone proves nothing: a locked screen can look the same.
			t.tick();
			expect(t.attention.presence()).toBe("away");
			t.attention.personReturned();
			expect([t.attention.presence(), t.attention.attended()]).toEqual(["active", true]);
			expect(t.presenceChanges).toEqual(["active", "away", "active"]);
			// The next lock counts again.
			t.power.emit("lock-screen");
			expect(t.attention.presence()).toBe("away");
		}
	});

	it("stays away on focus or input while the system says the screen is locked", () => {
		const t = setup();
		t.power.emit("lock-screen");
		t.setIdle("locked");
		t.attention.personReturned();
		expect(t.attention.presence()).toBe("away");
	});

	it("ends a sleep whose resume was never announced on unlock", () => {
		const t = setup();
		t.power.emit("suspend");
		t.power.emit("lock-screen");
		t.power.emit("unlock-screen");
		expect(t.attention.presence()).toBe("active");
	});

	it("stops polling and listening when disposed", () => {
		const t = setup();
		t.attention.dispose();
		expect(t.cleared()).toBe(true);
		expect(t.power.listenerCount("lock-screen")).toBe(0);
		expect(t.power.listenerCount("resume")).toBe(0);
	});
});
