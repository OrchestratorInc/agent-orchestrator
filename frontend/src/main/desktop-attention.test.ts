import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { Attention } from "../shared/attention";
import { createDesktopAttention, IDLE_POLL_MS, IDLE_THRESHOLD_SECONDS, type AttentionWindow } from "./desktop-attention";

function setup() {
	const window = { destroyed: false, visible: true, minimized: false, focused: true };
	const win: AttentionWindow = {
		isDestroyed: () => window.destroyed,
		isVisible: () => window.visible,
		isMinimized: () => window.minimized,
		isFocused: () => window.focused,
	};
	let idleState: "active" | "idle" | "locked" | "unknown" = "active";
	const thresholds: number[] = [];
	const power = Object.assign(new EventEmitter(), {
		getSystemIdleState: (threshold: number) => {
			thresholds.push(threshold);
			return idleState;
		},
	});
	let tick: (() => void) | undefined;
	let interval = 0;
	let cleared = false;
	const changes: Attention[] = [];
	const attention = createDesktopAttention({
		getWindow: () => win,
		powerMonitor: power,
		onChange: (attention) => changes.push(attention),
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
		thresholds,
		setIdle: (state: typeof idleState) => {
			idleState = state;
		},
		tick: () => tick?.(),
		interval: () => interval,
		cleared: () => cleared,
	};
}

describe("desktop attention", () => {
	it("is in the app while the window is focused and the computer is in use", () => {
		const t = setup();
		expect(t.attention.current()).toBe("app");
		expect(t.changes).toEqual(["app"]);
		expect(t.thresholds.at(-1)).toBe(IDLE_THRESHOLD_SECONDS);
	});

	it("is at the computer after blur, minimize or hide and back in the app on focus", () => {
		const t = setup();
		t.window.focused = false;
		t.attention.refresh();
		expect(t.attention.current()).toBe("computer");
		t.window.focused = true;
		t.window.minimized = true;
		t.attention.refresh();
		expect(t.attention.current()).toBe("computer");
		t.window.minimized = false;
		t.window.visible = false;
		t.attention.refresh();
		expect(t.attention.current()).toBe("computer");
		t.window.visible = true;
		t.attention.refresh();
		expect(t.changes).toEqual(["app", "computer", "app"]);
	});

	it("ends when the person stops using the computer, checked on the idle poll", () => {
		const t = setup();
		expect(t.interval()).toBe(IDLE_POLL_MS);
		t.setIdle("idle");
		t.tick();
		expect(t.attention.current()).toBe("away");
		t.setIdle("active");
		t.tick();
		expect(t.changes).toEqual(["app", "away", "app"]);
	});

	it("is away when idle time cannot be read, so the phone keeps its push", () => {
		const t = setup();
		t.setIdle("unknown");
		t.tick();
		expect(t.attention.current()).toBe("away");
	});

	it("ends at once on screen lock and sleep", () => {
		const t = setup();
		t.power.emit("lock-screen");
		expect(t.attention.current()).toBe("away");
		t.power.emit("unlock-screen");
		expect(t.attention.current()).toBe("app");
		t.power.emit("suspend");
		expect(t.attention.current()).toBe("away");
		t.power.emit("resume");
		expect(t.changes).toEqual(["app", "away", "app", "away", "app"]);
	});

	it("is at the computer without a window", () => {
		const t = setup();
		t.window.destroyed = true;
		t.attention.refresh();
		expect(t.attention.current()).toBe("computer");
	});

	it("stops polling and listening when disposed", () => {
		const t = setup();
		t.attention.dispose();
		expect(t.cleared()).toBe(true);
		expect(t.power.listenerCount("lock-screen")).toBe(0);
		expect(t.power.listenerCount("resume")).toBe(0);
	});
});
