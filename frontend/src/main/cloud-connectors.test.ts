// @vitest-environment node
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
vi.mock("electron", () => ({ app: { isPackaged: false, getPath: () => "/tmp" }, ipcMain: {} }));

import { createCloudConnectors, registerCloudConnectorsIpc } from "./cloud-connectors";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";

function setup(options: { stateFile?: string; exported?: unknown[]; refuse?: (url: string) => boolean; refuseDelete?: () => boolean } = {}) {
	const calls: Array<{ method: string; url: string; body?: string; token?: string }> = [];
	let current = options.exported ?? [{ key: "docs", name: "Docs", transport: "http", url: "https://docs.example.com/mcp", headers: { Authorization: "Bearer s" } }];
	let user = "user-a";
	let holdExport: Promise<void> | null = null;
	const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.startsWith("http://127.0.0.1:9")) {
			const snapshot = current;
			if (holdExport) await holdExport;
			return Response.json({ connectors: snapshot });
		}
		calls.push({ method: init?.method ?? "GET", url, body: init?.body as string | undefined, token: (init?.headers as Record<string, string>).authorization });
		if (init?.method === "PUT" && options.refuse?.(url)) return Response.json({ message: "refused" }, { status: 500 });
		if (init?.method === "DELETE" && options.refuseDelete?.()) return Response.json({ message: "delete refused" }, { status: 503 });
		return Response.json({ saved: init?.method === "PUT", connectors: [] });
	});
	const stateFile = options.stateFile ?? path.join(mkdtempSync(path.join(tmpdir(), "cloud-connectors-")), "cloud-connectors.json");
	const connectors = createCloudConnectors({
		daemonUrl: () => "http://127.0.0.1:9",
		controlPlaneUrl: async () => "https://cp.example.test/",
		getToken: async () => `bearer-${user}`,
		accountId: async () => user,
		stateFile,
		trustedSender: () => true,
		fetch: fetchImpl as unknown as typeof fetch,
	});
	return {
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
	it("sends the daemon's export to the org and resends only when it changed", async () => {
		const { connectors, calls, change } = setup();
		expect(await connectors.status(ORG)).toEqual({ sending: false, removalPending: false });
		expect(await connectors.resync()).toBe(false);
		expect(calls).toEqual([]);
		await connectors.sync(ORG);
		expect(await connectors.status(ORG)).toEqual({ sending: true, removalPending: false });
		const put = calls.find((call) => call.method === "PUT");
		expect(put?.url).toBe(`https://cp.example.test/api/cloud/v1/orgs/${ORG}/me/connectors`);
		expect(JSON.parse(put?.body ?? "{}").connectors[0].headers.Authorization).toBe("Bearer s");
		expect(await connectors.resync()).toBe(false);
		change([]);
		expect(await connectors.resync()).toBe(true);
		await connectors.stop(ORG);
		change([{ key: "other", name: "Other", transport: "stdio", command: "npx" }]);
		expect(await connectors.resync()).toBe(false);
		expect(calls.map((call) => call.method)).toEqual(["PUT", "PUT", "DELETE"]);
	});

	it("never uploads from a desktop that has not turned sending on, even when the account has connectors", async () => {
		const first = setup();
		await first.connectors.sync(ORG);
		const second = setup();
		expect(await second.connectors.resync()).toBe(false);
		expect(await second.connectors.status(ORG)).toEqual({ sending: false, removalPending: false });
		expect(second.calls).toEqual([]);
	});

	it("keeps consent across restarts and per account and org", async () => {
		const { connectors, stateFile, signInAs, calls } = setup();
		await connectors.sync(ORG);
		expect(readFileSync(stateFile, "utf8")).not.toContain("Bearer");
		const restarted = setup({ stateFile, exported: [] });
		expect(await restarted.connectors.resync()).toBe(true);
		expect(await restarted.connectors.status(OTHER_ORG)).toEqual({ sending: false, removalPending: false });
		signInAs("user-b");
		calls.length = 0;
		restarted.signInAs("user-b");
		restarted.change([{ key: "new", name: "New", transport: "stdio", command: "npx" }]);
		expect(await restarted.connectors.resync()).toBe(false);
		expect(await restarted.connectors.status(ORG)).toEqual({ sending: false, removalPending: false });
		expect(restarted.calls.filter((call) => call.token === "bearer-user-b")).toEqual([]);
	});

	it("does not let a resync that started before a stop upload after it", async () => {
		const { connectors, calls, change, hold } = setup();
		await connectors.sync(ORG);
		change([]);
		const release = hold();
		const pending = connectors.resync();
		await new Promise((resolve) => setTimeout(resolve, 10));
		const stopped = connectors.stop(ORG);
		release();
		expect(await pending).toBe(false);
		await stopped;
		expect(calls.map((call) => call.method)).toEqual(["PUT", "DELETE"]);
	});

	it("sends a change made during an upload once that upload finishes", async () => {
		const { connectors, calls, change, hold } = setup();
		await connectors.sync(ORG);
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

	it("sends to the other orgs when one org refuses, and retries only that one", async () => {
		let refuseA = false;
		const { connectors, calls, change } = setup({ refuse: (url) => refuseA && url.includes(ORG) });
		await connectors.sync(ORG);
		await connectors.sync(OTHER_ORG);
		refuseA = true;
		change([]);
		await expect(connectors.resync()).rejects.toThrow(/refused/);
		const puts = () => calls.filter((call) => call.method === "PUT").map((call) => (call.url.includes(ORG) ? "A" : "B"));
		expect(puts()).toEqual(["A", "B", "A", "B"]);
		refuseA = false;
		expect(await connectors.resync()).toBe(true);
		expect(puts()).toEqual(["A", "B", "A", "B", "A"]);
	});

	it("keeps a removal Cloud did not confirm owed, retries it, and never uploads meanwhile", async () => {
		let down = true;
		const { connectors, calls, change } = setup({ refuseDelete: () => down });
		await connectors.sync(ORG);
		await expect(connectors.stop(ORG)).rejects.toThrow(/delete refused/);
		expect(await connectors.status(ORG)).toEqual({ sending: false, removalPending: true });
		change([]);
		await expect(connectors.resync()).rejects.toThrow(/delete refused/);
		expect(calls.map((call) => call.method)).toEqual(["PUT", "DELETE", "DELETE"]);
		down = false;
		expect(await connectors.resync()).toBe(false);
		expect(await connectors.status(ORG)).toEqual({ sending: false, removalPending: false });
		expect(calls.map((call) => call.method)).toEqual(["PUT", "DELETE", "DELETE", "DELETE"]);
		expect(await connectors.resync()).toBe(false);
		expect(calls).toHaveLength(4);
	});

	it("records consent before uploading, so a failed upload stays on and is retried", async () => {
		let refuse = true;
		const { connectors, calls } = setup({ refuse: () => refuse });
		await expect(connectors.sync(ORG)).rejects.toThrow(/refused/);
		expect(await connectors.status(ORG)).toEqual({ sending: true, removalPending: false });
		refuse = false;
		expect(await connectors.resync()).toBe(true);
		expect(calls.map((call) => call.method)).toEqual(["PUT", "PUT"]);
	});

	it("refuses a sender outside the app window", async () => {
		const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
		registerCloudConnectorsIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, {
			daemonUrl: () => null, controlPlaneUrl: async () => null, getToken: async () => null, accountId: async () => undefined,
			stateFile: path.join(tmpdir(), "unused.json"), trustedSender: () => false,
		}, { setInterval: (() => ({})) as unknown as typeof setInterval });
		expect(() => handlers.get("cloudConnectors:sync")?.({ sender: {}, senderFrame: { parent: null } }, ORG)).toThrow(/app window/);
	});
});
