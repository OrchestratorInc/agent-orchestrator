// @vitest-environment node
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { shell } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { providerAuthAvailable, providerAuthFlow } from "./provider-auth-flow";

vi.mock("electron", () => ({ app: { isPackaged: false }, shell: { openExternal: vi.fn().mockResolvedValue(undefined) } }));
vi.mock("node:http", () => ({ createServer: vi.fn() }));

describe("Cloud browser authentication lifecycle", () => {
	let server: EventEmitter & { close: ReturnType<typeof vi.fn> };
	let cancellation: AbortController;
	const fetchMock = vi.fn<typeof fetch>();
	let finishExchange: (response: Response) => void;
	let exchangeAnswer: Promise<Response>;
	let browserUrl: Promise<string>;
	let browserLaunch: Promise<void>;
	let exchangeRequested: Promise<void>;
	const cloud = { resolveApiBase: async () => "https://cp.example/api/cloud/v1", token: "cloud-token" };
	const signIn = JSON.stringify({ token: { access_token: "ya29.access", refresh_token: "1//refresh" }, auth_method: "consumer", id_token_email: "person@example.com" });

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		vi.setSystemTime(new Date("2026-12-03T10:00:00Z"));
		vi.stubGlobal("fetch", fetchMock);
		cancellation = new AbortController();
		server = Object.assign(new EventEmitter(), {
			close: vi.fn(),
			address: () => ({ port: 54321 }),
			listen: (_port: number, _host: string, ready: () => void) => {
				queueMicrotask(ready);
				return server;
			},
		});
		vi.mocked(createServer).mockReturnValue(server as unknown as Server);
		browserLaunch = Promise.resolve();
		browserUrl = new Promise<string>((resolve) => {
			vi.mocked(shell.openExternal).mockImplementationOnce((url) => { resolve(url); return browserLaunch; });
		});
		exchangeAnswer = new Promise<Response>((resolve) => { finishExchange = resolve; });
		exchangeRequested = new Promise<void>((resolve) => {
			fetchMock.mockImplementationOnce(() => { resolve(); return exchangeAnswer; });
		});
	});

	afterEach(() => {
		cancellation.abort();
		vi.useRealTimers();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.clearAllMocks();
		fetchMock.mockReset();
		// clearAllMocks keeps queued one-shot implementations; a test that never
		// opens the browser would otherwise hand its stale one to the next test.
		vi.mocked(shell.openExternal).mockReset().mockResolvedValue(undefined);
	});

	async function callback(state?: string) {
		const authorize = new URL(await browserUrl);
		const path = new URL(authorize.searchParams.get("redirect_uri")!).pathname;
		const request = { url: `${path}?code=test-code&state=${state ?? authorize.searchParams.get("state")}` };
		let endResponse!: () => void;
		const ended = new Promise<void>((resolve) => { endResponse = resolve; });
		const response = { writeHead: vi.fn(), end: vi.fn(() => endResponse()), ended };
		const handler = vi.mocked(createServer).mock.calls[0][0] as (req: IncomingMessage, res: ServerResponse) => void;
		handler(request as IncomingMessage, response as unknown as ServerResponse);
		if (!state) await exchangeRequested;
		return response;
	}

	it.each(["claude-code", "agy"])("does not launch a browser after cancelling %s during bind", async (provider) => {
		const login = providerAuthFlow(provider).authenticate("unused", cancellation.signal, cloud);
		cancellation.abort();
		await expect(login).rejects.toThrow("cancelled");
		expect(shell.openExternal).not.toHaveBeenCalled();
		expect(server.close).toHaveBeenCalledTimes(1);
	});

	it.each(["claude-code", "agy"])("claims one %s callback and discards a late exchange on cancellation", async (provider) => {
		const login = providerAuthFlow(provider).authenticate("unused", cancellation.signal, cloud);
		const first = await callback();
		const duplicate = await callback();
		cancellation.abort();
		await expect(login).rejects.toThrow("cancelled");
		finishExchange(Response.json({ access_token: "sk-ant-oat01-fake-example", secret: signIn }));
		await first.ended;
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
		expect(duplicate.writeHead).toHaveBeenCalledWith(409, expect.any(Object));
		expect(first.writeHead).toHaveBeenCalledExactlyOnceWith(400, expect.any(Object));
		expect(server.close).toHaveBeenCalledTimes(1);
	});

	const accountUuid = "11111111-1111-4111-8111-111111111111";
	const organizationUuid = "22222222-2222-4222-8222-222222222222";
	it.each([
		[{ uuid: accountUuid, email_address: " demo@example.test ", extra: "unused" }, { uuid: organizationUuid }, { accountUuid, organizationUuid, email: "demo@example.test" }],
		[{ uuid: accountUuid, email_address: "invalid" }, { uuid: "bad" }, { accountUuid }],
		[{ email_address: "orphan@example.test" }, undefined, undefined],
		[{ uuid: "bad", email_address: "orphan@example.test" }, { uuid: organizationUuid }, undefined],
	] as const)("carries only the Claude exchange's well-formed login identity %j", async (account, organization, expected) => {
		const login = providerAuthFlow("claude-code").authenticate("unused", cancellation.signal);
		await callback();
		const token = "sk-ant-oat01-fake-example";
		finishExchange(Response.json({ access_token: token, account, organization, refresh_token: "unused" }));
		await expect(login).resolves.toStrictEqual({
			provider: "claude-code", credentialType: "oauth_token", secret: token, ...(expected && { account: expected }),
		});
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("keeps a new Claude exchange separate from two earlier abandoned attempts", async () => {
		const first = providerAuthFlow("claude-code").authenticate("unused", cancellation.signal);
		const previousState = new URL(await browserUrl).searchParams.get("state")!;
		const pending = await callback();
		cancellation.abort();
		await expect(first).rejects.toThrow("cancelled");
		const other = new AbortController();
		const agy = providerAuthFlow("agy").authenticate("unused", other.signal, cloud);
		other.abort();
		await expect(agy).rejects.toThrow("cancelled");
		vi.mocked(createServer).mockClear();
		browserUrl = new Promise((resolve) => {
			vi.mocked(shell.openExternal).mockImplementationOnce(async (url) => resolve(url));
		});
		const retry = providerAuthFlow("claude-code").authenticate("unused");
		const token = "sk-ant-oat01-new-example";
		fetchMock.mockResolvedValueOnce(Response.json({ access_token: token }));
		const stale = await callback(previousState);
		expect(stale.writeHead).toHaveBeenCalledExactlyOnceWith(400, expect.any(Object));
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const current = await callback();
		await expect(retry).resolves.toEqual({ provider: "claude-code", credentialType: "oauth_token", secret: token });
		finishExchange(Response.json({ access_token: "sk-ant-oat01-old-example" }));
		await pending.ended;
		expect(pending.writeHead).toHaveBeenCalledExactlyOnceWith(400, expect.any(Object));
		expect(current.writeHead).toHaveBeenCalledExactlyOnceWith(200, expect.any(Object));
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it.each(["claude-code", "agy"])("times out one pending %s exchange and ignores its late response", async (provider) => {
		const login = providerAuthFlow(provider).authenticate("unused", cancellation.signal, cloud);
		const pending = await callback();
		const result = expect(login).rejects.toThrow("timed out");
		await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
		await result;
		expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
		finishExchange(Response.json({ access_token: "sk-ant-oat01-old-example", secret: signIn }));
		await vi.advanceTimersByTimeAsync(0);
		expect(pending.writeHead).toHaveBeenCalledExactlyOnceWith(400, expect.any(Object));
		expect(server.close).toHaveBeenCalledTimes(1);
	});

	it.each([["agy", "AGY"], ["claude-code", "CLAUDE"]])("closes the %s callback server when the browser cannot launch", async (provider, prefix) => {
		let failLaunch!: (error: Error) => void;
		browserLaunch = new Promise<void>((_resolve, reject) => { failLaunch = reject; });
		const login = providerAuthFlow(provider).authenticate("unused", cancellation.signal, cloud).catch((error: unknown) => error);
		await browserUrl;
		const failure = new Error("No application can open the authorize URL");
		failLaunch(failure);
		expect(await login).toMatchObject({ code: `${prefix}_SIGNIN_BROWSER_FAILED`, cause: failure });
		expect(server.close).toHaveBeenCalledTimes(1);
		expect(fetchMock).not.toHaveBeenCalled();
		cancellation.abort();
		expect(server.close).toHaveBeenCalledTimes(1);
	});

	it("aborts an active exchange after browser launch failure and prevents late success", async () => {
		let failLaunch!: (error: Error) => void;
		browserLaunch = new Promise<void>((_resolve, reject) => { failLaunch = reject; });
		const login = providerAuthFlow("agy").authenticate("unused", cancellation.signal, cloud).catch((error: unknown) => error);
		const response = await callback();
		failLaunch(new Error("Browser launch failed"));
		expect(await login).toMatchObject({ code: "AGY_SIGNIN_BROWSER_FAILED" });
		expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
		finishExchange(Response.json({ credentialType: "google_oauth", secret: signIn }));
		await response.ended;
		expect(response.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
		expect(response.writeHead).not.toHaveBeenCalledWith(200, expect.any(Object));
	});

	it("ignores browser launch rejection after the login has already completed", async () => {
		let failLaunch!: (error: Error) => void;
		browserLaunch = new Promise<void>((_resolve, reject) => { failLaunch = reject; });
		const login = providerAuthFlow("agy").authenticate("unused", cancellation.signal, cloud);
		const response = await callback();
		finishExchange(Response.json({ credentialType: "google_oauth", secret: signIn }));
		await login;
		failLaunch(new Error("Late browser failure"));
		await Promise.resolve();
		expect(server.close).toHaveBeenCalledTimes(1);
		expect(response.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
		expect(response.writeHead).not.toHaveBeenCalledWith(400, expect.any(Object));
	});

	it("rechecks the control plane on callback before sending the Google code", async () => {
		const resolveApiBase = vi.fn().mockRejectedValue(new Error("Cloud control plane changed"));
		const login = providerAuthFlow("agy").authenticate("unused", cancellation.signal, { ...cloud, resolveApiBase });
		const state = new URL(await browserUrl).searchParams.get("state")!;
		expect(resolveApiBase).not.toHaveBeenCalled();
		const response = await callback(state);
		await expect(login).rejects.toThrow("Cloud control plane changed");
		await response.ended;
		expect(fetchMock).not.toHaveBeenCalled();
		expect(response.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
	});

	it("has the control plane exchange the code and saves what it answers", async () => {
		const login = providerAuthFlow("agy").authenticate("unused", cancellation.signal, cloud);
		const response = await callback();
		finishExchange(Response.json({ credentialType: "google_oauth", secret: signIn }));
		expect(await login).toEqual({ provider: "agy", credentialType: "google_oauth", secret: signIn });
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe("https://cp.example/api/cloud/v1/me/providers/agy/google-sign-in");
		expect(init?.method).toBe("POST");
		expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer cloud-token");
		const body = JSON.parse(String(init?.body));
		expect(body).toEqual({ code: "test-code", codeVerifier: expect.any(String), redirectUri: "http://127.0.0.1:54321/oauth-callback" });
		// The verifier is the one whose challenge went to Google.
		const challenge = new URL(await browserUrl).searchParams.get("code_challenge");
		const { createHash } = await import("node:crypto");
		expect(createHash("sha256").update(body.codeVerifier).digest("base64url")).toBe(challenge);
		expect(String(init?.body)).not.toContain("client_secret");
		expect(response.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
	});

	it("shows the control plane's refusal and does not say signed in", async () => {
		const login = providerAuthFlow("agy").authenticate("unused", cancellation.signal, cloud).catch((error: unknown) => error);
		const response = await callback();
		finishExchange(Response.json({ code: "agy_sign_in_unconfigured", message: "Antigravity sign-in is not configured on this Orchestrator Cloud." }, { status: 503 }));
		expect(await login).toMatchObject({ code: "AGY_SIGNIN_EXCHANGE_FAILED", message: "Antigravity sign-in is not configured on this Orchestrator Cloud." });
		await response.ended;
		expect(response.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
	});

	it("needs a signed-in Cloud", async () => {
		await expect(providerAuthFlow("agy").authenticate("unused", cancellation.signal)).rejects.toMatchObject({ code: "AGY_SIGNIN_NEEDS_CLOUD" });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("aborts an exchange on server error and prevents late success", async () => {
		const login = providerAuthFlow("agy").authenticate("unused", cancellation.signal, cloud).catch((error: unknown) => error);
		const response = await callback();
		const failure = new Error("callback server failed");
		server.emit("error", failure);
		expect(await login).toBe(failure);
		const exchangeSignal = fetchMock.mock.calls[0][1]?.signal;
		// Also finish a response that ignores cancellation: it must never show success.
		finishExchange(Response.json({ credentialType: "google_oauth", secret: signIn }));
		await response.ended;
		expect(exchangeSignal?.aborted).toBe(true);
		expect(response.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
		expect(response.writeHead).not.toHaveBeenCalledWith(200, expect.any(Object));
	});
});


describe("Antigravity browser login availability", () => {
	it("offers login without any client secret in the app", () => {
		expect(providerAuthAvailable("agy")).toBe(true);
	});

	it("reports unsupported browser flows with a stable error code", () => {
		expect(() => providerAuthFlow("unsupported")).toThrowError(expect.objectContaining({
			code: "PROVIDER_AUTH_FLOW_UNAVAILABLE",
			message: "No browser authentication flow is available for unsupported.",
		}));
	});

	it("keeps other browser flows available", () => {
		expect(providerAuthAvailable("claude-code")).toBe(true);
		expect(providerAuthAvailable("codex")).toBe(true);
		expect(providerAuthAvailable("github")).toBe(true);
		expect(providerAuthAvailable("unknown")).toBe(false);
	});
});
