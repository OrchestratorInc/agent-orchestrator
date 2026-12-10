// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
vi.mock("electron", () => ({ app: { isPackaged: false, getPath: () => "/tmp" }, ipcMain: {} }));

import { createCloudConnectors, registerCloudConnectorsIpc } from "./cloud-connectors";

function setup(exported: unknown[] = [{ key: "docs", name: "Docs", transport: "http", url: "https://docs.example.com/mcp", headers: { Authorization: "Bearer s" } }]) {
	const calls: Array<{ method: string; url: string; body?: string }> = [];
	let current = exported;
	let saved = false;
	const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		calls.push({ method: init?.method ?? "GET", url, body: init?.body as string | undefined });
		if (url.startsWith("http://127.0.0.1:9")) return Response.json({ connectors: current });
		if (init?.method === "PUT") saved = true;
		if (init?.method === "DELETE") saved = false;
		return Response.json({ saved, connectors: [] });
	});
	const connectors = createCloudConnectors({
		daemonUrl: () => "http://127.0.0.1:9",
		controlPlaneUrl: async () => "https://cp.example.test/",
		getToken: async () => "bearer-1",
		trustedSender: () => true,
		fetch: fetchImpl as unknown as typeof fetch,
	});
	return { connectors, calls, change: (next: unknown[]) => { current = next; } };
}

describe("cloud connectors", () => {
	it("sends the daemon's export to the account and resends only when it changed", async () => {
		const { connectors, calls, change } = setup();
		expect(await connectors.resync()).toBe(false);
		expect(calls.map((call) => call.method)).toEqual(["GET"]);
		await connectors.sync();
		const put = calls.find((call) => call.method === "PUT");
		expect(put?.url).toBe("https://cp.example.test/api/cloud/v1/me/connectors");
		expect(JSON.parse(put?.body ?? "{}").connectors[0].headers.Authorization).toBe("Bearer s");
		expect(await connectors.resync()).toBe(false);
		change([]);
		expect(await connectors.resync()).toBe(true);
		await connectors.stop();
		expect(await connectors.resync()).toBe(false);
	});

	it("refuses a sender outside the app window", async () => {
		const handlers = new Map<string, (event: unknown) => unknown>();
		registerCloudConnectorsIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, {
			daemonUrl: () => null, controlPlaneUrl: async () => null, getToken: async () => null, trustedSender: () => false,
		}, { setInterval: (() => ({})) as unknown as typeof setInterval });
		expect(() => handlers.get("cloudConnectors:sync")?.({ sender: {}, senderFrame: { parent: null } })).toThrow(/app window/);
	});
});
