import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	chatImageUrl,
	eventStreamBaseUrl,
	mediaBaseUrl,
	apiClient,
	apiErrorDetails,
	apiErrorMessage,
	CLIENT_TIME_ZONE_HEADER,
	getApiBaseUrl,
	hasTrustedApiBaseUrl,
	normalizeApiOperation,
	reportingFetch,
	setApiDaemonStatus,
	setApiBaseUrl,
	subscribeApiBaseUrl,
} from "./api-client";
import { captureRendererEvent } from "./telemetry";
import { captureApiErrorToSentry } from "./sentry";

vi.mock("./telemetry", () => ({
	captureRendererEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./sentry", () => ({
	captureApiErrorToSentry: vi.fn(),
}));

const captureMock = vi.mocked(captureRendererEvent);
const sentryCaptureMock = vi.mocked(captureApiErrorToSentry);

describe("remote daemon reporting fetch", () => {
	afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

	it("reports a failure once and leaves the response body available", async () => {
		const body = { code: "INTERNAL_ERROR", message: "private details" };
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(body), { status: 500 }));
		const response = await reportingFetch(new Request("http://127.0.0.1:4123/api/v1/projects"));
		expect(await response.json()).toEqual(body);
		expect(sentryCaptureMock).toHaveBeenCalledExactlyOnceWith("GET /api/v1/projects", "http_5xx", 500, "INTERNAL_ERROR", undefined, "private details");
	});

	it.each(["UPSTREAM_UNAVAILABLE", "HOST_IDENTITY_UNVERIFIED"])("keeps remote proxy state %s out of Sentry without consuming the response", async (code) => {
		const body = { code, message: "private remote" };
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(body), { status: 502 }));
		const response = await reportingFetch(new Request("http://127.0.0.1:4123/api/v1/projects"));
		expect(await response.json()).toEqual(body);
		expect(sentryCaptureMock).not.toHaveBeenCalled();
		expect(captureMock).not.toHaveBeenCalled();
	});

	// The hover card's expected outcome for a page or PR its host would not
	// return. The daemon already keeps these out of its own Sentry (AO-ELECTRON-42).
	it.each([
		["/api/v1/link-preview?url=https%3A%2F%2Fexample.test", "LINK_PREVIEW_FETCH_FAILED"],
		["/api/v1/pr-preview?url=https%3A%2F%2Fgithub.com%2Fo%2Fr%2Fpull%2F1", "PR_PREVIEW_FETCH_FAILED"],
	])("keeps an unreadable preview (%s, %s) out of Sentry", async (path, code) => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ code, message: "could not be read" }), { status: 502 }));
		const response = await reportingFetch(new Request(`http://127.0.0.1:4123${path}`));
		expect(response.status).toBe(502);
		expect(sentryCaptureMock).not.toHaveBeenCalled();
	});

	it("preserves cancellation without reporting an error", async () => {
		const error = new DOMException("cancelled", "AbortError");
		vi.spyOn(globalThis, "fetch").mockRejectedValue(error);
		await expect(reportingFetch(new Request("http://127.0.0.1:4123/api/v1/projects"))).rejects.toBe(error);
		expect(sentryCaptureMock).not.toHaveBeenCalled();
	});
});

describe("client time zone header", () => {
	afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

	it("tags writes to a remote daemon with the app's time zone", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
		await reportingFetch(new Request("http://127.0.0.1:4123/api/v1/sessions", { method: "POST", body: "{}" }));
		const sent = fetchSpy.mock.calls[0]?.[0] as Request;
		expect(sent.headers.get(CLIENT_TIME_ZONE_HEADER)).toBe(zone);
	});

	it("leaves reads untagged so polling GETs need no CORS preflight", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
		await reportingFetch(new Request("http://127.0.0.1:4123/api/v1/sessions"));
		const sent = fetchSpy.mock.calls[0]?.[0] as Request;
		expect(sent.headers.has(CLIENT_TIME_ZONE_HEADER)).toBe(false);
	});

	it("tags writes through the local daemon client", async () => {
		setApiBaseUrl("http://127.0.0.1:3001");
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
		await apiClient.POST("/api/v1/sessions", { body: {} as never });
		const [input, init] = fetchSpy.mock.calls[0] ?? [];
		const headers = input instanceof Request ? input.headers : new Headers((init as RequestInit | undefined)?.headers);
		expect(headers.get(CLIENT_TIME_ZONE_HEADER)).toBe(zone);
	});
});

describe("apiClient runtime base URL", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		setApiBaseUrl("http://127.0.0.1:3001");
		setApiDaemonStatus({ state: "stopped" });
	});

	it("rewrites requests to the current runtime daemon port", async () => {
		const seenUrls: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
			seenUrls.push(input instanceof Request ? input.url : input.toString());
			return new Response(JSON.stringify({ projects: [] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		});

		setApiBaseUrl("http://127.0.0.1:3037/");

		const { error } = await apiClient.GET("/api/v1/projects");

		expect(error).toBeUndefined();
		expect(getApiBaseUrl()).toBe("http://127.0.0.1:3037");
		expect(seenUrls).toEqual(["http://127.0.0.1:3037/api/v1/projects"]);
	});

	it("rebases POSTs without Request-as-init, preserving method, body, and headers", async () => {
		// Regression: `new Request(target, input)` needs the source request's
		// `duplex` getter, which Electron's Chromium lacks — every request with a
		// body threw. The rewrite must copy fields explicitly instead.
		const seen: { url: string; method?: string; body?: string; contentType?: string | null }[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			seen.push({
				url: input instanceof Request ? input.url : input.toString(),
				method: init?.method,
				body: init?.body instanceof ArrayBuffer ? new TextDecoder().decode(init.body) : undefined,
				contentType: headers.get("content-type"),
			});
			return new Response(JSON.stringify({ session: { id: "s1" } }), {
				status: 201,
				headers: { "Content-Type": "application/json" },
			});
		});

		setApiBaseUrl("http://127.0.0.1:3037");

		// A request built against an older address (the daemon moved while it was
		// being built) still takes the rebase path.
		const { error } = await apiClient.POST("/api/v1/sessions", {
			baseUrl: "http://127.0.0.1:3001",
			body: { projectId: "p1", prompt: "hello" },
		});

		expect(error).toBeUndefined();
		expect(seen).toHaveLength(1);
		expect(seen[0].url).toBe("http://127.0.0.1:3037/api/v1/sessions");
		expect(seen[0].method).toBe("POST");
		expect(seen[0].contentType).toBe("application/json");
		expect(JSON.parse(seen[0].body ?? "{}")).toEqual({ projectId: "p1", prompt: "hello" });
	});

	// Rebasing buffers the body asynchronously; building against the current
	// address sends the request in the same task that issued it.
	it("builds requests against the runtime daemon address and passes them straight to fetch", async () => {
		const seen: Request[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
			seen.push(input as Request);
			return new Response(JSON.stringify({ session: { id: "s1" } }), {
				status: 201,
				headers: { "Content-Type": "application/json" },
			});
		});
		setApiBaseUrl("http://127.0.0.1:3037");

		const pending = apiClient.POST("/api/v1/sessions", { body: { projectId: "p1", prompt: "hello" } });
		expect(seen).toHaveLength(1);
		const { error } = await pending;

		expect(error).toBeUndefined();
		expect(seen[0]).toBeInstanceOf(Request);
		expect(seen[0].url).toBe("http://127.0.0.1:3037/api/v1/sessions");
		expect(seen[0].method).toBe("POST");
		expect(await seen[0].json()).toEqual({ projectId: "p1", prompt: "hello" });

		const viaRequest = apiClient.request("post", "/api/v1/sessions", { body: { projectId: "p1", prompt: "again" } });
		expect(seen).toHaveLength(2);
		await viaRequest;
		expect(seen[1].url).toBe("http://127.0.0.1:3037/api/v1/sessions");
	});

	it("skips the rebase when the request already targets the runtime base URL", async () => {
		const seen: (RequestInfo | URL)[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
			seen.push(input);
			return new Response(JSON.stringify({ projects: [] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		});

		// Match the base openapi-fetch built the request against (the dev origin
		// in jsdom), so the rewrite has nothing to do.
		setApiBaseUrl(window.location.origin);
		const { error } = await apiClient.GET("/api/v1/projects");

		expect(error).toBeUndefined();
		expect(seen).toHaveLength(1);
		// Untouched pass-through: fetch receives the original Request object.
		expect(seen[0]).toBeInstanceOf(Request);
	});

	it("passes the request through untouched when the base URL is empty", async () => {
		const seen: Request[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
			seen.push(input as Request);
			return new Response(JSON.stringify({ projects: [] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		});

		setApiBaseUrl("");

		const { error } = await apiClient.GET("/api/v1/projects");

		expect(error).toBeUndefined();
		expect(getApiBaseUrl()).toBe("");
		// Empty base → no rewrite; openapi-fetch's own request reaches fetch as-is.
		expect(seen).toHaveLength(1);
		expect(seen[0].url).toContain("/api/v1/projects");
	});

	it("returns unavailable without fetching when the daemon base URL is untrusted", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch");

		setApiBaseUrl(null);

		const { error } = await apiClient.GET("/api/v1/projects");

		expect(error).toEqual({ message: "Daemon is not ready." });
		expect(getApiBaseUrl()).toBe("");
		expect(hasTrustedApiBaseUrl()).toBe(false);
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("returns the current daemon startup failure when the base URL is untrusted", async () => {
		setApiBaseUrl(null);
		setApiDaemonStatus({
			state: "error",
			code: "exited",
			message: "Orchestrator daemon exited with code 1",
		});

		const { error } = await apiClient.GET("/api/v1/projects");

		expect(error).toEqual({ code: "exited", message: "Orchestrator daemon exited with code 1" });
	});
});

// Event streams hold their connection for life, so they open on a separate
// loopback host and leave the daemon's six connections to ordinary requests.
describe("eventStreamBaseUrl", () => {
	afterEach(() => setApiDaemonStatus({ state: "stopped" }));

	it("moves the loopback daemon to the event-stream host on the same port while it serves [::1]", () => {
		expect(eventStreamBaseUrl("http://127.0.0.1:3001", true)).toBe("http://ao-events.localhost:3001");
		expect(eventStreamBaseUrl("http://127.0.0.1:3002/", true)).toBe("http://ao-events.localhost:3002");
	});

	it("keeps streams on 127.0.0.1 unless the daemon serves [::1] too", () => {
		// The name resolves to ::1 first: without the daemon there, another process would get the streams.
		expect(eventStreamBaseUrl("http://127.0.0.1:3001", false)).toBe("http://127.0.0.1:3001");
		expect(eventStreamBaseUrl("http://127.0.0.1:3001/")).toBe("http://127.0.0.1:3001");
	});

	it("follows the daemon status", () => {
		setApiDaemonStatus({ state: "ready", port: 3001, pid: 1, ipv6Loopback: true });
		expect(eventStreamBaseUrl("http://127.0.0.1:3001")).toBe("http://ao-events.localhost:3001");
		setApiDaemonStatus({ state: "ready", port: 3001, pid: 2 });
		expect(eventStreamBaseUrl("http://127.0.0.1:3001")).toBe("http://127.0.0.1:3001");
		setApiDaemonStatus({ state: "ready", port: 3001, pid: 3, ipv6Loopback: false });
		expect(eventStreamBaseUrl("http://127.0.0.1:3001")).toBe("http://127.0.0.1:3001");
		// A stopped daemon's last flag does not carry over.
		setApiDaemonStatus({ state: "ready", port: 3001, pid: 4, ipv6Loopback: true });
		setApiDaemonStatus({ state: "stopped", ipv6Loopback: true });
		expect(eventStreamBaseUrl("http://127.0.0.1:3001")).toBe("http://127.0.0.1:3001");
	});

	it("leaves other bases alone", () => {
		expect(eventStreamBaseUrl("https://box-a.example.ts.net:8443/", true)).toBe("https://box-a.example.ts.net:8443");
		expect(eventStreamBaseUrl("", true)).toBe("");
	});
});

describe("chatImageUrl", () => {
	const base = "http://127.0.0.1:3001";
	const file = "/api/v1/sessions/s1/preview/files/.ao/attachments/attachment-1.png?v=1";

	afterEach(() => setApiDaemonStatus({ state: "stopped" }));

	it("moves daemon images to the image host on the same port while it serves [::1]", () => {
		expect(chatImageUrl(`${base}${file}`, base, true)).toBe(`http://ao-images.localhost:3001${file}`);
		expect(chatImageUrl(`${base}${file}`, `${base}/`, true)).toBe(`http://ao-images.localhost:3001${file}`);
	});

	it("keeps images on 127.0.0.1 unless the daemon serves [::1] too", () => {
		expect(chatImageUrl(`${base}${file}`, base, false)).toBe(`${base}${file}`);
		setApiDaemonStatus({ state: "ready", port: 3001, pid: 1, ipv6Loopback: true });
		expect(chatImageUrl(`${base}${file}`, base)).toBe(`http://ao-images.localhost:3001${file}`);
		setApiDaemonStatus({ state: "stopped", ipv6Loopback: true });
		expect(chatImageUrl(`${base}${file}`, base)).toBe(`${base}${file}`);
	});

	it("leaves images from anywhere but the daemon alone", () => {
		for (const src of [
			"http://127.0.0.1:5173/shot.png",
			"http://127.0.0.1:30010/shot.png",
			"https://example.com/shot.png",
			"http://ao-remote-1.localhost:3001/shot.png",
			"data:image/png;base64,AAAA",
			"blob:app://renderer/1",
			file,
		]) {
			expect(chatImageUrl(src, base, true)).toBe(src);
		}
		expect(chatImageUrl(undefined, base, true)).toBeUndefined();
		expect(chatImageUrl(`${base}${file}`, "", true)).toBe(`${base}${file}`);
	});
});

describe("subscribeApiBaseUrl", () => {
	afterEach(() => {
		setApiBaseUrl("http://127.0.0.1:3001");
	});

	it("notifies subscribers when the base URL actually changes", () => {
		const listener = vi.fn();
		const unsubscribe = subscribeApiBaseUrl(listener);
		try {
			setApiBaseUrl("http://127.0.0.1:4555");
			expect(listener).toHaveBeenCalledTimes(1);
			expect(getApiBaseUrl()).toBe("http://127.0.0.1:4555");
		} finally {
			unsubscribe();
		}
	});

	it("does not notify for a no-op set (same URL, trailing slash included)", () => {
		setApiBaseUrl("http://127.0.0.1:4555");
		const listener = vi.fn();
		const unsubscribe = subscribeApiBaseUrl(listener);
		try {
			setApiBaseUrl("http://127.0.0.1:4555");
			setApiBaseUrl("http://127.0.0.1:4555/");
			expect(listener).not.toHaveBeenCalled();
		} finally {
			unsubscribe();
		}
	});

	it("stops notifying after unsubscribe", () => {
		const listener = vi.fn();
		subscribeApiBaseUrl(listener)();

		setApiBaseUrl("http://127.0.0.1:4555");

		expect(listener).not.toHaveBeenCalled();
	});
});

describe("normalizeApiOperation", () => {
    it("normalizes Stay Awake source identifiers", () => {
        expect(normalizeApiOperation("POST", "/api/v1/awake/sessions/private-source/end")).toBe("POST /api/v1/awake/sessions/:id/end");
        expect(normalizeApiOperation("GET", "/api/v1/awake")).toBe("GET /api/v1/awake");
    });
	it("never leaks identifiers from routes missing a template", () => {
		expect(normalizeApiOperation("PUT", "/api/v1/sessions/ao-7/conversation/side-chats/24109bad-e350-4680-9ddd-76caf539d12a/draft")).toBe(
			"PUT /api/v1/sessions/:id/conversation/side-chats/:id/draft",
		);
		expect(normalizeApiOperation("DELETE", "/api/v1/shell-terminals/shellterm-60e83cc6a8c245d9")).toBe("DELETE /api/v1/shell-terminals/:id");
		expect(normalizeApiOperation("GET", "/api/v1/health")).toBe("GET /api/v1/health");
	});
	it("replaces identifier segments after resource collections", () => {
		expect(normalizeApiOperation("get", "/api/v1/projects/my project id")).toBe("GET /api/v1/projects/:id");
		expect(normalizeApiOperation("POST", "/api/v1/sessions/ao-42/kill")).toBe("POST /api/v1/sessions/:id/kill");
		expect(normalizeApiOperation("PUT", "/api/v1/projects/p1/config")).toBe("PUT /api/v1/projects/:id/config");
		expect(normalizeApiOperation("GET", "/api/v1/agents/claude-code/models")).toBe(
			"GET /api/v1/agents/:id/models",
		);
		expect(normalizeApiOperation("POST", "/api/v1/agents/codex/models/refresh")).toBe(
			"POST /api/v1/agents/:id/models/refresh",
		);
		expect(normalizeApiOperation("POST", "/api/v1/agents/codex/accounts/login-operations/72d4db6e-da2c-414c-a6a9-fdbd09a006b6/verify")).toBe(
			"POST /api/v1/agents/codex/accounts/login-operations/:id/verify",
		);
	});

	it("leaves collection and non-resource paths untouched", () => {
		expect(normalizeApiOperation("GET", "/api/v1/projects")).toBe("GET /api/v1/projects");
		expect(normalizeApiOperation("POST", "/api/v1/orchestrators")).toBe("POST /api/v1/orchestrators");
	});

	it("keeps static child routes instead of treating them as ids", () => {
		// These match an exact OpenAPI template, so the trailing segment must not
		// be collapsed to :id (which would break aggregation and hide the route).
		expect(normalizeApiOperation("GET", "/api/v1/agents/readiness")).toBe("GET /api/v1/agents/readiness");
		expect(normalizeApiOperation("POST", "/api/v1/agents/readiness/ensure")).toBe(
			"POST /api/v1/agents/readiness/ensure",
		);
		expect(normalizeApiOperation("POST", "/api/v1/notifications/read-all")).toBe("POST /api/v1/notifications/read-all");
		expect(normalizeApiOperation("POST", "/api/v1/projects/clone")).toBe("POST /api/v1/projects/clone");
		expect(normalizeApiOperation("POST", "/api/v1/projects/initialize")).toBe("POST /api/v1/projects/initialize");
		expect(normalizeApiOperation("POST", "/api/v1/sessions/cleanup")).toBe("POST /api/v1/sessions/cleanup");
		expect(normalizeApiOperation("GET", "/api/v1/agents/auth-plans")).toBe("GET /api/v1/agents/auth-plans");
	});

	it("normalizes agent ids in authentication routes", () => {
		expect(normalizeApiOperation("POST", "/api/v1/agents/claude-code/auth")).toBe(
			"POST /api/v1/agents/:id/auth",
		);
	});

	it.each([
		["POST", "/api/v1/agents/claude-code/auth/operations", "POST /api/v1/agents/:id/auth/operations"],
		["GET", "/api/v1/agents/claude-code/auth/operations/72d4db6e-da2c-414c-a6a9-fdbd09a006b6", "GET /api/v1/agents/:id/auth/operations/:id"],
		["DELETE", "/api/v1/agents/codex/auth/operations/72d4db6e-da2c-414c-a6a9-fdbd09a006b6", "DELETE /api/v1/agents/:id/auth/operations/:id"],
		["POST", "/api/v1/agents/codex/auth/operations/72d4db6e-da2c-414c-a6a9-fdbd09a006b6/code", "POST /api/v1/agents/:id/auth/operations/:id/code"],
	])("normalizes sign-in operation identifiers for %s %s", (method, path, expected) => {
		expect(normalizeApiOperation(method, path)).toBe(expected);
	});

	it("keeps workspace file routes aligned with the generated API schema", () => {
		expect(normalizeApiOperation("GET", "/api/v1/sessions/ao-42/workspace/files")).toBe(
			"GET /api/v1/sessions/:id/workspace/files",
		);
		expect(normalizeApiOperation("GET", "/api/v1/sessions/ao-42/workspace/file")).toBe(
			"GET /api/v1/sessions/:id/workspace/file",
		);
		expect(normalizeApiOperation("POST", "/api/v1/sessions/ao-42/preview/server")).toBe(
			"POST /api/v1/sessions/:id/preview/server",
		);
	});

	it("normalizes ids for resources a collection heuristic would miss", () => {
		expect(normalizeApiOperation("GET", "/api/v1/orchestrators/orch-abc")).toBe("GET /api/v1/orchestrators/:id");
		expect(normalizeApiOperation("POST", "/api/v1/prs/pr-1/merge")).toBe("POST /api/v1/prs/:id/merge");
		expect(normalizeApiOperation("POST", "/api/v1/sessions/ao-42/renders/r-1/artifact")).toBe("POST /api/v1/sessions/:id/renders/:id/artifact");
		expect(normalizeApiOperation("POST", "/api/v1/agents/codex/accounts/ensure")).toBe("POST /api/v1/agents/codex/accounts/ensure");
		expect(normalizeApiOperation("DELETE", "/api/v1/agents/codex/accounts/private-account-id")).toBe("DELETE /api/v1/agents/codex/accounts/:id");
	});
});

describe("api error telemetry", () => {
	// The dedupe window keys off Date.now(); jump the clock far past any
	// earlier test's reports so each test starts with a clean window.
	let clock = Date.UTC(2100, 0, 1);
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		clock += 10 * 60_000;
		vi.setSystemTime(clock);
		captureMock.mockClear();
		sentryCaptureMock.mockClear();
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		setApiBaseUrl("http://127.0.0.1:3001");
		setApiDaemonStatus({ state: "stopped" });
	});

	it("reports http_5xx with a normalized operation", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("oops", { status: 500 }));
		setApiBaseUrl("http://127.0.0.1:3037");

		await apiClient.GET("/api/v1/agents");

		expect(captureMock).toHaveBeenCalledWith("ao.requests.failed", {
			operation: "GET /api/v1/agents",
			error_category: "http_5xx",
			status: 500,
		});
		expect(sentryCaptureMock).toHaveBeenCalledTimes(1);
	});

	it("keeps daemon unavailability and probe 4xx out of Sentry", async () => {
		setApiBaseUrl(null);
		setApiDaemonStatus({ state: "stopped" });
		await apiClient.GET("/api/v1/agents");
		expect(sentryCaptureMock).not.toHaveBeenCalled();

		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("not found", { status: 404 }));
		setApiBaseUrl("http://127.0.0.1:3037");
		await apiClient.GET("/api/v1/sessions/{sessionId}/conversation/models", { params: { path: { sessionId: "test" } } });
		expect(sentryCaptureMock).not.toHaveBeenCalled();
	});

	it("reports a failed project or session list like any other request", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("oops", { status: 500 }));
		setApiBaseUrl("http://127.0.0.1:3037");

		await apiClient.GET("/api/v1/projects");
		await apiClient.GET("/api/v1/sessions");

		expect(captureMock).toHaveBeenCalledWith("ao.requests.failed", { operation: "GET /api/v1/projects", error_category: "http_5xx", status: 500 });
		expect(captureMock).toHaveBeenCalledWith("ao.requests.failed", { operation: "GET /api/v1/sessions", error_category: "http_5xx", status: 500 });
	});

	it("drops expected Codex and closed-shell outcomes and still reports GitHub auth and other 401 and 404 responses", async () => {
		const fetchMock = vi.spyOn(globalThis, "fetch");
		setApiBaseUrl("http://127.0.0.1:3037");
		for (const code of ["CODEX_ACCOUNT_MANAGEMENT_UNAVAILABLE", "SHELL_TERMINAL_NOT_FOUND", "UPSTREAM_UNAVAILABLE", "HOST_IDENTITY_UNVERIFIED"]) {
			fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code, message: "expected" }), {
				status: code === "CODEX_ACCOUNT_MANAGEMENT_UNAVAILABLE" ? 503 : ["UPSTREAM_UNAVAILABLE", "HOST_IDENTITY_UNVERIFIED"].includes(code) ? 502 : 404,
				headers: { "Content-Type": "application/json" },
			}));
			await apiClient.GET("/api/v1/agents");
		}
		expect(captureMock).not.toHaveBeenCalled();
		fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: "GITHUB_AUTH_INVALID", message: "reconnect" }), {
			status: 401,
			headers: { "Content-Type": "application/json" },
		}));
		await apiClient.GET("/api/v1/agents");
		expect(captureMock).toHaveBeenCalledWith("ao.requests.failed", expect.objectContaining({ status: 401, error_category: "http_4xx", error_code: "GITHUB_AUTH_INVALID" }));
		captureMock.mockClear();
		fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message: "conflict" }), {
			status: 409,
			headers: { "Content-Type": "application/json" },
		}));
		await apiClient.GET("/api/v1/agents/{agent}/models", { params: { path: { agent: "codex" } } });
		expect(captureMock).toHaveBeenCalledWith("ao.requests.failed", expect.objectContaining({
			operation: "GET /api/v1/agents/:id/models",
			status: 409,
			error_category: "http_4xx",
		}));
		captureMock.mockClear();
		fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message: "not ready" }), {
			status: 409,
			headers: { "Content-Type": "application/json" },
		}));
		await apiClient.GET("/api/v1/sessions/{sessionId}/conversation/skills", { params: { path: { sessionId: "session-1" } } });
		expect(captureMock).not.toHaveBeenCalled();
		fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ code: "SESSION_GONE", message: "missing" }), {
			status: 404,
			headers: { "Content-Type": "application/json" },
		}));
		await apiClient.GET("/api/v1/agents");
		expect(captureMock).toHaveBeenCalledWith("ao.requests.failed", expect.objectContaining({ status: 404, error_category: "http_4xx" }));
	});

	it("reports http_4xx with ids stripped from the operation", async () => {
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("nope", { status: 404 }));
		setApiBaseUrl("http://127.0.0.1:3037");

		await apiClient.POST("/api/v1/sessions/{sessionId}/kill", {
			params: { path: { sessionId: "ao-raw-id" } },
		});

		expect(captureMock).toHaveBeenCalledWith("ao.requests.failed", {
			operation: "POST /api/v1/sessions/:id/kill",
			error_category: "http_4xx",
			status: 404,
		});
	});

	it("reports network_error and rethrows", async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
		setApiBaseUrl("http://127.0.0.1:3037");

		await expect(apiClient.GET("/api/v1/agents")).rejects.toThrow("Failed to fetch");

		expect(captureMock).toHaveBeenCalledWith("ao.requests.failed", {
			operation: "GET /api/v1/agents",
			error_category: "network_error",
			status: undefined,
		});
	});

	it("does not report caller-initiated aborts", async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new DOMException("Aborted", "AbortError"));
		setApiBaseUrl("http://127.0.0.1:3037");

		await expect(apiClient.GET("/api/v1/agents")).rejects.toThrow("Aborted");

		expect(captureMock).not.toHaveBeenCalled();
	});

	it("reports daemon_unavailable when the base URL is untrusted", async () => {
		setApiBaseUrl(null);

		await apiClient.GET("/api/v1/agents");

		expect(captureMock).toHaveBeenCalledWith("ao.requests.failed", {
			operation: "GET /api/v1/agents",
			error_category: "daemon_unavailable",
			status: 503,
		});
	});

	it("dedupes repeated identical failures within the 30s window", async () => {
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("oops", { status: 502 }));
		setApiBaseUrl("http://127.0.0.1:3037");

		await apiClient.GET("/api/v1/agents");
		await apiClient.GET("/api/v1/agents");
		expect(captureMock).toHaveBeenCalledTimes(1);

		vi.setSystemTime(clock + 31_000);
		await apiClient.GET("/api/v1/agents");
		expect(captureMock).toHaveBeenCalledTimes(2);
	});
});

describe("apiErrorMessage", () => {
	it("shows the human daemon message without technical error codes", () => {
		expect(apiErrorMessage({ code: "AGENT_BINARY_NOT_FOUND", message: "agent binary not found on PATH" })).toBe(
			"agent binary not found on PATH",
		);
	});

	it("preserves the message when it contains parenthetical detail", () => {
		expect(
			apiErrorMessage({
				code: "RUNTIME_PREREQUISITE_MISSING",
				message: "tmux required (RUNTIME_PREREQUISITE_MISSING)",
			}),
		).toBe("tmux required (RUNTIME_PREREQUISITE_MISSING)");
	});

	it("reads the nested daemon error envelope", () => {
		expect(
			apiErrorMessage({
				error: { code: "REVIEWER_NOT_FOUND", message: "reviewer has not reviewed this PR" },
			}),
		).toBe("reviewer has not reviewed this PR");
	});
});


describe("apiErrorDetails", () => {
	it("preserves structured daemon recovery metadata", () => {
		const details = { existingProjectId: "registered-project", suggestedProjectId: "another-project" };
		expect(apiErrorDetails({ code: "PATH_ALREADY_REGISTERED", details })).toEqual(details);
	});

	it.each([undefined, null, "error", {}, { details: null }, { details: "project" }, { details: ["project"] }])(
		"ignores malformed metadata: %j", (error) => {
			expect(apiErrorDetails(error)).toBeUndefined();
		},
	);
});

// Chat media loads at low priority; on the API host it queued behind every request.
describe("mediaBaseUrl", () => {
	afterEach(() => setApiDaemonStatus({ state: "stopped" }));

	it("moves the loopback daemon to its own media host while it serves [::1]", () => {
		expect(mediaBaseUrl("http://127.0.0.1:3001/", true)).toBe("http://ao-media.localhost:3001");
		expect(mediaBaseUrl("http://127.0.0.1:3001", false)).toBe("http://127.0.0.1:3001");
		setApiDaemonStatus({ state: "ready", port: 3001, pid: 1, ipv6Loopback: true });
		expect(mediaBaseUrl("http://127.0.0.1:3001")).toBe("http://ao-media.localhost:3001");
	});

	it("leaves remote hosts alone", () => {
		expect(mediaBaseUrl("https://box-a.example.ts.net:8443/", true)).toBe("https://box-a.example.ts.net:8443");
	});
});
