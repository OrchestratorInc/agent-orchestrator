// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
	createApnsNudgeScheduler,
	createLinuxNudgeScheduler,
	createNextDayNudge,
	createWindowsNudgeScheduler,
	latestWorkerFrom,
	NUDGE_RETURNED_EVENT,
	NUDGE_SCHEDULED_EVENT,
	nudgeArm,
	nudgeEligible,
	nudgeSendAt,
	renderNudge,
	systemdCalendar,
	windowsToastXml,
	type NudgeRecord,
	type NudgeScheduler,
} from "./next-day-nudge";
import { NEXT_DAY_NUDGE_COPY, NUDGE_BODY_MAX, NUDGE_TITLE_MAX } from "../shared/next-day-nudge-copy";

const HOUR = 3_600_000;

describe("nudgeArm", () => {
	it("is stable per install and holds out about the configured share", () => {
		expect(nudgeArm("ins_a")).toBe(nudgeArm("ins_a"));
		let holdout = 0;
		for (let i = 0; i < 5_000; i++) if (nudgeArm(`ins_${i}`) === "holdout") holdout++;
		expect(holdout / 5_000).toBeGreaterThan(0.17);
		expect(holdout / 5_000).toBeLessThan(0.23);
	});
	it("honours 0 and 100", () => {
		expect(nudgeArm("x", 0)).toBe("treatment");
		expect(nudgeArm("x", 100)).toBe("holdout");
	});
});

describe("nudgeEligible", () => {
	it("is true only within the first 24 hours of the install", () => {
		expect(nudgeEligible(0, 23 * HOUR)).toBe(true);
		expect(nudgeEligible(0, 24 * HOUR)).toBe(false);
		expect(nudgeEligible(undefined, 1)).toBe(false);
		expect(nudgeEligible(10, 5)).toBe(false);
	});
});

describe("nudgeSendAt", () => {
	it("keeps a daytime due time", () => {
		const quit = new Date(2026, 11, 5, 15, 0).getTime(); // due 11:00 next day
		expect(new Date(nudgeSendAt(quit)).getHours()).toBe(11);
	});
	it("moves an evening due time to 10:00 the day after", () => {
		const quit = new Date(2026, 11, 5, 2, 0).getTime(); // due 22:00 same day
		const at = new Date(nudgeSendAt(quit));
		expect([at.getDate(), at.getHours(), at.getMinutes()]).toEqual([6, 10, 0]);
	});
	it("moves a night due time to 10:00 the same day", () => {
		const quit = new Date(2026, 11, 5, 8, 0).getTime(); // due 04:00 next day
		const at = new Date(nudgeSendAt(quit));
		expect([at.getDate(), at.getHours()]).toEqual([6, 10]);
	});
});

describe("latestWorkerFrom", () => {
	it("picks the most recent worker and skips orchestrators", () => {
		const worker = latestWorkerFrom([
			{ kind: "orchestrator", id: "o", lastEventAt: "2026-12-05T12:00:00Z" },
			{ kind: "worker", id: "w1", projectId: "p", harness: "codex", displayName: "Old", createdAt: "2026-12-05T09:00:00Z", lastEventAt: "2026-12-05T09:10:00Z", status: "idle" },
			{ kind: "worker", id: "w2", projectId: "p", harness: "claude-code", displayName: "Fix login", createdAt: "2026-12-05T10:00:00Z", lastEventAt: "2026-12-05T10:12:00Z", status: "pr_open" },
		]);
		expect(worker).toEqual({ title: "Fix login", agent: "Claude Code", minutes: 12, finished: true, link: "ao://sessions/p/w2" });
	});
	it("marks only done-and-waiting statuses as finished", () => {
		const finished = (status: string) => latestWorkerFrom([{ kind: "worker", id: "w", lastEventAt: "2026-12-05T10:00:00Z", status }])?.finished;
		for (const status of ["working", "needs_input", "ci_failed", "changes_requested", "no_signal", "terminated"]) expect(finished(status)).toBe(false);
		for (const status of ["idle", "pr_open", "mergeable", "merged"]) expect(finished(status)).toBe(true);
	});
	it("returns undefined for junk", () => {
		expect(latestWorkerFrom(null)).toBeUndefined();
		expect(latestWorkerFrom([{ kind: "orchestrator" }])).toBeUndefined();
	});
});

describe("renderNudge", () => {
	const copy = {
		worker_finished: [{ id: "f", title: "{task}", body: "{agent} done in {minutes} min" }],
		worker_started: [{ id: "s", title: "{task}", body: "{agent} stopped" }],
		never_started: [{ id: "a", title: "Start A", body: "Go A" }, { id: "b", title: "Start B", body: "Go B" }, { id: "c", title: "Start C", body: "Go C" }],
		generic: [{ id: "g", title: "AO", body: "Hi" }],
	};
	it("fills the finished template", () => {
		expect(renderNudge({ latestWorker: { title: "Fix login", agent: "Codex", minutes: 7, finished: true, link: "ao://sessions/p/w" } }, copy))
			.toEqual({ template: "worker_finished", variant: "f", title: "Fix login", body: "Codex done in 7 min", link: "ao://sessions/p/w" });
	});
	it("falls back to generic when a slot is empty", () => {
		expect(renderNudge({ latestWorker: { title: "", agent: "Codex", minutes: 7, finished: true } }, copy).template).toBe("generic");
	});
	it("uses never_started with zero sessions, generic when unknown", () => {
		expect(renderNudge({ lifetimeWorkSessions: 0 }, copy).template).toBe("never_started");
		expect(renderNudge({}, copy).template).toBe("generic");
	});
	it("keeps the task title and link off the network when not local", () => {
		const out = renderNudge({ latestWorker: { title: "Secret project", agent: "Codex", minutes: 7, finished: true, link: "ao://sessions/p/w" } }, copy, { localOnly: false });
		expect(out).toEqual({ template: "worker_finished", variant: "f", title: "Your last task", body: "Codex done in 7 min" });
	});
	it("gives each install one never-started variant, and uses them all", () => {
		const pick = (installId: string) => renderNudge({ lifetimeWorkSessions: 0 }, copy, { localOnly: true, installId });
		expect(pick("ins_1")).toEqual(pick("ins_1"));
		const seen = new Set(Array.from({ length: 300 }, (_, i) => pick(`ins_${i}`).variant));
		expect([...seen].sort()).toEqual(["a", "b", "c"]);
		const one = pick("ins_1");
		expect(one.title).toBe(`Start ${one.variant.toUpperCase()}`);
	});
	it("ships the three never-started wordings", () => {
		expect(NEXT_DAY_NUDGE_COPY.never_started.map((v) => v.title)).toEqual(["Give AO a task", "Try artifacts in AO", "Try AO on a real repo"]);
		for (const variants of Object.values(NEXT_DAY_NUDGE_COPY)) {
			for (const v of variants) {
				expect(v.title.length).toBeLessThanOrEqual(NUDGE_TITLE_MAX);
				expect(v.body.length).toBeLessThanOrEqual(NUDGE_BODY_MAX);
			}
			expect(new Set(variants.map((v) => v.id)).size).toBe(variants.length);
		}
	});
	it("clips a long task title", () => {
		const { title } = renderNudge({ latestWorker: { title: "x".repeat(100), agent: "A", minutes: 1, finished: true } }, copy);
		expect(title.length).toBe(40);
		expect(title.endsWith("…")).toBe(true);
	});
});

describe("Windows scheduler", () => {
	it("escapes text and links through the protocol", () => {
		const xml = windowsToastXml({ template: "generic", variant: "g", title: "a<b & \"c\"", body: "d", link: "ao://sessions/p/w" });
		expect(xml).toContain("a&lt;b &amp; &quot;c&quot;");
		expect(xml).toContain('activationType="protocol" launch="ao://sessions/p/w"');
		expect(windowsToastXml({ template: "generic", variant: "g", title: "t", body: "b" })).not.toContain("launch=");
	});
	it("passes data only through the environment", async () => {
		const run = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
		const scheduler = createWindowsNudgeScheduler({ run, aumid: "dev.agent-orchestrator.desktop" });
		expect(await scheduler.schedule({ template: "generic", variant: "g", title: "$(evil)", body: "b", sendAtMs: 5 })).toBe("scheduled");
		const [command, args, options] = run.mock.calls[0] as unknown as [string, string[], { env: Record<string, string> }];
		expect(command).toBe("powershell.exe");
		expect(args.join(" ")).not.toContain("evil");
		const payload = JSON.parse(Buffer.from(options.env.AO_NUDGE, "base64").toString("utf8"));
		expect(payload).toMatchObject({ aumid: "dev.agent-orchestrator.desktop", sendAtMs: 5 });
		expect(payload.xml).toContain("$(evil)");
	});
	it("reports failure on a non-zero exit", async () => {
		const scheduler = createWindowsNudgeScheduler({ run: async () => ({ code: 1, stdout: "", stderr: "x" }), aumid: "a" });
		expect(await scheduler.schedule({ template: "generic", variant: "g", title: "t", body: "b", sendAtMs: 5 })).toBe("failed");
	});
});

describe("Linux scheduler", () => {
	it("formats systemd calendar times in UTC", () => {
		expect(systemdCalendar(Date.UTC(2026, 11, 6, 10, 5, 9))).toBe("2026-12-06 10:05:09 UTC");
	});
	it("cancels the old timer, then schedules with text as arguments", async () => {
		const run = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
		const scheduler = createLinuxNudgeScheduler({ run, appPath: "/opt/ao/agent-orchestrator" });
		expect(await scheduler.schedule({ template: "generic", variant: "g", title: "t'; rm -rf /", body: "b", sendAtMs: Date.UTC(2026, 11, 6, 10) })).toBe("scheduled");
		const calls = run.mock.calls as unknown as [string, string[]][];
		expect(calls[0][0]).toBe("systemctl");
		const [command, args] = calls[calls.length - 1];
		expect(command).toBe("systemd-run");
		expect(args).toContain("--on-calendar=2026-12-06 10:00:00 UTC");
		expect(args.slice(-4)).toEqual(["t'; rm -rf /", "b", "/opt/ao/agent-orchestrator", ""]);
	});
	it("reports unsupported without systemd-run", async () => {
		const run = vi.fn(async (command: string) => {
			if (command === "systemd-run") throw Object.assign(new Error("nope"), { code: "ENOENT" });
			return { code: 0, stdout: "", stderr: "" };
		});
		expect(await createLinuxNudgeScheduler({ run, appPath: "x" }).schedule({ template: "generic", variant: "g", title: "t", body: "b", sendAtMs: 0 })).toBe("unsupported");
	});
});

describe("APNs scheduler", () => {
	it("PUTs the nudge and DELETEs it with the token", async () => {
		const fetch = vi.fn(async () => new Response(null, { status: 204 }));
		const scheduler = createApnsNudgeScheduler({ fetch: fetch as unknown as typeof globalThis.fetch, apiUrl: "https://nudge.example/", installId: "ins 1", deviceToken: async () => "tok" });
		expect(await scheduler.schedule({ template: "generic", variant: "g", title: "t", body: "b", sendAtMs: Date.UTC(2026, 11, 6, 10) })).toBe("scheduled");
		await scheduler.cancel();
		const calls = fetch.mock.calls as unknown as [string, RequestInit][];
		expect(calls[0][0]).toBe("https://nudge.example/v1/nudges/ins%201");
		expect(calls[0][1].method).toBe("PUT");
		expect(JSON.parse(String(calls[0][1].body))).toEqual({ apnsToken: "tok", sendAt: "2026-12-06T10:00:00.000Z", title: "t", body: "b" });
		expect(calls[1][1].method).toBe("DELETE");
		expect(JSON.parse(String(calls[1][1].body))).toEqual({ apnsToken: "tok" });
	});
	it("is unsupported without a token or URL", async () => {
		const fetch = vi.fn();
		const noToken = createApnsNudgeScheduler({ fetch: fetch as unknown as typeof globalThis.fetch, apiUrl: "https://x", installId: "i", deviceToken: async () => undefined });
		const noUrl = createApnsNudgeScheduler({ fetch: fetch as unknown as typeof globalThis.fetch, apiUrl: "", installId: "i", deviceToken: async () => "t" });
		const nudge = { template: "generic" as const, variant: "g", title: "t", body: "b", sendAtMs: 0 };
		expect(await noToken.schedule(nudge)).toBe("unsupported");
		expect(await noUrl.schedule(nudge)).toBe("unsupported");
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("createNextDayNudge", () => {
	function setup(installId: string, overrides: { installCreatedMs?: number; now?: number } = {}) {
		let record: NudgeRecord | undefined;
		let now = overrides.now ?? new Date(2026, 11, 5, 15).getTime();
		const scheduler: NudgeScheduler = { schedule: vi.fn(async () => "scheduled" as const), cancel: vi.fn(async () => {}) };
		const track = vi.fn(async () => {});
		const nudge = createNextDayNudge({
			installId,
			platform: "win32",
			scheduler,
			readInstallCreatedMs: async () => overrides.installCreatedMs ?? now - HOUR,
			readFacts: async () => ({ lifetimeWorkSessions: 0 }),
			readRecord: async () => record,
			writeRecord: async (next) => { record = next; },
			track,
			now: () => now,
		});
		return { nudge, scheduler, track, getRecord: () => record, advance: (ms: number) => { now += ms; } };
	}
	const treatmentId = Array.from({ length: 100 }, (_, i) => `ins_${i}`).find((id) => nudgeArm(id) === "treatment")!;
	const holdoutId = Array.from({ length: 100 }, (_, i) => `ins_${i}`).find((id) => nudgeArm(id) === "holdout")!;

	it("schedules for a first-day treatment install and reports the return", async () => {
		const { nudge, scheduler, track, getRecord, advance } = setup(treatmentId);
		await nudge.onLeave("quit");
		expect(scheduler.schedule).toHaveBeenCalledTimes(1);
		expect(getRecord()).toMatchObject({ arm: "treatment", outcome: "scheduled", template: "never_started" });
		expect(track).toHaveBeenCalledWith(NUDGE_SCHEDULED_EVENT, expect.objectContaining({ nudge_arm: "treatment", nudge_outcome: "scheduled", nudge_trigger: "quit", nudge_variant: expect.stringMatching(/^(give_task|try_artifacts|real_repo)$/) }));
		advance(30 * HOUR);
		await nudge.onReturn();
		expect(scheduler.cancel).toHaveBeenCalled();
		expect(getRecord()).toBeUndefined();
		expect(track).toHaveBeenLastCalledWith(NUDGE_RETURNED_EVENT, expect.objectContaining({ nudge_arm: "treatment", nudge_was_due: true, nudge_variant: expect.any(String) }));
	});
	it("records a holdout without scheduling", async () => {
		const { nudge, scheduler, getRecord } = setup(holdoutId);
		await nudge.onLeave("quit");
		expect(scheduler.schedule).not.toHaveBeenCalled();
		expect(getRecord()).toMatchObject({ arm: "holdout", outcome: "holdout" });
	});
	it("does nothing after the first day", async () => {
		const now = new Date(2026, 11, 5, 15).getTime();
		const { nudge, scheduler, track } = setup(treatmentId, { now, installCreatedMs: now - 25 * HOUR });
		await nudge.onLeave("quit");
		expect(scheduler.schedule).not.toHaveBeenCalled();
		expect(track).not.toHaveBeenCalled();
	});
	it("returns quietly when nothing was scheduled", async () => {
		const { nudge, track, scheduler } = setup(treatmentId);
		await nudge.onReturn();
		expect(scheduler.cancel).toHaveBeenCalled();
		expect(track).not.toHaveBeenCalled();
	});
});
