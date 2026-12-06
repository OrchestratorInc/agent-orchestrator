// @vitest-environment node
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { shell } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { providerAuthAvailable, providerAuthFlow } from "./provider-auth-flow";

vi.mock("electron", () => ({ app: { isPackaged: false }, shell: { openExternal: vi.fn().mockResolvedValue(undefined) } }));
vi.mock("node:http", () => ({ createServer: vi.fn() }));

describe("Antigravity authentication lifecycle", () => {
	let server: EventEmitter & { close: ReturnType<typeof vi.fn> };
	let cancellation: AbortController;
	const fetchMock = vi.fn<typeof fetch>();
	let finishUserInfo: (response: Response) => void;
	let userInfo: Promise<Response>;
	let browserUrl: Promise<string>;
	let browserLaunch: Promise<void>;
	let userInfoRequested: Promise<void>;

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-03T10:00:00Z"));
		vi.stubEnv("AO_AGY_OAUTH_CLIENT_SECRET", "test-client-secret");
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
		userInfo = new Promise<Response>((resolve) => { finishUserInfo = resolve; });
		fetchMock.mockResolvedValueOnce(Response.json({ access_token: "test-access", refresh_token: "test-refresh", expires_in: 3600 }));
		userInfoRequested = new Promise<void>((resolve) => {
			fetchMock.mockImplementationOnce(() => { resolve(); return userInfo; });
		});
	});

	afterEach(() => {
		cancellation.abort();
		vi.useRealTimers();
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.clearAllMocks();
		fetchMock.mockReset();
	});

	async function callback() {
		const authorize = new URL(await browserUrl);
		const request = { url: `/oauth-callback?code=test-code&state=${authorize.searchParams.get("state")}` };
		let endResponse!: () => void;
		const ended = new Promise<void>((resolve) => { endResponse = resolve; });
		const response = { writeHead: vi.fn(), end: vi.fn(() => endResponse()), ended };
		const handler = vi.mocked(createServer).mock.calls[0][0] as (req: IncomingMessage, res: ServerResponse) => void;
		handler(request as IncomingMessage, response as unknown as ServerResponse);
		await userInfoRequested;
		return response;
	}

	it("rejects immediately and closes the callback server when the browser cannot launch", async () => {
		let failLaunch!: (error: Error) => void;
		browserLaunch = new Promise<void>((_resolve, reject) => { failLaunch = reject; });
		const login = providerAuthFlow("agy").authenticate("unused", cancellation.signal).catch((error: unknown) => error);
		await browserUrl;
		const failure = new Error("No application can open the authorize URL");
		failLaunch(failure);
		expect(await login).toMatchObject({ code: "AGY_SIGNIN_BROWSER_FAILED", cause: failure });
		expect(server.close).toHaveBeenCalledTimes(1);
		expect(fetchMock).not.toHaveBeenCalled();
		cancellation.abort();
		expect(server.close).toHaveBeenCalledTimes(1);
	});

	it("aborts an active exchange after browser launch failure and prevents late success", async () => {
		let failLaunch!: (error: Error) => void;
		browserLaunch = new Promise<void>((_resolve, reject) => { failLaunch = reject; });
		const login = providerAuthFlow("agy").authenticate("unused", cancellation.signal).catch((error: unknown) => error);
		const response = await callback();
		failLaunch(new Error("Browser launch failed"));
		expect(await login).toMatchObject({ code: "AGY_SIGNIN_BROWSER_FAILED" });
		expect(fetchMock.mock.calls[1][1]?.signal?.aborted).toBe(true);
		finishUserInfo(Response.json({ email: "person@example.com" }));
		await response.ended;
		expect(response.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
		expect(response.writeHead).not.toHaveBeenCalledWith(200, expect.any(Object));
	});

	it("ignores browser launch rejection after the login has already completed", async () => {
		let failLaunch!: (error: Error) => void;
		browserLaunch = new Promise<void>((_resolve, reject) => { failLaunch = reject; });
		const login = providerAuthFlow("agy").authenticate("unused", cancellation.signal);
		const response = await callback();
		finishUserInfo(Response.json({ email: "person@example.com" }));
		await login;
		failLaunch(new Error("Late browser failure"));
		await Promise.resolve();
		expect(server.close).toHaveBeenCalledTimes(1);
		expect(response.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
		expect(response.writeHead).not.toHaveBeenCalledWith(400, expect.any(Object));
	});

	it("bases stored expiry on token receipt before a slow user-info response", async () => {
		const login = providerAuthFlow("agy").authenticate("unused", cancellation.signal);
		const response = await callback();
		vi.setSystemTime(new Date("2026-12-03T10:02:00Z"));
		finishUserInfo(Response.json({ email: "person@example.com" }));
		const credential = await login;
		expect(JSON.parse(credential.secret).token.expiry).toBe("2026-12-03T11:00:00.000Z");
		expect(response.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
	});

	it("aborts an exchange on server error and prevents late success", async () => {
		const login = providerAuthFlow("agy").authenticate("unused", cancellation.signal).catch((error: unknown) => error);
		const response = await callback();
		const failure = new Error("callback server failed");
		server.emit("error", failure);
		expect(await login).toBe(failure);
		const exchangeSignal = fetchMock.mock.calls[1][1]?.signal;
		// Also finish a response that ignores cancellation: it must never show success.
		finishUserInfo(Response.json({ email: "person@example.com" }));
		await response.ended;
		expect(exchangeSignal?.aborted).toBe(true);
		expect(response.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
		expect(response.writeHead).not.toHaveBeenCalledWith(200, expect.any(Object));
	});
});


describe("Antigravity browser login availability", () => {
	afterEach(() => vi.unstubAllEnvs());

	it.each([undefined, "", "   "])("does not offer login without configured OAuth (%s)", (secret) => {
		vi.stubEnv("AO_AGY_OAUTH_CLIENT_SECRET", secret);
		expect(providerAuthAvailable("agy")).toBe(false);
	});

	it("offers login when the main process has OAuth configuration", () => {
		vi.stubEnv("AO_AGY_OAUTH_CLIENT_SECRET", " test-secret ");
		expect(providerAuthAvailable("agy")).toBe(true);
	});

	it("reports unsupported browser flows with a stable error code", () => {
		expect(() => providerAuthFlow("unsupported")).toThrowError(expect.objectContaining({
			code: "PROVIDER_AUTH_FLOW_UNAVAILABLE",
			message: "No browser authentication flow is available for unsupported.",
		}));
	});

	it("keeps other browser flows available without Antigravity configuration", () => {
		vi.stubEnv("AO_AGY_OAUTH_CLIENT_SECRET", undefined);
		expect(providerAuthAvailable("claude-code")).toBe(true);
		expect(providerAuthAvailable("codex")).toBe(true);
		expect(providerAuthAvailable("github")).toBe(true);
		expect(providerAuthAvailable("unknown")).toBe(false);
	});
});
