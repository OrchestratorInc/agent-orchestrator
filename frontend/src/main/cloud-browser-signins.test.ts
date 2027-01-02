import { describe, expect, it, vi } from "vitest";
import type { CookiesSetDetails } from "electron";
import type { SigninCookie } from "./browser-local-storage";
import { createCloudSignins, groupBySite, registerCloudSigninsIpc, type CloudSigninsDeps } from "./cloud-browser-signins";

vi.mock("electron", () => ({ ipcMain: {} }));
vi.mock("./cloud-auth", () => ({ getCloudAccessToken: vi.fn() }));

const cookie = (url: string, name: string, extra: Partial<CookiesSetDetails> = {}): CookiesSetDetails => ({ url, name, value: `v-${name}`, path: "/", ...extra });

const COOKIES = [
	cookie("https://mail.google.com/", "SID", { domain: ".google.com", secure: true, httpOnly: true, sameSite: "no_restriction", expirationDate: 1_893_456_000 }),
	cookie("https://accounts.google.com/", "__Host-GAPS", { secure: true, sameSite: "lax" }),
	cookie("https://app.example.co.uk/", "s"),
	cookie("http://localhost:3000/", "dev"),
	cookie("http://api.localhost/", "dev2"),
	cookie("http://127.0.0.1/", "ip"),
	cookie("http://[::1]/", "ip6"),
	cookie("http://localhost./", "dot"),
	cookie("http://[::ffff:127.0.0.1]/", "mapped"),
	cookie("http://127.1.2.3/", "ip127"),
];

function deps(overrides: Partial<CloudSigninsDeps> = {}) {
	const calls: Array<{ method: string; url: string; auth: string | null; body: unknown; redirect?: RequestRedirect }> = [];
	const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		calls.push({ method: init?.method ?? "GET", url: String(input), auth: new Headers(init?.headers).get("authorization"), redirect: init?.redirect, body: init?.body ? JSON.parse(String(init.body)) : undefined });
		if (String(input).endsWith("/browser-signins")) {
			return Response.json({ saved: init?.method === "PUT", sites: 2, cookies: 3, sessions: ["s1", "../bad", "s2", "s3"] });
		}
		if (String(input).includes("/s2/")) return new Response("down", { status: 502 });
		if (String(input).includes("/s3/")) return new Response("asleep", { status: 409 });
		return new Response(null, { status: 204 });
	});
	let clock = 1_000;
	const value: CloudSigninsDeps & { tick: (ms: number) => void } = {
		readSignins: async () => ({ cookies: COOKIES, storage: [], warnings: [] }),
		controlPlaneUrl: async () => "https://cp.example.test/",
		getToken: async () => "bearer-1",
		trustedSender: () => true,
		fetch: fetchImpl as unknown as typeof fetch,
		now: () => clock,
		tick: (ms) => { clock += ms; },
		...overrides,
	};
	return { value, calls };
}

describe("browser sign-ins for Cloud", () => {
	it("groups by site and never offers localhost", () => {
		const sites = groupBySite(COOKIES);
		expect([...sites.keys()].sort()).toEqual(["example.co.uk", "google.com"]);
		expect(sites.get("google.com")?.cookies).toEqual([
			{ name: "SID", value: "v-SID", domain: ".google.com", path: "/", secure: true, httpOnly: true, sameSite: "None", expires: 1_893_456_000 },
			{ name: "__Host-GAPS", value: "v-__Host-GAPS", domain: "accounts.google.com", path: "/", secure: true, httpOnly: false, sameSite: "Lax", expires: 0 },
		]);
	});

	it("sends only the ticked sites to the configured control plane, then reloads the person's live sessions", async () => {
		const { value, calls } = deps();
		const signins = createCloudSignins(value);
		const prepared = await signins.prepare({ sourceId: "src", profileIds: ["Default"] });
		expect(prepared.sites).toEqual([{ site: "example.co.uk", cookies: 1, origins: 0 }, { site: "google.com", cookies: 2, origins: 0 }]);
		expect(JSON.stringify(prepared)).not.toContain("v-SID");

		const saved = await signins.send({ token: prepared.token, sites: ["google.com", "evil.test"], orgId: "org-1", projectId: "proj-1" });
		expect(saved).toEqual({ sites: 2, cookies: 3, origins: 0, sessions: 3, failed: 1, skippedOrigins: 0, siteDataRefused: false, partitionedDropped: false });
		expect(calls[0]!.body).not.toHaveProperty("storage");
		expect(calls[0]).toMatchObject({ method: "PUT", url: "https://cp.example.test/api/cloud/v1/orgs/org-1/projects/proj-1/browser-signins", auth: "Bearer bearer-1", redirect: "error" });
		expect((calls[0]!.body as { sites: number; cookies: Array<{ name: string }> }).sites).toBe(1);
		expect((calls[0]!.body as { cookies: Array<{ name: string }> }).cookies.map((c) => c.name)).toEqual(["SID", "__Host-GAPS"]);
		expect(calls.slice(1).map((c) => `${c.method} ${c.url}`)).toEqual([
			"POST https://cp.example.test/api/cloud/v1/orgs/org-1/sessions/s1/agent-browser/signins/refresh",
			"POST https://cp.example.test/api/cloud/v1/orgs/org-1/sessions/s2/agent-browser/signins/refresh",
			"POST https://cp.example.test/api/cloud/v1/orgs/org-1/sessions/s3/agent-browser/signins/refresh",
		]);
		await expect(signins.send({ token: prepared.token, sites: ["google.com"], orgId: "org-1", projectId: "proj-1" })).rejects.toThrow(/again/);
	});

	it("sends site data and partitioned cookies with their site, within Cloud's limits", async () => {
		const chip: SigninCookie = { url: "https://embed.example/", name: "chip", value: "p", secure: true, partitionKey: { topLevelSite: "https://top.example", hasCrossSiteAncestor: true } };
		const local: SigninCookie = { url: "https://embed.example/", name: "local", value: "l", secure: true, partitionKey: { topLevelSite: "http://localhost:3000", hasCrossSiteAncestor: true } };
		const big = "x".repeat(4 * 1024 * 1024);
		const storage = [
			{ origin: "https://app.embed.example", items: [{ key: "token", value: "secret-value" }] },
			{ origin: "http://localhost:3000", items: [{ key: "dev", value: "d" }] },
			...[1, 2, 3, 4, 5].map((n) => ({ origin: `https://s${n}.big.example`, items: [{ key: "k", value: big }] })),
		];
		const { value, calls } = deps({ readSignins: async () => ({ cookies: [...COOKIES, chip, local], storage, warnings: [] }) });
		const signins = createCloudSignins(value);
		const prepared = await signins.prepare({});
		expect(prepared.sites).toContainEqual({ site: "embed.example", cookies: 1, origins: 1 });
		expect(prepared.sites).toContainEqual({ site: "big.example", cookies: 0, origins: 5 });
		expect(JSON.stringify(prepared)).not.toContain("secret-value");

		const saved = await signins.send({ token: prepared.token, sites: ["embed.example", "big.example"], orgId: "o", projectId: "p" });
		const body = calls[0]!.body as { sites: number; cookies: Array<{ name: string; partitionKey?: unknown }>; storage: Array<{ origin: string }> };
		expect(body.sites).toBe(2);
		expect(body.cookies).toEqual([expect.objectContaining({ name: "chip", partitionKey: { topLevelSite: "https://top.example", hasCrossSiteAncestor: true } })]);
		expect(body.storage.map((origin) => origin.origin)).toEqual(["https://app.embed.example", "https://s1.big.example", "https://s2.big.example", "https://s3.big.example"]);
		expect(saved).toMatchObject({ skippedOrigins: 2, siteDataRefused: false });
	});

	it("leaves out the site data that would take the request past what Orchestrator Cloud reads", async () => {
		const escaped = "\u0001".repeat(1024 * 1024);
		const storage = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ origin: `https://s${n}.escaped.example`, items: [{ key: "k", value: escaped }] }));
		const { value, calls } = deps({ readSignins: async () => ({ cookies: COOKIES, storage, warnings: [] }) });
		const signins = createCloudSignins(value);
		const prepared = await signins.prepare({});
		const saved = await signins.send({ token: prepared.token, sites: ["escaped.example"], orgId: "o", projectId: "p" });
		const body = calls[0]!.body as { storage: Array<{ origin: string }> };
		expect(body.storage).toHaveLength(5);
		expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(31 * 1024 * 1024);
		expect(saved).toMatchObject({ skippedOrigins: 3, siteDataRefused: false });
	});

	it("sends nothing when every ticked site is only site data too large to send", async () => {
		const storage = [{ origin: "https://huge.example", items: [{ key: "k", value: "a".repeat(17 * 1024 * 1024) }] }];
		const { value, calls } = deps({ readSignins: async () => ({ cookies: COOKIES, storage, warnings: [] }) });
		const signins = createCloudSignins(value);
		const prepared = await signins.prepare({});
		await expect(signins.send({ token: prepared.token, sites: ["huge.example"], orgId: "o", projectId: "p" })).rejects.toMatchObject({ code: "CLOUD_SIGNINS_TOO_LARGE" });
		expect(calls).toEqual([]);
	});

	it("forgets the keep version it saw once another Cloud account is signed in, and refuses an unreadable status", async () => {
		const versions: Record<string, number> = { "Bearer first": 4, "Bearer second": 20 };
		const sent: unknown[] = [];
		const perAccount = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const auth = new Headers(init?.headers).get("authorization")!;
			if (String(input).endsWith("/browser-signins/keep")) {
				const body = JSON.parse(String(init?.body)) as { keep: boolean; version?: number };
				sent.push(body);
				if (body.version !== versions[auth]) return Response.json({ code: "keep_changed" }, { status: 409 });
				return Response.json({ keepFromSessions: body.keep, keepVersion: (versions[auth] = versions[auth]! + 1), sessions: [] });
			}
			return Response.json({ saved: true, keepFromSessions: false, keepVersion: versions[auth], sessions: [] });
		}) as unknown as typeof fetch;
		let token = "first";
		const signins = createCloudSignins(deps({ fetch: perAccount, getToken: async () => token }).value);
		const at = { orgId: "o", projectId: "p" };
		await signins.status(at);
		token = "second";
		await signins.keep({ ...at, keep: true });
		expect(sent).toEqual([{ keep: true, version: 20 }]);

		const garbled = createCloudSignins(deps({ fetch: (async () => new Response("[]", { status: 200 })) as unknown as typeof fetch }).value);
		await expect(garbled.status(at)).rejects.toMatchObject({ code: "CLOUD_SIGNINS_UNCONFIRMED" });
	});

	it("turns keeping on only from the version it last saw, so a clear cannot be undone", async () => {
		const sent: unknown[] = [];
		let version = 4;
		let reads = 0;
		const versioned = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			if (init?.method === "GET") reads += 1;
			if (url.endsWith("/browser-signins/keep")) {
				const body = JSON.parse(String(init?.body)) as { keep: boolean; version?: number };
				sent.push(body);
				if (body.version !== undefined && body.version !== version) return Response.json({ code: "keep_changed" }, { status: 409 });
				version += 1;
				return Response.json({ keepFromSessions: body.keep, keepVersion: version, sessions: [] });
			}
			if (init?.method === "DELETE") version += 1;
			return Response.json({ sites: 0, cookies: 0, keepFromSessions: false, keepVersion: version, sessions: [] });
		}) as unknown as typeof fetch;
		const signins = createCloudSignins(deps({ fetch: versioned }).value);
		const at = { orgId: "o", projectId: "p" };

		await signins.status(at);
		await signins.keep({ ...at, keep: true });
		await signins.keep({ ...at, keep: false });
		await signins.clear(at);
		await signins.keep({ ...at, keep: true });
		expect(sent).toEqual([{ keep: true, version: 4 }, { keep: false }, { keep: true, version: 7 }]);

		version += 1;
		await expect(signins.keep({ ...at, keep: true })).rejects.toThrow(/changed in the meantime/);
		const readsBefore = reads;
		const again = signins.keep({ ...at, keep: true });
		const reread = signins.status(at);
		await again;
		await reread;
		expect(sent.at(-1)).toEqual({ keep: true, version: 9 });
		expect(reads - readsBefore).toBe(2);

		version += 1;
		await expect(signins.keep({ ...at, keep: true })).rejects.toThrow(/changed in the meantime/);
		const puts = sent.length;
		const down = createCloudSignins(deps({ fetch: (async (input: RequestInfo | URL, init?: RequestInit) => init?.method === "GET"
			? Response.json({ message: "busy" }, { status: 503 })
			: versioned(input, init)) as unknown as typeof fetch }).value);
		await expect(down.keep({ ...at, keep: true })).rejects.toThrow(/busy/);
		const garbled = createCloudSignins(deps({ fetch: (async (input: RequestInfo | URL, init?: RequestInit) => init?.method === "GET"
			? new Response('{"keepFromSes', { status: 200, headers: { "content-type": "application/json" } })
			: versioned(input, init)) as unknown as typeof fetch }).value);
		await expect(garbled.keep({ ...at, keep: true })).rejects.toThrow(/did not confirm the current sign-in state/);
		expect(sent.length).toBe(puts);

		const fresh = createCloudSignins(deps({ fetch: versioned }).value);
		await fresh.keep({ ...at, keep: false });
		await fresh.keep({ ...at, keep: true });
		expect(sent.slice(-2)).toEqual([{ keep: false }, { keep: true, version: 12 }]);
	});

	it("sends a Clear, and reads keeping, only after a pending keep change has been answered", async () => {
		const order: string[] = [];
		let answerKeep: () => void = () => undefined;
		const ordered = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			order.push(`${init?.method} ${url.slice(url.indexOf("/browser-signins"))}`);
			if (url.endsWith("/browser-signins/keep")) {
				await new Promise<void>((resolve) => { answerKeep = resolve; });
				order.push("keep answered");
				return Response.json({ keepFromSessions: true, sessions: [] });
			}
			return Response.json({ sites: 0, cookies: 0, keepFromSessions: order.includes("keep answered"), sessions: [] });
		}) as unknown as typeof fetch;
		const signins = createCloudSignins(deps({ fetch: ordered }).value);

		const kept = signins.keep({ orgId: "o", projectId: "p", keep: true });
		const read = signins.status({ orgId: "o", projectId: "p" });
		const cleared = signins.clear({ orgId: "o", projectId: "p" });
		await vi.waitFor(() => expect(order).toContain("PUT /browser-signins/keep"));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(order).toEqual(["GET /browser-signins", "PUT /browser-signins/keep"]);
		answerKeep();
		await Promise.all([kept, cleared]);
		await expect(read).resolves.toEqual({ keepFromSessions: true });
		expect(order).toEqual(["GET /browser-signins", "PUT /browser-signins/keep", "keep answered", "GET /browser-signins", "DELETE /browser-signins"]);
	});

	it("falls back to plain cookies when an older Cloud refuses site data or partitioned cookies, and says which", async () => {
		const chip: SigninCookie = { url: "https://embed.example/", name: "chip", value: "p", secure: true, partitionKey: { topLevelSite: "https://top.example", hasCrossSiteAncestor: true } };
		const storage = [{ origin: "https://mail.google.com", items: [{ key: "k", value: "v" }] }, { origin: "https://only.example", items: [{ key: "k", value: "v" }] }];
		const bodies: unknown[] = [];
		const older = (async (input: RequestInfo | URL, init?: RequestInit) => {
			if (!String(input).endsWith("/browser-signins")) return new Response(null, { status: 204 });
			if (init?.method === "GET") return Response.json({ saved: false, sites: 0, cookies: 0 });
			const body = JSON.parse(String(init?.body)) as { storage?: unknown; cookies: Array<{ partitionKey?: unknown }> };
			bodies.push(body);
			if (body.storage || body.cookies.some((cookie) => cookie.partitionKey)) return Response.json({ message: "json: unknown field \"storage\"" }, { status: 400 });
			return Response.json({ sites: 1, cookies: 2, sessions: [] });
		}) as unknown as typeof fetch;
		const { value } = deps({ fetch: older, readSignins: async () => ({ cookies: [...COOKIES, chip], storage, warnings: [] }) });
		const signins = createCloudSignins(value);
		const prepared = await signins.prepare({});

		const saved = await signins.send({ token: prepared.token, sites: ["google.com", "embed.example"], orgId: "o", projectId: "p" });
		expect(saved).toMatchObject({ sites: 1, cookies: 2, origins: 0, siteDataRefused: true, partitionedDropped: true });
		expect(bodies[1]).toEqual({ sites: 1, cookies: [expect.objectContaining({ name: "SID" }), expect.objectContaining({ name: "__Host-GAPS" })] });

		const again = await signins.prepare({});
		await expect(signins.send({ token: again.token, sites: ["only.example"], orgId: "o", projectId: "p" })).rejects.toThrow(/unknown field/);

		const cookiesOnly = createCloudSignins(deps({ fetch: older, readSignins: async () => ({ cookies: [...COOKIES, chip], storage: [], warnings: [] }) }).value);
		const read = await cookiesOnly.prepare({});
		await expect(cookiesOnly.send({ token: read.token, sites: ["google.com", "embed.example"], orgId: "o", projectId: "p" }))
			.resolves.toMatchObject({ siteDataRefused: false, partitionedDropped: true });
	});

	it("shows the refusal instead of dropping site data when the Cloud does support it", async () => {
		const puts: unknown[] = [];
		const current = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			if (init?.method === "GET") return Response.json({ saved: false, sites: 0, cookies: 0, storageOrigins: 0 });
			puts.push(init?.body);
			return Response.json({ message: "The request body is invalid." }, { status: 400 });
		}) as unknown as typeof fetch;
		const storage = [{ origin: "https://mail.google.com", items: [{ key: "k", value: "v" }] }];
		const signins = createCloudSignins(deps({ fetch: current, readSignins: async () => ({ cookies: COOKIES, storage, warnings: [] }) }).value);
		const prepared = await signins.prepare({});
		await expect(signins.send({ token: prepared.token, sites: ["google.com"], orgId: "o", projectId: "p" })).rejects.toThrow(/body is invalid/);
		expect(puts).toHaveLength(1);
	});

	it("reads and changes keeping session sign-ins, and says when the Cloud cannot keep them", async () => {
		const calls: Array<{ method: string; url: string; body?: unknown }> = [];
		let keeping = false;
		const cloud = (async (input: RequestInfo | URL, init?: RequestInit) => {
			calls.push({ method: init?.method ?? "GET", url: String(input), body: init?.body ? JSON.parse(String(init.body)) : undefined });
			if (String(input).endsWith("/browser-signins/keep")) {
				keeping = (JSON.parse(String(init?.body)) as { keep: boolean }).keep;
				return Response.json({ saved: false, sites: 0, cookies: 0, keepFromSessions: keeping, sessions: ["s1"] });
			}
			if (String(input).endsWith("/browser-signins")) return Response.json({ saved: false, sites: 0, cookies: 0, keepFromSessions: keeping });
			return new Response(null, { status: 204 });
		}) as unknown as typeof fetch;
		const signins = createCloudSignins(deps({ fetch: cloud }).value);
		await expect(signins.status({ orgId: "o", projectId: "p" })).resolves.toEqual({ keepFromSessions: false, saved: false });
		await expect(signins.keep({ orgId: "o", projectId: "p", keep: true })).resolves.toEqual({ keepFromSessions: true, sessions: 1, failed: 0 });
		expect(calls.slice(1).map((c) => `${c.method} ${c.url.replace("https://cp.example.test/api/cloud/v1/orgs/", "")}`)).toEqual([
			"GET o/projects/p/browser-signins",
			"PUT o/projects/p/browser-signins/keep",
			"POST o/sessions/s1/agent-browser/signins/refresh",
		]);
		await expect(signins.keep({ orgId: "o", projectId: "p", keep: "yes" })).rejects.toThrow(/whether/);

		const older = createCloudSignins(deps({ fetch: (async (input: RequestInfo | URL) => String(input).endsWith("/keep")
			? new Response("404 page not found", { status: 404 })
			: Response.json({ saved: true, sites: 1, cookies: 2 })) as unknown as typeof fetch }).value);
		await expect(older.status({ orgId: "o", projectId: "p" })).resolves.toEqual({ keepFromSessions: null, saved: true });
		await expect(older.keep({ orgId: "o", projectId: "p", keep: true })).rejects.toThrow(/cannot keep/);
	});

	it("drops what it read after ten minutes, on discard, and refuses an empty pick", async () => {
		const { value, calls } = deps();
		const signins = createCloudSignins(value);
		let prepared = await signins.prepare({});
		await expect(signins.send({ token: prepared.token, sites: [], orgId: "o", projectId: "p" })).rejects.toThrow(/Tick/);
		value.tick(10 * 60 * 1_000 + 1);
		await expect(signins.send({ token: prepared.token, sites: ["google.com"], orgId: "o", projectId: "p" })).rejects.toThrow(/again/);
		prepared = await signins.prepare({});
		signins.discard();
		await expect(signins.send({ token: prepared.token, sites: ["google.com"], orgId: "o", projectId: "p" })).rejects.toThrow(/again/);
		expect(calls).toEqual([]);
	});

	it("clears with DELETE and reloads the sessions it names", async () => {
		const { value, calls } = deps();
		await createCloudSignins(value).clear({ orgId: "org-1", projectId: "proj-1" });
		expect(calls.map((c) => c.method)).toEqual(["DELETE", "POST", "POST", "POST"]);
	});

	it("shows the control plane's refusal and needs a signed-in configured control plane", async () => {
		const refused = deps({ fetch: (async () => Response.json({ message: "Too many cookies." }, { status: 422 })) as unknown as typeof fetch });
		const signins = createCloudSignins(refused.value);
		const prepared = await signins.prepare({});
		await expect(signins.send({ token: prepared.token, sites: ["google.com"], orgId: "o", projectId: "p" })).rejects.toThrow("Too many cookies.");
		await expect(createCloudSignins(deps({ getToken: async () => null }).value).clear({ orgId: "o", projectId: "p" })).rejects.toThrow(/Sign in/);
		await expect(createCloudSignins(deps({ controlPlaneUrl: async () => null }).value).clear({ orgId: "o", projectId: "p" })).rejects.toThrow(/control plane/);
		const cleartext = deps({ controlPlaneUrl: async () => "http://cp.example.test" });
		await expect(createCloudSignins(cleartext.value).clear({ orgId: "o", projectId: "p" })).rejects.toThrow(/https/);
		const cut = deps({ fetch: (async () => new Response("{\"sessions\":[", { status: 200 })) as unknown as typeof fetch });
		await expect(createCloudSignins(cut.value).clear({ orgId: "o", projectId: "p" })).rejects.toThrow(/did not confirm/);
		expect(cleartext.calls).toEqual([]);
	});

	it("keeps nothing after a discard that lands while the profile is being read, or once the hold ends", async () => {
		vi.useFakeTimers();
		try {
			let finish!: (read: { cookies: CookiesSetDetails[]; storage: []; warnings: [] }) => void;
			let signal!: AbortSignal;
			const { value } = deps({ readSignins: (_source, _profiles, readSignal) => { signal = readSignal; return new Promise((resolve) => { finish = resolve; }); } });
			const signins = createCloudSignins(value);
			const reading = signins.prepare({});
			signins.discard();
			expect(signal.aborted).toBe(true);
			finish({ cookies: COOKIES, storage: [], warnings: [] });
			await expect(reading).rejects.toThrow(/cancelled/);

			const quick = createCloudSignins(deps().value);
			const prepared = await quick.prepare({});
			vi.advanceTimersByTime(10 * 60 * 1_000);
			await expect(quick.send({ token: prepared.token, sites: ["google.com"], orgId: "o", projectId: "p" })).rejects.toThrow(/again/);
		} finally {
			vi.useRealTimers();
		}
	});

	it("answers only the app window's main frame", async () => {
		const handlers = new Map<string, (event: unknown, input: unknown) => unknown>();
		const { value } = deps({ trustedSender: (sender) => sender === "shell" });
		registerCloudSigninsIpc({ handle: (channel, handler) => void handlers.set(channel, handler) }, value);
		const prepare = handlers.get("cloudSignins:prepare")!;
		expect(() => prepare({ sender: "other", senderFrame: { parent: null } }, {})).toThrow(/app window/);
		expect(() => prepare({ sender: "shell", senderFrame: { parent: {} } }, {})).toThrow(/app window/);
		await expect(prepare({ sender: "shell", senderFrame: { parent: null } }, {})).resolves.toMatchObject({ sites: expect.any(Array) });
	});
});
