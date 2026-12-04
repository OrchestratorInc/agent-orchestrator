import { describe, expect, it, vi } from "vitest";
import { AGY_OAUTH_CLIENT_ID } from "../../../shared/cloud/agy-sign-in";
import {
	agyLoopbackRedirect,
	claudeLoopbackRedirect,
	finishAgyLogin,
	startAgyLogin,
	CODEX_LOOPBACK_REDIRECT,
	exchangeClaudeCode,
	finishCodexBrowserLogin,
	parseLoopbackCallback,
	startCodexBrowserLogin,
	CLAUDE_MANUAL_REDIRECT,
	CLAUDE_OAUTH_CLIENT_ID,
	CODEX_CLIENT_ID,
	finishClaudeLogin,
	finishCodexLogin,
	parseClaudeCode,
	startClaudeLogin,
	startCodexLogin,
	waitForCodexApproval,
} from "./agentLogin";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const { TimeoutError } = await import("../request");

describe("Claude Code sign-in", () => {
	const deps = { randomBytes: (count: number) => new Uint8Array(count).fill(250), sha256Base64: async () => "ab+/cd==" };

	it("asks Claude for a setup token with the manual redirect and PKCE", async () => {
		const login = await startClaudeLogin(deps);
		const url = new URL(login.authorizeUrl);
		expect(`${url.origin}${url.pathname}`).toBe("https://claude.com/cai/oauth/authorize");
		expect(Object.fromEntries(url.searchParams)).toMatchObject({
			code: "true", client_id: CLAUDE_OAUTH_CLIENT_ID, response_type: "code", redirect_uri: CLAUDE_MANUAL_REDIRECT,
			scope: "user:inference", code_challenge: "ab-_cd", code_challenge_method: "S256", state: login.state,
		});
		expect(login.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
	});

	it("accepts code#state, a bare code, or the callback URL, and refuses another sign-in's code", () => {
		expect(parseClaudeCode(" abc#st ", "st")).toBe("abc");
		expect(parseClaudeCode("abc", "st")).toBe("abc");
		expect(parseClaudeCode(`${CLAUDE_MANUAL_REDIRECT}?code=xyz&state=st`, "st")).toBe("xyz");
		expect(() => parseClaudeCode("abc#other", "st")).toThrow(/different sign-in/);
		expect(() => parseClaudeCode("  ", "st")).toThrow(/Paste the code/);
	});

	it("exchanges the code for an sk-ant-oat token and rejects anything else", async () => {
		const login = await startClaudeLogin(deps);
		const fetch = vi.fn(async () => json({ access_token: "sk-ant-oat01-token" }));
		await expect(finishClaudeLogin(login, `code1#${login.state}`, { fetch: fetch as unknown as typeof globalThis.fetch })).resolves.toBe("sk-ant-oat01-token");
		const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://platform.claude.com/v1/oauth/token");
		expect(JSON.parse(String(init.body))).toMatchObject({ grant_type: "authorization_code", code: "code1", redirect_uri: CLAUDE_MANUAL_REDIRECT, code_verifier: login.verifier, state: login.state, expires_in: 31_536_000 });
		const bad = vi.fn(async () => json({ access_token: "sk-ant-api03-nope" }));
		await expect(finishClaudeLogin(login, "code1", { fetch: bad as unknown as typeof globalThis.fetch })).rejects.toThrow(/setup token/);
	});
});

describe("Codex (ChatGPT) device sign-in", () => {
	it("starts a device code with the Codex client", async () => {
		const fetch = vi.fn(async () => json({ device_auth_id: "dev1", usercode: "ABCD-1234", interval: "3" }));
		await expect(startCodexLogin({ fetch: fetch as unknown as typeof globalThis.fetch })).resolves.toEqual({
			deviceAuthId: "dev1", userCode: "ABCD-1234", intervalMs: 3000, verificationUrl: "https://auth.openai.com/codex/device",
		});
		const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://auth.openai.com/api/accounts/deviceauth/usercode");
		expect(JSON.parse(String(init.body))).toEqual({ client_id: CODEX_CLIENT_ID });
	});

	it("polls until approved, treating 403/404 as pending", async () => {
		const responses = [json({}, 403), json({}, 404), json({ authorization_code: "auth", code_challenge: "c", code_verifier: "v" })];
		const fetch = vi.fn(async () => responses.shift()!);
		const sleep = vi.fn(async () => {});
		await expect(waitForCodexApproval({ deviceAuthId: "d", userCode: "u", intervalMs: 10, verificationUrl: "" }, { fetch: fetch as unknown as typeof globalThis.fetch, sleep })).resolves.toEqual({ authorizationCode: "auth", codeVerifier: "v" });
		expect(sleep).toHaveBeenCalledTimes(2);
	});

	it("keeps polling through a failed request: Android cuts a backgrounded app's network while the code is approved in the browser", async () => {
		const responses: (() => Response)[] = [
			() => { throw new TypeError("fetch failed: java.net.UnknownHostException: Unable to resolve host \"auth.openai.com\""); },
			() => json({}, 403),
			() => json({ authorization_code: "auth", code_verifier: "v" }),
		];
		const fetch = vi.fn(async () => responses.shift()!());
		const sleep = vi.fn(async () => {});
		await expect(waitForCodexApproval({ deviceAuthId: "d", userCode: "u", intervalMs: 10, verificationUrl: "" }, { fetch: fetch as unknown as typeof globalThis.fetch, sleep })).resolves.toEqual({ authorizationCode: "auth", codeVerifier: "v" });
		expect(sleep).toHaveBeenCalledTimes(2);
	});

	it("still stops at once when the poll is cancelled", async () => {
		const controller = new AbortController();
		const fetch = vi.fn(async () => { controller.abort(); throw Object.assign(new Error("aborted"), { name: "AbortError" }); });
		await expect(waitForCodexApproval({ deviceAuthId: "d", userCode: "u", intervalMs: 10, verificationUrl: "" }, { fetch: fetch as unknown as typeof globalThis.fetch, sleep: async () => {} }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("ends as cancelled when a request fails after the person cancelled", async () => {
		const controller = new AbortController();
		const fetch = vi.fn(async () => { controller.abort(); throw new TypeError("fetch failed"); });
		const sleep = vi.fn(async () => {});
		await expect(waitForCodexApproval({ deviceAuthId: "d", userCode: "u", intervalMs: 10, verificationUrl: "" }, { fetch: fetch as unknown as typeof globalThis.fetch, sleep }, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(sleep).not.toHaveBeenCalled();
	});

	it("reports the request failure, not an expired code, when the network never comes back", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const fetch = vi.fn(async () => { throw new TypeError("fetch failed: java.net.UnknownHostException"); });
			// Each wait moves the clock 5 minutes, so the 15-minute window ends after a few tries.
			const sleep = vi.fn(async () => { vi.setSystemTime(Date.now() + 5 * 60_000); });
			await expect(waitForCodexApproval({ deviceAuthId: "d", userCode: "u", intervalMs: 10, verificationUrl: "" }, { fetch: fetch as unknown as typeof globalThis.fetch, sleep })).rejects.toThrow(/UnknownHostException/);
		} finally {
			vi.useRealTimers();
		}
	});

	it("still says the code expired when the last try got an answer", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const responses: (() => Response)[] = [() => { throw new TypeError("fetch failed"); }];
			const fetch = vi.fn(async () => (responses.shift() ?? (() => json({}, 403)))());
			const sleep = vi.fn(async () => { vi.setSystemTime(Date.now() + 5 * 60_000); });
			await expect(waitForCodexApproval({ deviceAuthId: "d", userCode: "u", intervalMs: 10, verificationUrl: "" }, { fetch: fetch as unknown as typeof globalThis.fetch, sleep })).rejects.toThrow(/expired/);
		} finally {
			vi.useRealTimers();
		}
	});

	// A poll that times out (a stalled request on a weak link) is "not approved
	// yet", not the end of the sign-in.
	it("polls again after a poll that timed out", async () => {
		const answers: Array<() => Promise<Response>> = [
			async () => { throw new TimeoutError(); },
			async () => json({}, 403),
			async () => json({ authorization_code: "auth", code_verifier: "v" }),
		];
		const fetch = vi.fn(() => answers.shift()!());
		const sleep = vi.fn(async () => {});
		await expect(waitForCodexApproval({ deviceAuthId: "d", userCode: "u", intervalMs: 10, verificationUrl: "" }, { fetch: fetch as unknown as typeof globalThis.fetch, sleep })).resolves.toEqual({ authorizationCode: "auth", codeVerifier: "v" });
		expect(fetch).toHaveBeenCalledTimes(3);
	});

	it("stops on a hard failure", async () => {
		const fetch = vi.fn(async () => json({}, 500));
		await expect(waitForCodexApproval({ deviceAuthId: "d", userCode: "u", intervalMs: 10, verificationUrl: "" }, { fetch: fetch as unknown as typeof globalThis.fetch, sleep: async () => {} })).rejects.toThrow(/500/);
	});

	it("writes the auth.json Codex itself writes", async () => {
		const claims = btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_1" } })).replace(/=+$/, "");
		const fetch = vi.fn(async () => json({ id_token: `h.${claims}.s`, access_token: "at", refresh_token: "rt" }));
		const auth = JSON.parse(await finishCodexLogin({ authorizationCode: "auth", codeVerifier: "v" }, { fetch: fetch as unknown as typeof globalThis.fetch }, () => new Date("2026-11-02T00:00:00Z")));
		expect(auth).toEqual({
			auth_mode: "chatgpt", OPENAI_API_KEY: null,
			tokens: { id_token: `h.${claims}.s`, access_token: "at", refresh_token: "rt", account_id: "acct_1" },
			last_refresh: "2026-11-02T00:00:00.000Z",
		});
		const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://auth.openai.com/oauth/token");
		expect(String(init.body)).toContain("redirect_uri=https%3A%2F%2Fauth.openai.com%2Fdeviceauth%2Fcallback");
		expect(String(init.body)).toContain(`client_id=${CODEX_CLIENT_ID}`);
	});
});

describe("one-tap browser sign-in", () => {
	const deps = { randomBytes: (count: number) => new Uint8Array(count).fill(7), sha256Base64: async () => "q+/w==" };

	it("asks Claude for a setup token with the loopback redirect the desktop uses", async () => {
		const login = await startClaudeLogin(deps, claudeLoopbackRedirect(51234));
		expect(new URL(login.authorizeUrl).searchParams.get("redirect_uri")).toBe("http://localhost:51234/callback");
		const fetch = vi.fn(async () => json({ access_token: "sk-ant-oat01-x" }));
		await expect(exchangeClaudeCode(login, "c", { fetch: fetch as unknown as typeof globalThis.fetch })).resolves.toBe("sk-ant-oat01-x");
		const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
		expect(JSON.parse(String(init.body))).toMatchObject({ code: "c", redirect_uri: "http://localhost:51234/callback" });
	});

	it("authorizes Codex exactly as `codex login` does, on its registered loopback port", async () => {
		const login = await startCodexBrowserLogin(deps);
		const url = new URL(login.authorizeUrl);
		expect(`${url.origin}${url.pathname}`).toBe("https://auth.openai.com/oauth/authorize");
		expect(Object.fromEntries(url.searchParams)).toMatchObject({
			response_type: "code", client_id: CODEX_CLIENT_ID, redirect_uri: CODEX_LOOPBACK_REDIRECT, code_challenge: "q-_w", code_challenge_method: "S256",
			id_token_add_organizations: "true", codex_cli_simplified_flow: "true", originator: "codex_cli_rs", state: login.state,
		});
		expect(CODEX_LOOPBACK_REDIRECT).toBe("http://localhost:1455/auth/callback");
		const fetch = vi.fn(async () => json({ id_token: "h.e30.s", access_token: "at", refresh_token: "rt" }));
		const auth = JSON.parse(await finishCodexBrowserLogin(login, "code9", { fetch: fetch as unknown as typeof globalThis.fetch }, () => new Date(0)));
		expect(auth.tokens).toMatchObject({ access_token: "at", refresh_token: "rt" });
		const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
		expect(String(init.body)).toContain(`redirect_uri=${encodeURIComponent(CODEX_LOOPBACK_REDIRECT)}`);
		expect(String(init.body)).toContain(`code_verifier=${login.verifier}`);
	});

	it("reads the code from the loopback redirect and refuses a foreign or failed one", () => {
		expect(parseLoopbackCallback("/auth/callback?code=abc%2Fd&state=s1", "s1")).toBe("abc/d");
		expect(() => parseLoopbackCallback("/auth/callback?code=abc&state=other", "s1")).toThrow(/verified/);
		expect(() => parseLoopbackCallback("/callback?error=access_denied&state=s1", "s1")).toThrow(/cancelled/);
		expect(() => parseLoopbackCallback("/callback?state=s1", "s1")).toThrow(/did not return a code/);
	});
});

// The desktop's own agy sign-in (packages/shared/cloud/agy-sign-in.ts), on the
// phone's loopback: the control plane gets the same credential from either.
describe("agy (Google) browser sign-in", () => {
	const deps = { randomBytes: (count: number) => new Uint8Array(count).fill(250), sha256Base64: async () => "ab+/cd==" };

	it("asks Google for agy's scopes, offline, on a 127.0.0.1 loopback", async () => {
		const login = await startAgyLogin(deps, agyLoopbackRedirect(51234));
		const url = new URL(login.authorizeUrl);
		expect(`${url.origin}${url.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
		expect(Object.fromEntries(url.searchParams)).toMatchObject({
			client_id: AGY_OAUTH_CLIENT_ID, response_type: "code", redirect_uri: "http://127.0.0.1:51234/oauth-callback",
			code_challenge: "ab-_cd", code_challenge_method: "S256", access_type: "offline", prompt: "consent", state: login.state,
		});
		expect(url.searchParams.get("scope")?.split(" ")).toEqual(expect.arrayContaining(["https://www.googleapis.com/auth/cloud-platform", "https://www.googleapis.com/auth/aicode", "openid"]));
		expect(login.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
	});

	it("exchanges the code with the client secret and saves the sign-in agy keeps", async () => {
		const login = await startAgyLogin(deps, agyLoopbackRedirect(51234));
		const fetch = vi.fn()
			.mockResolvedValueOnce(json({ access_token: "ya29.a", refresh_token: "1//r", expires_in: 3599, token_type: "Bearer" }))
			.mockResolvedValueOnce(json({ email: "me@gmail.com" }));
		const doc = JSON.parse(await finishAgyLogin(login, "the-code", "s3cret", { fetch }, { now: () => new Date("2026-12-04T10:00:00Z") }));
		expect(doc).toEqual({
			token: { access_token: "ya29.a", token_type: "Bearer", refresh_token: "1//r", expiry: "2026-12-04T10:59:59.000Z", expires_in: 3599 },
			auth_method: "consumer",
			id_token_email: "me@gmail.com",
		});
		const [url, init] = fetch.mock.calls[0];
		expect(url).toBe("https://oauth2.googleapis.com/token");
		expect(Object.fromEntries(new URLSearchParams(init.body))).toEqual({
			grant_type: "authorization_code", code: "the-code", redirect_uri: "http://127.0.0.1:51234/oauth-callback",
			client_id: AGY_OAUTH_CLIENT_ID, client_secret: "s3cret", code_verifier: login.verifier,
		});
		expect(fetch.mock.calls[1][1].headers).toEqual({ Authorization: "Bearer ya29.a" });
	});

	// As on the desktop: a cancelled sign-in ends Google's requests, and the
	// token expires counting from when Google answered, not from the account lookup.
	it("ends Google's requests with the sign-in, and dates expiry from the token", async () => {
		const login = await startAgyLogin(deps, agyLoopbackRedirect(51234));
		const times = [new Date("2026-12-04T10:00:00Z"), new Date("2026-12-04T10:00:30Z")];
		const fetch = vi.fn()
			.mockResolvedValueOnce(json({ access_token: "ya29.a", refresh_token: "1//r", expires_in: 3600 }))
			.mockResolvedValueOnce(json({ email: "me@gmail.com" }));
		const controller = new AbortController();
		const doc = JSON.parse(await finishAgyLogin(login, "c", "s", { fetch }, { signal: controller.signal, now: () => times.shift()! }));
		expect(doc.token.expiry).toBe("2026-12-04T11:00:00.000Z");
		expect(fetch.mock.calls.map(([, init]) => init.signal)).toEqual([controller.signal, controller.signal]);
	});

	it("refuses a sign-in Google gave no refresh token for", async () => {
		const login = await startAgyLogin(deps, agyLoopbackRedirect(1));
		const fetch = vi.fn().mockResolvedValueOnce(json({ access_token: "ya29.a" })).mockResolvedValueOnce(json({ email: "me@gmail.com" }));
		await expect(finishAgyLogin(login, "c", "s", { fetch })).rejects.toThrow(/refresh token/);
		const failing = vi.fn().mockResolvedValueOnce(json({ error: "invalid_grant" }, 400));
		await expect(finishAgyLogin(login, "c", "s", { fetch: failing })).rejects.toThrow(/HTTP 400/);
	});
});
