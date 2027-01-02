// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createCloudCpClient } from "./client";
import type { CloudCpError } from "./errors";
import type { CloudCpClientEvent } from "./index";
import { planHoldsOpenWake, planPauseFromNotice, planPauseFromRefusal, planPauseFromSession } from "../cloud-plan-pause";

function respond(status: number, body: unknown): typeof fetch {
	return (async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })) as typeof fetch;
}

describe("plan refusals", () => {
	it("reports a plan refusal code and still throws the error", async () => {
		const onPlanRefused = vi.fn();
		const client = createCloudCpClient({
			baseUrl: "https://cp.test",
			getToken: async () => "token",
			fetchImpl: respond(409, { code: "WORKER_SLOTS_FULL", message: "All your plan's running sessions are in use." }),
			onPlanRefused,
		});
		await expect(client.resumeSession("org-1", "session-1")).rejects.toMatchObject({ code: "WORKER_SLOTS_FULL" });
		expect(onPlanRefused).toHaveBeenCalledWith("WORKER_SLOTS_FULL", { method: "POST", path: "/orgs/org-1/sessions/session-1/resume" });
	});

	it("reports the free hour being used, with the call it refused", async () => {
		const onPlanRefused = vi.fn();
		const client = createCloudCpClient({
			baseUrl: "https://cp.test",
			getToken: async () => "token",
			fetchImpl: respond(402, { code: "FREE_CLOUD_USED", message: "Your free hour in Orchestrator Cloud is used. Start a 7-day trial to keep going." }),
			onPlanRefused,
		});
		await expect(client.resumeSession("org-1", "session-1")).rejects.toMatchObject({ code: "FREE_CLOUD_USED", status: 402 });
		expect(onPlanRefused).toHaveBeenCalledWith("FREE_CLOUD_USED", { method: "POST", path: "/orgs/org-1/sessions/session-1/resume" });
	});

	it("ignores errors that are not about the plan", async () => {
		const onPlanRefused = vi.fn();
		const client = createCloudCpClient({
			baseUrl: "https://cp.test",
			getToken: async () => "token",
			fetchImpl: respond(409, { code: "WORKER_UNAVAILABLE", message: "The session worker is not connected." }),
			onPlanRefused,
		});
		await expect(client.resumeSession("org-1", "session-1")).rejects.toBeTruthy();
		expect(onPlanRefused).not.toHaveBeenCalled();
	});
});

describe("a session paused for the plan's usage limit", () => {
	const paused = { cloud: { orgId: "org-1", desiredState: "paused" } } as const;

	it("reads a window or week wake refusal as the pause, resetting after its Retry-After", async () => {
		const client = createCloudCpClient({
			baseUrl: "https://cp.test",
			getToken: async () => "token",
			fetchImpl: (async () => new Response(JSON.stringify({ code: "WEEKLY_LIMIT_REACHED", message: "This week's limit is used." }), {
				status: 429, headers: { "Content-Type": "application/json", "Retry-After": "3600" },
			})) as typeof fetch,
		});
		const error = await client.resumeSession("org-1", "session-1").then(() => undefined, (caught: unknown) => caught as CloudCpError);
		expect(planPauseFromRefusal(error, Date.parse("2026-09-22T00:00:00Z"))).toEqual({ scope: "week", resetsAt: "2026-09-22T01:00:00.000Z" });
		expect(planPauseFromRefusal({ code: "WORKER_SLOTS_FULL" })).toBeUndefined();
	});

	it("reads the session's own pause, and an older control plane's notice only while the session stays paused", () => {
		expect(planPauseFromSession({ cloud: { ...paused.cloud, pausedReason: "weekly_limit", pausedResetsAt: "2026-09-29T00:00:00Z", pausedAutoResume: false } } as never))
			.toEqual({ scope: "week", resetsAt: "2026-09-29T00:00:00Z", autoResume: false });
		expect(planPauseFromSession({ cloud: { ...paused.cloud, pausedReason: "idle" } } as never)).toBeUndefined();
		expect(planPauseFromSession({ cloud: { orgId: "org-1", desiredState: "running", pausedReason: "window_limit" } } as never)).toBeUndefined();
		const events = [
			{ sessionId: "session-1", sequence: 3, type: "session.notice", payload: { code: "plan_limit_paused", limit: "WINDOW_LIMIT_REACHED", resetsAt: "2026-09-22T06:00:00Z" }, createdAt: "2026-09-22T01:00:00Z" },
		] as unknown as CloudCpClientEvent[];
		const beforeReset = Date.parse("2026-09-22T02:00:00Z");
		expect(planPauseFromNotice(paused as never, events, beforeReset)).toEqual({ scope: "window", resetsAt: "2026-09-22T06:00:00Z" });
		expect(planPauseFromNotice({ cloud: { orgId: "org-1", desiredState: "running" } } as never, events, beforeReset)).toBeUndefined();
	});

	it("drops an old notice once the session moved on, so a later idle pause never reads as the plan's", () => {
		const beforeReset = Date.parse("2026-09-22T02:00:00Z");
		const notice = { sessionId: "session-1", sequence: 3, type: "session.notice", payload: { code: "plan_limit_paused", limit: "WINDOW_LIMIT_REACHED", resetsAt: "2026-09-22T06:00:00Z" }, createdAt: "2026-09-22T01:00:00Z" };
		const after = (type: string) => [notice, { sessionId: "session-1", sequence: 4, type, payload: { turnId: "t-2" }, createdAt: "2026-09-22T01:30:00Z" }] as unknown as CloudCpClientEvent[];
		// Woken and worked (or a message woke it) after the notice: the pause now is another one.
		expect(planPauseFromNotice(paused as never, after("chat.turn_started"), beforeReset)).toBeUndefined();
		expect(planPauseFromNotice(paused as never, after("chat.user_message"), beforeReset)).toBeUndefined();
		// Unrelated chatter after it does not end it.
		expect(planPauseFromNotice(paused as never, after("session.name"), beforeReset)).toEqual({ scope: "window", resetsAt: "2026-09-22T06:00:00Z" });
		// Its reset passed: the limit no longer holds.
		expect(planPauseFromNotice(paused as never, [notice] as unknown as CloudCpClientEvent[], Date.parse("2026-09-22T07:00:00Z"))).toBeUndefined();
		// The session gives another reason for this pause.
		expect(planPauseFromNotice({ cloud: { ...paused.cloud, pausedReason: "free_cloud_used" } } as never, [notice] as unknown as CloudCpClientEvent[], beforeReset)).toBeUndefined();
	});

	it("never wakes on open a session the plan holds, or whose auto-resume the person stopped", () => {
		expect(planHoldsOpenWake({ desiredState: "paused", pausedReason: "window_limit" })).toBe(true);
		// A control plane that clears the reason at the reset still must not undo a Stop.
		expect(planHoldsOpenWake({ desiredState: "paused", pausedAutoResume: false })).toBe(true);
		expect(planHoldsOpenWake({ desiredState: "paused", pausedReason: "idle" })).toBe(false);
		expect(planHoldsOpenWake({ desiredState: "running", pausedReason: "window_limit", pausedAutoResume: false })).toBe(false);
		// Past the reset an idle plan pause wakes on open like any idle session; a stopped one still waits.
		const reset = "2026-09-22T06:00:00Z";
		const later = Date.parse("2026-09-22T07:00:00Z");
		expect(planHoldsOpenWake({ desiredState: "paused", pausedReason: "window_limit", pausedResetsAt: reset }, Date.parse("2026-09-22T05:00:00Z"))).toBe(true);
		expect(planHoldsOpenWake({ desiredState: "paused", pausedReason: "window_limit", pausedResetsAt: reset }, later)).toBe(false);
		expect(planHoldsOpenWake({ desiredState: "paused", pausedReason: "window_limit", pausedResetsAt: reset, pausedAutoResume: false }, later)).toBe(true);
	});

	it("turns a session's auto-resume off with a PUT of enabled", async () => {
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ sessionId: "session-1", autoResume: false }), { status: 200, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cp.test", getToken: async () => "token", fetchImpl: fetchImpl as unknown as typeof fetch });
		await expect(client.setSessionPausedAutoResume("org-1", "session-1", false)).resolves.toEqual({ sessionId: "session-1", autoResume: false });
		const [url, init] = (fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>)[0]!;
		expect(`${init.method} ${url}`).toBe("PUT https://cp.test/api/cloud/v1/orgs/org-1/sessions/session-1/paused-auto-resume");
		expect(init.body).toBe(JSON.stringify({ enabled: false }));
	});
});
