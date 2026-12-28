// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: { getVersion: () => "0.16.2" }, ipcMain: { handle: vi.fn(), on: vi.fn() } }));
const { tokenMock, credentialMock, deletedMock } = vi.hoisted(() => ({ tokenMock: vi.fn(), credentialMock: vi.fn(), deletedMock: vi.fn() }));
vi.mock("./cloud-auth", () => ({ getCloudAccessToken: tokenMock, getCloudCredential: credentialMock, signOutDeletedCloudAccount: deletedMock }));

import { createCloudCpProxy, MAX_CLOUD_CP_BINARY_BYTES } from "./cloud-cp-proxy";

const base = { baseUrl: "https://cp.example.com", path: "/api/cloud/v1/orgs/o/sessions/s/attachments?name=a.png", method: "POST" };
const controlPlaneUrl = async () => "https://cp.example.com";

beforeEach(() => {
	tokenMock.mockReset();
	tokenMock.mockResolvedValue("token-1");
	credentialMock.mockReset();
	credentialMock.mockResolvedValue({ token: "token-1", userId: "user-1" });
	deletedMock.mockReset().mockResolvedValue(true);
});

// An account deleted on another device is signed out here once the control
// plane says so; any other refusal leaves the sign-in alone.
describe("cloud control-plane requests for a deleted account", () => {
	it("signs out the account whose token the control plane refused as deleted", async () => {
		const answers = [
			new Response(JSON.stringify({ code: "unauthorized", message: "expired" }), { status: 401 }),
			new Response("not json", { status: 401 }),
			new Response(JSON.stringify({ code: "account_deleted", message: "This account is deleted." }), { status: 401 }),
		];
		const fetchImpl = vi.fn(async () => answers.shift() as Response);
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: fetchImpl as unknown as typeof fetch });
		const read = { baseUrl: "https://cp.example.com", path: "/api/cloud/v1/me/profile", method: "GET" };
		expect((await proxy.request(read)).status).toBe(401);
		expect((await proxy.request(read)).status).toBe(401);
		expect(deletedMock).not.toHaveBeenCalled();
		expect((await proxy.request(read)).status).toBe(401);
		expect(deletedMock).toHaveBeenCalledWith("/data", "token-1");
	});

	it.each(["text", "binary"])("finishes a %s 401 sign-out check after its renderer leaves", async (channel) => {
		let finish!: () => void;
		const fetchImpl = async (_url: RequestInfo | URL, init?: RequestInit) => new Response(new ReadableStream({
			start(controller) {
				init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
				finish = () => {
					controller.enqueue(new TextEncoder().encode('{"code":"account_deleted"}'));
					controller.close();
				};
			},
		}), { status: 401 });
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl });
		const sender = { id: 1, once: () => undefined };
		const init = { ...base, method: "GET", requestId: "read" };
		const pending = channel === "text" ? proxy.request(init, undefined, sender) : proxy.requestBinary(init, sender);
		await vi.waitFor(() => expect(finish).toBeDefined());
		if (channel === "text") proxy.cancelRequest(sender, "read");
		else proxy.cancelBinary(sender, "read");
		finish();
		await pending;
		expect(deletedMock).toHaveBeenCalledWith("/data", "token-1");
	});

	it("signs it out from a refused profile change on the binary channel too, and still answers the caller", async () => {
		const refusal = JSON.stringify({ code: "account_deleted", message: "This account is deleted." });
		const fetchImpl = vi.fn(async () => new Response(refusal, { status: 401 }));
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: fetchImpl as unknown as typeof fetch });
		const response = await proxy.requestBinary({ ...base, path: "/api/cloud/v1/me/profile", method: "PATCH", account: "user-1", body: new Uint8Array([123, 125]) });
		expect(response.status).toBe(401);
		expect(JSON.parse(new TextDecoder().decode(response.body))).toMatchObject({ code: "account_deleted" });
		expect(deletedMock).toHaveBeenCalledWith("/data", "token-1");
	});
});

// Session attachments are bytes both ways, which the text channel cannot carry.
describe("cloud control-plane binary requests", () => {
	it("sends the bytes with the main process's token and returns the response bytes", async () => {
		const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
			expect(new Uint8Array(init?.body as ArrayBuffer)).toEqual(new Uint8Array([1, 2, 3]));
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token-1");
			return new Response(new Uint8Array([9, 8]), { status: 201, headers: { "content-type": "application/octet-stream" } });
		});
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: fetchImpl as typeof fetch });
		const response = await proxy.requestBinary({ ...base, headers: { Authorization: "Bearer forged" }, body: new Uint8Array([1, 2, 3]) });
		expect(fetchImpl).toHaveBeenCalledWith("https://cp.example.com/api/cloud/v1/orgs/o/sessions/s/attachments?name=a.png", expect.anything());
		expect(response.status).toBe(201);
		expect(Array.from(response.body)).toEqual([9, 8]);
	});

	it("sends work started for an account only with that account's token", async () => {
		const fetchImpl = vi.fn(async () => new Response(new Uint8Array(), { status: 200 }));
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: fetchImpl as unknown as typeof fetch });
		expect((await proxy.requestBinary({ ...base, account: "user-1" })).status).toBe(200);
		expect(fetchImpl).toHaveBeenCalledOnce();

		credentialMock.mockResolvedValue({ token: "token-2", userId: "user-2" });
		const changed = await proxy.requestBinary({ ...base, account: "user-1" });
		expect(changed.status).toBe(409);
		expect(JSON.parse(new TextDecoder().decode(changed.body))).toMatchObject({ code: "account_changed" });
		expect(fetchImpl).toHaveBeenCalledOnce();

		credentialMock.mockResolvedValue(null);
		expect((await proxy.requestBinary({ ...base, account: "user-1" })).status).toBe(401);
		expect(fetchImpl).toHaveBeenCalledOnce();
		await expect(proxy.requestBinary({ ...base, account: "" })).rejects.toThrow(/account/);
		expect(tokenMock).not.toHaveBeenCalled();
		credentialMock.mockResolvedValue({ token: "token-2", userId: "user-2" });
		const rename = { baseUrl: base.baseUrl, path: "/api/cloud/v1/me/hosts/h_a", method: "PUT", body: "{}" };
		expect((await proxy.request({ ...rename, account: "user-1" })).status).toBe(409);
		expect(fetchImpl).toHaveBeenCalledOnce();
		expect((await proxy.request({ ...rename, account: "user-2" })).status).toBe(200);
	});

	it("refuses a text body and a path outside the API, and answers a body over the limit with a message, unsent", async () => {
		const fetchImpl = vi.fn();
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: fetchImpl as unknown as typeof fetch });
		await expect(proxy.requestBinary({ ...base, body: "text" })).rejects.toThrow(/bytes/);
		await expect(proxy.requestBinary({ ...base, path: "/elsewhere" })).rejects.toThrow(/api\/cloud\/v1/);
		const tooLarge = await proxy.requestBinary({ ...base, body: new Uint8Array(MAX_CLOUD_CP_BINARY_BYTES + 1) });
		expect(tooLarge.status).toBe(413);
		expect(JSON.parse(new TextDecoder().decode(tooLarge.body))).toEqual({
			error: "attachment_too_large",
			code: "attachment_too_large",
			message: "The file is larger than 32 MiB, the most the app sends to Orchestrator Cloud at once.",
		});
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	// A fetch that answers only when its signal aborts, as a stalled upload does.
	const stalledFetch = () => vi.fn((_url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
		init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
	}));

	it("ends a request that outlives its time with a message the person can read", async () => {
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: stalledFetch() as unknown as typeof fetch });
		const response = await proxy.requestBinary({ ...base, body: new Uint8Array([1]), timeoutMs: 20 });
		expect(response.status).toBe(504);
		expect(JSON.parse(new TextDecoder().decode(response.body))).toMatchObject({
			code: "request_timeout",
			message: "Orchestrator Cloud did not answer within 0 seconds. Try again.",
		});
	});

	it("cancels a WebContents' request by its id, and one going away cancels all of its own", async () => {
		const fetchImpl = stalledFetch();
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: fetchImpl as unknown as typeof fetch });
		let destroyed: (() => void) | undefined;
		const sender = { id: 7, once: vi.fn((_event: "destroyed", listener: () => void) => { destroyed = listener; }) };
		const other = { id: 8, once: vi.fn() };
		const first = proxy.requestBinary({ ...base, requestId: "upload-1" }, sender);
		const second = proxy.requestBinary({ ...base, requestId: "upload-2" }, sender);
		await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
		// Another WebContents cannot cancel it.
		proxy.cancelBinary(other, "upload-1");
		proxy.cancelBinary(sender, "upload-1");
		await expect(first).rejects.toThrow();
		expect((fetchImpl.mock.calls[1][1]?.signal as AbortSignal).aborted).toBe(false);
		destroyed?.();
		await expect(second).rejects.toThrow();
	});

	it("refuses a request id that is not a short token", async () => {
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: vi.fn() as unknown as typeof fetch });
		await expect(proxy.requestBinary({ ...base, requestId: "../x" })).rejects.toThrow(/requestId/);
		await expect(proxy.requestBinary({ ...base, timeoutMs: -1 })).rejects.toThrow(/timeoutMs/);
	});

	it("answers a response over the limit with a message instead of the bytes", async () => {
		const fetchImpl = vi.fn(async () => new Response(new Uint8Array(1), { status: 200, headers: { "content-length": String(MAX_CLOUD_CP_BINARY_BYTES + 1) } }));
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: fetchImpl as unknown as typeof fetch });
		const response = await proxy.requestBinary({ ...base, method: "GET" });
		expect(response.status).toBe(413);
		expect(JSON.parse(new TextDecoder().decode(response.body)).message).toMatch(/larger than 32 MiB/);
	});

	it("answers 401 without a request when signed out", async () => {
		credentialMock.mockResolvedValue(null);
		const fetchImpl = vi.fn();
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: fetchImpl as unknown as typeof fetch });
		const response = await proxy.requestBinary(base);
		expect(response.status).toBe(401);
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});

// The token goes only to the control plane the daemon is configured for: a
// renderer that names another server gets an error, and nothing is sent.
describe("cloud control-plane URL pinning", () => {
	const sender = { id: 1, isDestroyed: () => false, send: vi.fn(), once: vi.fn() };
	const elsewhere = ["https://evil.example", "https://cp.example.com.evil.example", "https://cp.example.com:8443", "http://127.0.0.1:9999", "https://cp.example.com/other"];

	it("refuses a baseUrl other than the configured control plane on every channel, before reading the token", async () => {
		const fetchImpl = vi.fn();
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: fetchImpl as unknown as typeof fetch });
		for (const baseUrl of elsewhere) {
			await expect(proxy.request({ ...base, baseUrl, method: "GET" })).rejects.toThrow(/configured Orchestrator Cloud control plane/);
			await expect(proxy.requestBinary({ ...base, baseUrl })).rejects.toThrow(/configured Orchestrator Cloud control plane/);
			await expect(proxy.openStream(sender, { ...base, baseUrl, method: "GET" })).rejects.toThrow(/configured Orchestrator Cloud control plane/);
		}
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(credentialMock).not.toHaveBeenCalled();
		expect(tokenMock).not.toHaveBeenCalled();
	});

	it("refuses every request while no control plane is configured", async () => {
		const fetchImpl = vi.fn();
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl: async () => null, fetchImpl: fetchImpl as unknown as typeof fetch });
		await expect(proxy.request({ ...base, method: "GET" })).rejects.toThrow(/no Orchestrator Cloud control plane/);
		await expect(proxy.requestBinary(base)).rejects.toThrow(/no Orchestrator Cloud control plane/);
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("sends the configured control plane's requests there, with the token", async () => {
		const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}", { status: 200 }));
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl: async () => "https://cp.example.com/", fetchImpl: fetchImpl as unknown as typeof fetch });
		await proxy.request({ ...base, baseUrl: "https://cp.example.com", path: "/api/cloud/v1/me", method: "GET" });
		await proxy.requestBinary({ ...base, baseUrl: "https://CP.example.com/" });
		expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
			"https://cp.example.com/api/cloud/v1/me",
			"https://cp.example.com/api/cloud/v1/orgs/o/sessions/s/attachments?name=a.png",
		]);
		for (const [, init] of fetchImpl.mock.calls) {
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token-1");
		}
	});
});

// Host tokens open a shell on the account's machines; only the main process reads them.
describe("the account's machine directory", () => {
	const listing = JSON.stringify({ hosts: [{ hostId: "h1", label: "VM", url: "https://h1.example", token: "a".repeat(64) }], fixedAddresses: true });
	const hosts = { baseUrl: "https://cp.example.com", path: "/api/cloud/v1/me/hosts", method: "GET" };
	const fetchListing = () => vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(listing, { status: 200 }));

	it("strips host tokens from renderer requests, including an encoded path", async () => {
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: fetchListing() as unknown as typeof fetch });
		for (const path of [hosts.path, "/api/cloud/v1/me/ho%73ts"]) {
			const response = await proxy.request({ ...hosts, path });
			expect(JSON.parse(response.body)).toEqual({ hosts: [{ hostId: "h1", label: "VM", url: "https://h1.example" }], fixedAddresses: true });
		}
	});

	it("keeps host tokens for the main process and passes its signal to the request", async () => {
		const fetchImpl = fetchListing();
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: fetchImpl as unknown as typeof fetch });
		const { signal } = new AbortController();
		expect((await proxy.request(hosts, { hostTokens: true, signal })).body).toBe(listing);
		expect(fetchImpl.mock.calls[0][1]?.signal).toBe(signal);
	});

	it("refuses the directory on the binary and stream channels", async () => {
		const fetchImpl = fetchListing();
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: fetchImpl as unknown as typeof fetch });
		await expect(proxy.requestBinary(hosts)).rejects.toThrow(/cloudCp:request/);
		const sender = { id: 1, isDestroyed: () => false, send: vi.fn(), once: vi.fn() };
		await expect(proxy.openStream(sender, hosts)).rejects.toThrow(/cloudCp:request/);
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});

// Settings › General reads and changes the user's own retention period
// through the text channel; no main-process route of its own is needed.
describe("the user's data retention", () => {
	it("reads and changes the period with the main process's token, never the renderer's", async () => {
		const retention = { retentionDays: 180, defaultDays: 180, options: [30, 60, 90, 180, 365], updatedAt: null };
		const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token-1");
			const body = init?.method === "PUT" ? { ...retention, sessionsToDelete: 2 } : retention;
			return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
		});
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: fetchImpl as typeof fetch });
		const target = { baseUrl: "https://cp.example.com", path: "/api/cloud/v1/me/data-retention", headers: { Authorization: "Bearer forged" } };

		const read = await proxy.request({ ...target, method: "GET" });
		expect(JSON.parse(read.body)).toEqual(retention);
		const dryRun = await proxy.request({ ...target, method: "PUT", body: JSON.stringify({ retentionDays: 30, dryRun: true }) });
		expect(JSON.parse(dryRun.body)).toMatchObject({ sessionsToDelete: 2 });

		expect(fetchImpl).toHaveBeenCalledTimes(2);
		expect(fetchImpl.mock.calls[1][0]).toBe("https://cp.example.com/api/cloud/v1/me/data-retention");
		expect(fetchImpl.mock.calls[1][1]).toMatchObject({ method: "PUT", body: JSON.stringify({ retentionDays: 30, dryRun: true }) });
	});
});

// A connect timeout or a dropped network is the user being offline or Cloud
// being unreachable, not an app fault: it still rejects to the renderer with
// fetch's own text, but as an expected IPC error that is not sent to Sentry
// (AO-ELECTRON-4D / -Z).
describe("cloud control-plane requests while unreachable", () => {
	const offline = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" }) });
	const me = { ...base, path: "/api/cloud/v1/me", method: "GET" };

	it("rejects text, binary and stream requests as expected errors with fetch's message", async () => {
		const { ExpectedIpcError } = await import("./main-error-capture");
		const fetchImpl = vi.fn(async () => { throw offline(); });
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: fetchImpl as unknown as typeof fetch });
		const sender = { id: 1, isDestroyed: () => false, send: vi.fn(), once: vi.fn() };
		for (const attempt of [
			() => proxy.request(me),
			() => proxy.requestBinary({ ...base, body: new Uint8Array([1]) }),
			() => proxy.openStream(sender as never, me),
		]) {
			const error = await attempt().then(() => null, (cause: unknown) => cause);
			expect(error).toBeInstanceOf(ExpectedIpcError);
			expect((error as Error).message).toBe("fetch failed");
			expect(((error as Error).cause as TypeError).message).toBe("fetch failed");
		}
	});

	it("keeps an unexpected fetch failure reportable", async () => {
		const { ExpectedIpcError } = await import("./main-error-capture");
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: vi.fn(async () => { throw new TypeError("Invalid header value"); }) as unknown as typeof fetch });
		const error = await proxy.request(me).then(() => null, (cause: unknown) => cause);
		expect(error).toBeInstanceOf(TypeError);
		expect(error).not.toBeInstanceOf(ExpectedIpcError);
	});
});

// The public reads (the free first hour, the plans) work signed out, and never carry the token.
describe("public control-plane reads", () => {
	const publicRead = { baseUrl: "https://cp.example.com", path: "/api/cloud/v1/public/free-cloud", method: "GET" };
	const answer = () => new Response(JSON.stringify({ enabled: true, minutesTotal: 60 }), { status: 200, headers: { "content-type": "application/json" } });

	it("reads the public free hour signed out, without a token", async () => {
		credentialMock.mockResolvedValue(null);
		const fetchImpl = vi.fn(async () => answer());
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: fetchImpl as unknown as typeof fetch });
		const response = await proxy.request(publicRead);
		expect(response.status).toBe(200);
		expect(JSON.parse(response.body)).toEqual({ enabled: true, minutesTotal: 60 });
		expect(fetchImpl).toHaveBeenCalledWith("https://cp.example.com/api/cloud/v1/public/free-cloud", expect.anything());
		expect(new Headers((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].headers).get("authorization")).toBeNull();
		expect(credentialMock).not.toHaveBeenCalled();
	});

	it("reads the public plans signed out, without a token", async () => {
		credentialMock.mockResolvedValue(null);
		const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ enabled: true, plans: [] }), { status: 200, headers: { "content-type": "application/json" } }));
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: fetchImpl as unknown as typeof fetch });
		expect((await proxy.request({ ...publicRead, path: "/api/cloud/v1/public/plans" })).status).toBe(200);
		expect(new Headers((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].headers).get("authorization")).toBeNull();
		expect(credentialMock).not.toHaveBeenCalled();
	});

	it("does not send the token to it while signed in, nor a forged one", async () => {
		const fetchImpl = vi.fn(async () => answer());
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: fetchImpl as unknown as typeof fetch });
		await proxy.request({ ...publicRead, headers: { Authorization: "Bearer forged" } });
		expect(new Headers((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].headers).get("authorization")).toBeNull();
	});

	it("still needs a sign-in for anything but a GET of a public route", async () => {
		credentialMock.mockResolvedValue(null);
		const fetchImpl = vi.fn();
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: fetchImpl as unknown as typeof fetch });
		expect((await proxy.request({ ...publicRead, method: "POST" })).status).toBe(401);
		expect((await proxy.request({ ...publicRead, path: "/api/cloud/v1/me" })).status).toBe(401);
		expect(fetchImpl).not.toHaveBeenCalled();
	});
});

function undiciFailure(message: string, code: string): TypeError {
	const error = new TypeError(message, { cause: { code } });
	error.stack = `TypeError: ${message}\n    at node:internal/deps/undici/undici:13510:13\n    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)`;
	return error;
}

function expectRethrownFromProxy(thrown: unknown, original: Error): void {
	expect(thrown).toMatchObject({ name: original.name, message: original.message, cause: original });
	expect((thrown as Error).stack).toContain("cloud-cp-proxy");
}

describe("network failures keep the proxy frame that made the request", () => {
	const init = { baseUrl: "https://cp.example.com", path: "/api/cloud/v1/me", method: "GET" };

	it("when fetch rejects", async () => {
		const original = undiciFailure("fetch failed", "EADDRNOTAVAIL");
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: (async () => { throw original; }) as typeof fetch });
		expectRethrownFromProxy(await proxy.request(init).catch((error: unknown) => error), original);
	});

	it("when the response body fails mid-read", async () => {
		const original = undiciFailure("terminated", "EADDRNOTAVAIL");
		const response = { status: 200, headers: new Headers(), text: async () => { throw original; } } as unknown as Response;
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: (async () => response) as typeof fetch });
		expectRethrownFromProxy(await proxy.request(init).catch((error: unknown) => error), original);
	});

	it("leaves an error that already names app code as it is", async () => {
		const own = new TypeError("fetch failed");
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl: (async () => { throw own; }) as typeof fetch });
		expect(await proxy.request(init).catch((error: unknown) => error)).toBe(own);
	});
});

describe("requests on the connection that may send one twice", () => {
	const transports = () => {
		const fetchImpl = vi.fn(async () => new Response("{}"));
		const repeatableFetchImpl = vi.fn(async () => new Response("{}"));
		return { fetchImpl, repeatableFetchImpl, proxy: createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl, repeatableFetchImpl }) };
	};
	const org = "/api/cloud/v1/orgs/o";
	const keyed = { "idempotency-key": "send-1" };

	it.each([
		{ ...base, method: "GET" },
		{ ...base, path: `${org}/sessions/s/messages`, headers: keyed },
	])("carries $method $path", async (init) => {
		const { fetchImpl, repeatableFetchImpl, proxy } = transports();
		await proxy.request(init);
		expect(repeatableFetchImpl).toHaveBeenCalledOnce();
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	// "Run now" needs a key, but a second request with it starts a second run.
	it.each([
		{ ...base, path: `${org}/sessions/s/messages` },
		{ ...base, path: `${org}/automations/a/runs`, headers: keyed },
		{ ...base, path: `${org}/other/messages`, headers: keyed },
		{ ...base, path: `${org}/sessions`, headers: { "idempotency-key": " " } },
	])("never carries $path with headers $headers", async (init) => {
		const { fetchImpl, repeatableFetchImpl, proxy } = transports();
		await proxy.request(init);
		expect(fetchImpl).toHaveBeenCalledOnce();
		expect(repeatableFetchImpl).not.toHaveBeenCalled();
	});

	it("reports its time limit passing mid-answer as unreachable, not as an app fault", async () => {
		const { ExpectedIpcError } = await import("./main-error-capture");
		const stalled = { status: 200, headers: new Headers(), text: async () => { throw new DOMException("The operation was aborted", "AbortError"); } } as unknown as Response;
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, repeatableFetchImpl: (async () => stalled) as typeof fetch });
		const error = await proxy.request({ ...base, method: "GET" }).catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(ExpectedIpcError);
		expect((error as Error).message).toBe("fetch failed");
	});

	it("falls back to Node fetch on ERR_INSUFFICIENT_RESOURCES and records route template and open request count", async () => {
		const { resetMainErrorCaptureForTests, setMainErrorSink } = await import("./main-error-capture");
		resetMainErrorCaptureForTests();
		const captured: Array<Record<string, unknown>> = [];
		setMainErrorSink((capture) => captured.push(capture));
		try {
			let releaseFirst!: () => void;
			let callCount = 0;
			const repeatableFetchImpl = vi.fn(async () => {
				callCount++;
				if (callCount === 1) {
					await new Promise<void>((resolve) => { releaseFirst = resolve; });
					return new Response("{}");
				}
				throw new Error("net::ERR_INSUFFICIENT_RESOURCES");
			}) as typeof fetch;
			const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as typeof fetch;
			const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl, repeatableFetchImpl });

			const first = proxy.request({ ...base, method: "GET", path: "/api/cloud/v1/orgs/org-123/sessions" });
			const second = await proxy.request({ ...base, method: "GET", path: "/api/cloud/v1/orgs/org-123/sessions/sess-456?cursor=abc" });
			releaseFirst();
			await first;

			expect(second.status).toBe(200);
			expect(fetchImpl).toHaveBeenCalledOnce();
			expect(captured).toHaveLength(1);
			expect(captured[0]).toMatchObject({
				category: "ipc",
				reason: "handler",
				detail: "channel:cloudCp:request",
				route: "GET /api/cloud/v1/orgs/:id/sessions/:id",
				openRequests: 2,
			});
			await proxy.request({ ...base, method: "GET", path: `${org}/teams/team-private?secret=s` });
			await proxy.request({ ...base, method: "GET", path: `${org}/unknown/private-name` });
			expect(captured[1]).toMatchObject({ route: "GET /api/cloud/v1/orgs/:id/teams/:id", openRequests: 1 });
			expect(captured[2]).not.toHaveProperty("route");
		} finally {
			resetMainErrorCaptureForTests();
		}
	});

	it.each(["text", "binary"])("does not send a cancelled %s write after a credential refresh", async (channel) => {
		const { ExpectedIpcError } = await import("./main-error-capture");
		let finish!: () => void;
		credentialMock.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve({ token: "token-1", userId: "user-1" }); }));
		const { proxy, fetchImpl } = transports();
		const sender = { id: 1, once: () => undefined };
		const init = { ...base, requestId: "refresh" };
		const pending = channel === "text" ? proxy.request(init, undefined, sender) : proxy.requestBinary(init, sender);
		await vi.waitFor(() => expect(credentialMock).toHaveBeenCalled());
		if (channel === "text") proxy.cancelRequest(sender, "refresh");
		else proxy.cancelBinary(sender, "refresh");
		await expect(pending).rejects.toBeInstanceOf(ExpectedIpcError);
		finish();
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("keeps the original deadline and key through a refused write and never replays a body failure", async () => {
		const { ExpectedIpcError } = await import("./main-error-capture");
		const deadline = new AbortController();
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
		try {
			const writes: string[] = [];
			const repeatableFetchImpl = vi.fn(async () => { throw new Error("net::ERR_INSUFFICIENT_RESOURCES"); });
			const fetchImpl = async (_url: RequestInfo | URL, init?: RequestInit) => {
				writes.push(new Headers(init?.headers).get("Idempotency-Key") + ":" + String(init?.body));
				return new Response(new ReadableStream({
					start(controller) {
						init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
					},
				}));
			};
			const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl, repeatableFetchImpl });
			const pending = proxy.request({ ...base, path: `${org}/sessions/s/messages`, headers: keyed, body: "once" });
			await vi.waitFor(() => expect(writes).toHaveLength(1));
			expect(timeout).toHaveBeenCalledOnce();
			expect(timeout).toHaveBeenCalledWith(300_000);
			deadline.abort(new DOMException("deadline", "TimeoutError"));
			await expect(pending).rejects.toBeInstanceOf(ExpectedIpcError);
			expect(writes).toEqual(["send-1:once"]);
		} finally {
			timeout.mockRestore();
		}
	});

	it.each(["user-1", undefined])("refuses a fallback write after a change of account (account: %s)", async (account) => {
		const fetchImpl = vi.fn();
		const repeatableFetchImpl = async () => {
			credentialMock.mockResolvedValue({ token: "other-token", userId: "other" });
			throw new Error("net::ERR_INSUFFICIENT_RESOURCES");
		};
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl, repeatableFetchImpl });
		const response = await proxy.request({ ...base, path: `${org}/sessions`, headers: keyed, body: "once", account });
		expect(response.status).toBe(409);
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("uses a rotated token for the same account on fallback", async () => {
		const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => new Response(new Headers(init?.headers).get("authorization")));
		const repeatableFetchImpl = async () => {
			credentialMock.mockResolvedValue({ token: "rotated", userId: "user-1" });
			throw new Error("net::ERR_INSUFFICIENT_RESOURCES");
		};
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl, repeatableFetchImpl });
		const response = await proxy.request({ ...base, method: "GET", path: "/api/cloud/v1/me/hosts" }, { hostTokens: true });
		expect(response.body).toBe("Bearer rotated");
		expect(fetchImpl).toHaveBeenCalledOnce();
	});

	it("releases the fallback body budget on cancellation without waiting for shared refresh", async () => {
		const { ExpectedIpcError } = await import("./main-error-capture");
		const fetchImpl = vi.fn(async () => new Response("ok"));
		const repeatableFetchImpl = async () => { throw new Error("net::ERR_INSUFFICIENT_RESOURCES"); };
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl, repeatableFetchImpl });
		const sender = { id: 1, once: () => undefined };
		const send = (requestId: string, body: string) => proxy.request({ ...base, path: `${org}/sessions`, headers: keyed, body, requestId }, undefined, sender);
		let finish!: () => void;
		credentialMock.mockResolvedValueOnce({ token: "token-1", userId: "user-1" })
			.mockReturnValueOnce(new Promise((resolve) => { finish = () => resolve(null); }));
		const pending = send("large", "é".repeat(16 * 1024 * 1024));
		await vi.waitFor(() => expect(credentialMock).toHaveBeenCalledTimes(2));
		await expect(send("overflow", "x")).rejects.toBeInstanceOf(ExpectedIpcError);
		proxy.cancelRequest(sender, "large");
		await expect(pending).rejects.toBeInstanceOf(ExpectedIpcError);
		expect((await send("next", "x")).status).toBe(200);
		finish();
		expect(fetchImpl).toHaveBeenCalledOnce();
	});

	it("limits fallback through body consumption and removes cancelled waiters", async () => {
		const { ExpectedIpcError } = await import("./main-error-capture");
		const started: string[] = [];
		const finish: Array<() => void> = [];
		const fetchImpl = async (url: RequestInfo | URL) => {
			started.push(String(url));
			return new Response(new ReadableStream({ start(controller) { finish.push(() => controller.close()); } }));
		};
		const repeatableFetchImpl = async () => { throw new Error("net::ERR_INSUFFICIENT_RESOURCES"); };
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl, repeatableFetchImpl });
		const sender = { id: 1, once: () => undefined };
		const send = (id: string) => proxy.request({ ...base, path: `${org}/sessions/${id}`, method: "GET", requestId: id }, undefined, sender);
		const pending = Array.from({ length: 16 }, (_, i) => send(String(i)));
		const cancelled = send("cancelled");
		pending.push(send("next"));
		await vi.waitFor(() => expect(started).toHaveLength(16));
		pending.push(proxy.request({ ...base, method: "GET" }, { hostTokens: true }));
		await vi.waitFor(() => expect(started).toHaveLength(17));
		proxy.cancelRequest(sender, "cancelled");
		await expect(cancelled).rejects.toBeInstanceOf(ExpectedIpcError);
		finish[0]();
		await vi.waitFor(() => expect(started.at(-1)).toMatch(/\/next$/));
		for (const close of finish.slice(1)) close();
		await Promise.all(pending);
		expect(started).toHaveLength(18);
	});

	it("cancels an in-flight request via cancelRequest or sender destruction and rejects with ExpectedIpcError", async () => {
		const { ExpectedIpcError } = await import("./main-error-capture");
		const signals: AbortSignal[] = [];
		const fetchImpl = vi.fn((_input: unknown, init?: RequestInit) => {
			if (init?.signal) signals.push(init.signal);
			return new Promise<Response>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted", "AbortError")), { once: true });
			});
		}) as typeof fetch;
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, fetchImpl, repeatableFetchImpl: fetchImpl });

		const destroyedListeners: Array<() => void> = [];
		const sender = { id: 10, once: (_event: "destroyed", listener: () => void) => { destroyedListeners.push(listener); } };
		const otherSender = { id: 20, once: () => undefined };

		const req1 = proxy.request({ ...base, method: "GET", requestId: "req-1" }, undefined, sender);
		await vi.waitFor(() => expect(signals).toHaveLength(1));

		// Another WebContents cannot cancel this sender's request.
		proxy.cancelRequest(otherSender, "req-1");
		expect(signals[0]?.aborted).toBe(false);

		proxy.cancelRequest(sender, "req-1");
		expect(signals[0]?.aborted).toBe(true);
		await expect(req1).rejects.toBeInstanceOf(ExpectedIpcError);

		const req2 = proxy.request({ ...base, method: "GET", requestId: "req-2" }, undefined, sender);
		await vi.waitFor(() => expect(signals).toHaveLength(2));
		for (const listener of destroyedListeners) listener();
		expect(signals[1]?.aborted).toBe(true);
		await expect(req2).rejects.toBeInstanceOf(ExpectedIpcError);
	});

	it.each([
		new Error("net::ERR_CONNECTION_RESET"),
		undiciFailure("terminated", "ECONNRESET"),
	])("treats connection reset during response.text() as ExpectedIpcError", async (bodyError) => {
		const { ExpectedIpcError } = await import("./main-error-capture");
		const broken = { status: 200, headers: new Headers(), text: async () => { throw bodyError; } } as unknown as Response;
		const proxy = createCloudCpProxy(() => "/data", { controlPlaneUrl, repeatableFetchImpl: (async () => broken) as typeof fetch });
		const error = await proxy.request({ ...base, method: "GET" }).catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(ExpectedIpcError);
	});
});
