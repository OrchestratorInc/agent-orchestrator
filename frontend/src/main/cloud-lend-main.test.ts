// @vitest-environment node
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { LendSocket } from "./cloud-lend";
import { installCloudLend } from "./cloud-lend-main";

type Handler = (event: unknown, ...args: unknown[]) => unknown;

async function setup() {
	const dir = await mkdtemp(path.join(os.tmpdir(), "cloud-lend-main-"));
	const handlers = new Map<string, Handler>();
	const sockets: Array<{ url: string; closed: boolean; emit: (event: string, ...args: unknown[]) => void; sent: string[] }> = [];
	let account: string | null = "user-1";
	let status = 201;
	const changed = vi.fn();
	const lend = installCloudLend({
		ipcMain: { handle: (channel, listener) => void handlers.set(channel, listener) },
		trustedSender: (sender) => sender === "shell",
		dataDir: () => dir,
		encrypt: (text) => Buffer.from(text),
		decrypt: (data) => data.toString(),
		account: async () => account,
		request: async (_method, _path, body) => ({ status, body: JSON.stringify(status === 201 ? { deviceId: (body as { deviceId: string }).deviceId, token: `aold_${"t".repeat(40)}` } : { message: "Local hands is not offered here." }) }),
		platform: () => "macos",
		controlPlane: async () => "https://cloud.example",
		computerName: async () => "Work MacBook",
		connect: (url) => {
			const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
			const socket = {
				url, closed: false, sent: [] as string[],
				emit: (event: string, ...args: unknown[]) => { for (const listener of listeners.get(event) ?? []) listener(...args); },
				send: (data: string) => void socket.sent.push(data),
				close: () => { socket.closed = true; },
				on: (event: string, listener: (...args: unknown[]) => void) => void listeners.set(event, [...(listeners.get(event) ?? []), listener]),
			};
			sockets.push(socket);
			return socket as unknown as LendSocket;
		},
		computerUse: async () => ({}),
		showMessageBox: async () => ({ response: 3 }),
		locale: () => "en",
		inUse: vi.fn(),
		changed,
		log: vi.fn(),
	});
	await lend.ready;
	const invoke = (channel: string, ...args: unknown[]) => (handlers.get(channel) as Handler)({ sender: "shell" }, ...args);
	return { handlers, lend, invoke, sockets, changed, signIn: (next: string | null) => { account = next; }, refuse: () => { status = 501; } };
}

describe("cloud lend in the app", () => {
	it("is off until switched on, then registers and connects", async () => {
		const { invoke, sockets } = await setup();
		expect(await invoke("cloudLend:status")).toEqual({ screen: false, signedIn: true, state: "off" });
		expect(sockets).toHaveLength(0);

		expect(await invoke("cloudLend:setScreen", true)).toMatchObject({ screen: true });
		await vi.waitFor(() => expect(sockets).toHaveLength(1));
		sockets[0].emit("open");
		expect(await invoke("cloudLend:status")).toEqual({ screen: true, signedIn: true, state: "connected" });

		expect(await invoke("cloudLend:setScreen", false)).toEqual({ screen: false, signedIn: true, state: "off" });
		expect(sockets[0].closed).toBe(true);
	});

	it("stops lending as soon as it is switched off, before that is saved", async () => {
		const { invoke, sockets } = await setup();
		await invoke("cloudLend:setScreen", true);
		await vi.waitFor(() => expect(sockets).toHaveLength(1));
		const saving = invoke("cloudLend:setScreen", false);
		expect(sockets[0].closed).toBe(true);
		await saving;
	});

	it("answers only the app's own windows", async () => {
		const { handlers } = await setup();
		await expect(Promise.resolve().then(() => (handlers.get("cloudLend:setScreen") as Handler)({ sender: "page" }, true)))
			.rejects.toMatchObject({ code: "CLOUD_LEND_UNTRUSTED" });
	});

	it("reports a refusal instead of throwing, and leaves the row off", async () => {
		const { invoke, refuse } = await setup();
		refuse();
		expect(await invoke("cloudLend:setScreen", true)).toMatchObject({
			screen: false, error: { code: "CLOUD_LEND_REGISTER_FAILED", message: "Local hands is not offered here." },
		});
	});

	it("closes the socket when another account signs in", async () => {
		const { invoke, sockets, lend, signIn } = await setup();
		await invoke("cloudLend:setScreen", true);
		await vi.waitFor(() => expect(sockets).toHaveLength(1));
		signIn("user-2");
		lend.refresh();
		await vi.waitFor(() => expect(sockets[0].closed).toBe(true));
		// The new account's lender has no token, so it doesn't dial.
		expect(sockets).toHaveLength(1);
		expect(await invoke("cloudLend:status")).toEqual({ screen: false, signedIn: true, state: "off" });
	});
});
