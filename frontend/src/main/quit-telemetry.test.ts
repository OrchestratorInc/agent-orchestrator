import { describe, expect, it, vi } from "vitest";
import type { TelemetryBootstrap } from "../shared/telemetry";
import { buildQuitEvent, createQuitTelemetry, QUIT_EVENT_HOLD_MS, quitEventDenied, type QuitProperties } from "./quit-telemetry";

const bootstrap: TelemetryBootstrap = {
	distinctId: "ins_1",
	installId: "ins_1",
	appVersion: "0.12.0-nightly.3",
	platform: "darwin",
	disabledEvents: [],
	eventsEnabled: true,
	consentGeneration: "g",
	experimentCohort: 7,
	firstAppVersion: "0.11.0",
	installTimestampMs: 0,
	install: { arch: "arm64", installSource: "dmg", isCi: false, isContainer: false },
};

function tracker(send = vi.fn(async (_p: QuitProperties) => {}), flushDaemon = vi.fn(async () => {})) {
	let now = 1_000;
	const t = createQuitTelemetry({ launchedAtMs: 0, now: () => now, send, flushDaemon });
	return { t, send, flushDaemon, setNow: (n: number) => (now = n) };
}

describe("quit telemetry", () => {
	it("sends one event per attempt with the first method and the confirm answer", async () => {
		const { t, send, flushDaemon } = tracker();
		t.begin("cmd_q");
		t.confirmShown();
		t.confirmAnswer("second_cmd_q");
		t.begin("window_close");
		await t.finish("quit");
		await t.finish("quit");
		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith({ method: "cmd_q", result: "quit", confirm_shown: true, confirm_answer: "second_cmd_q", open_ms: 1_000 });
		expect(flushDaemon).toHaveBeenCalledWith("cmd_q", "quit");
	});

	it("records no answer when no dialog was shown", async () => {
		const { t, send } = tracker();
		t.begin("tray_quit_completely");
		t.confirmAnswer("quit");
		await t.finish("hidden_to_tray");
		expect(send.mock.calls[0][0]).toEqual({ method: "tray_quit_completely", result: "hidden_to_tray", confirm_shown: false, open_ms: 1_000 });
	});

	it("never holds a quit longer than the cap", async () => {
		vi.useFakeTimers();
		try {
			const { t } = tracker(vi.fn(() => new Promise<void>(() => {})), vi.fn(() => new Promise<void>(() => {})));
			t.begin("cmd_q");
			let released = false;
			void t.finish("quit").then(() => (released = true));
			await vi.advanceTimersByTimeAsync(QUIT_EVENT_HOLD_MS - 1);
			expect(released).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(released).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("tells the daemon about a hide, and nothing about a cancelled attempt", async () => {
		const { t, send, flushDaemon } = tracker();
		t.begin("window_close");
		await t.finish("hidden_to_tray");
		expect(flushDaemon).toHaveBeenCalledWith("window_close", "hidden_to_tray");
		t.begin("cmd_q");
		t.confirmShown();
		t.confirmAnswer("cancel");
		await t.finish("cancelled");
		expect(flushDaemon).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledTimes(2);
	});

	it("finish without an attempt sends nothing", async () => {
		const { t, send } = tracker();
		await t.finish("cancelled");
		expect(send).not.toHaveBeenCalled();
	});
});

describe("buildQuitEvent", () => {
	const props: QuitProperties = { method: "cmd_q", result: "quit", confirm_shown: false, open_ms: 5 };

	it("carries the desktop context and the quit properties", () => {
		const event = buildQuitEvent(bootstrap, "phc_key", props, 2 * 86_400_000);
		expect(event?.event).toBe("ao.app.quit_requested");
		expect(event?.properties).toMatchObject({
			token: "phc_key", distinct_id: "ins_1", install_id: "ins_1", client: "desktop", app_version: "0.12.0-nightly.3",
			version_channel: "nightly", experiment_cohort: 7, first_app_version: "0.11.0", days_since_install: 2, arch: "arm64", $process_person_profile: false,
			method: "cmd_q", result: "quit",
		});
	});

	it("carries the connected daemon's version when known", () => {
		expect(buildQuitEvent(bootstrap, "k", props, 0, "0.11.0")?.properties).toMatchObject({ daemon_version: "0.11.0" });
		expect(buildQuitEvent(bootstrap, "k", props, 0, null)?.properties).not.toHaveProperty("daemon_version");
		expect(buildQuitEvent(bootstrap, "k", props, 0, "/Users/me")?.properties).not.toHaveProperty("daemon_version");
	});

	it("honours the kill switch", () => {
		expect(buildQuitEvent({ ...bootstrap, disabledEvents: ["ao.app.*"] }, "k", props, 0)).toBeNull();
		expect(quitEventDenied(["AO.APP.QUIT_REQUESTED"])).toBe(true);
		expect(quitEventDenied(["*", "ao.app.active"])).toBe(false);
	});

	it("identifies a signed-in user", () => {
		const event = buildQuitEvent({ ...bootstrap, cloudUserId: "user_1" }, "k", props, 0);
		expect(event?.properties).toMatchObject({ distinct_id: "user_1", is_signed_in: true });
		expect(event?.properties).not.toHaveProperty("$process_person_profile");
	});
});

describe("buildQuitEvent under another event name", () => {
	it("applies the kill switch to that name, not to the quit event", () => {
		const props = { method: "other", result: "quit", confirm_shown: false, open_ms: 1 } as QuitProperties;
		const quitOff = { ...bootstrap, disabledEvents: ["ao.app.quit_requested"] };
		expect(buildQuitEvent(quitOff, "k", props, 0, null, "ao.app.next_day_nudge_scheduled")?.event).toBe("ao.app.next_day_nudge_scheduled");
		const nudgeOff = { ...bootstrap, disabledEvents: ["ao.app.next_day*"] };
		expect(buildQuitEvent(nudgeOff, "k", props, 0, null, "ao.app.next_day_nudge_scheduled")).toBeNull();
		expect(buildQuitEvent(nudgeOff, "k", props, 0, null)?.event).toBe("ao.app.quit_requested");
	});
});
