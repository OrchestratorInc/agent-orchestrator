import { describe, expect, it, vi } from "vitest";
import { stepStatus } from "../session/sessionStartup";
import { createCloudClient } from "./client";
import { CloudError } from "./errors";
import { readFileSync } from "node:fs";
import { CLOUD_RECOVERY_ENDPOINTS } from "../../../shared/cloud/session-lifecycle";
import { checkoutOnOpen, recoverCloudStartup } from "./recovery";
import { cloudStartupView } from "./startup";
import type { CloudSession } from "./types";

// Seen on the phone: a Cloud chat idle since 22 Nov showed "The session failed
// to start — Repository checkout failed", and its Retry answered "This session
// is not waiting on a failed startup, so there is nothing to retry." The
// worker had checked in and then failed the checkout; the phone retried the
// worker's bootstrap (startup-retry), which the control plane refuses once a
// worker checked in or the session is paused. Only the worker can retry its
// checkout (workspace/checkout), as the desktop asks it to.

const checkoutFailed = { code: "repository_checkout_failed", at: "2026-11-22T10:00:00Z", message: "Repository checkout failed. Check this project's GitHub access, then reopen this session to retry." };
const session = (overrides: Partial<CloudSession> = {}): CloudSession => ({
	id: "s1", orgId: "o", projectId: "p", kind: "worker", harness: "claude-code", displayName: "Plan", branch: "ao/plan",
	mode: "trusted", interfaceMode: "chat", activityState: "idle", status: "working", runtimeConnected: false,
	isTerminated: false, createdAt: "2026-11-20T00:00:00Z", updatedAt: "2026-11-22T00:00:00Z",
	desiredState: "paused", observedState: "stopped", startupError: checkoutFailed, ...overrides,
});
const worked = { turns: [{ id: "t1", state: "completed" }] } as never;

describe("a paused Cloud chat whose checkout failed", () => {
	it("shows the failed checklist in the conversation, stopped at the workspace step", () => {
		const view = cloudStartupView(session(), worked);
		expect(view).toMatchObject({ failed: true });
		expect(view?.steps.map((step) => stepStatus(step, true))).toEqual(["failed", "pending", "pending"]);
		expect(view?.labels).toEqual({ worktree: "Prepare the workspace" });
	});

	it("stops a failed Setup at the Setup step and a failed agent start at the agent step", () => {
		const at = (code: string) => cloudStartupView(session({ startupError: { ...checkoutFailed, code } }), worked)?.steps.map((step) => stepStatus(step, true));
		expect(at("project_setup_failed")).toEqual(["done", "failed", "pending"]);
		expect(at("agent_start_failed")).toEqual(["done", "done", "failed"]);
	});

	it("retries by waking the session and asking its worker for the checkout, never startup-retry", async () => {
		const calls: string[] = [];
		const client = {
			resumeSession: vi.fn(async () => { calls.push("resume"); }),
			requestWorkspaceCheckout: vi.fn(async () => {
				calls.push("checkout");
				// The woken worker connects a moment after the wake.
				if (calls.filter((call) => call === "checkout").length === 1) throw new CloudError("The session worker is not connected.", { status: 409, code: "WORKER_UNAVAILABLE" });
				return { requested: true };
			}),
			retryStartup: vi.fn(async () => { calls.push("startup-retry"); return { session: session() }; }),
		};
		await recoverCloudStartup(client, "o", session(), { intervalMs: 0 });
		expect(calls).toEqual(["resume", "checkout", "checkout"]);
		expect(client.retryStartup).not.toHaveBeenCalled();
	});

	it("retries a start the control plane gave up on with startup-retry", async () => {
		const client = { resumeSession: vi.fn(), requestWorkspaceCheckout: vi.fn(), retryStartup: vi.fn(async () => ({ session: session() })) };
		const parked = session({ desiredState: "running", observedState: "terminated", runtimeState: "terminated", startupError: { code: "worker_never_started", at: "2026-11-22T10:00:00Z", message: "The worker never started." } });
		await recoverCloudStartup(client, "o", parked, { intervalMs: 0 });
		expect(client.retryStartup).toHaveBeenCalledWith("o", "s1");
		expect(client.requestWorkspaceCheckout).not.toHaveBeenCalled();
	});
});

describe("opening a Cloud session", () => {
	const client = () => ({ resumeSession: vi.fn(), retryStartup: vi.fn(), requestWorkspaceCheckout: vi.fn(async () => ({ requested: true })) });

	it("asks for a checkout for a recorded workspace failure or a connected worker", async () => {
		const c = client();
		await checkoutOnOpen(c, "o", session({ desiredState: "running", observedState: "running", runtimeConnected: true }), { intervalMs: 0 });
		expect(c.requestWorkspaceCheckout).toHaveBeenCalledWith("o", "s1");
	});

	it("asks nothing while there is nothing to ask, or for a session read under another organization", () => {
		const c = client();
		expect(checkoutOnOpen(c, "o", session({ desiredState: "running", observedState: "bootstrapping", startupError: undefined }))).toBeUndefined();
		expect(checkoutOnOpen(c, "other-org", session())).toBeUndefined();
		expect(c.requestWorkspaceCheckout).not.toHaveBeenCalled();
	});

	it("retries a parked bootstrap's working-folder failure with startup-retry", async () => {
		const c = client();
		const parked = session({ desiredState: "running", observedState: "terminated", runtimeState: "terminated", startupError: { code: "working_directory_unusable", at: "", message: "AO couldn't prepare the working folder." } });
		await recoverCloudStartup(c, "o", parked, { intervalMs: 0 });
		expect(c.retryStartup).toHaveBeenCalledWith("o", "s1");
		expect(c.requestWorkspaceCheckout).not.toHaveBeenCalled();
	});

	it("offers no recovery for a runtime that ended without failing to start", async () => {
		const c = client();
		const gone = session({ desiredState: "running", observedState: "terminated", runtimeState: "terminated", runtimeError: "sandbox was deleted", startupError: undefined });
		await recoverCloudStartup(c, "o", gone, { intervalMs: 0 });
		expect(c.retryStartup).not.toHaveBeenCalled();
		expect(c.requestWorkspaceCheckout).not.toHaveBeenCalled();
		expect(c.resumeSession).not.toHaveBeenCalled();
	});

	it("stops asking for the checkout once the chat goes away", async () => {
		const controller = new AbortController();
		const c = { ...client(), requestWorkspaceCheckout: vi.fn(async () => {
			controller.abort();
			throw new CloudError("The session worker is not connected.", { status: 409, code: "WORKER_UNAVAILABLE" });
		}) };
		await expect(checkoutOnOpen(c, "o", session({ desiredState: "running", observedState: "running", runtimeConnected: true }), { intervalMs: 0, signal: controller.signal })).rejects.toBeDefined();
		expect(c.requestWorkspaceCheckout).toHaveBeenCalledTimes(1);
	});

	// Steer acts on a turn a worker took; with only a waiting message it would
	// send a new message instead, so the composer must not offer it.
	it("offers Steer only for a turn a worker took", () => {
		const screen = readFileSync(new URL("./CloudSessionScreen.tsx", import.meta.url), "utf8");
		expect(screen).toMatch(/<ChatComposer[\s\S]*?steerUnavailable=\{!turnLifecycle\?\.runningTurnId \|\| collaboration\?\.steer === "none"\}[\s\S]*?\/>/);
	});
});

// Each recovery posts to the endpoint the shared model names (and the contract test checks).
describe("the Cloud client's recovery requests", () => {
	it("post to the endpoints the shared model names", async () => {
		const calls: string[] = [];
		const client = createCloudClient({
			baseUrl: "https://cloud.example.test", getToken: async () => "access", newKey: () => "k",
			fetch: (async (url: string) => { calls.push(url); return new Response(JSON.stringify({ requested: true, session: { id: "s1" } }), { status: 200, headers: { "Content-Type": "application/json" } }); }) as unknown as typeof fetch,
		});
		await client.requestWorkspaceCheckout("o", "s1");
		await client.retryStartup("o", "s1");
		await client.restoreSession("o", "s1");
		const url = (template: string) => `https://cloud.example.test/api/cloud/v1${template.replace("{orgId}", "o").replace("{sessionId}", "s1")}`;
		expect(calls).toEqual([url(CLOUD_RECOVERY_ENDPOINTS.workspace_checkout), url(CLOUD_RECOVERY_ENDPOINTS.startup_retry), url(CLOUD_RECOVERY_ENDPOINTS.restore)]);
	});
});

describe("the Cloud client's workspace checkout", () => {
	it("posts to the session's workspace/checkout", async () => {
		const calls: { url: string; method?: string }[] = [];
		const client = createCloudClient({
			baseUrl: "https://cloud.example.test",
			getToken: async () => "access",
			newKey: () => "k",
			fetch: (async (url: string, init: RequestInit) => {
				calls.push({ url, method: init.method });
				return new Response(JSON.stringify({ requested: true }), { status: 200, headers: { "Content-Type": "application/json" } });
			}) as unknown as typeof fetch,
		});
		await expect(client.requestWorkspaceCheckout("o", "s1")).resolves.toEqual({ requested: true });
		expect(calls).toEqual([{ url: "https://cloud.example.test/api/cloud/v1/orgs/o/sessions/s1/workspace/checkout", method: "POST" }]);
	});
});
