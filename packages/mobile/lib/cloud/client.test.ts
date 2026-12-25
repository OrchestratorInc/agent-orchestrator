import { describe, expect, it, vi } from "vitest";
import { collectPages, createCloudClient, requestOrgId, uploadTimeoutMs } from "./client";
import { CloudAuthError, CloudError, cloudErrorMessage, isPlanRefusal, planResetCopy } from "./errors";

type Call = { url: string; init: RequestInit };

function harness(respond: (call: Call) => Response | Promise<Response>, token: string | null = "access") {
	const calls: Call[] = [];
	const onForbidden = vi.fn();
	const onPlanRefused = vi.fn();
	let keys = 0;
	const client = createCloudClient({
		baseUrl: "https://api.example.test/",
		getToken: async () => token,
		newKey: () => `key-${++keys}`,
		onForbidden,
		onPlanRefused,
		fetch: (async (url: string, init: RequestInit) => {
			const call = { url, init };
			calls.push(call);
			return respond(call);
		}) as unknown as typeof fetch,
	});
	return { client, calls, onForbidden, onPlanRefused };
}

const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("cloud client", () => {
	it("retries a refused Claude account without it, as the Cloud account that started", async () => {
		const tokens = ["first", "second"];
		const calls: { authorization: string; body: unknown }[] = [];
		const client = createCloudClient({
			baseUrl: "https://api.example.test/",
			getToken: async () => tokens.shift() ?? null,
			newKey: () => "key",
			fetch: (async (_url: string, init: RequestInit) => {
				calls.push({ authorization: (init.headers as Record<string, string>).Authorization, body: JSON.parse(String(init.body)) });
				return calls.length === 1 ? ok({ code: "invalid_request" }, 400) : ok({ providerConnection: {} });
			}) as unknown as typeof fetch,
		});
		const login = { credentialType: "oauth_token", secret: "sk-ant-oat01-x" };
		const account = { accountUuid: "11111111-1111-4111-8111-111111111111" };
		await client.putProviderConnection("claude-code", login.credentialType, login.secret, account);
		expect(calls).toEqual([
			{ authorization: "Bearer first", body: { ...login, account } },
			{ authorization: "Bearer first", body: login },
		]);
	});

	it("does not retry a refused Claude account once the save is cancelled", async () => {
		const save = new AbortController();
		const { client, calls } = harness(() => {
			save.abort();
			return ok({ code: "invalid_request" }, 400);
		});
		const account = { accountUuid: "11111111-1111-4111-8111-111111111111" };
		await expect(client.putProviderConnection("claude-code", "oauth_token", "sk-ant-oat01-x", account, save.signal)).rejects.toThrow();
		expect(calls).toHaveLength(1);
	});

	it("reads the Retry-After of a worker that is still starting", async () => {
		const { client } = harness(() => new Response(JSON.stringify({ error: "Conflict", code: "WORKER_STARTING", message: "The session is still starting. Try again shortly.", requestId: "r" }), {
			status: 409, headers: { "Content-Type": "application/json", "Retry-After": "5" },
		}));
		const error = await client.listChatModels("o1", "s1").catch((thrown: unknown) => thrown);
		expect(error).toBeInstanceOf(CloudError);
		expect(error).toMatchObject({ code: "WORKER_STARTING", retryAfterMs: 5_000 });
	});

	it("sends the account token and builds org-scoped paths", async () => {
		const { client, calls } = harness(() => ok({ items: [], page: { hasMore: false } }));
		await client.listSessions("org 1", { projectId: "p1", cursor: "c/2" });
		expect(calls[0].url).toBe("https://api.example.test/api/cloud/v1/orgs/org%201/sessions?projectId=p1&cursor=c%2F2&limit=100");
		expect((calls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer access");
		expect(calls[0].init.method).toBe("GET");
		expect(calls[0].init.body).toBeUndefined();
	});

	it("reuses only the exact session page that the server revalidates and propagates lost access", async () => {
		const original = { items: [{ id: "a" }], page: { hasMore: true, nextCursor: "second" } };
		const tag = 'W/"sessions-first"';
		let status = 200;
		const { client, calls, onForbidden } = harness(() => status === 200
			? new Response(JSON.stringify(original), { headers: { ETag: tag } })
			: new Response(null, { status }));
		const previous = await client.listSessions("org");
		status = 304;
		expect(await client.listSessions("org", { previous })).toBe(previous);
		expect(new Headers(calls[1].init.headers).get("If-None-Match")).toBe(tag);
		await expect(client.listSessions("org", { previous, cursor: "second" })).rejects.toMatchObject({ status: 304 });
		await expect(client.listSessions("other", { previous })).rejects.toMatchObject({ status: 304 });
		await expect(client.listSessions("org", { previous: { ...previous } })).rejects.toMatchObject({ status: 304 });
		for (const call of calls.slice(2)) expect(new Headers(call.init.headers).has("If-None-Match")).toBe(false);
		status = 403;
		await expect(client.listSessions("org", { previous })).rejects.toMatchObject({ status: 403 });
		expect(onForbidden).toHaveBeenCalledWith(calls.at(-1)?.url);
	});

	it("reads what was shared with the person on the desktop's routes", async () => {
		const { client, calls } = harness(() => ok({ shared: [], sessions: [] }));
		await client.listSharedProjects();
		await client.listSharedProjectSessions("org b", "p/1");
		await client.listSessionParticipants("org-b", ["s1", "s 2"]);
		expect(calls.map((call) => call.url)).toEqual([
			"https://api.example.test/api/cloud/v1/shared/projects",
			"https://api.example.test/api/cloud/v1/orgs/org%20b/shared/projects/p%2F1/sessions",
			"https://api.example.test/api/cloud/v1/orgs/org-b/session-participants?sessionId=s1&sessionId=s%202",
		]);
	});

	it("shares a session of the person's own on the desktop's routes", async () => {
		const { client, calls } = harness(() => ok({ entries: [], links: [], candidates: [], entry: {}, link: { id: "l1" } }));
		await client.getShareAccess("o1", "p 1", "s1");
		await client.getShareAccess("o1", "p1", undefined);
		await client.listShareCandidates("o1", "ann b");
		await client.createShareGrants("o1", "p1", { sessionId: "s1", subjects: [{ email: "ann@example.com" }, { teamId: "t1" }], role: "editor", modeCap: "standard" });
		await client.updateShareEntry("o1", "p1", "g/1", { role: "viewer", modeCap: "read-only" });
		await client.createShareLink("o1", "p1", { sessionId: "s1", role: "viewer", accessScope: "anyone", interaction: "view", modeCap: "read-only", expiresInHours: 168 });
		await client.listShareLinks("o1", "p1");
		expect(calls.map((call) => `${call.init.method} ${call.url}`)).toEqual([
			"GET https://api.example.test/api/cloud/v1/orgs/o1/projects/p%201/shares/access?sessionId=s1",
			"GET https://api.example.test/api/cloud/v1/orgs/o1/projects/p1/shares/access",
			"GET https://api.example.test/api/cloud/v1/orgs/o1/share-candidates?q=ann%20b",
			"POST https://api.example.test/api/cloud/v1/orgs/o1/projects/p1/shares/direct",
			"PATCH https://api.example.test/api/cloud/v1/orgs/o1/projects/p1/shares/access/g%2F1",
			"POST https://api.example.test/api/cloud/v1/orgs/o1/projects/p1/shares",
			"GET https://api.example.test/api/cloud/v1/orgs/o1/projects/p1/shares",
		]);
		expect(JSON.parse(String(calls[3]!.init.body))).toEqual({ sessionId: "s1", subjects: [{ email: "ann@example.com" }, { teamId: "t1" }], role: "editor", modeCap: "standard" });
	});

	// A plain revoke, or an older control plane, answers 204; removing who joined says how many grants that changed.
	it("turns a link off, removing who joined only when asked", async () => {
		const { client, calls } = harness((call) => (call.init.body ? ok({ removedGrants: 3 }) : new Response(null, { status: 204 })));
		await expect(client.revokeShareLink("o1", "p1", "l1")).resolves.toEqual({});
		await expect(client.revokeShareLink("o1", "p1", "l2", true)).resolves.toEqual({ removedGrants: 3 });
		await expect(client.revokeShareGrant("o1", "p1", "g1")).resolves.toBeUndefined();
		expect(calls.map((call) => `${call.init.method} ${call.url} ${call.init.body ?? ""}`.trim())).toEqual([
			"POST https://api.example.test/api/cloud/v1/orgs/o1/projects/p1/shares/l1/revoke",
			"POST https://api.example.test/api/cloud/v1/orgs/o1/projects/p1/shares/l2/revoke {\"removeJoined\":true}",
			"POST https://api.example.test/api/cloud/v1/orgs/o1/projects/p1/shares/grants/g1/revoke",
		]);
	});

	it("drives a shared session's composer lease, settings and merge requests on the desktop's routes", async () => {
		const { client, calls } = harness(() => ok({ composer: { holder: null, epoch: 1, waitlist: [], expiresInMs: 0 }, granted: true }));
		await client.acquireComposer("o", "s");
		await client.renewComposer("o", "s", 3, true);
		await client.releaseComposer("o", "s", 3);
		await client.requestComposerTurn("o", "s");
		await client.leaveComposerQueue("o", "s");
		await client.takeOverComposer("o", "s");
		await client.publishComposerDraft("o", "s", 3, "fix", 2);
		await client.setSessionChatSettings("o", "s", { model: "m", mode: "read-only" });
		await client.requestPullRequestMerge("o", "s", 7, "https://github.com/a/b/pull/7");
		await client.listProjectMergeRequests("o", "p");
		await client.redeemShareLink({ code: "c" });
		const base = "https://api.example.test/api/cloud/v1";
		expect(calls.map((call) => [call.init.method, call.url.replace(base, ""), call.init.body === undefined ? undefined : JSON.parse(String(call.init.body))])).toEqual([
			["POST", "/orgs/o/sessions/s/composer/acquire", undefined],
			["POST", "/orgs/o/sessions/s/composer/renew", { epoch: 3, typing: true }],
			["POST", "/orgs/o/sessions/s/composer/release", { epoch: 3 }],
			["POST", "/orgs/o/sessions/s/composer/queue", undefined],
			["DELETE", "/orgs/o/sessions/s/composer/queue", undefined],
			["POST", "/orgs/o/sessions/s/composer/takeover", undefined],
			["POST", "/orgs/o/sessions/s/composer/draft", { epoch: 3, text: "fix", cursor: 2 }],
			["PUT", "/orgs/o/sessions/s/chat-settings", { model: "m", mode: "read-only" }],
			["POST", "/orgs/o/sessions/s/pull-requests/7/merge-requests", { prUrl: "https://github.com/a/b/pull/7" }],
			["GET", "/orgs/o/projects/p/merge-requests", undefined],
			["POST", "/share-links/redeem", { code: "c" }],
		]);
	});

	it("names the organization a request was for, so another's refusal is told apart", () => {
		expect(requestOrgId("https://api.example.test/api/cloud/v1/orgs/org%20b/sessions/s")).toBe("org b");
		expect(requestOrgId("https://api.example.test/api/cloud/v1/share-links/redeem")).toBeUndefined();
	});

	it("puts an Idempotency-Key on creates and sends only the given fields", async () => {
		const { client, calls } = harness(() => ok({ session: { id: "s1" } }, 201));
		await client.createSession("o", { projectId: "p", kind: "worker", harness: "codex", displayName: "Fix it", prompt: "Fix it" });
		const headers = calls[0].init.headers as Record<string, string>;
		expect(headers["Idempotency-Key"]).toBe("key-1");
		expect(headers["Content-Type"]).toBe("application/json");
		expect(JSON.parse(String(calls[0].init.body))).toEqual({ projectId: "p", kind: "worker", harness: "codex", displayName: "Fix it", prompt: "Fix it" });
	});

	it("starts a standalone agent with no project and reads projects with or without the caller's agents", async () => {
		const { client, calls } = harness(() => ok({ project: { id: "a1" }, session: { id: "s1" } }, 201));
		const created = await client.createStandaloneAgent("o", { harness: "codex", displayName: "Fix it", prompt: "Fix it", interfaceMode: "chat" }, "req-1");
		expect(created).toEqual({ project: { id: "a1" }, session: { id: "s1" } });
		expect(calls[0].init.method).toBe("POST");
		expect(calls[0].url).toBe("https://api.example.test/api/cloud/v1/orgs/o/standalone-agents");
		expect((calls[0].init.headers as Record<string, string>)["Idempotency-Key"]).toBe("req-1");
		expect(JSON.parse(String(calls[0].init.body))).toEqual({ harness: "codex", displayName: "Fix it", prompt: "Fix it", interfaceMode: "chat" });

		await client.listProjects("o", { standaloneAgents: "only" });
		await client.listProjects("o");
		expect(calls[1].url).toBe("https://api.example.test/api/cloud/v1/orgs/o/projects?limit=100&standaloneAgents=only");
		expect(calls[2].url).toBe("https://api.example.test/api/cloud/v1/orgs/o/projects?limit=100");
	});

	it("asks the session's switch between Chat and Terminal UI on the desktop's routes", async () => {
		const { client, calls } = harness(() => ok({ supported: true, targetMode: "tui" }));
		await client.getInterfaceTransition("o", "s");
		await client.startInterfaceTransition("o", "s", { targetMode: "tui", policy: "drain", model: "claude-opus-5-5" });
		await client.cancelInterfaceTransition("o", "s");
		await client.acknowledgeInterfaceTransitionNotice("o", "s", "t-1");
		expect(calls.map((call) => [call.init.method, call.url.replace("https://api.example.test/api/cloud/v1", "")])).toEqual([
			["GET", "/orgs/o/sessions/s/interface-transition"],
			["POST", "/orgs/o/sessions/s/interface-transition"],
			["DELETE", "/orgs/o/sessions/s/interface-transition"],
			["PUT", "/orgs/o/sessions/s/interface-transition/t-1/notice-acknowledgement"],
		]);
		expect(JSON.parse(String(calls[1].init.body))).toEqual({ targetMode: "tui", policy: "drain", model: "claude-opus-5-5" });
		expect((calls[1].init.headers as Record<string, string>)["Idempotency-Key"]).toBe("key-1");
	});

	it("reads the person's artifact share links", async () => {
		const { client, calls } = harness(() => ok({ shares: [], limit: 5, used: 0 }));
		await expect(client.listArtifactShares()).resolves.toEqual({ shares: [], limit: 5, used: 0 });
		expect([calls[0].init.method, calls[0].url]).toEqual(["GET", "https://api.example.test/api/cloud/v1/me/artifact-shares"]);
	});

	it("reuses a caller's idempotency key so a retried send is not duplicated", async () => {
		const { client, calls } = harness(() => ok({ event: {} }, 202));
		await client.sendMessage("o", "s", { text: "hi" }, "msg-1");
		await client.sendMessage("o", "s", { text: "hi" }, "msg-1");
		expect(calls.map((call) => (call.init.headers as Record<string, string>)["Idempotency-Key"])).toEqual(["msg-1", "msg-1"]);
	});

	// As the desktop since #10161: Google's token exchange needs agy's client
	// secret, which only the control plane holds, so it finishes the sign-in.
	it("asks the control plane to finish agy's Google sign-in and returns the sign-in to save", async () => {
		const { client, calls } = harness(() => ok({ credentialType: "google_oauth", secret: "{\"token\":{}}" }));
		const redirectUri = "http://127.0.0.1:51234/oauth-callback";
		await expect(client.exchangeAgyGoogleSignIn({ code: "the-code", codeVerifier: "v1", redirectUri })).resolves.toBe("{\"token\":{}}");
		expect(calls[0].url).toBe("https://api.example.test/api/cloud/v1/me/providers/agy/google-sign-in");
		expect(calls[0].init.method).toBe("POST");
		expect(JSON.parse(String(calls[0].init.body))).toEqual({ code: "the-code", codeVerifier: "v1", redirectUri });
	});

	it("refuses an agy sign-in answer with no sign-in in it, and ends with the sign-in", async () => {
		const { client } = harness(() => ok({ credentialType: "google_oauth", secret: "" }));
		const input = { code: "c", codeVerifier: "v", redirectUri: "http://127.0.0.1:1/oauth-callback" };
		await expect(client.exchangeAgyGoogleSignIn(input)).rejects.toMatchObject({ code: "AGY_SIGNIN_EXCHANGE_FAILED" });
		const cancelled = new AbortController();
		cancelled.abort();
		await expect(client.exchangeAgyGoogleSignIn(input, cancelled.signal)).rejects.toMatchObject({ name: "AbortError" });
	});

	it("surfaces the control plane's error envelope", async () => {
		const { client } = harness(() => ok({ error: "Unprocessable Entity", code: "agent_provider_required", message: "Connect codex first.", requestId: "req-9" }, 422));
		const error = await client.createSession("o", { projectId: "p", kind: "worker", harness: "codex", displayName: "x", prompt: "" }).catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(CloudError);
		expect(error).toMatchObject({ status: 422, code: "agent_provider_required", requestId: "req-9", message: "Connect codex first." });
		expect(cloudErrorMessage(error)).toMatch(/Connect this coding agent/);
	});

	it("keeps a plan refusal's reset time and says when the limit lifts", async () => {
		// Three days out from whenever this runs: a fixed date goes stale and reads as "any moment now".
		const resetsAt = new Date(Date.now() + 3 * 86_400_000).toISOString();
		const { client } = harness(() => ok({ error: "Too Many Requests", code: "WEEKLY_LIMIT_REACHED", message: "You've reached your plan's weekly usage limit.", requestId: "r", plan: "free", limit: 600, used: 600, resetsAt }, 429));
		const error = await client.resumeSession("o", "s").catch((cause: unknown) => cause);
		expect(isPlanRefusal(error)).toBe(true);
		expect(error).toMatchObject({ code: "WEEKLY_LIMIT_REACHED", resetsAt });
		expect(cloudErrorMessage(error)).toMatch(/^You've reached your plan's weekly usage limit\. Resets /);
		expect(planResetCopy(undefined)).toBeUndefined();
		expect(planResetCopy("2026-01-01T00:00:00Z", Date.parse("2026-02-01T00:00:00Z"))).toBe("It should reset any moment now.");
	});

	it("says a used free hour without Cloud's ask to start a trial, which the phone may not make", async () => {
		const { client } = harness(() => ok({ error: "Payment Required", code: "FREE_CLOUD_USED", message: "Your free hour in Orchestrator Cloud is used. Start a 7-day trial to keep going.", requestId: "r" }, 402));
		const error = await client.resumeSession("o", "s").catch((cause: unknown) => cause);
		expect(isPlanRefusal(error)).toBe(true);
		expect(error).toMatchObject({ status: 402, code: "FREE_CLOUD_USED" });
		expect(cloudErrorMessage(error)).toMatch(/^Your free Cloud hour is used\. Your work is saved/);
		expect(cloudErrorMessage(error)).not.toMatch(/trial/i);
	});

	it("turns 401 into an auth error and reports 403 so the org can be re-resolved", async () => {
		const unauthorized = harness(() => ok({ code: "unauthorized", message: "A bearer token is required." }, 401));
		await expect(unauthorized.client.getMe()).rejects.toBeInstanceOf(CloudAuthError);
		const forbidden = harness(() => ok({ code: "forbidden", message: "Not a member." }, 403));
		await expect(forbidden.client.listProjects("o")).rejects.toMatchObject({ status: 403 });
		expect(forbidden.onForbidden).toHaveBeenCalledOnce();
	});

	it("turns running on credits on or off, and keeps an admin-only 403 from re-resolving the organization", async () => {
		const ok200 = harness(() => ok({ enabled: true }));
		await expect(ok200.client.setCreditOverflow("o 1", true)).resolves.toEqual({ enabled: true });
		expect(ok200.calls[0]!.url).toBe("https://api.example.test/api/cloud/v1/orgs/o%201/billing/credits/overflow");
		expect(ok200.calls[0]!.init.method).toBe("PUT");
		expect(JSON.parse(String(ok200.calls[0]!.init.body))).toEqual({ enabled: true });

		const member = harness(() => ok({ code: "ORG_ADMIN_REQUIRED", message: "Only owners and admins can change this." }, 403));
		await expect(member.client.setCreditOverflow("o", false)).rejects.toMatchObject({ status: 403, code: "ORG_ADMIN_REQUIRED" });
		expect(member.onForbidden).not.toHaveBeenCalled();
	});

	// One sheet explains every plan refusal, wherever the request came from,
	// as the desktop's Upgrade page opens on any of them.
	it("tells its owner when the organization's plan refuses a request, and nothing else", async () => {
		const plan = harness(() => ok({ code: "PLAN_REQUIRED", message: "Choose a plan to use AO Cloud." }, 402));
		const error = await plan.client.createSession("o", { projectId: "p", kind: "worker", harness: "codex", displayName: "x", prompt: "x" }).catch((cause: unknown) => cause);
		expect(error).toMatchObject({ status: 402, code: "PLAN_REQUIRED" });
		expect(plan.onPlanRefused).toHaveBeenCalledExactlyOnceWith(error, "https://api.example.test/api/cloud/v1/orgs/o/sessions");

		const slots = harness(() => ok({ code: "WORKER_SLOTS_FULL", message: "All your plan's running sessions are in use." }, 409));
		const stream = await slots.client.openEventStream("o", "s", { after: 0, signal: new AbortController().signal }).catch((cause: unknown) => cause);
		expect(slots.onPlanRefused).toHaveBeenCalledExactlyOnceWith(stream, expect.stringContaining("/orgs/o/sessions/s/events?"));

		const conflict = harness(() => ok({ code: "conflict", message: "Already archived." }, 409));
		await conflict.client.resumeSession("o", "s").catch(() => undefined);
		expect(conflict.onPlanRefused).not.toHaveBeenCalled();
	});

	it("reads the organization's plan", async () => {
		const { client, calls } = harness(() => ok({ enabled: true, billingMode: "self_serve", plan: "free", entitled: false, exempt: false, features: [], plans: [] }));
		await expect(client.getBilling("org 1")).resolves.toMatchObject({ plan: "free", entitled: false });
		expect(calls[0].url).toBe("https://api.example.test/api/cloud/v1/orgs/org%201/billing");
		expect(calls[0].init.method).toBe("GET");
	});

	// The account token and terminal tickets would cross the network in the clear.
	it("never sends the account token to a plain-http address outside this machine", async () => {
		const calls: string[] = [];
		const getToken = vi.fn(async () => "access");
		const client = createCloudClient({
			baseUrl: "http://cloud.example.test",
			getToken,
			newKey: () => "k",
			fetch: (async (url: string) => { calls.push(url); return ok({}); }) as unknown as typeof fetch,
		});
		const error = await client.getMe().catch((cause: unknown) => cause);
		expect(error).toMatchObject({ code: "insecure_address" });
		expect(cloudErrorMessage(error)).toMatch(/https/);
		expect(getToken).not.toHaveBeenCalled();
		expect(calls).toHaveLength(0);
	});

	it("never calls the network without a token", async () => {
		const { client, calls } = harness(() => ok({}), null);
		await expect(client.getMe()).rejects.toBeInstanceOf(CloudAuthError);
		expect(calls).toHaveLength(0);
	});

	it("reports an unreachable control plane with status 0", async () => {
		const { client } = harness(() => { throw new TypeError("Network request failed"); });
		const error = await client.getMe().catch((cause: unknown) => cause);
		expect(error).toMatchObject({ status: 0 });
		expect(cloudErrorMessage(error)).toMatch(/Couldn't reach Orchestrator Cloud/);
	});

	it("accepts empty success bodies (204)", async () => {
		const { client, calls } = harness(() => new Response(null, { status: 204 }));
		await expect(client.deleteProviderConnection("codex")).resolves.toBeUndefined();
		await expect(client.touchPresence("o", "s")).resolves.toBeUndefined();
		expect(calls.map((call) => call.init.method)).toEqual(["DELETE", "POST"]);
	});

	it("builds the terminal socket address from a ticket alone", () => {
		const { client } = harness(() => ok({}));
		expect(client.terminalUrl("t+1", "agent")).toBe("wss://api.example.test/api/cloud/v1/terminal?ticket=t%2B1&kind=agent&after=0&protocol=2");
	});

	it("pages through a list until it ends", async () => {
		const pages: Record<string, { items: number[]; page: { hasMore: boolean; nextCursor?: string } }> = {
			first: { items: [1, 2], page: { hasMore: true, nextCursor: "b" } },
			b: { items: [3], page: { hasMore: false } },
		};
		await expect(collectPages(async (cursor) => pages[cursor ?? "first"])).resolves.toEqual([1, 2, 3]);
	});
});

// The answer's body is read inside the deadline too: a server that sends
// headers and then stalls must not leave a stream open or an upload waiting.
describe("cloud client deadlines", () => {
	const stalled = (status: number) => ({ ok: status < 400, status, headers: new Headers(), text: () => new Promise<string>(() => {}) }) as unknown as Response;

	it("gives up on an event stream whose refusal never finishes, as that refusal", async () => {
		vi.useFakeTimers();
		try {
			const { client } = harness(() => stalled(503));
			let error: unknown = "pending";
			void client.openEventStream("o", "s", { after: 0, signal: new AbortController().signal }).catch((cause: unknown) => { error = cause; });
			await vi.advanceTimersByTimeAsync(30_000);
			expect(error).toBeInstanceOf(CloudError);
			expect(error).toMatchObject({ status: 503 });
			expect(cloudErrorMessage(error)).toMatch(/failed \(503\)/);
		} finally {
			vi.useRealTimers();
		}
	});

	// The headers already say 401: a body that stalls is only missing detail,
	// and the person is still told their sign-in ended.
	it("keeps a 401 an auth error when its body never finishes", async () => {
		vi.useFakeTimers();
		try {
			const { client } = harness(() => stalled(401));
			const outcomes: unknown[] = [];
			void client.getMe().catch((cause: unknown) => { outcomes.push(cause); });
			void client.openEventStream("o", "s", { after: 0, signal: new AbortController().signal }).catch((cause: unknown) => { outcomes.push(cause); });
			await vi.advanceTimersByTimeAsync(60_000);
			expect(outcomes).toHaveLength(2);
			for (const error of outcomes) expect(error).toBeInstanceOf(CloudAuthError);
		} finally {
			vi.useRealTimers();
		}
	});

	// Any refusal's status is in its headers: a body that stalls loses only
	// its detail, not what the refusal was.
	it("keeps a refusal's status and retry-after when its body never finishes", async () => {
		vi.useFakeTimers();
		try {
			const forbidden = harness(() => stalled(403));
			const limited = harness(() => ({ ...stalled(429), headers: new Headers({ "retry-after": "30" }) }) as unknown as Response);
			const outcomes: unknown[] = [];
			void forbidden.client.listProjects("o").catch((cause: unknown) => { outcomes[0] = cause; });
			void limited.client.uploadAttachment("o", "s", { name: "a.txt", contentType: "text/plain", bytes: new Uint8Array(1), sha256: "x" } as never).catch((cause: unknown) => { outcomes[1] = cause; });
			await vi.advanceTimersByTimeAsync(5 * 60_000);
			expect(outcomes[0]).toMatchObject({ status: 403 });
			expect(forbidden.onForbidden).toHaveBeenCalledOnce();
			expect(outcomes[1]).toMatchObject({ status: 429, retryAfterMs: 30_000 });
		} finally {
			vi.useRealTimers();
		}
	});

	it("still hands back an accepted stream without reading it", async () => {
		const body = new ReadableStream();
		const { client } = harness(() => new Response(body, { status: 200 }));
		const stream = await client.openEventStream("o", "s", { after: 0, signal: new AbortController().signal });
		expect(stream.body).toBe(body);
	});

	// A 25 MB file over weak LTE takes minutes: the limit grows with the file,
	// up to the daemon's 11 minutes, rather than failing it at two.
	it("gives a large upload as long as a slow link needs", async () => {
		expect(uploadTimeoutMs(1_000)).toBe(120_000);
		expect(uploadTimeoutMs(25_000_000)).toBe(560_000);
		expect(uploadTimeoutMs(500_000_000)).toBe(660_000);
		vi.useFakeTimers();
		try {
			const { client } = harness(() => stalled(200));
			let error: unknown = "pending";
			void client.uploadAttachment("o", "s", { name: "big.zip", bytes: new Uint8Array(25_000_000), sha256: "x", contentType: "application/zip" }).catch((cause: unknown) => { error = cause; });
			await vi.advanceTimersByTimeAsync(121_000);
			expect(error).toBe("pending");
			await vi.advanceTimersByTimeAsync(440_000);
			expect(error).toBeInstanceOf(CloudError);
		} finally {
			vi.useRealTimers();
		}
	});

	it("gives up on an upload whose answer never finishes", async () => {
		vi.useFakeTimers();
		try {
			const { client } = harness(() => stalled(200));
			let error: unknown = "pending";
			void client.uploadAttachment("o", "s", { name: "a.txt", bytes: new Uint8Array([1]), sha256: "x", contentType: "text/plain" }).catch((cause: unknown) => { error = cause; });
			await vi.advanceTimersByTimeAsync(120_000);
			expect(error).toBeInstanceOf(CloudError);
		} finally {
			vi.useRealTimers();
		}
	});

	it("reads an upload's attachment and a refusal's message", async () => {
		const accepted = harness(() => ok({ attachment: { id: "att1", name: "a.txt" } }, 201));
		await expect(accepted.client.uploadAttachment("o", "s", { name: "a.txt", bytes: new Uint8Array([1]), sha256: "x", contentType: "text/plain" })).resolves.toMatchObject({ id: "att1" });
		const refused = harness(() => ok({ code: "too_large", message: "That file is too large." }, 413));
		await expect(refused.client.uploadAttachment("o", "s", { name: "a.txt", bytes: new Uint8Array([1]), sha256: "x", contentType: "text/plain" })).rejects.toMatchObject({ status: 413, message: "That file is too large." });
	});
});
