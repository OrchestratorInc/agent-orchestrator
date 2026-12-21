import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const telemetry = vi.hoisted(() => ({ shown: vi.fn(), clicked: vi.fn(), dismissed: vi.fn() }));
vi.mock("./nudges/telemetry", () => ({
	reportNudgeShown: telemetry.shown,
	reportNudgeClicked: telemetry.clicked,
	reportNudgeDismissed: telemetry.dismissed,
}));

import {
	ACTIVE_TICK_MS,
	COACHMARK_ACTIVE_MS,
	IDLE_AFTER_MS,
	coachmarkMayShow,
	coachmarkMayStart,
	dismissCoachmark,
	markAgentSwitched,
	markCoachmarkShown,
	readActiveMs,
	resetAgentSwitchCoachmarkForTest,
	startActiveTimeTracker,
	useAgentSwitchCoachmarkStore,
} from "./agent-switch-coachmark";

const store = () => useAgentSwitchCoachmarkStore.getState();
/** A new launch: storage stays, this launch's showing is forgotten. */
const relaunch = () => resetAgentSwitchCoachmarkForTest();
const withActiveTime = (ms: number) => {
	window.localStorage.setItem("ao.activeTime.v1", String(ms));
	relaunch();
};

describe("agent switch coachmark eligibility", () => {
	beforeEach(() => {
		window.localStorage.clear();
		relaunch();
		vi.clearAllMocks();
	});

	it("waits for 30 minutes of active use", () => {
		withActiveTime(COACHMARK_ACTIVE_MS - 1);
		expect(coachmarkMayStart(store())).toBe(false);
		withActiveTime(COACHMARK_ACTIVE_MS);
		expect(coachmarkMayStart(store())).toBe(true);
		expect(coachmarkMayShow(store(), "a")).toBe(true);
	});

	it("never shows to an install that has switched an agent", () => {
		withActiveTime(COACHMARK_ACTIVE_MS);
		markAgentSwitched("s1");
		expect(coachmarkMayShow(store(), "a")).toBe(false);
		relaunch();
		expect(store().switched).toBe(true);
		expect(coachmarkMayShow(store(), "a")).toBe(false);
	});

	it("shows once per install: one surface this launch, none after", () => {
		withActiveTime(COACHMARK_ACTIVE_MS);
		markCoachmarkShown("a", "s1");
		markCoachmarkShown("a", "s1");
		expect(telemetry.shown).toHaveBeenCalledTimes(1);
		expect(coachmarkMayShow(store(), "a")).toBe(true);
		expect(coachmarkMayShow(store(), "b")).toBe(false);
		markCoachmarkShown("b", "s2");
		expect(telemetry.shown).toHaveBeenCalledTimes(1);
		relaunch();
		expect(coachmarkMayShow(store(), "a")).toBe(false);
	});
});

describe("agent switch coachmark dismissal", () => {
	beforeEach(() => {
		window.localStorage.clear();
		withActiveTime(COACHMARK_ACTIVE_MS);
		vi.clearAllMocks();
		markCoachmarkShown("a", "s1");
	});

	it("closing ends it for good", () => {
		dismissCoachmark("close");
		expect(coachmarkMayShow(store(), "a")).toBe(false);
		relaunch();
		expect(store().done).toBe("dismissed");
		expect(telemetry.dismissed).toHaveBeenCalledWith({ kind: "agent_switch", key: "agent_switch" }, "chat", "close");
		expect(telemetry.clicked).not.toHaveBeenCalled();
	});

	it("opening the selector ends it and counts as its action", () => {
		dismissCoachmark("open_selector");
		dismissCoachmark("close");
		expect(coachmarkMayShow(store(), "a")).toBe(false);
		expect(telemetry.dismissed).toHaveBeenCalledTimes(1);
		expect(telemetry.clicked).toHaveBeenCalledWith(expect.anything(), "chat", "open_selector");
	});

	it("switching ends it and reports the switch once, only for a session it was seen in", () => {
		markAgentSwitched("other");
		expect(telemetry.clicked).not.toHaveBeenCalled();
		expect(telemetry.dismissed).toHaveBeenCalledWith(expect.anything(), "chat", "switched");
		markAgentSwitched("s1");
		markAgentSwitched("s1");
		expect(telemetry.clicked).toHaveBeenCalledTimes(1);
		expect(telemetry.clicked).toHaveBeenCalledWith(expect.anything(), "chat", "switch_agent");
		expect(coachmarkMayShow(store(), "a")).toBe(false);
	});

	it("Show me and the time limit end it for good; Show me counts as its action", () => {
		dismissCoachmark("show_me");
		expect(telemetry.dismissed).toHaveBeenCalledWith(expect.anything(), "chat", "show_me");
		expect(telemetry.clicked).toHaveBeenCalledWith(expect.anything(), "chat", "show_me");
		relaunch();
		expect(coachmarkMayShow(store(), "a")).toBe(false);
	});

	it("a switch after opening the selector is still its conversion", () => {
		dismissCoachmark("open_selector");
		markAgentSwitched("s1");
		expect(telemetry.clicked).toHaveBeenCalledWith(expect.anything(), "chat", "switch_agent");
		expect(telemetry.dismissed).toHaveBeenCalledTimes(1);
	});
});

describe("active time", () => {
	let focused = true;
	let stop: () => void = () => {};
	beforeEach(() => {
		window.localStorage.clear();
		relaunch();
		focused = true;
		vi.useFakeTimers();
		vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
	});
	afterEach(() => {
		stop();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("counts focused, recently used time and keeps it across launches", () => {
		stop = startActiveTimeTracker();
		vi.advanceTimersByTime(ACTIVE_TICK_MS * 4);
		expect(readActiveMs()).toBe(ACTIVE_TICK_MS * 4);
		focused = false;
		vi.advanceTimersByTime(ACTIVE_TICK_MS * 4);
		expect(readActiveMs()).toBe(ACTIVE_TICK_MS * 4);
		stop();
		relaunch();
		expect(store().activeMs).toBe(ACTIVE_TICK_MS * 4);
	});

	it("credits only the time since the window became active again", () => {
		stop = startActiveTimeTracker();
		focused = false;
		vi.advanceTimersByTime(ACTIVE_TICK_MS - 1_000);
		focused = true;
		window.dispatchEvent(new Event("focus"));
		vi.advanceTimersByTime(1_000);
		expect(readActiveMs()).toBe(1_000);
	});

	it("keeps counting in memory when storage refuses the write", () => {
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("full"); });
		stop = startActiveTimeTracker();
		vi.advanceTimersByTime(ACTIVE_TICK_MS * 3);
		expect(store().activeMs).toBe(ACTIVE_TICK_MS * 3);
	});

	it("stops for good once the tip can never show", () => {
		stop = startActiveTimeTracker();
		vi.advanceTimersByTime(ACTIVE_TICK_MS);
		markAgentSwitched("s1");
		const tick = store().tick;
		vi.advanceTimersByTime(ACTIVE_TICK_MS * 4);
		expect(store().tick).toBe(tick);
		expect(readActiveMs()).toBe(ACTIVE_TICK_MS);
		// A later launch does not start it at all.
		relaunch();
		stop = startActiveTimeTracker();
		vi.advanceTimersByTime(ACTIVE_TICK_MS * 2);
		expect(readActiveMs()).toBe(ACTIVE_TICK_MS);
	});

	it("stops counting once there is no input for a while", () => {
		stop = startActiveTimeTracker();
		vi.advanceTimersByTime(IDLE_AFTER_MS + ACTIVE_TICK_MS * 4);
		const idle = readActiveMs();
		expect(idle).toBeLessThan(IDLE_AFTER_MS + ACTIVE_TICK_MS);
		window.dispatchEvent(new Event("keydown"));
		vi.advanceTimersByTime(ACTIVE_TICK_MS);
		expect(readActiveMs()).toBe(idle + ACTIVE_TICK_MS);
	});
});
