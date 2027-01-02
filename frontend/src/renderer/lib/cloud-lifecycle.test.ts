// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import {
	cloudChatStartingInPlace,
	cloudLifecycleStage,
	cloudSessionStartRequestInFlight,
	cloudStartupProblem,
	cloudWaitingOnProvider,
	cloudSessionStopped,
	cloudWorkerAnswering,
	isCloudPausedStage,
	PROVIDER_UNAVAILABLE_CODE,
	START_REQUEST_TIMEOUT_CODE,
	START_REQUEST_TIMEOUT_MS,
	requestCloudWorkspaceCheckout,
	restoreCloudSession,
	resumeCloudSession,
	retryCloudSessionStartup,
	subscribeCloudSessionStartRequests,
} from "./cloud-lifecycle";

function session(
	desiredState: string,
	observedState: string,
	runtimeConnected = false,
): WorkspaceSession {
	return {
		id: "session-1",
		workspaceId: "project-1",
		workspaceName: "cloud-project",
		title: "Cloud worker",
		provider: "claude-code",
		status: "working",
		updatedAt: "2026-09-01T00:00:00Z",
		prs: [],
		runtimeConnected,
		cloud: { orgId: "org-1", sandboxProvider: "coder", desiredState, observedState },
	};
}

describe("cloudLifecycleStage", () => {
	it.each([
		["paused", "stopped", false, "paused_by_coder"],
		["running", "stopped", false, "resuming_workspace"],
		["running", "restoring", false, "resuming_workspace"],
		["running", "provisioning", false, "waiting_for_coder_agent"],
		["running", "bootstrapping", false, "starting_ao_worker"],
		["running", "bootstrapping", true, "restoring_agent"],
		["running", "running", false, "restoring_agent"],
		["running", "running", true, "connected"],
		["running", "failed", false, "starting_ao_worker"],
	] as const)(
		"maps %s/%s (connected=%s) to %s",
		(desired, observed, connected, expected) => {
			expect(cloudLifecycleStage(session(desired, observed, connected))).toBe(expected);
		},
	);

	it("names Coder only for a paused Coder sandbox", () => {
		const freestyle = session("paused", "stopped");
		freestyle.cloud = { ...freestyle.cloud!, sandboxProvider: "freestyle" };
		expect(cloudLifecycleStage(freestyle)).toBe("paused");
		expect(isCloudPausedStage("paused")).toBe(true);
		expect(isCloudPausedStage("paused_by_coder")).toBe(true);
		expect(isCloudPausedStage("connected")).toBe(false);
	});

	it("does not invent lifecycle state for local sessions", () => {
		const local = session("running", "running", true);
		delete local.cloud;
		expect(cloudLifecycleStage(local)).toBeUndefined();
	});
});

describe("cloudChatStartingInPlace", () => {
	const freestyleChat = (desired: string, observed: string, connected = false): WorkspaceSession => {
		const base = session(desired, observed, connected);
		return { ...base, mode: "chat", cloud: { ...base.cloud!, sandboxProvider: "freestyle" } };
	};

	it.each([
		["running", "requested"],
		["running", "provisioning"],
		["running", "bootstrapping"],
		["running", "stopped"],
		["running", "restoring"],
		["running", "running"],
		["running", "failed"],
	] as const)("holds a Freestyle Chat session on its conversation while %s/%s", (desired, observed) => {
		expect(cloudChatStartingInPlace(freestyleChat(desired, observed))).toBe(true);
	});

	it("lets go once the worker connects, and while the session is paused", () => {
		expect(cloudChatStartingInPlace(freestyleChat("running", "bootstrapping", true))).toBe(false);
		expect(cloudChatStartingInPlace(freestyleChat("paused", "stopped"))).toBe(false);
		// A session being deleted or archived is going away, not getting ready.
		expect(cloudChatStartingInPlace(freestyleChat("deleted", "stopped"))).toBe(false);
		expect(cloudChatStartingInPlace(freestyleChat("deleted", "running"))).toBe(false);
	});

	it("holds a boat Chat session on its conversation as it does a Freestyle one", () => {
		const boat = freestyleChat("running", "provisioning");
		expect(cloudChatStartingInPlace({ ...boat, cloud: { ...boat.cloud!, sandboxProvider: "boat" } })).toBe(true);
	});

	it("leaves other providers and terminal sessions to the startup screen", () => {
		expect(cloudChatStartingInPlace({ ...freestyleChat("running", "provisioning"), mode: "tui" })).toBe(false);
		const coder = freestyleChat("running", "provisioning");
		expect(cloudChatStartingInPlace({ ...coder, cloud: { ...coder.cloud!, sandboxProvider: "coder" } })).toBe(false);
	});
});

describe("cloudStartupProblem", () => {
	const startupError = { code: "workspace_not_ready", message: "Your Coder workspace wasn't ready after 20 minutes.", at: "2026-10-08T00:00:00Z" };
	function withRuntime(runtimeState: string | undefined, extra: Partial<NonNullable<WorkspaceSession["cloud"]>> = {}, connected = false): WorkspaceSession {
		const value = session("running", runtimeState ?? "bootstrapping", connected);
		value.cloud = { ...value.cloud!, runtimeState, ...extra };
		return value;
	}

	it("reports a workspace the worker could not prepare even though the worker is connected", () => {
		const setupError = {
			code: "project_setup_failed",
			message: "Setup step 1 failed: exit status 3.",
			at: "2026-10-13T18:31:39Z",
			detail: "missing secret\n",
		};
		expect(cloudStartupProblem(withRuntime("running", { startupError: setupError }, true))).toEqual({
			phase: "failed",
			message: setupError.message,
			code: "project_setup_failed",
			detail: "missing secret",
			at: "2026-10-13T18:31:39Z",
			recovery: "workspace_checkout",
		});
		// A control-plane startup error still disappears once the worker connects.
		expect(cloudStartupProblem(withRuntime("running", { startupError }, true))).toBeUndefined();
	});

	it("reports a working folder the template already created even though the worker is connected", () => {
		const occupied = {
			code: "working_directory_occupied",
			message: "~/work/alice already exists (created by your Coder template). Untick it in the project's Template options, or turn on 'Run the agent as the workspace user' to reuse it. Start a new session after changing it.",
			at: "2026-10-20T10:00:00Z",
		};
		expect(cloudStartupProblem(withRuntime("running", { startupError: occupied }, true))).toEqual({
			phase: "failed", message: occupied.message, code: "working_directory_occupied", detail: undefined, at: occupied.at, recovery: "workspace_checkout",
		});
	});

	it("reports a terminal agent that could not start in the ready workspace even though the worker is connected", () => {
		const agentStart = {
			code: "agent_start_failed",
			message: "AO couldn't start the coding agent in the terminal. Select Retry on this session to try again.",
			at: "2026-10-20T10:00:00Z",
			detail: "load coding-agent credential: control plane unavailable",
		};
		expect(cloudStartupProblem(withRuntime("running", { startupError: agentStart }, true))).toEqual({
			phase: "failed", message: agentStart.message, code: "agent_start_failed", detail: agentStart.detail, at: agentStart.at, recovery: "workspace_checkout",
		});
	});

	it("reports a conversation a woken session could not restore even though the worker is connected", () => {
		const restore = {
			code: "conversation_restore_failed",
			message: "AO couldn't restore this session's conversation, so the agent did not start without it. Reopen this session to try again.",
			at: "2026-11-24T10:00:00Z",
			detail: "fetch captured checkpoint: 502",
		};
		expect(cloudStartupProblem(withRuntime("running", { startupError: restore }, true))).toEqual({
			phase: "failed", message: restore.message, code: "conversation_restore_failed", detail: restore.detail, at: restore.at, recovery: "workspace_checkout",
		});
	});

	it("reports a final startup failure once AO gives up", () => {
		expect(cloudStartupProblem(withRuntime("terminated", { startupError }))).toEqual({
			phase: "failed",
			message: startupError.message,
			code: startupError.code,
			recovery: "startup_retry",
		});
	});

	it("carries bring-your-own diagnostics with a final failure", () => {
		const withDetail = { ...startupError, detail: "coder build log:\nterraform: quota exceeded\n" };
		expect(cloudStartupProblem(withRuntime("terminated", { startupError: withDetail }))).toMatchObject({
			phase: "failed",
			detail: "coder build log:\nterraform: quota exceeded",
		});
	});

	it.each(["bootstrapping", "provisioning", "failed"])("keeps a startup error as a retrying note while AO is still trying (%s)", (runtimeState) => {
		expect(cloudStartupProblem(withRuntime(runtimeState, { startupError }))).toEqual({ phase: "retrying", message: startupError.message, code: startupError.code });
	});

	it("reads a provider wait as waiting on the provider while AO retries, and as failed once it stops", () => {
		const providerWait = { code: PROVIDER_UNAVAILABLE_CODE, message: "Waiting on the sandbox provider, which isn't responding right now.", at: "2026-11-28T13:00:00Z" };
		for (const runtimeState of ["stopped", "restoring", "provisioning", "failed"]) {
			expect(cloudWaitingOnProvider(withRuntime(runtimeState, { startupError: providerWait }))).toBe(true);
		}
		// Not a wait for anything once the worker is back, or once AO stopped trying.
		expect(cloudWaitingOnProvider(withRuntime("restoring", { startupError: providerWait }, true))).toBe(false);
		expect(cloudWaitingOnProvider(withRuntime("terminated", { startupError: providerWait }))).toBe(false);
		expect(cloudStartupProblem(withRuntime("terminated", { startupError: providerWait }))).toMatchObject({ phase: "failed", code: PROVIDER_UNAVAILABLE_CODE });
		// Any other startup reason is not a provider wait.
		expect(cloudWaitingOnProvider(withRuntime("provisioning", { startupError }))).toBe(false);
		expect(cloudWaitingOnProvider(withRuntime("provisioning"))).toBe(false);
	});

	it("falls back to the runtime error when the runtime was parked without a startup reason", () => {
		expect(cloudStartupProblem(withRuntime("terminated", { runtimeError: "sandbox deleted" }))).toEqual({ phase: "unavailable", message: "sandbox deleted" });
		expect(cloudStartupProblem(withRuntime("failed"))).toBeUndefined();
	});

	it("uses the observed state when the runtime state is absent", () => {
		const value = session("running", "terminated");
		expect(cloudStartupProblem(value)).toEqual({ phase: "unavailable", message: undefined });
	});

	it("reports nothing for a connected, healthy, or local session", () => {
		expect(cloudStartupProblem(withRuntime("terminated", { startupError }, true))).toBeUndefined();
		expect(cloudStartupProblem(withRuntime("running"))).toBeUndefined();
		const local = session("running", "terminated");
		delete local.cloud;
		expect(cloudStartupProblem(local)).toBeUndefined();
	});
});

describe("resumeCloudSession", () => {
	it("sends one request for a session however many views ask while it is in flight", async () => {
		const answers: ((value: unknown) => void)[] = [];
		const resumeSession = vi.fn(() => new Promise((resolve) => { answers.push(resolve); }));
		const client = { resumeSession } as unknown as Parameters<typeof resumeCloudSession>[0];
		const first = resumeCloudSession(client, "org", "session-a");
		const second = resumeCloudSession(client, "org", "session-a");
		const other = resumeCloudSession(client, "org", "session-b");
		expect(resumeSession).toHaveBeenCalledTimes(2);
		expect(second).toBe(first);
		expect(other).not.toBe(first);
		answers.forEach((answer) => answer({}));
		await first;
		// Once it answered, a later open asks again.
		void resumeCloudSession(client, "org", "session-a");
		expect(resumeSession).toHaveBeenCalledTimes(3);
	});

	it("separates resume requests across accounts, endpoints and unbound callers", async () => {
		const client = { resumeSession: vi.fn().mockResolvedValue({}) };
		const owner = { baseUrl: "https://first.example", userId: "alice" };
		const resume = (scope?: typeof owner) => resumeCloudSession(client, "org", "worker", scope);
		const first = resume(owner);
		const same = resume({ ...owner });
		const other = resume({ ...owner, userId: "bob" });
		const elsewhere = resume({ ...owner, baseUrl: "https://second.example" });
		const unbound = resume();
		await Promise.all([first, same, other, elsewhere, unbound]);
		expect(same).toBe(first);
		expect(client.resumeSession).toHaveBeenCalledTimes(4);
	});

	it("shares a refusal with every caller and asks again afterwards", async () => {
		const resumeSession = vi.fn().mockRejectedValueOnce(new Error("terminated")).mockResolvedValue({});
		const client = { resumeSession } as unknown as Parameters<typeof resumeCloudSession>[0];
		await expect(Promise.all([resumeCloudSession(client, "org", "s"), resumeCloudSession(client, "org", "s")])).rejects.toThrow("terminated");
		await expect(resumeCloudSession(client, "org", "s")).resolves.toEqual({});
		expect(resumeSession).toHaveBeenCalledTimes(2);
	});
});

describe("one start request per session", () => {
	it("sends one resume for a double press, and resumes four sessions in parallel", async () => {
		const answers = new Map<string, (value: unknown) => void>();
		const resumeSession = vi.fn((_org: string, id: string) => new Promise((resolve) => { answers.set(id, resolve); }));
		const client = { resumeSession } as unknown as Parameters<typeof resumeCloudSession>[0];
		const listener = vi.fn();
		const unsubscribe = subscribeCloudSessionStartRequests(listener);
		const press = resumeCloudSession(client, "org", "paused-1");
		const again = resumeCloudSession(client, "org", "paused-1");
		expect(again).toBe(press);
		expect(cloudSessionStartRequestInFlight("org", "paused-1")).toBe(true);
		expect(listener).toHaveBeenCalled();
		const others = ["paused-2", "paused-3", "paused-4"].map((id) => resumeCloudSession(client, "org", id));
		expect(resumeSession).toHaveBeenCalledTimes(4);
		expect(resumeSession.mock.calls.map(([, id]) => id)).toEqual(["paused-1", "paused-2", "paused-3", "paused-4"]);
		for (const id of ["paused-1", "paused-2", "paused-3", "paused-4"]) expect(cloudSessionStartRequestInFlight("org", id)).toBe(true);
		answers.forEach((answer) => answer({}));
		await Promise.all([press, ...others]);
		expect(cloudSessionStartRequestInFlight("org", "paused-1")).toBe(false);
		unsubscribe();
	});

	it("shares a workspace checkout in flight and counts it as the session starting", async () => {
		let answer: (value: unknown) => void = () => undefined;
		const requestWorkspaceCheckout = vi.fn(() => new Promise((resolve) => { answer = resolve; }));
		const client = { requestWorkspaceCheckout } as unknown as Parameters<typeof requestCloudWorkspaceCheckout>[0];
		const first = requestCloudWorkspaceCheckout(client, "org", "s");
		const second = requestCloudWorkspaceCheckout(client, "org", "s");
		expect(second).toBe(first);
		expect(requestWorkspaceCheckout).toHaveBeenCalledTimes(1);
		expect(cloudSessionStartRequestInFlight("org", "s")).toBe(true);
		answer({ requested: true });
		await first;
		expect(cloudSessionStartRequestInFlight("org", "s")).toBe(false);
		void requestCloudWorkspaceCheckout(client, "org", "s");
		expect(requestWorkspaceCheckout).toHaveBeenCalledTimes(2);
	});

	it("shares a restore in flight and lets a failed one be asked again", async () => {
		const restoreSession = vi.fn().mockRejectedValueOnce(new Error("refused")).mockResolvedValue({});
		const client = { restoreSession } as unknown as Parameters<typeof restoreCloudSession>[0];
		await expect(Promise.all([restoreCloudSession(client, "org", "s"), restoreCloudSession(client, "org", "s")])).rejects.toThrow("refused");
		await expect(restoreCloudSession(client, "org", "s")).resolves.toEqual({});
		expect(restoreSession).toHaveBeenCalledTimes(2);
	});

	it("shares a startup retry in flight between the failure card and the Files panel, and lets a failed one be sent again", async () => {
		let answer: (value: unknown) => void = () => undefined;
		const retrySessionStartup = vi.fn()
			.mockRejectedValueOnce(new Error("refused"))
			.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
		const resumeSession = vi.fn().mockResolvedValue({});
		const client = { retrySessionStartup, resumeSession } as unknown as Parameters<typeof retryCloudSessionStartup>[0] & Parameters<typeof resumeCloudSession>[0];
		// A retry that fails again is not kept in flight: the next Retry sends one.
		await expect(Promise.all([retryCloudSessionStartup(client, "org", "parked"), retryCloudSessionStartup(client, "org", "parked")])).rejects.toThrow("refused");
		expect(cloudSessionStartRequestInFlight("org", "parked")).toBe(false);
		const card = retryCloudSessionStartup(client, "org", "parked");
		const panel = retryCloudSessionStartup(client, "org", "parked");
		expect(panel).toBe(card);
		expect(retrySessionStartup).toHaveBeenCalledTimes(2);
		// The session counts as starting, so a resume from another view waits.
		expect(cloudSessionStartRequestInFlight("org", "parked")).toBe(true);
		answer({});
		await card;
		expect(cloudSessionStartRequestInFlight("org", "parked")).toBe(false);
		expect(resumeSession).not.toHaveBeenCalled();
	});
});

describe("cloudSessionStopped", () => {
	it("is a session no worker is coming to until someone wakes or retries it", () => {
		const failed = (code: string, runtimeState: string, observedState = "terminated"): WorkspaceSession => {
			const value = session("running", observedState);
			return { ...value, cloud: { ...value.cloud!, runtimeState, startupError: { code, message: "It failed.", at: "2026-12-26T00:00:00Z" } } };
		};
		expect(cloudSessionStopped(session("paused", "stopped"))).toBe(true);
		expect(cloudSessionStopped(failed("resume_failed", "terminated"))).toBe(true);
		// Still tried, starting, up, or failed in a workspace whose worker answers.
		expect(cloudSessionStopped(failed("provider_unavailable", "provisioning", "provisioning"))).toBe(false);
		expect(cloudSessionStopped(session("running", "provisioning"))).toBe(false);
		expect(cloudSessionStopped(session("running", "running", true))).toBe(false);
		expect(cloudSessionStopped(failed("project_setup_failed", "running", "running"))).toBe(false);
		expect(cloudSessionStopped(undefined)).toBe(false);
	});
});

describe("cloudWorkerAnswering", () => {
	it("needs a connected worker in a running sandbox", () => {
		expect(cloudWorkerAnswering(session("running", "running", true))).toBe(true);
		expect(cloudWorkerAnswering(session("running", "running", false))).toBe(false);
		expect(cloudWorkerAnswering(session("running", "bootstrapping", true))).toBe(false);
		const local = session("running", "running", true);
		delete local.cloud;
		expect(cloudWorkerAnswering(local)).toBe(false);
	});
});

// A start request that never settles (a dropped connection, a hung proxy)
// used to hold every Retry and Resume of the session forever: Retry was
// disabled, or its click was dropped. Its slot is now freed after a bound and
// its callers get an error to show.
describe("a start request that never answers", () => {
	it("frees the session's start slot, and fails a clicked retry, so Retry can be used again", async () => {
		vi.useFakeTimers();
		try {
			// A resume sent on opening the session that never answers.
			const hung = { resumeSession: vi.fn(() => new Promise<never>(() => undefined)) };
			void resumeCloudSession(hung, "org-1", "stuck-1");
			expect(cloudSessionStartRequestInFlight("org-1", "stuck-1")).toBe(true);
			await vi.advanceTimersByTimeAsync(START_REQUEST_TIMEOUT_MS);
			expect(cloudSessionStartRequestInFlight("org-1", "stuck-1")).toBe(false);

			// A clicked retry that never answers ends with an error to show.
			const stuckRetry = retryCloudSessionStartup({ retrySessionStartup: vi.fn(() => new Promise<never>(() => undefined)) }, "org-1", "stuck-1");
			const failure = stuckRetry.catch((error: unknown) => error);
			await vi.advanceTimersByTimeAsync(START_REQUEST_TIMEOUT_MS);
			expect(await failure).toMatchObject({ code: START_REQUEST_TIMEOUT_CODE });
			expect(cloudSessionStartRequestInFlight("org-1", "stuck-1")).toBe(false);

			// The next Retry is a real request.
			const retrySessionStartup = vi.fn().mockResolvedValue({ session: { id: "stuck-1" } });
			await retryCloudSessionStartup({ retrySessionStartup }, "org-1", "stuck-1");
			expect(retrySessionStartup).toHaveBeenCalledWith("org-1", "stuck-1");
		} finally {
			vi.useRealTimers();
		}
	});
});
