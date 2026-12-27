import { describe, expect, it, vi } from "vitest";
import { createGateway } from "../src/app";
import { readConfig, type GatewayEnv } from "../src/config";
import { SESSION_IDLE_MS, SessionVault, type VaultStorage } from "../src/vault";

const APP = "https://app.example.com";
const CLOUD = "https://cloud.example.com";
const BOX = "https://box.example.com";
const HOST_TOKEN = "a".repeat(64);
const START = Date.parse("2026-12-26T12:00:00Z");

function jwt(claims: Record<string, unknown>): string {
	return `x.${btoa(JSON.stringify(claims)).replace(/=+$/, "")}.x`;
}

function memoryStorage(): VaultStorage & { data: Map<string, unknown> } {
	const data = new Map<string, unknown>();
	return {
		data,
		get: async <T,>(key: string) => data.get(key) as T | undefined,
		put: async (key, value) => void data.set(key, value),
		delete: async (key) => data.delete(key),
		deleteAll: async () => data.clear(),
		setAlarm: async () => undefined,
	};
}

type Seen = { url: string; method: string; headers: Headers };
type Route = (seen: Seen, body: string) => Response | undefined;

function setup(route: Route = () => undefined, { app = APP, env = {} }: { app?: string; env?: GatewayEnv } = {}) {
	let now = START;
	let refreshes = 0;
	const seen: Seen[] = [];
	const hosts = [{ hostId: "box", label: "Box", url: BOX, token: HOST_TOKEN, updatedAt: "2026-12-01T00:00:00Z", cloudAccess: "off" }];
	const upstream = (async (input: RequestInfo, init?: RequestInit) => {
		const request = { url: String(input), method: init?.method ?? "GET", headers: new Headers(init?.headers) };
		seen.push(request);
		const body = typeof init?.body === "string" ? init.body : init?.body ? await new Response(init.body).text() : "";
		const answer = route(request, body);
		if (answer) return answer;
		if (new URL(request.url).pathname === "/user_management/authenticate") {
			refreshes++;
			await new Promise((resolve) => setTimeout(resolve, 5));
			return Response.json({
				access_token: jwt({ sid: "workos-session", exp: now / 1000 + 300, n: refreshes }),
				refresh_token: `refresh-${refreshes}`,
				user: { id: "user-1", email: "person@example.com", first_name: "Per", last_name: "Son" },
			});
		}
		if (decodeURIComponent(request.url).replace(/(?<!:)\/+/g, "/").replace(/\/$/, "") === `${CLOUD}/api/cloud/v1/me/hosts`) return Response.json({ hosts, hostKeys: true });
		if (request.url === `${BOX}/api/v1/identity`) return Response.json({ hostId: "box", apiVersion: 1 });
		if (request.url === `${BOX}/healthz`) return Response.json({ status: "ok", service: "agent-orchestrator-daemon", pid: 1 });
		return Response.json({ path: new URL(request.url).pathname });
	}) as unknown as typeof fetch;
	const config = readConfig({
		AO_CLOUD_ENV: "custom",
		AO_CLOUD_CONTROL_PLANE_URL: CLOUD,
		AO_WORKOS_API_URL: "https://workos.example.com",
		AO_WORKOS_CLIENT_ID: "client",
		...env,
	});
	const vaults = new Map<string, SessionVault>();
	const gateway = createGateway({
		config,
		fetch: upstream,
		assets: async (request) => new Response(`asset ${new URL(request.url).pathname}`, { headers: { "content-type": "text/html" } }),
		vault: (name) => {
			const vault = vaults.get(name) ?? new SessionVault(memoryStorage(), config, upstream, () => now);
			vaults.set(name, vault);
			return vault;
		},
	});
	const call = (path: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
		gateway(new Request(`${app}${path}`, init));
	const signIn = async (returnTo = "/") => {
		const started = await call(`/auth/login?return_to=${encodeURIComponent(returnTo)}`);
		const state = new URL(started.headers.get("location")!).searchParams.get("state")!;
		const pending = started.headers.getSetCookie()[0]!.split(";")[0]!;
		const finished = await call(`/auth/callback?code=code&state=${state}`, { headers: { cookie: pending } });
		const cookie = finished.headers.getSetCookie().map((value) => value.split(";")[0]!).find((value) => value.startsWith("__Host-ao_session="))!;
		return { finished, cookie };
	};
	return { call, signIn, seen, hosts, advance: (ms: number) => { now += ms; }, refreshCount: () => refreshes };
}

const own = (cookie: string) => ({ cookie, origin: APP, "sec-fetch-site": "same-origin" });

describe("sign-in", () => {
	it("keeps every token out of the browser", async () => {
		const { signIn, call } = setup();
		const { finished, cookie } = await signIn("/s/abc");
		expect(finished.headers.get("location")).toBe("/s/abc");
		const [cleared, session] = finished.headers.getSetCookie();
		expect(cleared).toContain("Max-Age=0");
		expect(session).toMatch(/^__Host-ao_session=[\w-]{43}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax; Secure$/);
		const answer = await call("/auth/session", { headers: { cookie } });
		const text = await answer.text();
		expect(JSON.parse(text)).toMatchObject({ account: { user: { id: "user-1", displayName: "Per Son" } } });
		expect(text).not.toContain("refresh-");
		expect(text).not.toContain("x.");
	});

	it.each(["//evil.example", "/\t/evil.example", "/\\evil.example", "https://evil.example", "/a/..//evil.example"])("never returns to another site (%j)", async (target) => {
		const { signIn } = setup();
		const { finished } = await signIn(target);
		expect(new URL(finished.headers.get("location")!, APP).origin).toBe(APP);
		expect(finished.headers.get("location")).not.toMatch(/^\/[/\\]/);
	});

	it("signs a local gateway in to the real account at the address the desktop's development builds use", async () => {
		const local = setup(undefined, { app: "http://127.0.0.1:3000", env: { AO_CLOUD_ENV: "production" } });
		const started = await local.call("/auth/login?return_to=/open/session/p/main.ts");
		const target = new URL(started.headers.get("location")!);
		expect(target.origin).toBe("https://api.workos.com");
		expect(target.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:3000/callback");
		const pending = started.headers.getSetCookie()[0]!.split(";")[0]!;
		const finished = await local.call(`/callback?code=code&state=${target.searchParams.get("state")}`, { headers: { cookie: pending } });
		expect(finished.headers.get("location")).toBe("/open/session/p/main.ts");
		expect(finished.headers.getSetCookie()[1]).toMatch(/^ao_session=/);
		const elsewhere = setup(undefined, { app: "http://127.0.0.1:18400", env: { AO_CLOUD_ENV: "production" } });
		expect((await elsewhere.call("/auth/login")).status).toBe(400);
		const deployed = setup(undefined, { env: { AO_CLOUD_ENV: "production" } });
		expect(new URL((await deployed.call("/auth/login")).headers.get("location")!).searchParams.get("redirect_uri")).toBe(`${APP}/auth/callback`);
	});

	it("refuses a callback this browser did not start", async () => {
		const { call, seen } = setup();
		const answer = await call("/auth/callback?code=stolen&state=0123456789abcdef0123");
		expect(answer.headers.get("location")).toBe("/?sign_in=failed");
		expect(seen).toHaveLength(0);
	});

	it("spends a rotating refresh token once for simultaneous requests", async () => {
		const { call, signIn, advance, refreshCount } = setup();
		const { cookie } = await signIn();
		advance(10 * 60_000);
		const answers = await Promise.all(Array.from({ length: 8 }, () => call("/api/cloud/v1/me", { headers: own(cookie) })));
		expect(answers.map(({ status }) => status)).toEqual(Array(8).fill(200));
		expect(refreshCount()).toBe(2);
	});

	it("keeps the session through a WorkOS outage and drops it on a dead grant", async () => {
		let workos: Response | undefined;
		const { call, signIn, advance } = setup(({ url }) => (url.includes("workos") ? workos?.clone() : undefined));
		const { cookie } = await signIn();
		advance(10 * 60_000);
		workos = new Response("busy", { status: 503 });
		expect((await call("/api/cloud/v1/me", { headers: own(cookie) })).status).toBe(502);
		workos = undefined;
		expect((await call("/api/cloud/v1/me", { headers: own(cookie) })).status).toBe(200);
		advance(10 * 60_000);
		workos = Response.json({ error: "invalid_grant" }, { status: 400 });
		const refused = await call("/api/cloud/v1/me", { headers: own(cookie) });
		expect(refused.status).toBe(401);
		// A late answer to an old session must not clear the cookie a newer sign-in set.
		expect(refused.headers.getSetCookie()).toEqual([]);
	});

	it("ends the session on sign-out and after its idle life", async () => {
		const { call, signIn, advance } = setup();
		const first = await signIn();
		const left = await call("/auth/logout", { method: "POST", headers: own(first.cookie) });
		expect((await left.json() as { logoutUrl: string }).logoutUrl).toContain("session_id=workos-session");
		expect((await call("/api/cloud/v1/me", { headers: own(first.cookie) })).status).toBe(401);
		const second = await signIn();
		advance(SESSION_IDLE_MS + 1);
		expect((await call("/api/cloud/v1/me", { headers: own(second.cookie) })).status).toBe(401);
	});
});

describe("requests from another page", () => {
	const paths = ["/api/cloud/v1/me", "/host/box/api/v1/sessions", "/machines", "/auth/session"];

	it.each(paths)("are refused on %s", async (path) => {
		const { call, signIn, seen } = setup();
		const { cookie } = await signIn();
		seen.length = 0;
		const foreign: Array<RequestInit & { headers: Record<string, string> }> = [
			{ headers: { cookie, "sec-fetch-site": "cross-site" } },
			{ headers: { cookie, "sec-fetch-site": "same-site" } },
			{ headers: { cookie, origin: "null" } },
			{ method: "POST", headers: { cookie } },
			{ method: "POST", headers: { cookie, origin: "https://evil.example" } },
			{ headers: { cookie, upgrade: "websocket" } },
			{ headers: { cookie, upgrade: "websocket", origin: "https://evil.example" } },
		];
		for (const init of foreign) expect((await call(path, init)).status).toBe(403);
		expect(seen).toHaveLength(0);
	});

	it("cannot run a machine's or Cloud's answer as this app's code", async () => {
		const { call, signIn } = setup();
		const { cookie } = await signIn();
		for (const dest of ["script", "worker", "serviceworker", "style"]) {
			expect((await call("/host/box/api/v1/evil.js", { headers: { ...own(cookie), "sec-fetch-dest": dest } })).status).toBe(403);
		}
	});
});

describe("Cloud requests", () => {
	it("carry this session's token and nothing else of the browser's", async () => {
		const { call, signIn, seen } = setup();
		const { cookie } = await signIn();
		const answer = await call("/api/cloud/v1/orgs/o/sessions?limit=2", {
			method: "POST",
			body: "{}",
			headers: { ...own(cookie), authorization: "Bearer forged", "x-forwarded-for": "1.2.3.4", "idempotency-key": "k", "content-type": "application/json" },
		});
		expect(answer.status).toBe(200);
		const sent = seen.at(-1)!;
		expect(sent.url).toBe(`${CLOUD}/api/cloud/v1/orgs/o/sessions?limit=2`);
		expect(sent.headers.get("authorization")).toMatch(/^Bearer x\./);
		expect(sent.headers.get("idempotency-key")).toBe("k");
		for (const name of ["cookie", "origin", "x-forwarded-for", "sec-fetch-site"]) expect(sent.headers.has(name)).toBe(false);
	});

	it("cannot leave the API or reach the worker routes", async () => {
		const { call, signIn, seen } = setup();
		const { cookie } = await signIn();
		seen.length = 0;
		for (const path of ["/api/cloud/v1/../../admin", "/api/cloud/v1/%2e%2e/%2e%2e/admin", "/api/cloud/v1/a%2f..%2f..%2fadmin", "/api/cloud/v1/a%252f..%252fadmin", "/api/cloud/v1/..%5cadmin", "/api/cloud/v1/worker/bootstrap", "/api/cloud/v12/me"]) {
			expect((await call(path, { headers: own(cookie) })).status, path).toBe(404);
		}
		expect(seen).toHaveLength(0);
	});

	it("never show a machine's token to the page", async () => {
		const { call, signIn } = setup();
		const { cookie } = await signIn();
		for (const path of ["/api/cloud/v1/me/hosts", "/api/cloud/v1/me/hosts/", "/api/cloud/v1/me/%68osts", "/api/cloud/v1//me/hosts", "/machines"]) {
			const text = await (await call(path, { headers: own(cookie) })).text();
			expect(text, path).not.toContain(HOST_TOKEN);
		}
		const text = await (await call("/machines/box/connect", { method: "POST", headers: own(cookie) })).text();
		expect(JSON.parse(text)).toEqual({ status: "online", host: { hostId: "box", label: "Box", url: BOX } });
	});

	it("stop when the account changed since the work started", async () => {
		const { call, signIn, seen } = setup();
		const { cookie } = await signIn();
		seen.length = 0;
		const answer = await call("/api/cloud/v1/me", { headers: { ...own(cookie), "x-ao-account": "user-2" } });
		expect([answer.status, await answer.json()]).toMatchObject([409, { code: "account_changed" }]);
		expect(seen).toHaveLength(0);
	});

	it("sign out a deleted account", async () => {
		const { call, signIn } = setup(({ url }) => (url.endsWith("/me") ? Response.json({ code: "account_deleted" }, { status: 401 }) : undefined));
		const { cookie } = await signIn();
		expect((await call("/api/cloud/v1/me", { headers: own(cookie) })).status).toBe(401);
		expect(await (await call("/auth/session", { headers: { cookie } })).json()).toMatchObject({ account: null });
	});

	it("read public routes signed out, without a token", async () => {
		const { call, seen } = setup();
		expect((await call("/api/cloud/v1/public/plans")).status).toBe(200);
		expect(seen[0]!.headers.has("authorization")).toBe(false);
		expect((await call("/api/cloud/v1/me")).status).toBe(401);
	});
});

describe("machine requests", () => {
	it("carry the machine's credential only after it proves who it is", async () => {
		const { call, signIn, seen } = setup();
		const { cookie } = await signIn();
		seen.length = 0;
		expect((await call("/host/box/api/v1/sessions?x=1", { headers: own(cookie) })).status).toBe(200);
		const machine = seen.filter(({ url }) => new URL(url).origin === BOX);
		expect(machine.map(({ url }) => url)).toEqual([`${BOX}/api/v1/identity`, `${BOX}/api/v1/sessions?x=1`]);
		expect(machine[0]!.headers.has("authorization")).toBe(false);
		expect(machine[1]!.headers.get("authorization")).toBe(`Bearer ${HOST_TOKEN}`);
		expect(machine[1]!.headers.get("x-ao-expected-host-id")).toBe("box");
		expect(machine[1]!.headers.has("cookie")).toBe(false);
	});

	it("never hand the page a credential, or a copy the browser could read signed out", async () => {
		const { call, signIn, seen } = setup(({ url }) => (url.endsWith("/media/1") ? new Response("x", { headers: { "cache-control": "private, max-age=31536000, immutable" } }) : undefined));
		const { cookie } = await signIn();
		seen.length = 0;
		for (const path of ["remote-host/account-token", "%72emote-host/account-token", "/remote-host//account-token/", "remote-host/devices", "mobile/status"]) {
			expect((await call(`/host/box/api/v1/${path}`, { method: "POST", headers: own(cookie) })).status, path).toBe(403);
		}
		expect(seen).toHaveLength(0);
		expect((await call("/host/box/api/v1/remote-host/update/check", { method: "POST", headers: own(cookie) })).status).toBe(200);
		expect((await call("/host/box/api/v1/media/1", { headers: own(cookie) })).headers.get("cache-control")).toBe("private, no-cache");
	});

	it("send no credential to an address another machine took over", async () => {
		const { call, signIn, seen } = setup(({ url }) => (url === `${BOX}/api/v1/identity` ? Response.json({ hostId: "other", apiVersion: 1 }) : undefined));
		const { cookie } = await signIn();
		const answer = await call("/host/box/api/v1/sessions", { headers: own(cookie) });
		expect([answer.status, await answer.json()]).toMatchObject([502, { code: "HOST_IDENTITY_UNVERIFIED" }]);
		expect(seen.some(({ headers }) => headers.get("authorization")?.includes(HOST_TOKEN))).toBe(false);
	});

	it.each(["http://box.example.com", "https://10.0.0.4", "https://2130706433", "https://0x7f.1", "https://[::1]", "https://localhost:3001", "https://box.lan", "https://user:pass@box.example.com"])("never dial %s", async (url) => {
		const { call, signIn, seen, hosts } = setup();
		hosts[0]!.url = url;
		const { cookie } = await signIn();
		const answer = await call("/host/box/api/v1/sessions", { headers: own(cookie) });
		expect([answer.status, await answer.json()]).toMatchObject([502, { code: "HOST_PRIVATE" }]);
		expect(seen.every(({ url }) => new URL(url).origin === CLOUD || new URL(url).hostname.startsWith("workos."))).toBe(true);
	});

	it("reach only the daemon's API on machines of this account", async () => {
		const { call, signIn } = setup();
		const { cookie } = await signIn();
		for (const path of ["/host/other/api/v1/sessions", "/host/box/shutdown", "/host/box/api/v1/..%2f..%2fshutdown", "/host/box/", "/host/box"]) {
			expect((await call(path, { headers: own(cookie) })).status, path).toBe(404);
		}
	});

	it("sandbox whatever the machine serves", async () => {
		const page = () => new Response("<script>1</script>", { headers: { "content-type": "text/html", "set-cookie": "a=b", "access-control-allow-origin": "*", "content-security-policy": "default-src 'none'" } });
		const { call, signIn } = setup(({ url }) => (url.includes("/renders/") || url.includes("/preview/files/") ? page() : undefined));
		const { cookie } = await signIn();
		const render = await call("/host/box/api/v1/sessions/s/renders/r", { headers: own(cookie) });
		expect(render.headers.get("content-security-policy")).toBe("default-src 'none', sandbox allow-scripts allow-forms");
		expect(render.headers.has("set-cookie")).toBe(false);
		expect(render.headers.has("access-control-allow-origin")).toBe(false);

		const made = await call("/machines/box/preview", { method: "POST", headers: own(cookie), body: JSON.stringify({ sessionIds: ["s"] }) });
		const base = (await made.json() as { bases: Record<string, string> }).bases.s!;
		const preview = await call(`${base}/a/page.html`, { headers: { "sec-fetch-site": "cross-site", origin: "null" } });
		expect(preview.status).toBe(200);
		expect(preview.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
		expect(preview.headers.get("content-security-policy")).not.toContain("allow-same-origin");
		expect((await call(`${base}/a/page.js`, { headers: { "sec-fetch-site": "same-origin", "sec-fetch-dest": "script" } })).status).toBe(404);
		expect((await call(`${base}/..%2f..%2f..%2fsettings`)).status).toBe(404);
		expect((await call(`${base}/a`, { method: "POST", headers: own(cookie) })).status).toBe(404);
		await call("/auth/logout", { method: "POST", headers: own(cookie) });
		expect((await call(`${base}/a/page.html`)).status).toBe(404);
	});
});

describe("the account's machine list", () => {
	it("can be renamed here, but a machine joins it only from that machine", async () => {
		const saved = vi.fn();
		let cloudIsDown = false;
		const { call, signIn } = setup(({ url, method }, body) => {
			if (cloudIsDown && url.endsWith("/me/hosts")) return new Response(null, { status: 503 });
			if (url !== `${CLOUD}/api/cloud/v1/me/hosts/box` || method !== "PUT") return undefined;
			saved(JSON.parse(body));
			return new Response(null, { status: 204 });
		});
		const { cookie } = await signIn();
		const send = (path: string, method: string, body: unknown) => call(path, { method, headers: own(cookie), body: JSON.stringify(body) });
		expect((await send("/machines", "POST", { label: "Mine", url: "https://evil.example", password: "secret" })).status).toBe(404);
		expect((await send("/api/cloud/v1/me/hosts/box", "PUT", { label: "Mine", url: "https://evil.example", token: HOST_TOKEN })).status).toBe(403);
		expect((await send("/machines/other", "PATCH", { label: "Mine" })).ok).toBe(false);
		expect(saved).not.toHaveBeenCalled();
		expect((await send("/machines/box", "PATCH", { label: " Studio " })).status).toBe(200);
		expect(saved).toHaveBeenCalledWith({ label: "Studio", url: BOX, token: HOST_TOKEN });
		expect((await send("/machines/box", "PATCH", { label: "x".repeat(70_000) })).status).toBe(400);
		expect((await send("/machines/box/connect", "POST", {})).status).toBe(200);
		cloudIsDown = true;
		expect((await send("/machines/box", "PATCH", { label: "From an old copy" })).status).toBe(502);
		expect(saved).toHaveBeenCalledTimes(1);
	});
});

describe("the app page", () => {
	it("serves share links with framing refused", async () => {
		const { call } = setup();
		const page = await call("/s/abcdefghijklmnopqrstuv");
		expect(await page.text()).toBe("asset /index.html");
		expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
	});
});
