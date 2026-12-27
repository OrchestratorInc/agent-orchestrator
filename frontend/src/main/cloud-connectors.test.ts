// @vitest-environment node
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
vi.mock("electron", () => ({ app: { isPackaged: false, getPath: () => "/tmp" }, ipcMain: {} }));

import { createCloudConnectors, registerCloudConnectorsIpc } from "./cloud-connectors";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";

const scope = { baseUrl: "https://cp.example.test", userId: "user-a", orgId: ORG };
const other = { ...scope, orgId: OTHER_ORG };

function setup(options: { server?: Map<string, string>; stateFile?: string; exported?: unknown[]; refuse?: (url: string) => boolean; refuseDelete?: () => boolean } = {}) {
	const server = options.server ?? new Map<string, string>();
	const calls: Array<{ method: string; url: string; body?: string; token?: string }> = [];
	let current = options.exported ?? [{ key: "docs", name: "Docs", transport: "http", url: "https://docs.example.com/mcp", headers: { Authorization: "Bearer s" } }];
	let user = "user-a";
	let holdExport: Promise<void> | null = null;
	const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.endsWith("/api/v1/settings")) return Response.json({ cloudEnabled: true, cloudControlPlaneUrl: scope.baseUrl });
		if (url.startsWith("http://127.0.0.1:9")) {
			const snapshot = current;
			if (holdExport) await holdExport;
			return Response.json({ connectors: snapshot });
		}
		if (init?.method !== "GET") calls.push({ method: init?.method ?? "GET", url, body: init?.body as string | undefined, token: (init?.headers as Record<string, string>).authorization });
		if (init?.method === "PUT" && options.refuse?.(url)) return Response.json({ message: "refused" }, { status: 500 });
		if (init?.method === "DELETE" && options.refuseDelete?.()) return Response.json({ message: "delete refused" }, { status: 503 });
		if (init?.method === "PUT") server.set(url, JSON.parse(String(init.body)).syncId);
		if (init?.method === "DELETE") server.delete(url);
		return Response.json({ saved: server.has(url), syncId: server.get(url), revision: server.has(url) ? "updated" : "first", accountId: user, connectors: [] });
	});
	const stateFile = options.stateFile ?? path.join(mkdtempSync(path.join(tmpdir(), "cloud-connectors-")), "cloud-connectors.json");
	const connectors = createCloudConnectors({
		daemonUrl: () => "http://127.0.0.1:9",
		controlPlaneUrl: async () => "https://cp.example.test/",
		getCredential: async () => ({ token: `bearer-${user}`, userId: user }),
		accountId: async () => user,
		stateFile,
		trustedSender: () => true,
		fetch: fetchImpl as unknown as typeof fetch,
	});
	return {
		server,
		connectors,
		calls,
		stateFile,
		change: (next: unknown[]) => { current = next; },
		signInAs: (next: string) => { user = next; },
		hold: () => {
			let release = () => {};
			holdExport = new Promise((resolve) => { release = () => { holdExport = null; resolve(); }; });
			return release;
		},
	};
}

describe("cloud connectors", () => {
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
			daemonUrl: () => null, controlPlaneUrl: async () => null, getCredential: async () => null, accountId: async () => undefined,
			stateFile: path.join(tmpdir(), "unused.json"), trustedSender: () => false,
		}, { setInterval: (() => ({})) as unknown as typeof setInterval });
		expect(() => handlers.get("cloudConnectors:sync")?.({ sender: {}, senderFrame: { parent: null } }, ORG)).toThrow(/app window/);
	});
});
