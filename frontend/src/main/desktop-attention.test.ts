import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { createDesktopAttention, IDLE_POLL_MS, IDLE_THRESHOLD_SECONDS, PRESENT_IDLE_THRESHOLD_SECONDS, type AttentionWindow } from "./desktop-attention";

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
	const presentChanges: boolean[] = [];
	const attention = createDesktopAttention({
		getWindow: () => win,
		powerMonitor: power,
		onChange: (attended) => changes.push(attended),
		onPresentChange: (present) => presentChanges.push(present),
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
		presentChanges,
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

	it("is present while the window is shown, focused or not, and ends on minimize or hide", () => {
		const t = setup();
		expect(t.attention.present()).toBe(true);
		t.window.focused = false;
		t.attention.refresh();
		expect(t.attention.present()).toBe(true);
		t.window.minimized = true;
		t.attention.refresh();
		expect(t.attention.present()).toBe(false);
		t.window.minimized = false;
		t.attention.refresh();
		t.window.visible = false;
		t.attention.refresh();
		expect(t.attention.present()).toBe(false);
		expect(t.presentChanges).toEqual([true, false, true, false]);
	});

	it("stays present for longer without input than attention does", () => {
		const t = setup();
		t.setIdleSeconds(IDLE_THRESHOLD_SECONDS + 60);
		t.tick();
		expect(t.attention.attended()).toBe(false);
		expect(t.attention.present()).toBe(true);
		t.setIdleSeconds(PRESENT_IDLE_THRESHOLD_SECONDS);
		t.tick();
		expect(t.attention.present()).toBe(false);
		t.setIdleSeconds(0);
		t.tick();
		expect(t.presentChanges).toEqual([true, false, true]);
		expect(t.changes).toEqual([true, false, true]);
	});

	it("is present when idle time cannot be read, and not on screen lock or sleep", () => {
		const t = setup();
		t.setIdle("unknown");
		t.tick();
		expect(t.attention.present()).toBe(true);
		t.power.emit("lock-screen");
		expect(t.attention.present()).toBe(false);
		t.power.emit("unlock-screen");
		t.power.emit("suspend");
		expect(t.attention.present()).toBe(false);
		t.power.emit("resume");
		expect(t.presentChanges).toEqual([true, false, true, false, true]);
	});

	it("stops polling and listening when disposed", () => {
		const t = setup();
		t.attention.dispose();
		expect(t.cleared()).toBe(true);
		expect(t.power.listenerCount("lock-screen")).toBe(0);
		expect(t.power.listenerCount("resume")).toBe(0);
	});
});
