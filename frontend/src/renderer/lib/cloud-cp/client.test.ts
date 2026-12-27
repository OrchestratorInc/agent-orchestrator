// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createCloudCpClient, MAX_GITHUB_REPOSITORY_DESCRIPTION, retryAfterMs } from "./client";
import { CloudCpAuthError, CloudCpError } from "./errors";
import { CLOUD_RECOVERY_ENDPOINTS } from "../../../../../packages/shared/cloud/session-lifecycle";

// Each startup recovery posts to the endpoint the shared session model names,
// which the contract test checks against contracts/cloud/openapi.yaml.
describe("Cloud startup recovery requests", () => {
	it("post to the endpoints the shared model names", async () => {
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ requested: true, session: { id: "s1" } }), { status: 200, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		await client.requestWorkspaceCheckout("o", "s1");
		await client.retrySessionStartup("o", "s1");
		await client.restoreSession("o", "s1");
		const url = (template: string) => `https://cloud.example.test/api/cloud/v1${template.replace("{orgId}", "o").replace("{sessionId}", "s1")}`;
		expect((fetchImpl.mock.calls as unknown as Array<[string]>).map(([called]) => called)).toEqual([
			url(CLOUD_RECOVERY_ENDPOINTS.workspace_checkout), url(CLOUD_RECOVERY_ENDPOINTS.startup_retry), url(CLOUD_RECOVERY_ENDPOINTS.restore),
		]);
	});
});

describe("Cloud control-plane interface transitions", () => {
	it("preserves caller message ids for Cloud send retries and steering", async () => {
		const fetchImpl = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ event: {} }), { status: 202, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		await client.sendSessionMessage("org", "session", { text: "retry me" }, { idempotencyKey: "stable-message-id" });
		await client.steerTurn("org", "session", "turn", { text: "change course" }, { idempotencyKey: "stable-steer-id" });
		expect((fetchImpl.mock.calls[0]?.[1] as RequestInit).headers).toBeInstanceOf(Headers);
		expect(((fetchImpl.mock.calls[0]?.[1] as RequestInit).headers as Headers).get("Idempotency-Key")).toBe("stable-message-id");
		// The sender's time zone rides along, so a routine added for them runs in it.
		expect(((fetchImpl.mock.calls[0]?.[1] as RequestInit).headers as Headers).get("X-AO-Timezone")).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
		expect(fetchImpl.mock.calls[1]?.[0]).toContain("/turns/turn/steer");
		expect(((fetchImpl.mock.calls[1]?.[1] as RequestInit).headers as Headers).get("Idempotency-Key")).toBe("stable-steer-id");
	});
	it("routes a Cloud review conversation and prompt suggestion to their session routes", async () => {
		const fetchImpl = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ events: [], hasMore: false, nextAfter: 0, event: {}, turnId: "t", prompt: "" }), { status: 202, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		await client.listReviewChatEvents("org", "session", "run", { after: 7, limit: 500 });
		await client.sendReviewChatMessage("org", "session", "run", "Why?", { idempotencyKey: "message-1" });
		await client.interruptReviewChat("org", "session", "run");
		await client.suggestChatPrompt("org", "session", { turnId: "t", messages: [{ role: "user", text: "Hi" }] });
		const calls = fetchImpl.mock.calls as Array<[string, RequestInit]>;
		expect(calls[0][0]).toBe("https://cloud.example.test/api/cloud/v1/orgs/org/sessions/session/reviews/run/chat-events?after=7&limit=500");
		expect(calls[1][0]).toContain("/orgs/org/sessions/session/reviews/run/chat/messages");
		expect(JSON.parse(calls[1][1].body as string)).toEqual({ text: "Why?" });
		expect(new Headers(calls[1][1].headers).get("Idempotency-Key")).toBe("message-1");
		expect(calls[2][0]).toContain("/orgs/org/sessions/session/reviews/run/chat/interrupt");
		expect(calls[3][0]).toContain("/orgs/org/sessions/session/chat/prompt-suggestion");
		expect(JSON.parse(calls[3][1].body as string)).toEqual({ turnId: "t", messages: [{ role: "user", text: "Hi" }] });
	});
	it("routes cloud automations to their organization routes, a run now with an Idempotency-Key", async () => {
		const fetchImpl = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ items: [], page: { hasMore: false }, automation: {}, run: {}, subscribed: true }), { status: 200, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		await client.listAutomations("org", { projectId: "p1", limit: 100 });
		await client.createAutomation("org", { projectId: "p1", displayName: "Debt", prompt: "List debt.", harness: "codex", rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0", timezone: "Asia/Kolkata", mode: "trusted", maxRuntimeMinutes: 60, deleteSessionOnComplete: false, enabled: true });
		await client.updateAutomation("org", "a1", { enabled: false });
		await client.runAutomationNow("org", "a1", { idempotencyKey: "run-1" });
		await client.setAutomationSubscription("org", "a1", false);
		const calls = fetchImpl.mock.calls as Array<[string, RequestInit]>;
		expect(calls[0][0]).toBe("https://cloud.example.test/api/cloud/v1/orgs/org/automations?projectId=p1&limit=100");
		expect(calls[1][1].method).toBe("POST");
		expect(JSON.parse(calls[1][1].body as string)).toMatchObject({ rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0;BYSECOND=0", timezone: "Asia/Kolkata" });
		expect(calls[2]).toEqual([expect.stringContaining("/orgs/org/automations/a1"), expect.objectContaining({ method: "PATCH" })]);
		expect(calls[3][0]).toContain("/orgs/org/automations/a1/runs");
		expect(calls[3][1].method).toBe("POST");
		expect(new Headers(calls[3][1].headers).get("Idempotency-Key")).toBe("run-1");
		expect(calls[4]).toEqual([expect.stringContaining("/orgs/org/automations/a1/subscription"), expect.objectContaining({ method: "DELETE" })]);
	});
	it("gives a run now an Idempotency-Key when the caller names none", async () => {
		const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({ run: {} }), { status: 202, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		await client.runAutomationNow("org", "a1");
		expect(new Headers((fetchImpl.mock.calls[0]?.[1] as RequestInit).headers).get("Idempotency-Key")).toBeTruthy();
	});
	it("routes an ACP approval decision to the session request", async () => {
		const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 202, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test/api/cloud/v1", getToken: async () => "token", fetchImpl });
		await client.decideChatApproval("org", "session", "request", "allow-once");
		expect(fetchImpl.mock.calls[0]?.[0]).toContain("/orgs/org/sessions/session/approvals/request/decide");
		expect(JSON.parse((fetchImpl.mock.calls[0]?.[1] as RequestInit).body as string)).toEqual({ decisionId: "allow-once" });
	});
	it("routes the answer to an agent's question to the session request", async () => {
		const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 202, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		await client.resolveChatInput("org", "session", "request", { action: "accept", content: { db: "Postgres" } });
		expect(String(fetchImpl.mock.calls[0]?.[0])).toBe("https://cloud.example.test/api/cloud/v1/orgs/org/sessions/session/inputs/request/resolve");
		expect(JSON.parse((fetchImpl.mock.calls[0]?.[1] as RequestInit).body as string)).toEqual({ action: "accept", content: { db: "Postgres" } });
	});
	// A member who may not direct the turn, or a viewer writing to a PR, is
	// refused that one thing: their organization access is unchanged.
	it("does not treat a refused answer or PR write as lost organization access", async () => {
		const refused = () => new Response(JSON.stringify({ error: { code: "forbidden", message: "no" } }), { status: 403, headers: { "Content-Type": "application/json" } });
		const fetchImpl = vi.fn().mockImplementation(async () => refused());
		const onForbidden = vi.fn();
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl, onForbidden });
		const pr = "https://github.com/acme/app/pull/7";
		for (const write of [
			() => client.resolveChatInput("org", "session", "request", { action: "decline" }),
			() => client.postPullRequestComment("org", "session", 7, { prUrl: pr, body: "Thanks" }),
			() => client.resolvePullRequestThread("org", "session", 7, "PRRT_1", pr),
			() => client.changePullRequestState("org", "session", 7, { prUrl: pr, action: "close" }),
			() => client.mergeSessionPullRequest("org", "session", 7, { prUrl: pr, expectedHeadSha: "abc" }),
		]) await expect(write()).rejects.toBeTruthy();
		expect(fetchImpl).toHaveBeenCalledTimes(5);
		expect(onForbidden).not.toHaveBeenCalled();
	});

	it("cancels an active interface transition through the Cloud API", async () => {
		const fetchImpl = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		);
		const client = createCloudCpClient({
			baseUrl: "https://cloud.example.test",
			getToken: async () => "bearer-token",
			fetchImpl,
		});

		await expect(client.cancelInterfaceTransition("org/a", "session b")).resolves.toEqual({ ok: true });
		expect(fetchImpl).toHaveBeenCalledWith(
			"https://cloud.example.test/api/cloud/v1/orgs/org%2Fa/sessions/session%20b/interface-transition",
			expect.objectContaining({ method: "DELETE" }),
		);
	});

	it("acknowledges an interface transition notice through the Cloud API", async () => {
		const fetchImpl = vi.fn().mockResolvedValue(
			new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		);
		const client = createCloudCpClient({
			baseUrl: "https://cloud.example.test",
			getToken: async () => "bearer-token",
			fetchImpl,
		});

		await expect(
			client.acknowledgeInterfaceTransitionNotice("org/a", "session b", "transition/c"),
		).resolves.toEqual({ ok: true });
		expect(fetchImpl).toHaveBeenCalledWith(
			"https://cloud.example.test/api/cloud/v1/orgs/org%2Fa/sessions/session%20b/interface-transition/transition%2Fc/notice-acknowledgement",
			expect.objectContaining({ method: "PUT" }),
		);
	});
});

describe("cloud control-plane Coder template parameters", () => {
	it("reads one template's parameters from the encoded coder-templates route", async () => {
		const parameters = [{ name: "region", type: "string", mutable: true, required: false, defaultValue: "eu" }];
		const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({ parameters }), { status: 200, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		await expect(client.getCoderTemplateParameters("org/a", "tpl 1")).resolves.toEqual({ parameters });
		expect(fetchImpl).toHaveBeenCalledWith(
			"https://cloud.example.test/api/cloud/v1/orgs/org%2Fa/coder-templates/tpl%201/parameters",
			expect.objectContaining({ method: "GET" }),
		);
	});

	it("evaluates a template's parameters with draft values", async () => {
		const parameters = [{ name: "other_github_repo", type: "string", mutable: false, required: false, defaultValue: "" }];
		const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({ parameters }), { status: 200, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		await expect(client.evaluateCoderTemplateParameters("org/a", "tpl 1", { github_repos: "[\"Other\"]" })).resolves.toEqual({ parameters });
		const [url, init] = fetchImpl.mock.calls[0];
		expect(url).toBe("https://cloud.example.test/api/cloud/v1/orgs/org%2Fa/coder-templates/tpl%201/parameters/evaluate");
		expect(init).toMatchObject({ method: "POST" });
		expect(JSON.parse(String(init.body))).toEqual({ values: { github_repos: "[\"Other\"]" } });
	});
});

describe("cloud control-plane harness versions", () => {
	const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

	it("lists the organization's harness versions, refreshing the newest releases on request", async () => {
		const fetchImpl = vi.fn().mockImplementation(async () => ok({ editable: true, agents: [] }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		await expect(client.listOrgHarnessVersions("org/a")).resolves.toEqual({ editable: true, agents: [] });
		await client.listOrgHarnessVersions("org/a", { refresh: true });
		expect(fetchImpl.mock.calls[0][0]).toBe("https://cloud.example.test/api/cloud/v1/orgs/org%2Fa/harness-versions");
		expect(fetchImpl.mock.calls[1][0]).toBe("https://cloud.example.test/api/cloud/v1/orgs/org%2Fa/harness-versions?refresh=true");
	});

	it("updates a harness to the version the caller saw, and resets it to the AO-tested one", async () => {
		const fetchImpl = vi.fn().mockImplementation(async () => ok({ agentId: "codex" }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		await client.installOrgHarnessVersion("org-1", "codex", "0.167.0");
		const [url, init] = fetchImpl.mock.calls[0];
		expect(url).toBe("https://cloud.example.test/api/cloud/v1/orgs/org-1/harness-versions/codex/install");
		expect(init).toMatchObject({ method: "POST" });
		expect(JSON.parse(String(init.body))).toEqual({ method: "ao-cloud", operation: "update", expectedVersion: "0.167.0" });
		await client.resetOrgHarnessVersion("org-1", "codex");
		expect(fetchImpl.mock.calls[1][0]).toBe("https://cloud.example.test/api/cloud/v1/orgs/org-1/harness-versions/codex");
		expect(fetchImpl.mock.calls[1][1]).toMatchObject({ method: "DELETE" });
	});
});

describe("cloud control-plane data retention", () => {
	const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
	const retention = { retentionDays: 180, defaultDays: 180, options: [30, 60, 90, 180, 365], updatedAt: null };

	it("reads the signed-in user's retention", async () => {
		const fetchImpl = vi.fn().mockImplementation(async () => json(retention));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		await expect(client.getDataRetention()).resolves.toEqual(retention);
		const [url, init] = fetchImpl.mock.calls[0];
		expect(url).toBe("https://cloud.example.test/api/cloud/v1/me/data-retention");
		expect(init).toMatchObject({ method: "GET" });
	});

	it("records the default worker session interface", async () => {
		const fetchImpl = vi.fn().mockImplementation(async () => json({ interfaceMode: "chat" }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		await expect(client.putDefaultInterface({ interfaceMode: "chat" })).resolves.toEqual({ interfaceMode: "chat" });
		const [url, init] = fetchImpl.mock.calls[0];
		expect(url).toBe("https://cloud.example.test/api/cloud/v1/me/default-interface");
		expect(init).toMatchObject({ method: "PUT" });
		expect(JSON.parse(String(init.body))).toEqual({ interfaceMode: "chat" });
	});

	it("counts with a dry run, then changes the period", async () => {
		const fetchImpl = vi.fn()
			.mockImplementationOnce(async () => json({ ...retention, sessionsToDelete: 4 }))
			.mockImplementationOnce(async () => json({ ...retention, retentionDays: 30, updatedAt: "2026-11-15T10:00:00Z", sessionsToDelete: 4 }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		await expect(client.putDataRetention({ retentionDays: 30, dryRun: true })).resolves.toMatchObject({ retentionDays: 180, sessionsToDelete: 4 });
		await expect(client.putDataRetention({ retentionDays: 30, dryRun: false })).resolves.toMatchObject({ retentionDays: 30, sessionsToDelete: 4 });
		for (const [index, dryRun] of [[0, true], [1, false]] as const) {
			const [url, init] = fetchImpl.mock.calls[index];
			expect(url).toBe("https://cloud.example.test/api/cloud/v1/me/data-retention");
			expect(init).toMatchObject({ method: "PUT" });
			expect(JSON.parse(String(init.body))).toEqual({ retentionDays: 30, dryRun });
		}
	});

	it("goes back to the default with retentionDays null", async () => {
		const fetchImpl = vi.fn().mockImplementation(async () => json({ ...retention, followsDefault: true, sessionsToDelete: 0 }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		await expect(client.putDataRetention({ retentionDays: null })).resolves.toMatchObject({ followsDefault: true });
		expect(JSON.parse(String(fetchImpl.mock.calls[0][1].body))).toEqual({ retentionDays: null });
	});

	it("surfaces the control plane's refusal with its code and message", async () => {
		const fetchImpl = vi.fn()
			.mockImplementationOnce(async () => json({ error: "Bad Request", code: "invalid_retention", message: "Choose one of the offered periods.", requestId: "r-1" }, 400))
			.mockImplementationOnce(async () => json({ error: "Unauthorized", code: "unauthorized", message: "Sign in again.", requestId: "r-2" }, 401));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		await expect(client.putDataRetention({ retentionDays: 45, dryRun: true })).rejects.toMatchObject({
			status: 400, code: "invalid_retention", message: "Choose one of the offered periods.",
		});
		await expect(client.putDataRetention({ retentionDays: 30, dryRun: true })).rejects.toBeInstanceOf(CloudCpAuthError);
	});
});

describe("cloud control-plane billing Checkout", () => {
	const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

	// A control plane decodes the Checkout body strictly: one without yearly billing refuses
	// any interval field, so a monthly Checkout must send the plan alone, byte for byte.
	it("sends the plan alone for monthly, and interval only for a yearly Checkout", async () => {
		const fetchImpl = vi.fn().mockImplementation(async () => json({ url: "https://checkout.stripe.test/cs" }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		await client.createBillingCheckout("org-1", "starter");
		await client.createBillingCheckout("org-1", "starter", { interval: "month" });
		await client.createBillingCheckout("org-1", "pro", { interval: "year" });
		const calls = fetchImpl.mock.calls as Array<[string, RequestInit]>;
		for (const [url, init] of calls) {
			expect(url).toBe("https://cloud.example.test/api/cloud/v1/orgs/org-1/billing/checkout");
			expect(init).toMatchObject({ method: "POST" });
		}
		expect(calls.map(([, init]) => init.body)).toEqual([
			JSON.stringify({ plan: "starter" }),
			JSON.stringify({ plan: "starter" }),
			JSON.stringify({ plan: "pro", interval: "year" }),
		]);
	});

	it("surfaces a refused yearly Checkout with its code", async () => {
		const fetchImpl = vi.fn().mockImplementation(async () => json({ error: "Unprocessable Entity", code: "UNKNOWN_PLAN", message: "This plan isn't sold yearly. Choose monthly billing." }, 422));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		await expect(client.createBillingCheckout("org-1", "starter", { interval: "year" })).rejects.toMatchObject({ status: 422, code: "UNKNOWN_PLAN" });
	});
});

describe("cloud control-plane new-task model catalogs", () => {
	it("loads the agent's catalog from the encoded organization route", async () => {
		const catalog = { models: [{ id: "claude-sonnet-test", displayName: "Sonnet", default: true }], source: "release", cliVersion: "2.1.287" };
		const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify(catalog), { status: 200, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });

		await expect(client.listUserAgentModels("org/a", "claude-code")).resolves.toEqual(catalog);
		expect(fetchImpl).toHaveBeenCalledWith(
			"https://cloud.example.test/api/cloud/v1/orgs/org%2Fa/providers/claude-code/models",
			expect.objectContaining({ method: "GET" }),
		);
	});

	// The composer tells an older control plane (no route, no envelope) from a
	// handler's own 404 and from an agent with no Cloud catalog by these fields.
	it.each([
		{ status: 409, body: JSON.stringify({ error: "Conflict", code: "MODEL_CATALOG_UNAVAILABLE", message: "No catalog" }), code: "MODEL_CATALOG_UNAVAILABLE" },
		{ status: 404, body: JSON.stringify({ error: "Not Found", code: "not_found", message: "Organization not found" }), code: "not_found" },
		{ status: 404, body: "404 page not found", code: undefined },
	])("reports a $status catalog failure with code $code", async ({ status, body, code }) => {
		const fetchImpl = vi.fn().mockResolvedValue(new Response(body, { status }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });

		await expect(client.listUserAgentModels("org", "opencode")).rejects.toMatchObject({ name: "CloudCpError", status, code });
	});
});

describe("cloud control-plane session lifecycle", () => {
	it("uses the cloud review endpoints for an encoded session", async () => {
		const fetchMock = vi.fn(
			async () =>
				new Response(JSON.stringify({ sessionId: "session/1", reviews: [], runs: [] }), {
					status: 201,
					headers: { "Content-Type": "application/json" },
				}),
		);
		const client = createCloudCpClient({
			baseUrl: "https://cloud.example.test/",
			getToken: async () => "token",
			fetchImpl: fetchMock as typeof fetch,
		});

		await client.triggerSessionReviews("org/1", "session/1");

		expect(fetchMock).toHaveBeenCalledWith(
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/reviews/trigger",
			expect.objectContaining({ method: "POST" }),
		);
	});

	it("asks the control plane to deliver a stored review to the worker", async () => {
		const fetchMock = vi.fn(
			async (_input: RequestInfo | URL, _init?: RequestInit) =>
				new Response(JSON.stringify({ event: { sequence: 12 } }), {
					status: 202,
					headers: { "Content-Type": "application/json" },
				}),
		);
		const client = createCloudCpClient({
			baseUrl: "https://cloud.example.test/",
			getToken: async () => "token",
			fetchImpl: fetchMock as typeof fetch,
		});

		await client.sendSessionReviewToWorker("org/1", "session/1", "run/1", {
			idempotencyKey: "review-run-1",
		});

		expect(fetchMock).toHaveBeenCalledWith(
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/reviews/run%2F1/send",
			expect.objectContaining({ method: "POST" }),
		);
		const request = fetchMock.mock.calls[0]?.[1] as RequestInit;
		expect(new Headers(request.headers).get("Idempotency-Key")).toBe("review-run-1");
	});

	it("inspects and installs only through typed cloud harness routes", async () => {
		const fetchMock = vi.fn(
			async () =>
				new Response(JSON.stringify({ harness: "cursor", status: "ready" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
		);
		const client = createCloudCpClient({
			baseUrl: "https://cloud.example.test/",
			getToken: async () => "token",
			fetchImpl: fetchMock as typeof fetch,
		});

		await client.installSessionReviewerHarness("org/1", "session/1", "cursor");

		expect(fetchMock).toHaveBeenCalledWith(
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/reviewer-harnesses/cursor/install",
			expect.objectContaining({ method: "POST" }),
		);
	});
	it("pages startup events through JSON without opening an SSE stream", async () => {
		const page = { events: [{ sessionId: "session/1", sequence: 4, type: "worker.ready", payload: {}, createdAt: "2026-09-29T00:00:00Z" }], hasMore: false, nextAfter: 4 };
		const fetchMock = vi.fn(async () => new Response(JSON.stringify(page), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		}));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl: fetchMock as typeof fetch });
		await expect(client.listChatEvents("org/1", "session/1", { after: 3, limit: 500 })).resolves.toEqual(page);
		expect(fetchMock).toHaveBeenCalledWith(
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/chat-events?after=3&limit=500",
			expect.objectContaining({ method: "GET" }),
		);
		expect(new Headers((fetchMock.mock.calls as unknown as Array<[string, RequestInit]>)[0]?.[1].headers).get("authorization")).toBe("Bearer token");
		await client.listChatEvents("org/1", "session/1", { after: 0, limit: 500, types: ["workspace.script.step", "agent.ready"] });
		expect(fetchMock).toHaveBeenLastCalledWith(
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/chat-events?after=0&limit=500&types=workspace.script.step%2Cagent.ready",
			expect.objectContaining({ method: "GET" }),
		);
		await client.listChatEvents("org/1", "session/1", { before: 40, since: "2026-11-08T10:00:00.000Z", limit: 500 });
		expect(fetchMock).toHaveBeenLastCalledWith(
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/chat-events?limit=500&before=40&since=2026-11-08T10%3A00%3A00.000Z",
			expect.objectContaining({ method: "GET" }),
		);
	});

	it("reads a Cloud project and patches only supplied settings", async () => {
		const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ project: { id: "project" } }), { headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.test", getToken: async () => "token", fetchImpl: fetchMock });
		await client.getProject("org/1", "project/1");
		await client.updateProjectSettings("org/1", "project/1", { config: { autoReview: false } });
		expect(fetchMock.mock.calls[0]?.[0]).toBe("https://cloud.test/api/cloud/v1/orgs/org%2F1/projects/project%2F1");
		expect(fetchMock.mock.calls[1]?.[0]).toBe("https://cloud.test/api/cloud/v1/orgs/org%2F1/projects/project%2F1/settings");
		expect(fetchMock.mock.calls[1]?.[1]).toEqual(expect.objectContaining({ method: "PATCH", body: JSON.stringify({ config: { autoReview: false } }) }));
		const headers = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
		expect(headers.get("X-AO-Client-Agents")).toBe("claude-code,codex,cursor,opencode,agy");
		expect(headers.get("Authorization")).toBe("Bearer token");
		expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).has("X-AO-Client-Agents")).toBe(false);
	});
	it("reads an organization's members from its encoded members route", async () => {
		const members = [{ userId: "u-1", email: "asha@acme.dev", displayName: "Asha Rao", role: "owner", createdAt: "2026-11-01T00:00:00Z" }];
		const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ members }), { headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.test", getToken: async () => "token", fetchImpl: fetchMock });
		await expect(client.listOrgMembers("org/1")).resolves.toEqual({ members });
		expect(fetchMock.mock.calls[0]?.[0]).toBe("https://cloud.test/api/cloud/v1/orgs/org%2F1/members");
		expect(fetchMock.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ method: "GET" }));
	});
	it("uses the organization GitHub App installation and repository routes", async () => {
		const responses = [
			{ installationUrl: "https://github.com/apps/ao/installations/new", expiresAt: "2026-09-22T12:00:00Z" },
			{ installations: [] },
			{ items: [], page: { hasMore: false } },
			{ project: { id: "project-1" } },
		];
		const fetchMock = vi.fn(async () =>
			new Response(JSON.stringify(responses.shift()), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		);
		const client = createCloudCpClient({
			baseUrl: "https://cloud.example.test",
			getToken: async () => "token",
			fetchImpl: fetchMock as typeof fetch,
		});

		await client.startGitHubInstallation("org/1");
		await client.listGitHubInstallations("org/1");
		await client.listGitHubRepositories("org/1");
		await client.createGitHubProject("org/1", {
			githubRepositoryId: "42",
			displayName: "widgets",
			config: { worker: { agent: "codex" } },
		});

		const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
		expect(calls.map(([url]) => url)).toEqual([
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/github/installations/start",
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/github/installations",
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/github/repositories",
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/github/projects",
		]);
		expect(calls[0]?.[1]).toEqual(expect.objectContaining({ method: "POST" }));
		expect(calls[3]?.[1]).toEqual(expect.objectContaining({
			method: "POST",
			body: JSON.stringify({
				githubRepositoryId: "42",
				displayName: "widgets",
				config: { worker: { agent: "codex" } },
			}),
		}));
	});

	it("creates a repository for a local folder and a workspace project from it", async () => {
		const repository = { githubRepositoryId: "77", name: "notes", fullName: "acme/notes", htmlUrl: "https://github.com/acme/notes", defaultBranch: "main", visibility: "private", isPrivate: true, isArchived: false, access: "write", grantedAt: "" };
		const responses: Array<[number, unknown]> = [
			[201, { repository, created: true, pushPath: "/api/cloud/v1/orgs/org-1/github/git/acme/notes.git" }],
			[201, { project: { id: "project-1", config: { layout: "workspace" } } }],
		];
		const fetchMock = vi.fn(async () => {
			const [status, body] = responses.shift() ?? [500, {}];
			return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
		});
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl: fetchMock as typeof fetch });

		await expect(client.createGitHubRepository("org-1", { name: "notes", owner: "acme" })).resolves.toEqual({
			repository,
			created: true,
			pushPath: "/api/cloud/v1/orgs/org-1/github/git/acme/notes.git",
		});
		await client.createGitHubProject("org-1", {
			githubRepositoryId: "77",
			displayName: "Platform",
			config: { layout: "workspace", agentStartsIn: "parent", repos: [{ url: "https://github.com/acme/api" }] },
		}, { idempotencyKey: "create-1" });

		const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
		expect(calls[0]?.[0]).toBe("https://cloud.example.test/api/cloud/v1/orgs/org-1/github/repositories");
		expect(calls[0]?.[1]).toEqual(expect.objectContaining({ method: "POST", body: JSON.stringify({ name: "notes", owner: "acme" }) }));
		expect(new Headers(calls[1]?.[1].headers).get("Idempotency-Key")).toBe("create-1");
		expect(JSON.parse(calls[1]?.[1].body as string).config.layout).toBe("workspace");
	});

	it("never sends a project's layout in a settings write, and keeps a repository description within the limit", async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({ project: {} }), { status: 200, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl: fetchMock as typeof fetch });

		await client.updateProjectSettings("org-1", "p-1", { config: { layout: "workspace", repos: [{ url: "https://github.com/acme/web" }] } as never });
		await client.createGitHubRepository("org-1", { name: "notes", description: "é".repeat(400) });

		const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
		expect(JSON.parse(calls[0]?.[1].body as string)).toEqual({ config: { repos: [{ url: "https://github.com/acme/web" }] } });
		expect([...JSON.parse(calls[1]?.[1].body as string).description]).toHaveLength(MAX_GITHUB_REPOSITORY_DESCRIPTION);
	});

	it("surfaces a repository creation refusal with its code and message", async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: "unprocessable", code: "repository_owner_required", message: "Choose the GitHub account for the new repository." }), { status: 422, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl: fetchMock as typeof fetch });

		const error = await client.createGitHubRepository("org-1", { name: "notes" }).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(CloudCpError);
		expect(error).toMatchObject({ status: 422, code: "repository_owner_required", message: "Choose the GitHub account for the new repository." });
	});

	it("loads detailed pull requests for a cloud session", async () => {
		const fetchMock = vi.fn(async () =>
			new Response(JSON.stringify({ sessionId: "session/1", pullRequests: [] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
		);
		const client = createCloudCpClient({
			baseUrl: "https://cloud.example.test/",
			getToken: async () => "token",
			fetchImpl: fetchMock as typeof fetch,
		});

		const response = await client.listSessionPullRequests("org/1", "session/1");

		expect(response).toEqual({ sessionId: "session/1", pullRequests: [] });
		expect(fetchMock).toHaveBeenCalledWith(
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/pull-requests",
			expect.objectContaining({ method: "GET" }),
		);
	});

	it("merges a cloud pull request with its URL and reviewed head", async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({ status: "merge_accepted" }), {
			status: 202,
			headers: { "Content-Type": "application/json" },
		}));
		const client = createCloudCpClient({
			baseUrl: "https://cloud.example.test",
			getToken: async () => "token",
			fetchImpl: fetchMock as typeof fetch,
		});
		await expect(client.mergePullRequest("org/1", "session/1", 7, "https://github.com/acme/repo/pull/7", "abc123"))
			.resolves.toEqual({ status: "merge_accepted" });
		expect(fetchMock).toHaveBeenCalledWith(
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/pull-requests/7/merge",
			expect.objectContaining({ method: "POST", body: JSON.stringify({ prUrl: "https://github.com/acme/repo/pull/7", expectedHeadSha: "abc123" }) }),
		);
	});

	it("posts explicit resume intent for one encoded session", async () => {
		const fetchMock = vi.fn(async () =>
			new Response(
				JSON.stringify({
					session: {
						id: "session/1",
						sandboxProvider: "coder",
						desiredState: "running",
						observedState: "stopped",
					},
				}),
				{ status: 202, headers: { "Content-Type": "application/json" } },
			),
		);
		const client = createCloudCpClient({
			baseUrl: "https://cloud.example.test/",
			getToken: async () => "token",
			fetchImpl: fetchMock as typeof fetch,
		});

		const response = await client.resumeSession("org/1", "session/1");

		expect(response.session.desiredState).toBe("running");
		expect(fetchMock).toHaveBeenCalledWith(
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/resume",
			expect.objectContaining({ method: "POST" }),
		);
	});

	it("gets Docker workspace summary and encodes selected diff paths", async () => {
		const fetchMock = vi.fn(async () =>
			new Response(
				JSON.stringify({
					files: [],
					diffBaseRef: "HEAD",
					truncated: { combined: false, stats: false },
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
		);
		const client = createCloudCpClient({
			baseUrl: "https://cloud.example.test",
			getToken: async () => "token",
			fetchImpl: fetchMock as typeof fetch,
		});

		await client.getWorkspaceDiff("org/1", "session/1");
		await client.readWorkspaceDiffFile("org/1", "session/1", "notes/one two.txt");

		expect(fetchMock).toHaveBeenNthCalledWith(
			1,
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/workspace/diff",
			expect.anything(),
		);
		expect(fetchMock).toHaveBeenNthCalledWith(
			2,
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/workspace/file/diff?path=notes%2Fone+two.txt",
			expect.anything(),
		);
	});

	it("calls the complete provider-neutral workspace review contract", async () => {
		const fetchMock = vi.fn(async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({
			baseUrl: "https://cloud.example.test",
			getToken: async () => "token",
			fetchImpl: fetchMock as typeof fetch,
		});

		await client.getWorkspaceReview("org/1", "session/1");
		await client.getWorkspaceReviewTree("org/1", "session/1", "src/lib");
		await client.searchWorkspaceReview("org/1", "session/1", { query: "app", cursor: "next", limit: 20 });
		await client.getWorkspaceReviewFile("org/1", "session/1", { path: "src/App.tsx", scope: "committed", commitSha: "abc" });
		await client.getWorkspaceReviewDiffs("org/1", "session/1", {
			scope: "staged", paths: ["src/App.tsx"], contextLines: 5, ignoreWhitespace: true, workspaceVersion: "v1",
		});
		await client.getWorkspaceReviewRevision("org/1", "session/1", {
			path: "src/App.tsx", scope: "unstaged", side: "before", workspaceVersion: "v1", expectedRevision: "r1",
		});
		await client.updateWorkspaceReviewFile("org/1", "session/1", {
			path: "src/App.tsx", content: "updated\n", expectedFileFingerprint: "fp1",
		});

		const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
		expect(calls.map(([request]) => request)).toEqual([
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/workspace/review",
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/workspace/tree?path=src%2Flib",
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/workspace/search?query=app&cursor=next&limit=20",
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/workspace/review/file?path=src%2FApp.tsx&scope=committed&commitSha=abc",
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/workspace/review/diffs",
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/workspace/review/revision?path=src%2FApp.tsx&scope=unstaged&side=before&workspaceVersion=v1&expectedRevision=r1",
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/workspace/review/file",
		]);
		expect(fetchMock).toHaveBeenNthCalledWith(5, expect.any(String), expect.objectContaining({ method: "POST", body: JSON.stringify({
			scope: "staged", paths: ["src/App.tsx"], contextLines: 5, ignoreWhitespace: true, workspaceVersion: "v1",
		}) }));
		expect(fetchMock).toHaveBeenNthCalledWith(7, expect.any(String), expect.objectContaining({ method: "PUT", body: JSON.stringify({
			path: "src/App.tsx", content: "updated\n", expectedFileFingerprint: "fp1",
		}) }));
	});

	it("calls the review view routes and threads a view through the existing review routes", async () => {
		const fetchMock = vi.fn(async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl: fetchMock as typeof fetch });
		const tip = "a".repeat(40);
		const base = "b".repeat(40);
		const view = { prNumber: 12, sourceUrl: "https://github.com/acme/app/pull/12", expectedTipSha: tip, expectedBaseSha: base, commitShas: ["c1", "c2"] };

		await client.getWorkspaceBranches("org", "s", { repository: "docs" });
		await client.getWorkspaceHistory("org", "s", { branch: "origin/feat/x" });
		await client.getWorkspaceHistory("org", "s", { prNumber: 12, sourceUrl: view.sourceUrl }, { repository: "docs" });
		await client.getWorkspaceCommitSelection("org", "s", { branch: "feat/x", expectedTipSha: tip, commitShas: [] });
		await client.getWorkspaceReviewDiffs("org", "s", { scope: "committed", paths: ["a.ts"], contextLines: 3, ignoreWhitespace: false, ...view });
		await client.getWorkspaceReviewRevision("org", "s", { path: "a.ts", scope: "committed", side: "after", ...view });
		await client.getWorkspaceReviewFile("org", "s", { path: "a.ts", scope: "committed", ...view });
		await client.resolveFileReference("org", "s", { repository: "docs" } as Parameters<typeof client.resolveFileReference>[2]);

		const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>;
		const prefix = "https://cloud.example.test/api/cloud/v1/orgs/org/sessions/s";
		const viewQuery = `prNumber=12&sourceUrl=${encodeURIComponent(view.sourceUrl).replace(/%20/g, "+")}&expectedTipSha=${tip}&expectedBaseSha=${base}&commitShas=c1&commitShas=c2`;
		expect(calls.map(([url]) => url)).toEqual([
			`${prefix}/workspace/branches?repository=docs`,
			`${prefix}/workspace/history?branch=origin%2Ffeat%2Fx`,
			`${prefix}/workspace/history?prNumber=12&sourceUrl=${encodeURIComponent(view.sourceUrl)}&repository=docs`,
			`${prefix}/workspace/history/selection`,
			`${prefix}/workspace/review/diffs`,
			`${prefix}/workspace/review/revision?path=a.ts&scope=committed&side=after&${viewQuery}`,
			`${prefix}/workspace/review/file?path=a.ts&scope=committed&${viewQuery}`,
			`${prefix}/conversation/file-references/resolve`,
		]);
		expect(calls[3][1]).toMatchObject({ method: "POST" });
		expect(JSON.parse(calls[3][1].body as string)).toEqual({ branch: "feat/x", expectedTipSha: tip, commitShas: [] });
		expect(JSON.parse(calls[4][1].body as string)).toEqual({ scope: "committed", paths: ["a.ts"], contextLines: 3, ignoreWhitespace: false, ...view });
		expect(calls[7][1]).toMatchObject({ method: "POST" });
		expect(JSON.parse(calls[7][1].body as string)).toEqual({ repository: "docs" });
	});

	it("surfaces a worker without views as a typed 501", async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({ code: "WORKSPACE_VIEW_UNSUPPORTED", message: "unsupported" }), { status: 501, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl: fetchMock as typeof fetch });
		await expect(client.getWorkspaceBranches("org", "s")).rejects.toMatchObject({ status: 501, code: "WORKSPACE_VIEW_UNSUPPORTED" });
	});

	// A first pull request fetch can outlast the load balancer: the control
	// plane answers WORKSPACE_VIEW_PREPARING and keeps fetching, so the view is
	// asked again after Retry-After.
	it("asks again for a view the control plane is still preparing", async () => {
		const preparing = () => new Response(JSON.stringify({ code: "WORKSPACE_VIEW_PREPARING", message: "preparing" }), { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "0" } });
		const history = { view: { kind: "pull_request", name: "#12", tipSha: "a", baseSha: "b", baseRef: "origin/main", rangeMode: "since_base" }, commits: [], commitsTruncated: false, rangeSummary: { files: 0, additions: 0, deletions: 0 } };
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(preparing())
			.mockResolvedValueOnce(new Response(JSON.stringify(history), { status: 200, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl: fetchMock as typeof fetch });
		await expect(client.getWorkspaceHistory("org", "s", { prNumber: 12 })).resolves.toEqual(history);
		expect(fetchMock).toHaveBeenCalledTimes(2);

		const stillPreparing = vi.fn(async () => preparing());
		const giveUp = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl: stillPreparing as typeof fetch });
		await expect(giveUp.getWorkspaceBranches("org", "s")).rejects.toMatchObject({ status: 429, code: "WORKSPACE_VIEW_PREPARING" });
		expect(stillPreparing).toHaveBeenCalledTimes(4);
	});

	// The control plane serves the review summary it kept while the worker
	// reads a fresh one, saying how old it is in X-AO-Result-Age.
	it("reads a kept review summary's age and leaves a fresh one without it", async () => {
		const review = { workspaceVersion: "v1", files: [], truncated: false, sections: { unstaged: [], staged: [], untracked: [], committed: [] }, commits: [], summary: { files: 1, additions: 2, deletions: 0 } };
		const answer = (headers: Record<string, string>) => new Response(JSON.stringify(review), { status: 200, headers: { "Content-Type": "application/json", ...headers } });
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(answer({ "X-AO-Result-Age": "95" }))
			.mockResolvedValueOnce(answer({}))
			.mockResolvedValueOnce(answer({ "X-AO-Result-Age": "soon" }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl: fetchMock as typeof fetch });
		await expect(client.getWorkspaceReview("org", "s")).resolves.toEqual({ ...review, resultAgeSeconds: 95 });
		const fresh = await client.getWorkspaceReview("org", "s");
		expect(fresh).toEqual(review);
		expect(fresh).not.toHaveProperty("resultAgeSeconds");
		await expect(client.getWorkspaceReview("org", "s")).resolves.not.toHaveProperty("resultAgeSeconds");
	});

	// With no summary kept, the control plane answers WORKSPACE_REVIEW_PREPARING
	// while the worker still reads one; asking again joins that read.
	it("asks again for a review summary the control plane is still preparing, as for a view", async () => {
		const preparing = () => new Response(JSON.stringify({ code: "WORKSPACE_REVIEW_PREPARING", message: "preparing" }), { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "0" } });
		const review = { workspaceVersion: "v1", files: [], truncated: false, sections: { unstaged: [], staged: [], untracked: [], committed: [] }, commits: [], summary: { files: 0, additions: 0, deletions: 0 } };
		const fetchMock = vi.fn()
			.mockResolvedValueOnce(preparing())
			.mockResolvedValueOnce(new Response(JSON.stringify(review), { status: 200, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl: fetchMock as typeof fetch });
		await expect(client.getWorkspaceReview("org", "s", { repository: "docs" })).resolves.toEqual(review);
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
			"https://cloud.example.test/api/cloud/v1/orgs/org/sessions/s/workspace/review?repository=docs",
			"https://cloud.example.test/api/cloud/v1/orgs/org/sessions/s/workspace/review?repository=docs",
		]);

		const stillPreparing = vi.fn(async () => preparing());
		const giveUp = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl: stillPreparing as typeof fetch });
		await expect(giveUp.getWorkspaceReview("org", "s")).rejects.toMatchObject({ status: 429, code: "WORKSPACE_REVIEW_PREPARING" });
		expect(stillPreparing).toHaveBeenCalledTimes(4);

		// A view's preparing code is not the summary's: it fails at once.
		const viewCode = vi.fn(async () => new Response(JSON.stringify({ code: "WORKSPACE_VIEW_PREPARING", message: "preparing" }), { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "0" } }));
		const other = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl: viewCode as typeof fetch });
		await expect(other.getWorkspaceReview("org", "s")).rejects.toMatchObject({ status: 429, code: "WORKSPACE_VIEW_PREPARING" });
		expect(viewCode).toHaveBeenCalledTimes(1);
	});

	it("posts restore intent for one deleted, encoded session", async () => {
		const fetchMock = vi.fn(async () =>
			new Response(
				JSON.stringify({
					session: {
						id: "session/1",
						desiredState: "running",
					},
				}),
				{ status: 202, headers: { "Content-Type": "application/json" } },
			),
		);
		const client = createCloudCpClient({
			baseUrl: "https://cloud.example.test/",
			getToken: async () => "token",
			fetchImpl: fetchMock as typeof fetch,
		});

		const response = await client.restoreSession("org/1", "session/1");

		expect(response.session.desiredState).toBe("running");
		expect(fetchMock).toHaveBeenCalledWith(
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/restore",
			expect.objectContaining({ method: "POST" }),
		);
	});

	it("posts a startup retry for one encoded session without a body", async () => {
		const fetchMock = vi.fn(async () =>
			new Response(JSON.stringify({ session: { id: "session/1", runtimeState: "bootstrapping" } }), {
				status: 202,
				headers: { "Content-Type": "application/json" },
			}),
		);
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test/", getToken: async () => "token", fetchImpl: fetchMock as typeof fetch });

		const response = await client.retrySessionStartup("org/1", "session/1");

		expect(response.session.runtimeState).toBe("bootstrapping");
		expect(fetchMock).toHaveBeenCalledWith(
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/startup-retry",
			expect.objectContaining({ method: "POST" }),
		);
		const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
		expect(init.body).toBeUndefined();
	});

	it("surfaces an unavailable startup retry as a typed control-plane error", async () => {
		const fetchMock = vi.fn(async () =>
			new Response(JSON.stringify({ error: "conflict", code: "startup_retry_unavailable", message: "session is not retryable", requestId: "req-1" }), {
				status: 409,
				headers: { "Content-Type": "application/json" },
			}),
		);
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test/", getToken: async () => "token", fetchImpl: fetchMock as typeof fetch });

		await expect(client.retrySessionStartup("org", "session")).rejects.toMatchObject({
			name: "CloudCpError",
			status: 409,
			code: "startup_retry_unavailable",
		});
	});

	it("patches automatic CI feedback for one cloud session", async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({ session: { id: "session/1", autoInjectCI: false } }), { status: 200, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test/", getToken: async () => "token", fetchImpl: fetchMock as typeof fetch });

		await client.setSessionAutoInjectCI("org/1", "session/1", false);

		expect(fetchMock).toHaveBeenCalledWith(
			"https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/auto-inject-ci",
			expect.objectContaining({ method: "PATCH", body: JSON.stringify({ autoInjectCI: false }) }),
		);
	});

	it.each([
		["review feedback", "setSessionAutoInjectReview", "auto-inject-review", "autoInjectReview"],
		["terminate-on-merge", "setSessionMergePolicy", "merge-policy", "terminateOnPrMerge"],
	] as const)("patches %s for one cloud session", async (_label, method, path, field) => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({ session: { id: "session/1", [field]: false } }), { status: 200, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test/", getToken: async () => "token", fetchImpl: fetchMock as typeof fetch });

		await client[method]("org/1", "session/1", false);

		expect(fetchMock).toHaveBeenCalledWith(
			`https://cloud.example.test/api/cloud/v1/orgs/org%2F1/sessions/session%2F1/${path}`,
			expect.objectContaining({ method: "PATCH", body: JSON.stringify({ [field]: false }) }),
		);
	});
});

describe("Cloud control-plane rate limits", () => {
	it("keeps how long a 429 asks the caller to wait", async () => {
		const fetchImpl = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ code: "rate_limited", message: "Too many searches. Try again in a minute." }), {
			status: 429, headers: { "Content-Type": "application/json", "Retry-After": "60" },
		}));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		const error = await client.searchChats("org", { query: "login" }).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(CloudCpError);
		expect(error).toMatchObject({ status: 429, code: "rate_limited", retryAfterMs: 60_000, message: "Too many searches. Try again in a minute." });
	});

	it("reads Retry-After as seconds or as a date", () => {
		const now = Date.parse("2026-11-01T00:00:00Z");
		expect(retryAfterMs("60", now)).toBe(60_000);
		expect(retryAfterMs("Sun, 01 Nov 2026 00:00:30 GMT", now)).toBe(30_000);
		expect(retryAfterMs("Sat, 31 Oct 2026 00:00:00 GMT", now)).toBe(0);
		expect(retryAfterMs(null, now)).toBeUndefined();
		expect(retryAfterMs("soon", now)).toBeUndefined();
	});
});

describe("Cloud control-plane share links", () => {
	const ORG = "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b";
	const LINK = "0c927f48-7214-4fb1-833a-7c1af5b7bf80";
	const client = (response: () => Response) => {
		const fetchImpl = vi.fn().mockImplementation(async () => response());
		return { fetchImpl, client: createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl }) };
	};

	it("says how many grants removing who joined by a link changed", async () => {
		const { fetchImpl, client: cp } = client(() => new Response(JSON.stringify({ removedGrants: 3 }), { status: 200, headers: { "Content-Type": "application/json" } }));
		expect(await cp.revokeShareLink(ORG, "project", LINK, { removeJoined: true })).toEqual({ removedGrants: 3 });
		const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
		expect(url).toContain(`/orgs/${ORG}/projects/project/shares/${LINK}/revoke`);
		expect(init).toMatchObject({ method: "POST", body: JSON.stringify({ removeJoined: true }) });
	});

	it("takes a plain revoke's 204, or an older control plane's, with no body", async () => {
		const { fetchImpl, client: cp } = client(() => new Response(null, { status: 204 }));
		expect(await cp.revokeShareLink(ORG, "project", LINK)).toEqual({});
		expect((fetchImpl.mock.calls[0]?.[1] as RequestInit).body).toBeUndefined();
		// An older control plane ignores removeJoined and answers the same way.
		expect(await cp.revokeShareLink(ORG, "project", LINK, { removeJoined: true })).toEqual({});
	});

	it("reports a link already revoked as a 404", async () => {
		const { client: cp } = client(() => new Response(JSON.stringify({ code: "not_found", message: "Not found" }), { status: 404, headers: { "Content-Type": "application/json" } }));
		await expect(cp.revokeShareLink(ORG, "project", LINK)).rejects.toMatchObject({ status: 404 });
	});
});

describe("mentions and the personal inbox", () => {
	function recording(body: unknown = {}, status = 200) {
		const fetchImpl = vi.fn().mockImplementation(async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		const calls = () => fetchImpl.mock.calls as Array<[string, RequestInit]>;
		return { client, calls };
	}

	it("reads and marks the caller's notifications across organizations, and reads their events as JSON", async () => {
		const { client, calls } = recording({ items: [], page: { hasMore: false }, unreadCount: 0, latestSequence: 0, updated: 1, hasMore: false });
		await client.listMyNotifications({ status: "unread", limit: 20 });
		await client.changeMyNotificationState({ ids: ["n-1"], read: true });
		await client.changeMyNotificationState({ orgId: "org", sessionId: "session", read: true });
		await client.listMyNotificationEvents(7);
		expect(calls()[0][0]).toBe("https://cloud.example.test/api/cloud/v1/me/notifications?status=unread&limit=20");
		expect(calls()[1][0]).toBe("https://cloud.example.test/api/cloud/v1/me/notifications/state");
		expect(JSON.parse(calls()[1][1].body as string)).toEqual({ ids: ["n-1"], read: true });
		expect(JSON.parse(calls()[2][1].body as string)).toEqual({ orgId: "org", sessionId: "session", read: true });
		// The stream's route, read as JSON: what a refused stream reads meanwhile.
		expect(calls()[3][0]).toBe("https://cloud.example.test/api/cloud/v1/me/notification-events?after=7");
		expect(calls()[3][1].method).toBe("GET");
		expect(new Headers(calls()[3][1].headers).get("accept")).not.toBe("text/event-stream");
	});

	it("reads and changes the mention and reply switches", async () => {
		const before = { mentions: true, teamMentions: true, asideReplies: true };
		const after = { mentions: true, teamMentions: false, asideReplies: true };
		const fetchImpl = vi.fn()
			.mockResolvedValueOnce(new Response(JSON.stringify(before), { status: 200, headers: { "Content-Type": "application/json" } }))
			.mockResolvedValueOnce(new Response(JSON.stringify(after), { status: 200, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		const calls = () => fetchImpl.mock.calls as Array<[string, RequestInit]>;
		await expect(client.getMyNotificationPreferences()).resolves.toEqual(before);
		await expect(client.setMyNotificationPreferences({ teamMentions: false })).resolves.toEqual(after);
		expect(calls()[1][0]).toBe("https://cloud.example.test/api/cloud/v1/me/notification-preferences");
		expect(calls()[1][1].method).toBe("PUT");
		expect(JSON.parse(calls()[1][1].body as string)).toEqual({ teamMentions: false });
	});

	it("does not treat a comment 403 as a stale organization", async () => {
		const onForbidden = vi.fn();
		const fetchImpl = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ error: "forbidden", code: "prompt_forbidden", message: "No", requestId: "r" }), { status: 403, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl, onForbidden });
		await expect(client.replyToSessionAside("org", "s", "a", { text: "", clientMessageId: "c", sendToAgent: true, throughSequence: 1, seen: [] })).rejects.toMatchObject({ status: 403, code: "prompt_forbidden" });
		await expect(client.editSessionAsideReply("org", "s", "a", "r", { text: "x" })).rejects.toMatchObject({ status: 403 });
		await expect(client.deleteSessionAsideReply("org", "s", "a", "r")).rejects.toMatchObject({ status: 403 });
		expect(onForbidden).not.toHaveBeenCalled();
	});

	it("does not treat a refused reinvite as a stale organization", async () => {
		const onForbidden = vi.fn();
		const fetchImpl = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ error: "forbidden", message: "No", requestId: "r" }), { status: 403, headers: { "Content-Type": "application/json" } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl, onForbidden });
		await expect(client.reinviteTeamMember("org", "team", "member")).rejects.toMatchObject({ status: 403 });
		expect(onForbidden).not.toHaveBeenCalled();
	});

	it("sends an explicit zero limit for the threads view, and none when left out", async () => {
		const { client, calls } = recording({ items: [] });
		await client.listMyCommentThreads({ status: "open", limit: 0 });
		await client.listMyCommentThreads({ status: "open" });
		expect(calls()[0][0]).toBe("https://cloud.example.test/api/cloud/v1/me/comment-threads?status=open&limit=0");
		expect(calls()[1][0]).toBe("https://cloud.example.test/api/cloud/v1/me/comment-threads?status=open");
	});

	it("asks a session's @ menu by name", async () => {
		const { client, calls } = recording({ people: [], teams: [] });
		await client.listMentionCandidates("org", "session", { q: "pri", limit: 20 });
		expect(calls()[0][0]).toBe("https://cloud.example.test/api/cloud/v1/orgs/org/sessions/session/mention-candidates?q=pri&limit=20");
	});

	it("keeps a validation error's details, so a refused mention says why", async () => {
		const { client } = recording({ error: "validation_error", code: "validation_error", message: "mentions", requestId: "r", details: { field: "mentions", reason: "outside_session" } }, 422);
		await expect(client.sendSessionMessage("org", "session", { text: "@Ana hi", mentions: [{ kind: "person", userId: "u-ana" }] }, { idempotencyKey: "k" }))
			.rejects.toMatchObject({ status: 422, code: "validation_error", details: { field: "mentions", reason: "outside_session" } });
	});
});

describe("Cloud control-plane artifact share comments", () => {
	const thread = {
		id: "11111111-1111-4111-8111-111111111111",
		version: 3,
		status: "open",
		anchor: { path: "body>main:1>h1:1", tag: "h1", textHash: "9f2c00112233aabb", excerpt: "Title" },
		createdAt: "2026-11-23T10:00:00Z",
		updatedAt: "2026-11-23T10:00:00Z",
		resolvedBy: null,
		resolvedAt: null,
		sentToAgentAt: null,
		sentToAgentCount: 0,
		comments: [],
	};
	const snapshot = { version: 3, currentVersion: 3, revision: 41, you: { userId: "u", isOwner: true }, threads: [thread] };

	function commentsClient(respond: (url: string, init: RequestInit) => Response) {
		const onForbidden = vi.fn();
		const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => respond(String(url), init ?? {}));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl: fetchImpl as typeof fetch, onForbidden });
		return { client, fetchImpl, onForbidden, calls: () => fetchImpl.mock.calls as unknown as Array<[string, RequestInit]> };
	}

	const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
		new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

	it("lists a version's threads with the ETag to send next time", async () => {
		const { client, calls } = commentsClient(() => json(snapshot, 200, { ETag: '"r41-v3"' }));
		await expect(client.listArtifactShareComments("cf-staging/x7", { version: 3 })).resolves.toEqual({ notModified: false, etag: '"r41-v3"', snapshot });
		expect(calls()[0][0]).toBe("https://cloud.example.test/api/cloud/v1/artifact-shares/cf-staging%2Fx7/comments?version=3");
		expect(calls()[0][1].method).toBe("GET");
		expect(new Headers(calls()[0][1].headers).has("If-None-Match")).toBe(false);
	});

	it("sends If-None-Match and reports 304 as not modified", async () => {
		const { client, calls } = commentsClient(() => new Response(null, { status: 304, headers: { ETag: '"r41-v3"' } }));
		await expect(client.listArtifactShareComments("link", { etag: '"r41-v3"' })).resolves.toEqual({ notModified: true, etag: '"r41-v3"' });
		expect(calls()[0][0]).toBe("https://cloud.example.test/api/cloud/v1/artifact-shares/link/comments");
		expect(new Headers(calls()[0][1].headers).get("If-None-Match")).toBe('"r41-v3"');
	});

	it("keeps the caller's ETag when a 304 carries none", async () => {
		const { client } = commentsClient(() => new Response(null, { status: 304 }));
		await expect(client.listArtifactShareComments("link", { etag: '"r1-v1"' })).resolves.toEqual({ notModified: true, etag: '"r1-v1"' });
	});

	it("surfaces lost access and an unknown version as errors", async () => {
		const { client } = commentsClient((url) =>
			url.includes("version=9")
				? json({ code: "artifact_share_version_unknown", message: "Unknown version" }, 409)
				: json({ code: "not_found", message: "Not found" }, 404),
		);
		await expect(client.listArtifactShareComments("link")).rejects.toMatchObject({ status: 404, code: "not_found" });
		await expect(client.listArtifactShareComments("link", { version: 9 })).rejects.toMatchObject({ status: 409, code: "artifact_share_version_unknown" });
	});

	it("routes every write to its comment route with its body", async () => {
		const { client, calls } = commentsClient((_url, init) => (init.method === "DELETE" ? new Response(null, { status: 204 }) : json(thread, init.method === "POST" ? 201 : 200)));
		const anchor = thread.anchor;
		await client.createArtifactShareThread("link", { version: 3, anchor, body: "Rename this", clientId: "c1" });
		await client.replyArtifactShareThread("link", "t/1", { body: "Yes", clientId: "c2" });
		await client.setArtifactShareThreadStatus("link", "t/1", "resolved");
		await client.editArtifactShareComment("link", "c-1", { body: "Edited" });
		await expect(client.deleteArtifactShareComment("link", "c-1")).resolves.toBeUndefined();
		await client.markArtifactShareThreadSent("link", "t/1");
		const base = "https://cloud.example.test/api/cloud/v1/artifact-shares/link/comments";
		expect(calls().map(([url, init]) => [init.method, url, init.body === undefined ? undefined : JSON.parse(init.body as string)])).toEqual([
			["POST", `${base}/threads`, { version: 3, anchor, body: "Rename this", clientId: "c1" }],
			["POST", `${base}/threads/t%2F1/replies`, { body: "Yes", clientId: "c2" }],
			["PATCH", `${base}/threads/t%2F1`, { status: "resolved" }],
			["PATCH", `${base}/c-1`, { body: "Edited" }],
			["DELETE", `${base}/c-1`, undefined],
			["POST", `${base}/threads/t%2F1/sent`, undefined],
		]);
	});

	it("treats a retried create (200) the same as a new one (201)", async () => {
		const { client } = commentsClient(() => json(thread, 200));
		await expect(client.createArtifactShareThread("link", { version: 3, anchor: thread.anchor, body: "x", clientId: "c1" })).resolves.toEqual(thread);
	});

	it("does not treat a comment 403 as a stale organization", async () => {
		const { client, onForbidden } = commentsClient(() => json({ code: "forbidden", message: "Not yours" }, 403));
		await expect(client.editArtifactShareComment("link", "c-1", { body: "x" })).rejects.toMatchObject({ status: 403, code: "forbidden" });
		await expect(client.markArtifactShareThreadSent("link", "t")).rejects.toMatchObject({ status: 403 });
		expect(onForbidden).not.toHaveBeenCalled();
	});

	it("does not treat a link that is not shared with this person (403) as a stale organization", async () => {
		const { client, onForbidden } = commentsClient(() => json({ code: "artifact_access_denied", message: "Not shared with you" }, 403));
		await expect(client.viewArtifactShare("link")).rejects.toMatchObject({ status: 403, code: "artifact_access_denied" });
		expect(onForbidden).not.toHaveBeenCalled();
	});
});

describe("Cloud control-plane conditional session list", () => {
	const page = { items: [{ id: "s-1" }], page: { hasMore: false } };
	function listClient(headers: Record<string, string>) {
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify(page), { status: 200, headers: { "Content-Type": "application/json", ...headers } }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl: fetchImpl as unknown as typeof fetch });
		return { client, calls: () => fetchImpl.mock.calls as unknown as Array<[string, RequestInit]> };
	}

	it("returns the page with its ETag and poll hint, asking unconditionally without an ETag", async () => {
		const { client, calls } = listClient({ ETag: 'W/"v7"', "X-AO-Poll-Interval": "90" });
		await expect(client.listSessionsIfChanged("o", { limit: 100 })).resolves.toEqual({ notModified: false, etag: 'W/"v7"', pollIntervalSeconds: 90, page });
		expect(calls()[0][0]).toBe("https://cloud.example.test/api/cloud/v1/orgs/o/sessions?limit=100");
		expect(new Headers(calls()[0][1].headers).has("If-None-Match")).toBe(false);
	});

	it("treats a control plane without conditional reads as a changed page with no hint", async () => {
		const { client } = listClient({});
		await expect(client.listSessionsIfChanged("o", {}, { etag: 'W/"v7"' })).resolves.toEqual({ notModified: false, etag: null, page });
	});

	it("ignores a poll hint that is not a positive whole number of seconds", async () => {
		for (const hint of ["0", "-5", "1.5", "soon", ""]) {
			const { client } = listClient({ "X-AO-Poll-Interval": hint });
			expect(await client.listSessionsIfChanged("o")).not.toHaveProperty("pollIntervalSeconds");
		}
	});

	it("returns when the list changes by time alone, zero included, and ignores anything else", async () => {
		const changed = listClient({ ETag: 'W/"v7"', "X-AO-List-Changes-In": "42" });
		await expect(changed.client.listSessionsIfChanged("o")).resolves.toEqual({ notModified: false, etag: 'W/"v7"', listChangesInSeconds: 42, page });
		const now = listClient({ "X-AO-List-Changes-In": "0" });
		expect(await now.client.listSessionsIfChanged("o")).toHaveProperty("listChangesInSeconds", 0);
		for (const value of ["-5", "1.5", "soon", ""]) {
			const { client } = listClient({ "X-AO-List-Changes-In": value });
			expect(await client.listSessionsIfChanged("o")).not.toHaveProperty("listChangesInSeconds");
		}
	});
});

describe("move export", () => {
	const json = (body: unknown, status: number, headers: Record<string, string> = {}) =>
		new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

	it("answers a still-running export (202) with its moveId and Retry-After, and waits on it by id", async () => {
		const fetchImpl = vi.fn()
			.mockResolvedValueOnce(json({ moveId: "exp-1", status: "running", branchMayBePushed: true, message: "still moving" }, 202, {
				"Retry-After": "5", Location: "/api/cloud/v1/orgs/org/sessions/s/move/export/exp-1",
			}))
			.mockResolvedValueOnce(json({ moveId: "exp-1", manifest: { branch: "feat/x" }, handoffNote: "note" }, 200));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		expect(await client.exportSessionMove("org", "s")).toEqual({ moveId: "exp-1", status: "running", branchMayBePushed: true, message: "still moving", retryAfterMs: 5_000 });
		expect(await client.getSessionMoveExport("org", "s", "exp-1")).toMatchObject({ moveId: "exp-1", handoffNote: "note" });
		const calls = fetchImpl.mock.calls as Array<[string, RequestInit]>;
		expect(calls[0]?.[0]).toBe("https://cloud.example.test/api/cloud/v1/orgs/org/sessions/s/move/export?copyArtifacts=true");
		expect([calls[1]?.[0], calls[1]?.[1].method]).toEqual(["https://cloud.example.test/api/cloud/v1/orgs/org/sessions/s/move/export/exp-1?copyArtifacts=true", "GET"]);
		await client.exportSessionMove("org", "s", { moveId: "exp-1" }).catch(() => undefined);
		expect(fetchImpl.mock.calls[2]?.[0]).toBe("https://cloud.example.test/api/cloud/v1/orgs/org/sessions/s/move/export?moveId=exp-1&copyArtifacts=true");
	});

	it("keeps a timed-out export's details", async () => {
		const fetchImpl = vi.fn().mockResolvedValue(json({
			error: "Gateway Timeout", code: "MOVE_EXPORT_TIMED_OUT", message: "did not finish", requestId: "r", details: { moveId: "exp-1", branchMayBePushed: true },
		}, 504));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		const error = await client.getSessionMoveExport("org", "s", "exp-1").catch((e: unknown) => e);
		expect(error).toBeInstanceOf(CloudCpError);
		expect(error).toMatchObject({ status: 504, code: "MOVE_EXPORT_TIMED_OUT", details: { moveId: "exp-1", branchMayBePushed: true } });
	});
});

describe("Cloud bring-your-own compute routes", () => {
	it("call the org's compute routes, and a 403 there does not re-resolve the org", async () => {
		const onForbidden = vi.fn();
		const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
		const answers = [
			json({ error: "forbidden", code: "ORG_ADMIN_REQUIRED", message: "admins only", requestId: "r" }, 403),
			json({ providers: [] }),
			json({ connections: [] }),
			json({ id: "c-1" }),
			json({ id: "c-1" }),
			json({ id: "c-1" }, 202),
			new Response(null, { status: 204 }),
		];
		const fetchImpl = vi.fn(async () => answers.shift()!);
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl, onForbidden });
		await expect(client.createComputeConnection("o", { provider: "daytona", label: "D", config: {}, secrets: { apiKey: "k" } })).rejects.toMatchObject({ status: 403, code: "ORG_ADMIN_REQUIRED" });
		expect(onForbidden).not.toHaveBeenCalled();
		await client.listComputeProviders("o");
		await client.listComputeConnections("o");
		await client.updateComputeConnection("o", "c-1", { label: "D2" });
		await client.validateComputeConnection("o", "c-1");
		await client.prepareComputeConnection("o", "c-1");
		await client.deleteComputeConnection("o", "c-1");
		const calls = fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>;
		const base = "https://cloud.example.test/api/cloud/v1/orgs/o/compute";
		expect(calls.map(([url, init]) => `${init.method} ${url}`)).toEqual([
			`POST ${base}/connections`,
			`GET ${base}/providers`,
			`GET ${base}/connections`,
			`PATCH ${base}/connections/c-1`,
			`POST ${base}/connections/c-1/validate`,
			`POST ${base}/connections/c-1/prepare`,
			`DELETE ${base}/connections/c-1`,
		]);
	});

	// Review 2026-12-05: the contract's force=true was unreachable from the app.
	it("deletes with force when asked", async () => {
		const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl });
		await client.deleteComputeConnection("o", "c-1", { force: true });
		const calls = fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>;
		expect(calls.map(([url, init]) => `${init.method} ${url}`)).toEqual([
			"DELETE https://cloud.example.test/api/cloud/v1/orgs/o/compute/connections/c-1?force=true",
		]);
	});
});

describe("Cloud usage credits routes", () => {
	// Review 2026-12-05: only owners and admins change running on credits; a
	// member's 403 is the role's answer, not a stale org to re-resolve.
	it("does not re-resolve the org on a refused change of running on credits", async () => {
		const onForbidden = vi.fn();
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: "Forbidden", code: "forbidden", message: "no", requestId: "r" }), {
			status: 403, headers: { "Content-Type": "application/json" },
		}));
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl, onForbidden });
		await expect(client.setCreditOverflow("o", true)).rejects.toMatchObject({ status: 403 });
		expect(onForbidden).not.toHaveBeenCalled();
		const calls = fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>;
		expect(`${calls[0]![1].method} ${calls[0]![0]}`).toBe("PUT https://cloud.example.test/api/cloud/v1/orgs/o/billing/credits/overflow");
		expect(calls[0]![1].body).toBe(JSON.stringify({ enabled: true }));
	});
});

describe("the org's default cloud sandbox", () => {
	// Bring-your-own compute follows the Coder flow: a connection is made the
	// org's default through the same route, and a member's 403 is the role's.
	it("makes a compute connection the default with defaultProvider byo, without re-resolving the org on a 403", async () => {
		const onForbidden = vi.fn();
		const answers = [
			new Response(JSON.stringify({ providers: ["freestyle"], defaultProvider: "freestyle", defaultComputeConnectionId: "c-1" }), { status: 200, headers: { "Content-Type": "application/json" } }),
			new Response(JSON.stringify({ error: "Forbidden", code: "ORG_ADMIN_REQUIRED", message: "admins", requestId: "r" }), { status: 403, headers: { "Content-Type": "application/json" } }),
		];
		const fetchImpl = vi.fn(async () => answers.shift()!);
		const client = createCloudCpClient({ baseUrl: "https://cloud.example.test", getToken: async () => "token", fetchImpl, onForbidden });
		await expect(client.putOrgDefaultComputeConnection("o", "c-1")).resolves.toMatchObject({ defaultComputeConnectionId: "c-1" });
		await expect(client.putOrgDefaultComputeConnection("o", "c-1")).rejects.toMatchObject({ status: 403, code: "ORG_ADMIN_REQUIRED" });
		expect(onForbidden).not.toHaveBeenCalled();
		const calls = fetchImpl.mock.calls as unknown as Array<[string, RequestInit]>;
		expect(`${calls[0]![1].method} ${calls[0]![0]}`).toBe("PUT https://cloud.example.test/api/cloud/v1/orgs/o/sandbox-provider");
		expect(calls[0]![1].body).toBe(JSON.stringify({ defaultProvider: "byo", computeConnectionId: "c-1" }));
	});
});
