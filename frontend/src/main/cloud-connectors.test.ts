// @vitest-environment node
import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
vi.mock("electron", () => ({ app: { isPackaged: false, getPath: () => "/tmp" }, ipcMain: {} }));

import { connectorLeaseExpired } from "../shared/cloud-connector-lease";
import { createCloudConnectors, registerCloudConnectorsIpc } from "./cloud-connectors";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";

const scope = { baseUrl: "https://cp.example.test", userId: "user-a", orgId: ORG };
const other = { ...scope, orgId: OTHER_ORG };

function setup(options: { server?: Map<string, string>; stateFile?: string; exported?: unknown[]; refuse?: (url: string) => boolean; refuseDelete?: () => boolean; expired?: boolean; serverTime?: string; restart?: boolean } = {}) {
	const server = options.server ?? new Map<string, string>();
	const calls: Array<{ method: string; url: string; body?: string; token?: string }> = [];
	let current = options.exported ?? [{ key: "docs", name: "Docs", transport: "http", url: "https://docs.example.com/mcp", headers: { Authorization: "Bearer s" } }];
	let user = "user-a";
	let daemonReady = true;
	let holdExport: Promise<void> | null = null;
	const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith("/api/v1/settings")) return Response.json({ cloudEnabled: true, cloudControlPlaneUrl: scope.baseUrl });
		if (url.startsWith("http://127.0.0.1:9")) {
			const snapshot = current;
			if (holdExport) await holdExport;
			const key = createHmac("sha256", "fixture").update("ao-desktop-connector-export-v1").digest();
			const nonce = randomBytes(12);
			const cipher = createCipheriv("aes-256-gcm", key, nonce);
			cipher.setAAD(Buffer.from(new Headers(init?.headers).get("X-AO-Connector-Challenge")!));
			const sealed = Buffer.concat([nonce, cipher.update(JSON.stringify(snapshot)), cipher.final(), cipher.getAuthTag()]);
			return Response.json({ sealed: sealed.toString("base64") });
		}
		if (init?.method !== "GET") calls.push({ method: init?.method ?? "GET", url, body: init?.body as string | undefined, token: (init?.headers as Record<string, string>).authorization });
		if (init?.method === "PUT" && options.refuse?.(url)) return Response.json({ message: "refused" }, { status: 500 });
		if (init?.method === "DELETE" && options.refuseDelete?.()) return Response.json({ message: "delete refused" }, { status: 503 });
		if (init?.method === "PUT") server.set(url, JSON.parse(String(init.body)).syncId);
		if (init?.method === "DELETE") server.delete(url);
		return Response.json({ saved: server.has(url), syncId: server.get(url), revision: server.has(url) ? "updated" : "first", updatedAt: options.expired || options.serverTime ? new Date(0).toISOString() : undefined, accountId: user, connectors: [] }, { headers: { Date: options.serverTime ?? new Date().toUTCString() } });
	});
	const stateFile = options.stateFile ?? path.join(mkdtempSync(path.join(tmpdir(), "cloud-connectors-")), "cloud-connectors.json");
	const deps = {
		desktopToken: "fixture", daemonUrl: () => "http://127.0.0.1:9",
		controlPlaneUrl: vi.fn(async (): Promise<string | null> => daemonReady ? "https://cp.example.test/" : null),
		getCredential: vi.fn(async () => ({ token: `bearer-${user}`, userId: user })),
		accountId: vi.fn(async (): Promise<string | undefined> => user),
		stateFile,
		trustedSender: () => true,
		confirmOptIn: vi.fn(async () => true),
		fetch: fetchImpl as unknown as typeof fetch,
	};
	const connectors = options.restart
		? registerCloudConnectorsIpc({ handle: vi.fn() }, deps, { setInterval: (() => ({})) as unknown as typeof setInterval })
		: createCloudConnectors(deps);
	return {
		server,
		connectors,
		calls,
		stateFile,
		controlPlaneUrl: deps.controlPlaneUrl,
		getCredential: deps.getCredential,
		accountId: deps.accountId,
		confirmOptIn: deps.confirmOptIn,
		change: (next: unknown[]) => { current = next; },
		setDaemonReady: (ready: boolean) => { daemonReady = ready; },
		signInAs: (next: string) => { user = next; },
		hold: () => {
			let release = () => {};
			holdExport = new Promise((resolve) => { release = () => { holdExport = null; resolve(); }; });
			return release;
		},
	};
}

describe("cloud connectors", () => {
	it("never infers expiry from a malformed upload timestamp", () => {
		for (const time of [0, "0", "yesterday", null, ["2020-01-01"], "2022-02-31T12:00:00Z"]) {
			expect(connectorLeaseExpired(time as string, new Date().toUTCString())).toBe(false);
		}
	});

	it("requires an independent desktop confirmation for opt-in only", async () => {
		const { connectors, confirmOptIn, calls } = setup();
		confirmOptIn.mockResolvedValueOnce(false);
		await connectors.sync(scope);
		expect(confirmOptIn).toHaveBeenCalledWith(scope);
		expect((await connectors.status(scope)).sending).toBe(false);
		expect(await connectors.resync()).toBe(false);
		expect(calls).toEqual([]);
		await connectors.sync(scope);
		await connectors.resync();
		await connectors.stop(scope);
		expect(confirmOptIn).toHaveBeenCalledTimes(2);
		expect(calls.map(call => call.method)).toEqual(["PUT", "PUT", "DELETE"]);
	});

	it.each(["missing", "locked"])("suspends renewal while the account is %s during stop", async failure => {
		const { connectors, accountId, calls, signInAs } = setup();
		await connectors.sync(scope);
		if (failure === "locked") accountId.mockRejectedValueOnce(new Error("locked"));
		else accountId.mockResolvedValueOnce(undefined);
		await expect(connectors.stop(scope)).rejects.toThrow();
		expect(await connectors.status(scope)).toMatchObject({ failed: true, stopNotSaved: true });
		signInAs("other");
		expect(await connectors.resync()).toBe(false);
		expect(calls).toHaveLength(1);
		signInAs(scope.userId);
		expect(await connectors.resync()).toBe(true);
		expect(await connectors.resync()).toBe(false);
		expect(calls.map(call => call.method)).toEqual(["PUT", "DELETE"]);
		expect(await connectors.status(scope)).toMatchObject({ sending: false, removalPending: false, stopNotSaved: undefined });
	});

	it("rejects a stop for another signed-in user without scheduling a later deletion", async () => {
		const { connectors, calls, signInAs } = setup();
		await connectors.sync(scope);
		signInAs("other");
		await expect(connectors.stop(scope)).rejects.toThrow();
		signInAs(scope.userId);
		await connectors.resync();
		expect(calls.map(call => call.method)).toEqual(["PUT", "PUT"]);
	});

	it("blocks renewal after a stop cannot be saved and shows that it needs a retry", async () => {
		const { stateFile, connectors, calls } = setup();
		await connectors.sync(scope);
		const temp = `${stateFile}.${process.pid}.tmp`;
		mkdirSync(temp);
		await expect(connectors.stop(scope)).rejects.toThrow();
		await expect(connectors.resync()).rejects.toThrow();
		expect(calls.map(call => call.method)).toEqual(["PUT"]);
		expect(await connectors.status(scope)).toMatchObject({ stopNotSaved: true });
		rmdirSync(temp);
		await connectors.resync();
		expect(await connectors.resync()).toBe(false);
		expect(calls.map(call => call.method)).toEqual(["PUT", "DELETE"]);
	});

	it("sends the daemon's export to the org and renews the lease and clears disconnected connectors", async () => {
		const { connectors, calls, change } = setup();
		expect(await connectors.status(scope)).toMatchObject({ sending: false, removalPending: false });
		expect(await connectors.resync()).toBe(false);
		expect(calls).toEqual([]);
		await connectors.sync(scope);
		expect(await connectors.status(scope)).toMatchObject({ sending: true, removalPending: false });
		const put = calls.find((call) => call.method === "PUT");
		expect(put?.url).toBe(`https://cp.example.test/api/cloud/v1/orgs/${ORG}/me/connectors`);
		expect(JSON.parse(put?.body ?? "{}").connectors[0].headers.Authorization).toBe("Bearer s");
		expect(await connectors.resync()).toBe(true);
		change([]);
		expect(await connectors.resync()).toBe(true);
		await connectors.stop(scope);
		change([{ key: "other", name: "Other", transport: "stdio", command: "npx" }]);
		expect(await connectors.resync()).toBe(false);
		expect(calls.map((call) => call.method)).toEqual(["PUT", "PUT", "PUT", "DELETE"]);
	});

	it("never uploads from a desktop that has not turned sending on, even when the account has connectors", async () => {
		const first = setup();
		await first.connectors.sync(scope);
		const second = setup({ server: first.server });
		await expect(second.connectors.sync(scope)).rejects.toThrow(/Another desktop/);
		await second.connectors.stop(scope);
		expect(await second.connectors.resync()).toBe(false);
		expect(await second.connectors.status(scope)).toMatchObject({ sending: false, removalPending: false });
		expect(second.calls).toEqual([]);
	});

	it("keeps consent across restarts and per account and org", async () => {
		const { connectors, stateFile, signInAs, calls, server } = setup();
		await connectors.sync(scope);
		expect(readFileSync(stateFile, "utf8")).not.toContain("Bearer");
		const restarted = setup({ stateFile, exported: [], server });
		expect(await restarted.connectors.resync()).toBe(true);
		expect(await restarted.connectors.status(other)).toMatchObject({ sending: false, removalPending: false });
		signInAs("user-b");
		calls.length = 0;
		restarted.signInAs("user-b");
		restarted.change([{ key: "new", name: "New", transport: "stdio", command: "npx" }]);
		expect(await restarted.connectors.resync()).toBe(false);
		expect(await restarted.connectors.status({ ...scope, userId: "user-b" })).toMatchObject({ sending: false, removalPending: false });
		expect(restarted.calls.filter((call) => call.token === "bearer-user-b")).toEqual([]);
	});

	it("does not let a resync that started before a stop upload after it", async () => {
		const { connectors, calls, change, hold } = setup();
		await connectors.sync(scope);
		change([]);
		const release = hold();
		const pending = connectors.resync();
		await new Promise((resolve) => setTimeout(resolve, 10));
		const stopped = connectors.stop(scope);
		release();
		expect(await pending).toBe(false);
		await stopped;
		expect(calls.map((call) => call.method)).toEqual(["PUT", "DELETE"]);
	});

	it("checks the account again after resolving the upload destination", async () => {
		const { connectors, controlPlaneUrl, calls, signInAs } = setup();
		await connectors.sync(scope);
		controlPlaneUrl.mockResolvedValueOnce(scope.baseUrl).mockResolvedValueOnce(scope.baseUrl).mockImplementationOnce(async () => {
			signInAs("other");
			return scope.baseUrl;
		});
		await expect(connectors.resync()).rejects.toThrow(/account/i);
		expect(calls).toHaveLength(1);
	});

	it("does not dispatch a PUT when stop was persisted during credential lookup", async () => {
		const { connectors, getCredential, calls, confirmOptIn } = setup();
		await connectors.sync(scope);
		const credential = { token: "fixture", userId: scope.userId };
		let release = () => {};
		let blocked = false;
		getCredential.mockResolvedValueOnce(credential).mockImplementationOnce(async () => {
			blocked = true;
			await new Promise<void>(resolve => { release = resolve; });
			return credential;
		});
		const refresh = connectors.resync();
		await vi.waitFor(() => expect(blocked).toBe(true));
		const stop = connectors.stop(scope);
		await vi.waitFor(async () => expect((await connectors.status(scope)).removalPending).toBe(true));
		confirmOptIn.mockResolvedValueOnce(false);
		await connectors.sync(scope);
		release();
		expect(await refresh).toBe(false);
		await stop;
		expect(calls.map(call => call.method)).toEqual(["PUT", "DELETE"]);
	});

	it("persists stop before a slow background export finishes, including for a different workspace", async () => {
		const first = setup();
		await first.connectors.sync(scope);
		await first.connectors.sync(other);
		const release = first.hold();
		const refresh = first.connectors.resync();
		const stopped = first.connectors.stop(other);
		try {
			const restarted = setup({ stateFile: first.stateFile, server: first.server });
			await vi.waitFor(async () => expect((await restarted.connectors.status(other)).removalPending).toBe(true));
		} finally {
			release();
			await Promise.all([stopped, refresh]);
		}
		expect((await first.connectors.status(scope)).sending).toBe(true);
		expect(first.server.size).toBe(1);
	});

	it("sends a change made during an upload once that upload finishes", async () => {
		const { connectors, calls, change, hold } = setup();
		await connectors.sync(scope);
		change([]);
		const release = hold();
		const first = connectors.resync();
		await new Promise((resolve) => setTimeout(resolve, 10));
		change([{ key: "late", name: "Late", transport: "stdio", command: "npx" }]);
		const second = connectors.resync();
		release();
		expect(await first).toBe(true);
		expect(await second).toBe(true);
		expect(JSON.parse(calls.at(-1)?.body ?? "{}").connectors[0].key).toBe("late");
	});

	it("sends to the other orgs when one org refuses, and retries on renewal", async () => {
		let refuseA = false;
		const { connectors, calls, change } = setup({ refuse: (url) => refuseA && url.includes(ORG) });
		await connectors.sync(scope);
		await connectors.sync(other);
		refuseA = true;
		change([]);
		await expect(connectors.resync()).rejects.toThrow(/refused/);
		const puts = () => calls.filter((call) => call.method === "PUT").map((call) => (call.url.includes(ORG) ? "A" : "B"));
		expect(puts()).toEqual(["A", "B", "A", "B"]);
		refuseA = false;
		expect(await connectors.resync()).toBe(true);
		expect(puts()).toEqual(["A", "B", "A", "B", "A", "B"]);
	});

	it("keeps a removal Cloud did not confirm owed, retries it, and never uploads meanwhile", async () => {
		let down = true;
		const { connectors, calls, change } = setup({ refuseDelete: () => down });
		await connectors.sync(scope);
		await expect(connectors.stop(scope)).rejects.toThrow(/refused/);
		expect(await connectors.status(scope)).toMatchObject({ sending: false, removalPending: true });
		change([]);
		await expect(connectors.resync()).rejects.toThrow(/refused/);
		expect(calls.map((call) => call.method)).toEqual(["PUT", "DELETE", "DELETE"]);
		down = false;
		expect(await connectors.resync()).toBe(true);
		expect(await connectors.status(scope)).toMatchObject({ sending: false, removalPending: false });
		expect(calls.map((call) => call.method)).toEqual(["PUT", "DELETE", "DELETE", "DELETE"]);
		expect(await connectors.resync()).toBe(false);
		expect(calls).toHaveLength(4);
	});

	it("records consent before uploading, so a failed upload stays on and is retried", async () => {
		let refuse = true;
		const { connectors, calls } = setup({ refuse: () => refuse });
		await expect(connectors.sync(scope)).rejects.toThrow(/refused/);
		expect(await connectors.status(scope)).toMatchObject({ sending: true, removalPending: false });
		refuse = false;
		expect(await connectors.resync()).toBe(true);
		expect(calls.map((call) => call.method)).toEqual(["PUT", "PUT"]);
	});

	it("records an offline stop before resolving the daemon and deletes after restart", async () => {
		const first = setup();
		await first.connectors.sync(scope);
		first.setDaemonReady(false);
		await expect(first.connectors.stop(scope)).rejects.toThrow();
		expect(await first.connectors.status(scope)).toMatchObject({ sending: false, removalPending: true });
		expect((await first.connectors.status(other)).otherWorkspaces).toEqual([{ orgId: ORG, removalPending: true, failed: true }]);
		first.signInAs("other");
		expect((await first.connectors.status({ ...other, userId: "other" })).otherWorkspaces).toEqual([]);
		const restarted = setup({ stateFile: first.stateFile, server: first.server });
		await restarted.connectors.resync();
		expect(restarted.calls.map(call => call.method)).toEqual(["DELETE"]);
	});

	it("skips malformed workspace keys without losing valid consent on restart", async () => {
		const first = setup();
		await first.connectors.sync(scope);
		const state = JSON.parse(readFileSync(first.stateFile, "utf8"));
		const entry = Object.values(state)[0];
		for (const bad of ["bad", "null", "{}", JSON.stringify([scope.baseUrl, scope.userId, OTHER_ORG, "extra"]), JSON.stringify([scope.baseUrl, 1, OTHER_ORG])]) {
			state[bad] = entry;
		}
		writeFileSync(first.stateFile, JSON.stringify(state));
		const next = setup({ stateFile: first.stateFile, server: first.server });
		expect((await next.connectors.status(other)).otherWorkspaces).toEqual([{ orgId: ORG, removalPending: false }]);
		await next.connectors.resync();
		expect(next.calls.map(call => call.url)).toEqual([first.calls[0].url]);
	});

	it("keeps overlapping opt-ins for different organizations independent", async () => {
		const { connectors, server } = setup();
		await Promise.all([connectors.sync(scope), connectors.sync(other)]);
		expect(server.size).toBe(2);
		expect((await connectors.status(other)).otherWorkspaces).toEqual([{ orgId: ORG, removalPending: false }]);
		expect((await connectors.status({ ...other, baseUrl: "https://different.example.test" })).otherWorkspaces).toEqual([]);
	});

	it("cannot take over or cancel a live lease even with a fast desktop clock", async () => {
		const first = setup();
		await first.connectors.sync(scope);
		const next = setup({ server: first.server, serverTime: new Date(60_000).toUTCString() });
		await expect(next.connectors.sync(scope)).rejects.toThrow(/Another desktop/);
		await next.connectors.stop(scope);
		expect(next.calls).toEqual([]);
		expect(first.server.size).toBe(1);
	});

	it("fences a failed takeover at the expired revision before cancelling renewal", async () => {
		const first = setup();
		await first.connectors.sync(scope);
		const next = setup({ server: first.server, expired: true, refuse: () => true });
		await expect(next.connectors.sync(scope)).rejects.toThrow(/refused/);
		expect(await next.connectors.status(scope)).toMatchObject({ sending: true, initialRevision: "updated" });
		await next.connectors.stop(scope);
		expect(await next.connectors.resync()).toBe(false);
		expect(next.calls.map(call => call.method)).toEqual(["PUT", "DELETE"]);
		expect(first.server.size).toBe(0);
	});

	it("renews an expired lease when IPC starts with a ready daemon and saved consent", async () => {
		const first = setup();
		await first.connectors.sync(scope);
		const [syncId] = first.server.values();
		const restarted = setup({ stateFile: first.stateFile, server: first.server, expired: true, restart: true });
		await vi.waitFor(() => expect(restarted.calls.map(call => call.method)).toEqual(["PUT"]));
		expect(JSON.parse(restarted.calls[0].body!).syncId).toBe(syncId);
	});

	it("refuses changed scope and never revives a superseded sync after restart", async () => {
		const { connectors, stateFile, server, calls, signInAs } = setup();
		await expect(connectors.sync({ ...scope, baseUrl: "https://elsewhere.test" })).rejects.toThrow();
		await connectors.sync(scope);
		server.set(calls[0].url, OTHER_ORG);
		const restarted = setup({ stateFile, server });
		await restarted.connectors.resync();
		expect(restarted.calls).toEqual([]);
		expect((await restarted.connectors.status(scope)).sending).toBe(false);
		signInAs("other");
		await expect(connectors.sync(scope)).rejects.toThrow();
		expect(calls).toHaveLength(1);
	});

	it("refuses a sender outside the app window", async () => {
		const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
		registerCloudConnectorsIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, {
			desktopToken: "fixture", daemonUrl: () => null, controlPlaneUrl: async () => null, getCredential: async () => null, accountId: async () => undefined,
			stateFile: path.join(tmpdir(), "unused.json"), trustedSender: () => false, confirmOptIn: async () => false,
		}, { setInterval: (() => ({})) as unknown as typeof setInterval });
		expect(() => handlers.get("cloudConnectors:sync")?.({ sender: {}, senderFrame: { parent: null } }, ORG)).toThrow(/app window/);
	});
});
