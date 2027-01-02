// @vitest-environment node
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { LendSocket } from "./cloud-lend";
import { type CloudLendMainOptions, installCloudLend } from "./cloud-lend-main";

type Handler = (event: unknown, ...args: unknown[]) => unknown;

async function setup(overrides: Partial<CloudLendMainOptions> = {}) {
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
		...overrides,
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

	it("runs nothing when Allow is chosen after it was switched off but before that is saved", async () => {
		let choose: (value: { response: number }) => void = () => undefined;
		const showMessageBox = vi.fn(() => new Promise<{ response: number }>((resolve) => { choose = resolve; }));
		const ran: string[] = [];
		const { invoke, sockets } = await setup({
			showMessageBox,
			computerUse: async (_route, _hostId, body) => {
				ran.push((body as { tool: string }).tool);
				return { tool: "list_windows", result: { windows: [{ pid: 7, window_id: 1, app_name: "Simulator" }] }, images: [] };
			},
		});
		await invoke("cloudLend:setScreen", true);
		await vi.waitFor(() => expect(sockets).toHaveLength(1));
		sockets[0].emit("open");
		sockets[0].emit("message", Buffer.from(`${JSON.stringify({
			type: "call", callId: "c1", turnId: "t1", session: { id: "s1", title: "s1" }, task: "t", capability: "screen", tool: "scroll", arguments: { pid: 7, window_id: 1 }, why: "w",
		})}\n`));
		await vi.waitFor(() => expect(showMessageBox).toHaveBeenCalled());
		const saving = invoke("cloudLend:setScreen", false);
		choose({ response: 0 });
		expect(await saving).toMatchObject({ screen: false });
		expect(ran).not.toContain("scroll");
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
