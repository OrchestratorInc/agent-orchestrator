// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
	DAEMON_AUTO_RESTART_MAX_ATTEMPTS,
	DAEMON_AUTO_RESTART_WINDOW_MS,
	daemonExitWasUngraceful,
	daemonOutputIndicatesRequestedStop,
	planDaemonAutoRestart,
} from "./daemon-auto-restart";

describe("daemonExitWasUngraceful", () => {
	it("treats our own left-behind run-file as a crash", () => {
		expect(
			daemonExitWasUngraceful({ runFilePresent: true, runFilePid: 42, childPid: 42, code: 1, signal: null }),
		).toBe(true);
	});

	it("does not blame a successor's run-file (different PID) on our exit", () => {
		expect(
			daemonExitWasUngraceful({ runFilePresent: true, runFilePid: 99, childPid: 42, code: 0, signal: null }),
		).toBe(false);
	});

	it("treats a non-zero exit without a run-file as ungraceful", () => {
		expect(
			daemonExitWasUngraceful({ runFilePresent: false, runFilePid: null, childPid: 42, code: 1, signal: null }),
		).toBe(true);
	});

	it("treats the requested-shutdown timeout exit code as intentional without output", () => {
		expect(daemonExitWasUngraceful({ runFilePresent: false, runFilePid: null, childPid: 42, code: 76, signal: null })).toBe(false);
	});

	it("treats a clean zero exit without a run-file as a stop", () => {
		expect(
			daemonExitWasUngraceful({ runFilePresent: false, runFilePid: null, childPid: 42, code: 0, signal: null }),
		).toBe(false);
	});

	// Regression: `ao stop` with the desktop app attached outlives the 10s drain
	// deadline (the app holds the /events SSE stream), so the daemon force-closes
	// and exits non-zero AFTER removing the run-file. An intentional stop must not
	// be respawned.
	it("treats an intentional non-zero stop without a run-file as a stop", () => {
		expect(
			daemonExitWasUngraceful({
				runFilePresent: false,
				runFilePid: null,
				childPid: 42,
				code: 1,
				signal: null,
				intentionalStop: true,
			}),
		).toBe(false);
	});

	it("does not respawn when another daemon is already running", () => {
		expect(
			daemonExitWasUngraceful({
				runFilePresent: false,
				runFilePid: null,
				childPid: 42,
				code: 1,
				signal: null,
				anotherDaemonRunning: true,
			}),
		).toBe(false);
	});

	it("treats a missing run-file plus a terminating signal as a crash", () => {
		expect(
			daemonExitWasUngraceful({ runFilePresent: false, runFilePid: null, childPid: 42, code: null, signal: "SIGKILL" }),
		).toBe(true);
	});

	it("does not attribute an unparseable run-file to our crash on a clean exit", () => {
		expect(
			daemonExitWasUngraceful({ runFilePresent: true, runFilePid: null, childPid: 42, code: 0, signal: null }),
		).toBe(false);
	});

	it("treats an unknown child PID with no signal as a deliberate stop", () => {
		expect(
			daemonExitWasUngraceful({ runFilePresent: true, runFilePid: 42, childPid: null, code: 1, signal: null }),
		).toBe(false);
	});
});

describe("daemonOutputIndicatesRequestedStop", () => {
	it("detects HTTP shutdown and drain-timeout markers", () => {
		expect(daemonOutputIndicatesRequestedStop('msg="shutdown requested over HTTP" timeout=10s\n')).toBe(true);
		expect(daemonOutputIndicatesRequestedStop("Error: graceful shutdown exceeded 10s: context deadline exceeded\n")).toBe(true);
	});

	it("does not match listener or crash output", () => {
		expect(daemonOutputIndicatesRequestedStop("acceptex: The I/O operation has been aborted\n")).toBe(false);
		expect(daemonOutputIndicatesRequestedStop(undefined)).toBe(false);
	});
});

describe("planDaemonAutoRestart", () => {
	it("schedules the first restart with the base delay", () => {
		const { plan, recentExits } = planDaemonAutoRestart([], 0);

		expect(plan).toEqual({ action: "restart", attempt: 1, delayMs: 1_000 });
		expect(recentExits).toEqual([0]);
	});

	it("doubles the delay for each successive exit inside the window", () => {
		const delays: number[] = [];
		let recent: number[] = [];
		for (let i = 0; i < 5; i += 1) {
			const { plan, recentExits } = planDaemonAutoRestart(recent, i);
			if (plan.action === "restart") delays.push(plan.delayMs);
			recent = recentExits;
		}

		expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
	});

	it("caps the backoff delay instead of doubling past the maximum", () => {
		const now = 0;
		const { plan } = planDaemonAutoRestart([now, now, now, now, now], now);

		expect(plan).toEqual({ action: "restart", attempt: 6, delayMs: 30_000 });
	});

	it(`gives up after ${DAEMON_AUTO_RESTART_MAX_ATTEMPTS} exits inside the window`, () => {
		let recent: number[] = [];
		let last: ReturnType<typeof planDaemonAutoRestart>["plan"] | null = null;
		for (let i = 0; i < DAEMON_AUTO_RESTART_MAX_ATTEMPTS + 1; i += 1) {
			const { plan, recentExits } = planDaemonAutoRestart(recent, i);
			recent = recentExits;
			last = plan;
		}

		expect(last).toEqual({ action: "give_up" });
		expect(recent).toHaveLength(DAEMON_AUTO_RESTART_MAX_ATTEMPTS);
	});

	it("ages out exits older than the window so retries resume", () => {
		const stale = Array.from({ length: DAEMON_AUTO_RESTART_MAX_ATTEMPTS }, (_, i) => i);
		const now = DAEMON_AUTO_RESTART_WINDOW_MS + DAEMON_AUTO_RESTART_MAX_ATTEMPTS + 1;

		const { plan, recentExits } = planDaemonAutoRestart(stale, now);

		expect(plan).toEqual({ action: "restart", attempt: 1, delayMs: 1_000 });
		expect(recentExits).toEqual([now]);
	});
});
