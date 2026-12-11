// @vitest-environment node
import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HANDSHAKE_CLOSED_BEFORE_ACCEPT } from "../shared/daemon-takeover";
import type { BrowserRuntimeState } from "./browser-view-host";
import { connectBrowserRuntime, type BrowserRuntimeLinkHandle } from "./browser-runtime-link";

const handles: BrowserRuntimeLinkHandle[] = [];
const servers: net.Server[] = [];

const CONNECTING: BrowserRuntimeState = { connected: false, connecting: true, rejected: false };
const CONNECTED: BrowserRuntimeState = { connected: true, connecting: false, rejected: false };
const DISCONNECTED: BrowserRuntimeState = { connected: false, connecting: false, rejected: false };
const REJECTED: BrowserRuntimeState = { connected: false, connecting: false, rejected: true };

afterEach(async () => {
	vi.useRealTimers();
	handles.splice(0).forEach((handle) => handle.dispose());
	await Promise.all(
		servers.splice(0).map((server) =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
			}),
		),
	);
});

// Answer the hello the way the daemon's broker accepts a valid token.
function ackHello(socket: net.Socket) {
	socket.once("data", () => socket.write(`${JSON.stringify({ type: "hello-ok" })}\n`));
}

async function listen(server: net.Server) {
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address() as net.AddressInfo;
	return { host: address.address, port: address.port };
}

// Waits on socket I/O without advancing fake timers, so a test controls every
// backoff step itself. setImmediate and performance.now() are never faked here.
async function until(check: () => boolean, label: string) {
	const deadline = performance.now() + 5_000;
	while (!check()) {
		if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await new Promise((resolve) => setImmediate(resolve));
	}
}

function useBackoffTimers() {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
}

describe("browser runtime link", () => {
	it("handshakes and correlates a command result", async () => {
		const execute = vi.fn(async () => ({ text: "button Save [ref=e1]" }));
		let serverSocket: net.Socket | null = null;
		let inbound = "";
		const messages: unknown[] = [];
		const server = net.createServer((socket) => {
			serverSocket = socket;
			ackHello(socket);
			socket.on("data", (chunk) => {
				inbound += chunk.toString("utf8");
				for (;;) {
					const newline = inbound.indexOf("\n");
					if (newline < 0) return;
					messages.push(JSON.parse(inbound.slice(0, newline)));
					inbound = inbound.slice(newline + 1);
				}
			});
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address() as net.AddressInfo;
		const handle = connectBrowserRuntime({ host: address.address, port: address.port }, { execute });
		handles.push(handle);
		await vi.waitFor(() => expect(handle.state.connected).toBe(true));
		await vi.waitFor(() => expect(messages).toContainEqual({ type: "hello", version: 4 }));

		serverSocket!.write(
			`${JSON.stringify({ type: "command", requestId: "r1", sessionId: "s1", action: "snapshot", args: {} })}\n`,
		);

		await vi.waitFor(() =>
			expect(execute).toHaveBeenCalledWith(
				expect.objectContaining({ requestId: "r1" }),
				expect.any(AbortSignal),
				expect.objectContaining({ requestApproval: expect.any(Function) }),
			),
		);
		await vi.waitFor(() =>
			expect(messages).toContainEqual({
				type: "result",
				requestId: "r1",
				ok: true,
				result: { text: "button Save [ref=e1]" },
			}),
		);
	});

	it("reports connecting until hello-ok, and connecting again while an accepted link redials", async () => {
		useBackoffTimers();
		let serverSocket: net.Socket | null = null;
		let connections = 0;
		const states: BrowserRuntimeState[] = [];
		const address = await listen(
			net.createServer((socket) => {
				connections += 1;
				serverSocket = socket;
				ackHello(socket);
			}),
		);
		const handle = connectBrowserRuntime(address, { execute: async () => ({}), onStateChange: (state) => states.push(state) });
		handles.push(handle);
		await until(() => handle.state.connected, "hello-ok");

		serverSocket!.destroy();
		await until(() => handle.state.connecting, "the drop");
		await vi.advanceTimersByTimeAsync(200);
		await until(() => handle.state.connected && connections === 2, "the redial");

		// The panel never sees a disconnect: the link was always connected or about to be.
		expect(states).toEqual([CONNECTING, CONNECTED, CONNECTING, CONNECTED]);
	});

	it("reports a disconnect once the redial after a drop fails too", async () => {
		useBackoffTimers();
		let serverSocket: net.Socket | null = null;
		const states: BrowserRuntimeState[] = [];
		const server = net.createServer((socket) => {
			serverSocket = socket;
			ackHello(socket);
		});
		const address = await listen(server);
		const handle = connectBrowserRuntime(address, { execute: async () => ({}), onStateChange: (state) => states.push(state) });
		handles.push(handle);
		await until(() => handle.state.connected, "hello-ok");

		servers.splice(servers.indexOf(server), 1);
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
			serverSocket!.destroy();
		});
		await until(() => handle.state.connecting, "the drop");
		await vi.advanceTimersByTimeAsync(200);
		await until(() => !handle.state.connecting, "the failed redial");

		expect(states).toEqual([CONNECTING, CONNECTED, CONNECTING, DISCONNECTED]);
	});

	it("answers broker pings out of band", async () => {
		let serverSocket: net.Socket | null = null;
		let inbound = "";
		const messages: unknown[] = [];
		const server = net.createServer((socket) => {
			serverSocket = socket;
			ackHello(socket);
			socket.on("data", (chunk) => {
				inbound += chunk.toString("utf8");
				const lines = inbound.split("\n");
				inbound = lines.pop() ?? "";
				for (const line of lines) if (line) messages.push(JSON.parse(line));
			});
		});
		const address = await listen(server);
		const handle = connectBrowserRuntime(address, { execute: async () => ({}) });
		handles.push(handle);
		await vi.waitFor(() => expect(handle.state.connected).toBe(true));

		serverSocket!.write(`${JSON.stringify({ type: "ping" })}\n`);
		await vi.waitFor(() => expect(messages).toContainEqual({ type: "pong" }));
	});

	it("returns structured command errors", async () => {
		let serverSocket: net.Socket | null = null;
		let inbound = "";
		const messages: unknown[] = [];
		const server = net.createServer((socket) => {
			serverSocket = socket;
			ackHello(socket);
			socket.on("data", (chunk) => {
				inbound += chunk.toString("utf8");
				const lines = inbound.split("\n");
				inbound = lines.pop() ?? "";
				for (const line of lines) if (line) messages.push(JSON.parse(line));
			});
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address() as net.AddressInfo;
		const handle = connectBrowserRuntime(
			{ host: address.address, port: address.port },
			{
				execute: async () => {
					throw { code: "STALE_REFERENCE", message: "snapshot again" };
				},
			},
		);
		handles.push(handle);
		await vi.waitFor(() => expect(handle.state.connected).toBe(true));
		serverSocket!.write(`${JSON.stringify({ type: "command", requestId: "r2", sessionId: "s1", action: "click" })}\n`);
		await vi.waitFor(() =>
			expect(messages).toContainEqual({
				type: "result",
				requestId: "r2",
				ok: false,
				error: { code: "STALE_REFERENCE", message: "snapshot again" },
			}),
		);
	});

	it("preserves UTF-8 code points split across socket chunks", async () => {
		let serverSocket: net.Socket | null = null;
		const execute = vi.fn(async () => ({}));
		const server = net.createServer((socket) => {
			serverSocket = socket;
			ackHello(socket);
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address() as net.AddressInfo;
		const handle = connectBrowserRuntime({ host: address.address, port: address.port }, { execute });
		handles.push(handle);
		await vi.waitFor(() => expect(handle.state.connected).toBe(true));

		const frame = Buffer.from(
			`${JSON.stringify({
				type: "command",
				requestId: "utf8",
				sessionId: "s1",
				action: "fill",
				args: { text: "café 🎉" },
			})}\n`,
			"utf8",
		);
		const emojiStart = frame.indexOf(Buffer.from("🎉", "utf8"));
		serverSocket!.write(frame.subarray(0, emojiStart + 1));
		serverSocket!.write(frame.subarray(emojiStart + 1));

		await vi.waitFor(() =>
			expect(execute).toHaveBeenCalledWith(
				expect.objectContaining({ args: { text: "café 🎉" } }),
				expect.any(AbortSignal),
				expect.objectContaining({ requestApproval: expect.any(Function) }),
			),
		);
		serverSocket!.destroy();
	});

	it("queues per session, cancels on server close, and reconnects", async () => {
		let serverSocket: net.Socket | null = null;
		const messages: Array<Record<string, unknown>> = [];
		const executed: string[] = [];
		const server = net.createServer((socket) => {
			serverSocket = socket;
			ackHello(socket);
			let inbound = "";
			socket.on("data", (chunk) => {
				inbound += chunk.toString("utf8");
				const lines = inbound.split("\n");
				inbound = lines.pop() ?? "";
				for (const line of lines) if (line) messages.push(JSON.parse(line));
			});
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address() as net.AddressInfo;
		const handle = connectBrowserRuntime(
			{ host: address.address, port: address.port },
			{
				execute: async (command, signal) => {
					executed.push(command.requestId);
					if (command.requestId === "blocked") {
						await new Promise<void>((_, reject) => {
							signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
						});
					}
					return { requestId: command.requestId };
				},
			},
		);
		handles.push(handle);
		await vi.waitFor(() => expect(handle.state.connected).toBe(true));

		serverSocket!.write(
			[
				{ type: "command", requestId: "blocked", sessionId: "s1", action: "wait" },
				{ type: "command", requestId: "queued", sessionId: "s1", action: "click" },
				{ type: "command", requestId: "independent", sessionId: "s2", action: "snapshot" },
			]
				.map((message) => JSON.stringify(message))
				.join("\n") + "\n",
		);
		await vi.waitFor(() => expect(executed).toContain("independent"));
		expect(executed).not.toContain("queued");

		serverSocket!.end();
		for (const requestId of ["blocked", "queued"] as const) {
			await vi.waitFor(() =>
				expect(messages).toContainEqual({
					type: "result",
					requestId,
					ok: false,
					error: { code: "BROWSER_COMMAND_CANCELED", message: "Browser runtime link closed" },
				}),
			);
		}
		expect(
			messages.filter(
				(message) =>
					message.type === "result" &&
					message.requestId === "blocked" &&
					message.ok === false &&
					(message.error as { code?: string })?.code === "BROWSER_COMMAND_CANCELED",
			),
		).toHaveLength(1);
		await vi.waitFor(() => expect(handle.state.connected).toBe(false));
		await vi.waitFor(() => expect(handle.state.connected).toBe(true));
		expect(executed).not.toContain("queued");
	});

	it("tells execute when a queued command arrived, not when its turn came", async () => {
		let serverSocket: net.Socket | null = null;
		const seen: Array<{ id: string; receivedAt?: number; startedAt: number }> = [];
		const server = net.createServer((socket) => {
			serverSocket = socket;
			ackHello(socket);
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address() as net.AddressInfo;
		const handle = connectBrowserRuntime(
			{ host: address.address, port: address.port },
			{
				execute: async (command, _signal, context) => {
					seen.push({ id: command.requestId, receivedAt: context?.receivedAt, startedAt: Date.now() });
					if (command.requestId === "first") await new Promise((resolve) => setTimeout(resolve, 120));
					return {};
				},
			},
		);
		handles.push(handle);
		await vi.waitFor(() => expect(handle.state.connected).toBe(true));
		serverSocket!.write(
			[
				{ type: "command", requestId: "first", sessionId: "s1", action: "run" },
				{ type: "command", requestId: "queued", sessionId: "s1", action: "click" },
			]
				.map((message) => JSON.stringify(message))
				.join("\n") + "\n",
		);
		await vi.waitFor(() => expect(seen.map((entry) => entry.id)).toEqual(["first", "queued"]));
		const queued = seen[1]!;
		expect(queued.receivedAt).toBeTypeOf("number");
		expect(queued.startedAt - queued.receivedAt!).toBeGreaterThanOrEqual(80);
	});

	it("returns structured cancellation errors before disposing the link", async () => {
		let serverSocket: net.Socket | null = null;
		const messages: Array<Record<string, unknown>> = [];
		const executed: string[] = [];
		const server = net.createServer((socket) => {
			serverSocket = socket;
			ackHello(socket);
			let inbound = "";
			socket.on("data", (chunk) => {
				inbound += chunk.toString("utf8");
				const lines = inbound.split("\n");
				inbound = lines.pop() ?? "";
				for (const line of lines) if (line) messages.push(JSON.parse(line));
			});
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address() as net.AddressInfo;
		const handle = connectBrowserRuntime(
			{ host: address.address, port: address.port },
			{
				execute: async (command, signal) => {
					executed.push(command.requestId);
					if (command.requestId === "blocked") {
						await new Promise<void>((_, reject) => {
							signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
						});
					}
					return { requestId: command.requestId };
				},
			},
		);
		handles.push(handle);
		await vi.waitFor(() => expect(handle.state.connected).toBe(true));

		serverSocket!.write(
			[
				{ type: "command", requestId: "blocked", sessionId: "s1", action: "wait" },
				{ type: "command", requestId: "queued", sessionId: "s1", action: "click" },
			]
				.map((message) => JSON.stringify(message))
				.join("\n") + "\n",
		);
		await vi.waitFor(() => expect(executed).toContain("blocked"));

		handle.dispose();
		for (const requestId of ["blocked", "queued"] as const) {
			await vi.waitFor(() =>
				expect(messages).toContainEqual({
					type: "result",
					requestId,
					ok: false,
					error: { code: "BROWSER_COMMAND_CANCELED", message: "Browser runtime link closed" },
				}),
			);
		}
		expect(
			messages.filter(
				(message) =>
					message.type === "result" &&
					message.requestId === "blocked" &&
					message.ok === false &&
					(message.error as { code?: string })?.code === "BROWSER_COMMAND_CANCELED",
			),
		).toHaveLength(1);
	});

	it("returns structured cancellation errors for daemon-initiated cancel frames", async () => {
		let serverSocket: net.Socket | null = null;
		let inbound = "";
		const messages: unknown[] = [];
		const execute = vi.fn(async (_command, signal) => {
			await new Promise<void>((_, reject) => {
				signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
		});
		const server = net.createServer((socket) => {
			serverSocket = socket;
			ackHello(socket);
			socket.on("data", (chunk) => {
				inbound += chunk.toString("utf8");
				const lines = inbound.split("\n");
				inbound = lines.pop() ?? "";
				for (const line of lines) if (line) messages.push(JSON.parse(line));
			});
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address() as net.AddressInfo;
		const handle = connectBrowserRuntime({ host: address.address, port: address.port }, { execute });
		handles.push(handle);
		await vi.waitFor(() => expect(handle.state.connected).toBe(true));

		serverSocket!.write(`${JSON.stringify({ type: "command", requestId: "r3", sessionId: "s1", action: "wait" })}\n`);
		await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
		serverSocket!.write(`${JSON.stringify({ type: "cancel", requestId: "r3" })}\n`);
		await vi.waitFor(() =>
			expect(messages).toContainEqual({
				type: "result",
				requestId: "r3",
				ok: false,
				error: { code: "BROWSER_COMMAND_CANCELED", message: "Browser runtime link closed" },
			}),
		);
	});

	it("stops on hello-rejected, reports it once, and never redials with the refused token (#6466)", async () => {
		useBackoffTimers();
		let connections = 0;
		const address = await listen(
			net.createServer((socket) => {
				connections += 1;
				// The broker's answer to a stale token: an explicit refusal, then close.
				socket.once("data", () => {
					socket.end(
						`${JSON.stringify({
							type: "hello-rejected",
							error: { code: "BROWSER_RUNTIME_TOKEN_REJECTED", message: "token mismatch" },
						})}\n`,
					);
				});
			}),
		);
		const states: BrowserRuntimeState[] = [];
		const logs: string[] = [];
		const handle = connectBrowserRuntime(address, {
			execute: async () => ({}),
			token: "stale-token",
			log: (message) => logs.push(message),
			onStateChange: (state) => states.push(state),
		});
		handles.push(handle);
		await until(() => handle.state.rejected, "hello-rejected");
		await vi.advanceTimersByTimeAsync(60_000);
		await new Promise((resolve) => setImmediate(resolve));

		// Before the fix every refused attempt reported connected and redialed every 200 ms.
		expect(connections).toBe(1);
		// The daemon's reason reaches the Browser panel, which names a cause only for
		// a code that identifies one.
		expect(states).toEqual([CONNECTING, { ...REJECTED, rejectionCode: "BROWSER_RUNTIME_TOKEN_REJECTED" }]);
		expect(logs.filter((line) => line.includes("connected"))).toEqual([]);
		expect(logs.filter((line) => line.includes("refused"))).toEqual([
			expect.stringContaining("BROWSER_RUNTIME_TOKEN_REJECTED: token mismatch"),
		]);
	});

	it("backs off without claiming a refusal when the link closes before the daemon answers", async () => {
		useBackoffTimers();
		let connections = 0;
		// A transport failure mid-handshake, or an older daemon closing on a hello it refused.
		const address = await listen(
			net.createServer((socket) => {
				connections += 1;
				socket.once("data", () => socket.destroy());
			}),
		);
		const states: BrowserRuntimeState[] = [];
		const logs: string[] = [];
		const handle = connectBrowserRuntime(address, {
			execute: async () => ({}),
			log: (message) => logs.push(message),
			onStateChange: (state) => states.push(state),
		});
		handles.push(handle);
		// A close has been handled once its redial is scheduled.
		await until(() => connections === 1 && vi.getTimerCount() === 1, "the first close");

		// Each close doubles the wait to the 2 s cap; nothing resets it.
		for (const [delay, attempt] of [[200, 2], [400, 3], [800, 4], [1_600, 5], [2_000, 6], [2_000, 7]] as const) {
			await vi.advanceTimersByTimeAsync(delay - 1);
			expect(connections).toBe(attempt - 1);
			await vi.advanceTimersByTimeAsync(1);
			await until(() => connections === attempt && vi.getTimerCount() === 1, `attempt ${attempt}`);
		}
		expect(states).toEqual([CONNECTING, DISCONNECTED]);
		expect(logs.filter((line) => line.includes("closed before the daemon answered"))).toHaveLength(1);
	});

	it("reports an unrecoverable reason so an adopted daemon can be replaced", async () => {
		useBackoffTimers();
		const reasons: string[] = [];
		const address = await listen(
			net.createServer((socket) => {
				socket.once("data", () => {
					socket.end(
						`${JSON.stringify({
							type: "hello-rejected",
							error: { code: "BROWSER_RUNTIME_TOKEN_REJECTED", message: "token mismatch" },
						})}\n`,
					);
				});
			}),
		);
		const handle = connectBrowserRuntime(address, {
			execute: async () => ({}),
			token: "stale-token",
			onHandshakeRejected: (reason) => reasons.push(reason),
		});
		handles.push(handle);
		await until(() => handle.state.rejected, "hello-rejected");

		// browserRuntimeRecoveryDecision retires a daemon only for this reason; a
		// protocol mismatch keeps the broker's code and waits for an upgrade.
		expect(reasons).toEqual(["invalid-token"]);
	});

	it("reports a link the daemon dropped before accepting it, but not an ordinary disconnect", async () => {
		useBackoffTimers();
		const silentReasons: string[] = [];
		// How a daemon predating hello-rejected refuses a stale token: it closes.
		const silent = await listen(
			net.createServer((socket) => {
				socket.once("data", () => socket.destroy());
			}),
		);
		const silentHandle = connectBrowserRuntime(silent, {
			execute: async () => ({}),
			onHandshakeRejected: (reason) => silentReasons.push(reason),
		});
		handles.push(silentHandle);
		await until(() => silentReasons.length > 0, "the silent refusal");
		expect(silentReasons).toEqual([HANDSHAKE_CLOSED_BEFORE_ACCEPT]);

		const acceptedReasons: string[] = [];
		let serverSocket: net.Socket | null = null;
		const accepted = await listen(
			net.createServer((socket) => {
				serverSocket = socket;
				ackHello(socket);
			}),
		);
		const acceptedHandle = connectBrowserRuntime(accepted, {
			execute: async () => ({}),
			onHandshakeRejected: (reason) => acceptedReasons.push(reason),
		});
		handles.push(acceptedHandle);
		await until(() => acceptedHandle.state.connected, "the accepted handshake");
		serverSocket!.destroy();
		await until(() => acceptedHandle.state.connecting, "the redial after the drop");

		// A daemon restart after a working link must not be retired as a refusal.
		expect(acceptedReasons).toEqual([]);
	});

	it("does not report a refusal while the daemon is unreachable", async () => {
		const closed = net.createServer();
		const address = await listen(closed);
		servers.splice(servers.indexOf(closed), 1);
		await new Promise<void>((resolve) => closed.close(() => resolve()));
		const states: BrowserRuntimeState[] = [];
		const reasons: string[] = [];
		const handle = connectBrowserRuntime(address, {
			execute: async () => ({}),
			onStateChange: (state) => states.push(state),
			onHandshakeRejected: (reason) => reasons.push(reason),
		});
		handles.push(handle);

		await vi.waitFor(() => expect(states).toEqual([CONNECTING, DISCONNECTED]));
		expect(handle.state.rejected).toBe(false);
		expect(reasons).toEqual([]);
	});

	it("retries a failed redial without reporting a legacy handshake refusal", async () => {
		let serverSocket: net.Socket | null = null;
		const server = net.createServer((socket) => {
			serverSocket = socket;
			ackHello(socket);
		});
		const address = await listen(server);
		const reasons: string[] = [];
		const logs: string[] = [];
		const handle = connectBrowserRuntime(address, {
			execute: async () => ({}),
			log: (message) => logs.push(message),
			onHandshakeRejected: (reason) => reasons.push(reason),
		});
		handles.push(handle);
		await until(() => handle.state.connected, "the accepted handshake");
		const closed = new Promise<void>((resolve) => server.close(() => resolve()));
		serverSocket!.destroy();
		await closed;
		await until(() => logs.some((message) => message.includes("ECONNREFUSED")), "the failed redial");
		await until(() => !handle.state.connecting, "the failed redial teardown");

		expect(reasons).toEqual([]);
		expect(handle.state.rejected).toBe(false);
	});

	it("accepts an older daemon, which never sends hello-ok, on its first command", async () => {
		const execute = vi.fn(async () => ({}));
		const address = await listen(
			net.createServer((socket) => {
				socket.once("data", () =>
					socket.write(`${JSON.stringify({ type: "command", requestId: "r1", sessionId: "s1", action: "snapshot" })}\n`),
				);
			}),
		);
		const handle = connectBrowserRuntime(address, { execute });
		handles.push(handle);

		await vi.waitFor(() => expect(handle.state).toEqual(CONNECTED));
		await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
	});

	it("multiplexes v4 approval-check / approval-reply with ping/pong while a command runs", async () => {
		let serverSocket: net.Socket | null = null;
		const received: Array<Record<string, unknown>> = [];
		let inbound = "";
		const address = await listen(
			net.createServer((socket) => {
				serverSocket = socket;
				ackHello(socket);
				socket.on("data", (chunk) => {
					inbound += chunk.toString("utf8");
					const lines = inbound.split("\n");
					inbound = lines.pop() ?? "";
					for (const line of lines) {
						if (!line.trim()) continue;
						const parsed = JSON.parse(line) as Record<string, unknown>;
						received.push(parsed);
						if (parsed.type === "approval-check") {
							// A ping while approval is pending confirms out-of-band pongs keep flowing.
							socket.write(`${JSON.stringify({ type: "ping" })}\n`);
							socket.write(
								`${JSON.stringify({
									type: "approval-reply",
									checkId: parsed.checkId,
									approved: false,
									needImage: true,
									code: "BROWSER_ACTION_DENIED",
									reason: "denied",
								})}\n`,
							);
						}
					}
				});
			}),
		);

		const handle = connectBrowserRuntime(address, {
			execute: async (_command, signal, context) => {
				expect(context?.requestApproval).toBeTypeOf("function");
				const reply = await context!.requestApproval(
					{
						site: "https://shop.example",
						url: "https://shop.example/checkout",
						action: 'Click "Pay now" on shop.example',
						category: "payment",
						reason: "It reads like a payment.",
						element: 'button "Pay now"',
						image: "crop-b64",
					},
					signal,
				);
				// Unknown reply fields such as a stale needImage are dropped.
				expect(reply).toEqual({ approved: false, code: "BROWSER_ACTION_DENIED", reason: "denied" });
				return { ok: true };
			},
		});
		handles.push(handle);
		await until(() => handle.state.connected, "connected");

		serverSocket!.write(
			`${JSON.stringify({ type: "command", requestId: "run-1", sessionId: "s1", action: "run", args: { code: "1" } })}\n`,
		);

		await vi.waitFor(() =>
			expect(received).toContainEqual({
				type: "result",
				requestId: "run-1",
				ok: true,
				result: { ok: true },
			}),
		);
		expect(received).toContainEqual({ type: "pong" });
		const checks = received.filter((m) => m.type === "approval-check");
		expect(checks).toHaveLength(1);
		expect(checks[0]).toMatchObject({
			requestId: "run-1",
			sessionId: "s1",
			site: "https://shop.example",
			category: "payment",
			element: 'button "Pay now"',
			image: "crop-b64",
		});
	});

	it("rejects pending approval-check requests on cancel and disconnect", async () => {
		let serverSocket: net.Socket | null = null;
		const received: Array<Record<string, unknown>> = [];
		let inbound = "";
		const address = await listen(
			net.createServer((socket) => {
				serverSocket = socket;
				ackHello(socket);
				socket.on("data", (chunk) => {
					inbound += chunk.toString("utf8");
					const lines = inbound.split("\n");
					inbound = lines.pop() ?? "";
					for (const line of lines) {
						if (line.trim()) received.push(JSON.parse(line) as Record<string, unknown>);
					}
				});
			}),
		);

		let cancelErr: unknown;
		let disconnectErr: unknown;
		const handle = connectBrowserRuntime(address, {
			execute: async (command, signal, context) => {
				try {
					await context!.requestApproval(
						{ category: "script", action: "Send POST request to example.com", url: "https://example.com" },
						signal,
					);
				} catch (error) {
					if (command.requestId === "run-cancel") cancelErr = error;
					else disconnectErr = error;
					throw error;
				}
				return {};
			},
		});
		handles.push(handle);
		await until(() => handle.state.connected, "connected");

		serverSocket!.write(
			`${JSON.stringify({ type: "command", requestId: "run-cancel", sessionId: "s1", action: "run", args: {} })}\n`,
		);
		await vi.waitFor(() => expect(received.some((m) => m.type === "approval-check" && m.requestId === "run-cancel")).toBe(true));
		serverSocket!.write(`${JSON.stringify({ type: "cancel", requestId: "run-cancel" })}\n`);
		await vi.waitFor(() => expect((cancelErr as { code?: string })?.code).toBe("BROWSER_COMMAND_CANCELED"));

		serverSocket!.write(
			`${JSON.stringify({ type: "command", requestId: "run-drop", sessionId: "s1", action: "run", args: {} })}\n`,
		);
		await vi.waitFor(() => expect(received.some((m) => m.type === "approval-check" && m.requestId === "run-drop")).toBe(true));
		serverSocket!.destroy();
		await vi.waitFor(() => expect((disconnectErr as { code?: string })?.code).toBe("BROWSER_COMMAND_CANCELED"));
	});
});
