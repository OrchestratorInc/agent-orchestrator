import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eventStreamBaseUrl, mediaBaseUrl, apiClient, apiErrorDetails, apiErrorMessage, CLIENT_TIME_ZONE_HEADER, getApiBaseUrl, hasTrustedApiBaseUrl, reportingFetch, setApiDaemonStatus, setApiBaseUrl, subscribeApiBaseUrl } from "./api-client";

describe("direct local daemon fetch", () => {
	beforeEach(() => { setApiBaseUrl("http://127.0.0.1:4123"); });
	afterEach(() => { setApiBaseUrl(null); vi.restoreAllMocks(); vi.clearAllMocks(); });

	it("leaves the response body available", async () => {
		const body = { code: "INTERNAL_ERROR", message: "private details" };
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify(body), { status: 500 }));
		const response = await reportingFetch(new Request("http://127.0.0.1:4123/api/v1/projects"));
		expect(await response.json()).toEqual(body);
	});

	it("preserves cancellation without reporting an error", async () => {
		const error = new DOMException("cancelled", "AbortError");
		vi.spyOn(globalThis, "fetch").mockRejectedValue(error);
		await expect(reportingFetch(new Request("http://127.0.0.1:4123/api/v1/projects"))).rejects.toBe(error);
	});
});

describe("client time zone header", () => {
	beforeEach(() => { setApiBaseUrl("http://127.0.0.1:4123"); });
	afterEach(() => { setApiBaseUrl(null); vi.restoreAllMocks(); vi.clearAllMocks(); });
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

	it("tags writes to a local daemon with the app's time zone", async () => {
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

	it("rejects a request when the base URL is empty", async () => {
		const seen: Request[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
			seen.push(input as Request);
			return new Response(JSON.stringify({ projects: [] }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		});

		setApiBaseUrl("");

		const { response } = await apiClient.GET("/api/v1/projects");
		expect(response.status).toBe(503);
		expect(getApiBaseUrl()).toBe("");
		expect(seen).toHaveLength(0);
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

describe("daemon routing", () => {
	it("rejects external API origins before attempting transport", async () => {
		const send = vi.fn();
		vi.stubGlobal("fetch", send);
		try {
			setApiBaseUrl("https://blocked.invalid");
			expect(hasTrustedApiBaseUrl()).toBe(false);
			await expect(reportingFetch(new Request("https://blocked.invalid/"))).rejects.toThrow();
			expect(send).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
		}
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
