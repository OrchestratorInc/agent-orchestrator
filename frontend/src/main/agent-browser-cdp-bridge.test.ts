import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
	AgentBrowserCDPBridge,
	type AgentBrowserDebugger,
	type AgentBrowserTarget,
} from "./agent-browser-cdp-bridge";

class FakeDebugger extends EventEmitter implements AgentBrowserDebugger {
	attached = false;
	readonly sendCommand = vi.fn(async (method: string, params?: Record<string, unknown>, sessionId?: string) => ({
		method,
		params,
		...(sessionId ? { sessionId } : {}),
	}));

	attach(): void {
		this.attached = true;
	}

	detach(): void {
		this.attached = false;
		this.emit("detach");
	}

	isAttached(): boolean {
		return this.attached;
	}
}

describe("worker-scoped agent-browser CDP bridge", () => {
	it("announces external target changes once without letting enumeration suppress discovery", async () => {
		const target = { id: "t1", url: "https://first.example/", title: "First", debugger: new FakeDebugger() };
		const targets: AgentBrowserTarget[] = [target];
		const bridge = new AgentBrowserCDPBridge({
			listTargets: () => targets,
			createTarget: async () => target,
			activateTarget: () => undefined,
			closeTarget: () => undefined,
		});
		const socket = await connect(await bridge.start());
		const events = recordLifecycle(socket);
		try {
			await rpc(socket, 1, "Target.getTargets");
			await rpc(socket, 2, "Target.setDiscoverTargets", { discover: true });
			bridge.reconcileTargets();
			const popup = { id: "t2", url: "about:blank", title: "", debugger: new FakeDebugger() };
			targets.push(popup);
			await rpc(socket, 3, "Target.getTargets");
			bridge.reconcileTargets();
			popup.url = "https://popup.example/";
			popup.title = "Popup";
			bridge.reconcileTargets();
			bridge.reconcileTargets();
			targets.pop();
			bridge.reconcileTargets();
			bridge.reconcileTargets();
			await rpc(socket, 4, "Browser.getVersion");
			expect(events).toMatchObject([
				{ method: "Target.targetCreated", params: { targetInfo: { targetId: "t1", title: "First" } } },
				{ method: "Target.targetCreated", params: { targetInfo: { targetId: "t2", title: "", url: "about:blank" } } },
				{ method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "t2", title: "Popup", url: "https://popup.example/" } } },
				{ method: "Target.targetDestroyed", params: { targetId: "t2" } },
			]);
			const outsideWorker = await rpc(socket, 5, "Target.attachToTarget", { targetId: "sibling-worker-tab" });
			expect(outsideWorker.error?.message).toBe("Target is outside this worker");
		} finally {
			socket.close();
			await bridge.close();
		}
	});

	it("broadcasts create and close only to discovering clients with independent discovery epochs", async () => {
		const first = { id: "t1", url: "https://first.example/", title: "First", debugger: new FakeDebugger() };
		const targets: AgentBrowserTarget[] = [first];
		const bridge = new AgentBrowserCDPBridge({
			listTargets: () => targets,
			createTarget: async (url) => {
				const popup = { id: "t2", url, title: "Popup", debugger: new FakeDebugger() };
				targets.push(popup);
				return popup;
			},
			activateTarget: () => undefined,
			closeTarget: (id) => {
				const index = targets.findIndex((target) => target.id === id);
				if (index >= 0) targets.splice(index, 1);
			},
		});
		const endpoint = await bridge.start();
		const firstClient = await connect(endpoint);
		const secondClient = await connect(endpoint);
		const firstEvents = recordLifecycle(firstClient);
		const secondEvents = recordLifecycle(secondClient);
		try {
			await rpc(firstClient, 1, "Target.setDiscoverTargets", { discover: true });
			await rpc(secondClient, 2, "Target.createTarget", { url: "https://popup.example/" });
			bridge.reconcileTargets();
			await rpc(firstClient, 3, "Target.setDiscoverTargets", { discover: false });
			await rpc(secondClient, 4, "Target.setDiscoverTargets", { discover: true });
			first.title = "First changed";
			bridge.reconcileTargets();
			await rpc(firstClient, 5, "Target.setDiscoverTargets", { discover: true });
			await rpc(secondClient, 6, "Target.closeTarget", { targetId: "t2" });
			bridge.reconcileTargets();
			await rpc(firstClient, 7, "Browser.getVersion");
			await rpc(secondClient, 8, "Browser.getVersion");
			expect(firstEvents).toMatchObject([
				{ method: "Target.targetCreated", params: { targetInfo: { targetId: "t1", title: "First" } } },
				{ method: "Target.targetCreated", params: { targetInfo: { targetId: "t2" } } },
				{ method: "Target.targetCreated", params: { targetInfo: { targetId: "t1", title: "First changed" } } },
				{ method: "Target.targetCreated", params: { targetInfo: { targetId: "t2" } } },
				{ method: "Target.targetDestroyed", params: { targetId: "t2" } },
			]);
			expect(secondEvents).toMatchObject([
				{ method: "Target.targetCreated", params: { targetInfo: { targetId: "t1", title: "First" } } },
				{ method: "Target.targetCreated", params: { targetInfo: { targetId: "t2" } } },
				{ method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "t1", title: "First changed" } } },
				{ method: "Target.targetDestroyed", params: { targetId: "t2" } },
			]);
		} finally {
			firstClient.close();
			secondClient.close();
			await bridge.close();
		}
	});

	it.each([false, true])("expires undiscovered target attachments while preserving external debugger ownership (%s)", async (alreadyAttached) => {
		const debug = new FakeDebugger();
		debug.attached = alreadyAttached;
		const target = { id: "t1", url: "https://first.example/", title: "First", debugger: debug };
		const targets: AgentBrowserTarget[] = [target];
		const bridge = new AgentBrowserCDPBridge({
			listTargets: () => targets,
			createTarget: async () => target,
			activateTarget: () => undefined,
			closeTarget: () => undefined,
		});
		const socket = await connect(await bridge.start());
		try {
			const attached = await rpc(socket, 1, "Target.attachToTarget", { targetId: "t1", flatten: true });
			const result = attached.result;
			if (!result || typeof result !== "object" || !("sessionId" in result) || typeof result.sessionId !== "string") {
				throw new Error("Expected a target session");
			}
			expect(await rpc(socket, 2, "Runtime.enable", {}, result.sessionId)).toMatchObject({ result: { method: "Runtime.enable" } });
			targets.pop();
			bridge.reconcileTargets();
			expect(await rpc(socket, 3, "Runtime.enable", {}, result.sessionId)).toMatchObject({
				error: { message: "Unknown or expired target session" },
			});
			expect(debug.attached).toBe(alreadyAttached);
			expect(await rpc(socket, 4, "Browser.getVersion")).toMatchObject({ result: { protocolVersion: "1.3" } });
		} finally {
			socket.close();
			await bridge.close();
		}
	});

	it("exposes only provider targets and forwards flattened target commands", async () => {
		const debug = new FakeDebugger();
		const targets: AgentBrowserTarget[] = [
			{ id: "t1", url: "http://localhost:5173/", title: "AO fixture", debugger: debug },
		];
		const provider = {
			listTargets: () => targets,
			createTarget: vi.fn(async () => targets[0]),
			activateTarget: vi.fn(),
			closeTarget: vi.fn(),
		};
		const bridge = new AgentBrowserCDPBridge(provider);
		const endpoint = await bridge.start();
		const socket = await connect(endpoint);

		try {
			const listed = await rpc(socket, 1, "Target.getTargets");
			expect(listed.result).toEqual({
				targetInfos: [
					expect.objectContaining({
						targetId: "t1",
						type: "page",
						url: "http://localhost:5173/",
					}),
				],
			});

			const attached = await rpc(socket, 2, "Target.attachToTarget", { targetId: "t1", flatten: true });
			const sessionId = (attached.result as { sessionId: string }).sessionId;
			expect(sessionId).toMatch(/^ao-/);

			const forwarded = await rpc(socket, 3, "Runtime.evaluate", { expression: "document.title" }, sessionId);
			expect(forwarded.result).toEqual({
				method: "Runtime.evaluate",
				params: { expression: "document.title" },
			});
			expect(debug.sendCommand).toHaveBeenCalledWith("Runtime.evaluate", {
				expression: "document.title",
			});
			const blockedNavigation = await rpc(
				socket,
				31,
				"Page.navigate",
				{ url: "file:///tmp/outside-policy" },
				sessionId,
			);
			expect(blockedNavigation.error?.message).toContain("Navigation scheme is not permitted");

			const sibling = await rpc(socket, 4, "Target.attachToTarget", { targetId: "other-worker" });
			expect(sibling.error?.message).toContain("outside this worker");

			const close = await rpc(socket, 5, "Browser.close");
			expect(close.error?.message).toContain("not permitted");
		} finally {
			socket.close();
			await bridge.close();
		}
	});

	it("keeps one physical debugger attached while restricted clients share a target", async () => {
		const debug = new FakeDebugger();
		const targets: AgentBrowserTarget[] = [
			{ id: "t1", url: "http://localhost:5173/", title: "AO fixture", debugger: debug },
		];
		const provider = {
			listTargets: () => targets,
			createTarget: vi.fn(async () => targets[0]),
			activateTarget: vi.fn(),
			closeTarget: vi.fn(),
		};
		const bridge = new AgentBrowserCDPBridge(provider);
		const endpoint = await bridge.start();
		const agentSocket = await connect(endpoint);
		const siblingSocket = await connect(endpoint);

		try {
			const agentAttach = await rpc(agentSocket, 1, "Target.attachToTarget", { targetId: "t1", flatten: true });
			const siblingAttach = await rpc(siblingSocket, 2, "Target.attachToTarget", { targetId: "t1", flatten: true });
			const agentSession = (agentAttach.result as { sessionId: string }).sessionId;
			const siblingSession = (siblingAttach.result as { sessionId: string }).sessionId;
			expect(agentSession).toMatch(/^ao-/);
			expect(siblingSession).toMatch(/^ao-/);
			expect(debug.attached).toBe(true);
			await expectRPCResult(agentSocket, 3, "Runtime.enable", {}, agentSession);
			await expectRPCResult(siblingSocket, 4, "Runtime.enable", {}, siblingSession);

			agentSocket.close();
			await waitFor(() => expect(debug.attached).toBe(true));
			await expectRPCResult(siblingSocket, 5, "Runtime.enable", {}, siblingSession);

			siblingSocket.close();
			await waitFor(() => expect(debug.attached).toBe(false));
		} finally {
			siblingSocket.close();
			agentSocket.close();
			await bridge.close();
		}
	});

	it("routes flattened cross-origin iframe sessions only through their owning target connection", async () => {
		const firstDebug = new FakeDebugger();
		const secondDebug = new FakeDebugger();
		const targets: AgentBrowserTarget[] = [
			{ id: "t1", url: "https://first.example/", title: "First", debugger: firstDebug },
			{ id: "t2", url: "https://second.example/", title: "Second", debugger: secondDebug },
		];
		const bridge = new AgentBrowserCDPBridge({
			listTargets: () => targets,
			createTarget: vi.fn(async () => targets[0]),
			activateTarget: vi.fn(),
			closeTarget: vi.fn(),
		});
		const endpoint = await bridge.start();
		const owner = await connect(endpoint);
		const sibling = await connect(endpoint);

		try {
			const ownerAttach = await rpc(owner, 1, "Target.attachToTarget", { targetId: "t1", flatten: true });
			const ownerSessionId = (ownerAttach.result as { sessionId: string }).sessionId;
			await rpc(sibling, 2, "Target.attachToTarget", { targetId: "t2", flatten: true });

			const attachedEvent = nextCDPEvent(owner, "Target.attachedToTarget");
			firstDebug.emit(
				"message",
				{},
				"Target.attachedToTarget",
				{
					sessionId: "chromium-oopif-session",
					targetInfo: { targetId: "oopif-1", type: "iframe", url: "https://cross-origin.example/" },
					waitingForDebugger: false,
				},
			);
			expect(await attachedEvent).toMatchObject({ sessionId: ownerSessionId });

			const childEvent = nextCDPEvent(owner, "Runtime.executionContextCreated");
			firstDebug.emit(
				"message",
				{},
				"Runtime.executionContextCreated",
				{ context: { id: 7 } },
				"chromium-oopif-session",
			);
			expect(await childEvent).toMatchObject({ sessionId: "chromium-oopif-session" });

			const childCommand = await rpc(
				owner,
				3,
				"Runtime.evaluate",
				{ expression: "document.title" },
				"chromium-oopif-session",
			);
			expect(childCommand.error).toBeUndefined();
			expect(firstDebug.sendCommand).toHaveBeenCalledWith(
				"Runtime.evaluate",
				{ expression: "document.title" },
				"chromium-oopif-session",
			);

			const crossTab = await rpc(sibling, 4, "Runtime.enable", {}, "chromium-oopif-session");
			expect(crossTab.error?.message).toContain("Unknown or expired target session");

			const detachedEvent = nextCDPEvent(owner, "Target.detachedFromTarget");
			firstDebug.emit(
				"message",
				{},
				"Target.detachedFromTarget",
				{ sessionId: "chromium-oopif-session", targetId: "oopif-1" },
			);
			await detachedEvent;
			const expired = await rpc(owner, 5, "Runtime.enable", {}, "chromium-oopif-session");
			expect(expired.error?.message).toContain("Unknown or expired target session");
		} finally {
			owner.close();
			sibling.close();
			await bridge.close();
		}
	});

	it("fails a child-session command at once when its frame detaches before answering", async () => {
		const debug = new FakeDebugger();
		// Electron never settles a command for a child session that detached.
		debug.sendCommand.mockImplementation(async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
			if (sessionId === "chromium-ad-frame") return new Promise(() => undefined);
			return { method, params };
		});
		const targets: AgentBrowserTarget[] = [{ id: "t1", url: "https://example.com/", title: "Example", debugger: debug }];
		const bridge = new AgentBrowserCDPBridge({
			listTargets: () => targets,
			createTarget: vi.fn(async () => targets[0]),
			activateTarget: vi.fn(),
			closeTarget: vi.fn(),
		});
		const endpoint = await bridge.start();
		const socket = await connect(endpoint);

		try {
			const page = (await rpc(socket, 1, "Target.attachToTarget", { targetId: "t1", flatten: true })).result as {
				sessionId: string;
			};
			const attached = nextCDPEvent(socket, "Target.attachedToTarget");
			debug.emit("message", {}, "Target.attachedToTarget", {
				sessionId: "chromium-ad-frame",
				targetInfo: { targetId: "ad-frame", type: "iframe", url: "https://ads.example/" },
				waitingForDebugger: true,
			});
			await attached;

			const pending = rpc(socket, 2, "Runtime.enable", {}, "chromium-ad-frame");
			await waitFor(() => expect(debug.sendCommand).toHaveBeenCalledWith("Runtime.enable", {}, "chromium-ad-frame"));
			debug.emit("message", {}, "Target.detachedFromTarget", { sessionId: "chromium-ad-frame", targetId: "ad-frame" });

			const response = await pending;
			expect(response.error?.message).toBe("Target closed: CDP session chromium-ad-frame detached");
			// Page commands are unaffected.
			await expectRPCResult(socket, 3, "Runtime.evaluate", { expression: "1" }, page.sessionId);
		} finally {
			socket.close();
			await bridge.close();
		}
	});

	it("does not let a vanished frame hold up the next AO command", async () => {
		const debug = new FakeDebugger();
		const targets: AgentBrowserTarget[] = [{ id: "t1", url: "https://example.com/", title: "Example", debugger: debug }];
		const bridge = new AgentBrowserCDPBridge({
			listTargets: () => targets,
			createTarget: vi.fn(async () => targets[0]),
			activateTarget: vi.fn(),
			closeTarget: vi.fn(),
		});
		const endpoint = await bridge.start();
		const socket = await connect(endpoint);

		try {
			await bridge.beginCommand();
			await rpc(socket, 1, "Target.attachToTarget", { targetId: "t1", flatten: true });
			const attached = nextCDPEvent(socket, "Target.attachedToTarget");
			debug.emit("message", {}, "Target.attachedToTarget", {
				sessionId: "chromium-ad-frame",
				targetInfo: { targetId: "ad-frame", type: "iframe", url: "https://ads.example/" },
				waitingForDebugger: false,
			});
			await attached;
			await expectRPCResult(socket, 2, "Runtime.enable", {}, "chromium-ad-frame");
			await bridge.endCommand();

			// The frame is going away: re-enabling Runtime for it never answers.
			debug.sendCommand.mockImplementation(async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
				if (sessionId === "chromium-ad-frame") return new Promise(() => undefined);
				return { method, params };
			});
			const begun = bridge.beginCommand();
			await waitFor(() => expect(debug.sendCommand).toHaveBeenLastCalledWith("Runtime.enable", {}, "chromium-ad-frame"));
			debug.emit("message", {}, "Target.detachedFromTarget", { sessionId: "chromium-ad-frame", targetId: "ad-frame" });
			await begun;

			// The vanished frame is forgotten: the next quiet/wake cycle skips it.
			await bridge.endCommand();
			const calls = debug.sendCommand.mock.calls.length;
			await bridge.beginCommand();
			expect(debug.sendCommand.mock.calls.slice(calls).some(([, , sessionId]) => sessionId === "chromium-ad-frame")).toBe(false);
			await bridge.endCommand();
		} finally {
			socket.close();
			await bridge.close();
		}
	});

	it("skips a frame that detached while an earlier frame was waking", async () => {
		const debug = new FakeDebugger();
		const targets: AgentBrowserTarget[] = [{ id: "t1", url: "https://example.com/", title: "Example", debugger: debug }];
		const bridge = new AgentBrowserCDPBridge({
			listTargets: () => targets,
			createTarget: vi.fn(async () => targets[0]),
			activateTarget: vi.fn(),
			closeTarget: vi.fn(),
		});
		const endpoint = await bridge.start();
		const socket = await connect(endpoint);

		try {
			await bridge.beginCommand();
			await rpc(socket, 1, "Target.attachToTarget", { targetId: "t1", flatten: true });
			for (const frame of ["chromium-frame-a", "chromium-frame-b"]) {
				const attached = nextCDPEvent(socket, "Target.attachedToTarget");
				debug.emit("message", {}, "Target.attachedToTarget", {
					sessionId: frame,
					targetInfo: { targetId: frame, type: "iframe", url: "https://ads.example/" },
					waitingForDebugger: false,
				});
				await attached;
			}
			await expectRPCResult(socket, 2, "Runtime.enable", {}, "chromium-frame-a");
			await expectRPCResult(socket, 3, "Runtime.enable", {}, "chromium-frame-b");
			await bridge.endCommand();

			// Both frames are going away: a command for either never answers.
			debug.sendCommand.mockImplementation(async (method: string, params?: Record<string, unknown>, sessionId?: string) => {
				if (sessionId?.startsWith("chromium-frame-")) return new Promise(() => undefined);
				return { method, params };
			});
			const before = debug.sendCommand.mock.calls.length;
			const begun = bridge.beginCommand();
			await waitFor(() => expect(debug.sendCommand).toHaveBeenLastCalledWith("Runtime.enable", {}, "chromium-frame-a"));
			// B detaches first, while A's enable is pending; then A detaches.
			debug.emit("message", {}, "Target.detachedFromTarget", { sessionId: "chromium-frame-b", targetId: "chromium-frame-b" });
			debug.emit("message", {}, "Target.detachedFromTarget", { sessionId: "chromium-frame-a", targetId: "chromium-frame-a" });

			const settled = await Promise.race([begun.then(() => "settled"), new Promise((resolve) => setTimeout(() => resolve("hung"), 500))]);
			expect(settled).toBe("settled");
			expect(debug.sendCommand.mock.calls.slice(before).some(([, , sessionId]) => sessionId === "chromium-frame-b")).toBe(false);
			await bridge.endCommand();
		} finally {
			socket.close();
			await bridge.close();
		}
	});

	it("does not elevate an agent connection through forged query parameters", async () => {
		const debug = new FakeDebugger();
		const target: AgentBrowserTarget = {
			id: "t1",
			url: "http://localhost:5173/",
			title: "AO fixture",
			debugger: debug,
		};
		const bridge = new AgentBrowserCDPBridge({
			listTargets: () => [target],
			createTarget: vi.fn(async () => target),
			activateTarget: vi.fn(),
			closeTarget: vi.fn(),
		});
		const endpoint = await bridge.start();
		const forged = await connect(`${endpoint}?target=t1&client=devtools`);

		try {
			const attached = await rpc(forged, 1, "Target.attachToTarget", { targetId: "t1", flatten: true });
			const sessionId = (attached.result as { sessionId: string }).sessionId;
			const blocked = await rpc(forged, 2, "Page.navigate", { url: "file:///tmp/forged" }, sessionId);
			expect(blocked.error?.message).toContain("Navigation scheme is not permitted");
		} finally {
			forged.close();
			await bridge.close();
		}
	});

	it("does not serialize independent target protocol requests", async () => {
		const debug = new FakeDebugger();
		let releaseSlow: (() => void) | undefined;
		debug.sendCommand.mockImplementation((method: string) => {
			if (method !== "Runtime.enable") return Promise.resolve({ method, params: undefined });
			return new Promise((resolve) => {
				releaseSlow = () => resolve({ method, params: undefined });
			});
		});
		const target: AgentBrowserTarget = {
			id: "t1",
			url: "http://localhost:5173/",
			title: "AO fixture",
			debugger: debug,
		};
		const bridge = new AgentBrowserCDPBridge({
			listTargets: () => [target],
			createTarget: vi.fn(async () => target),
			activateTarget: vi.fn(),
			closeTarget: vi.fn(),
		});
		const endpoint = await bridge.start();
		const socket = await connect(endpoint);

		try {
			const attached = await rpc(socket, 1, "Target.attachToTarget", { targetId: "t1", flatten: true });
			const sessionId = (attached.result as { sessionId: string }).sessionId;
			const slow = rpc(socket, 2, "Runtime.enable", {}, sessionId);
			const fast = rpc(socket, 3, "Page.enable", {}, sessionId);
			await expect(
				Promise.race([
					fast,
					new Promise((_, reject) => setTimeout(() => reject(new Error("fast CDP request was serialized")), 500)),
				]),
			).resolves.toMatchObject({ id: 3, result: { method: "Page.enable" } });
			releaseSlow?.();
			await expect(slow).resolves.toMatchObject({ id: 2 });
		} finally {
			releaseSlow?.();
			socket.close();
			await bridge.close();
		}
	});

	it("turns Runtime off between AO commands and back on for the next one", async () => {
		const debug = new FakeDebugger();
		const targets: AgentBrowserTarget[] = [
			{ id: "t1", url: "https://example.com/", title: "Example", debugger: debug },
		];
		const provider = {
			listTargets: () => targets,
			createTarget: vi.fn(async () => targets[0]),
			activateTarget: vi.fn(),
			closeTarget: vi.fn(),
		};
		const bridge = new AgentBrowserCDPBridge(provider);
		const endpoint = await bridge.start();
		const socket = await connect(endpoint);
		const methods = () => debug.sendCommand.mock.calls.map(([method]) => method);

		try {
			await bridge.beginCommand();
			const attached = await rpc(socket, 1, "Target.attachToTarget", { targetId: "t1", flatten: true });
			const sessionId = (attached.result as { sessionId: string }).sessionId;
			await expectRPCResult(socket, 2, "Runtime.enable", {}, sessionId);
			await bridge.endCommand();
			expect(methods()).toEqual(["Runtime.enable", "Runtime.disable"]);

			const cleared = nextCDPEvent(socket, "Runtime.executionContextsCleared");
			await bridge.beginCommand();
			await expect(cleared).resolves.toMatchObject({ sessionId });
			expect(methods()).toEqual(["Runtime.enable", "Runtime.disable", "Runtime.enable"]);

			// Nested commands keep Runtime on until the last one ends.
			await bridge.beginCommand();
			await bridge.endCommand();
			expect(methods().at(-1)).toBe("Runtime.enable");
			await bridge.endCommand();
			expect(methods().at(-1)).toBe("Runtime.disable");

			// A client command that arrives while quiet wakes Runtime first.
			await expectRPCResult(socket, 3, "Runtime.evaluate", { expression: "1" }, sessionId);
			expect(methods().slice(-2)).toEqual(["Runtime.enable", "Runtime.evaluate"]);
		} finally {
			socket.close();
			await bridge.close();
		}
	});

	it("goes quiet again after client traffic between AO commands", async () => {
		const debug = new FakeDebugger();
		const targets: AgentBrowserTarget[] = [
			{ id: "t1", url: "https://example.com/", title: "Example", debugger: debug },
		];
		const provider = {
			listTargets: () => targets,
			createTarget: vi.fn(async () => targets[0]),
			activateTarget: vi.fn(),
			closeTarget: vi.fn(),
		};
		const bridge = new AgentBrowserCDPBridge(provider);
		const endpoint = await bridge.start();
		const socket = await connect(endpoint);
		const methods = () => debug.sendCommand.mock.calls.map(([method]) => method);

		try {
			await bridge.beginCommand();
			const attached = await rpc(socket, 1, "Target.attachToTarget", { targetId: "t1", flatten: true });
			const sessionId = (attached.result as { sessionId: string }).sessionId;
			await expectRPCResult(socket, 2, "Runtime.enable", {}, sessionId);
			await bridge.endCommand();

			// A background command wakes Runtime, which must not stay on.
			await expectRPCResult(socket, 3, "Runtime.evaluate", { expression: "1" }, sessionId);
			await waitFor(() => expect(methods().at(-1)).toBe("Runtime.disable"));

			// A client enabling Runtime while idle, as for a new popup, goes quiet too.
			await expectRPCResult(socket, 4, "Runtime.disable", {}, sessionId);
			await expectRPCResult(socket, 5, "Runtime.enable", {}, sessionId);
			expect(methods().at(-1)).toBe("Runtime.enable");
			await waitFor(() => expect(methods().at(-1)).toBe("Runtime.disable"));

			// A running command is never interrupted by the idle timer.
			await bridge.beginCommand();
			await expectRPCResult(socket, 6, "Runtime.evaluate", { expression: "2" }, sessionId);
			await new Promise((resolve) => setTimeout(resolve, 400));
			expect(methods().at(-1)).toBe("Runtime.evaluate");
			await bridge.endCommand();
			expect(methods().at(-1)).toBe("Runtime.disable");
		} finally {
			socket.close();
			await bridge.close();
		}
	});

	it("does not wait for Runtime while a page dialog is open", async () => {
		const debug = new FakeDebugger();
		const targets: AgentBrowserTarget[] = [
			{ id: "t1", url: "https://example.com/", title: "Example", debugger: debug },
		];
		const bridge = new AgentBrowserCDPBridge({
			listTargets: () => targets,
			createTarget: vi.fn(async () => targets[0]),
			activateTarget: vi.fn(),
			closeTarget: vi.fn(),
		});
		const socket = await connect(await bridge.start());
		const methods = () => debug.sendCommand.mock.calls.map(([method]) => method);
		const answer = debug.sendCommand.getMockImplementation()!;
		// Chromium answers nothing but the dialog command until the dialog closes.
		const block = () => debug.sendCommand.mockImplementation((method, params) =>
			method === "Page.handleJavaScriptDialog" ? answer(method, params) : new Promise(() => undefined));

		try {
			await bridge.beginCommand();
			const attached = await rpc(socket, 1, "Target.attachToTarget", { targetId: "t1", flatten: true });
			const sessionId = (attached.result as { sessionId: string }).sessionId;
			await expectRPCResult(socket, 2, "Runtime.enable", {}, sessionId);

			// The dialog opens while Runtime is being turned off.
			block();
			const ended = bridge.endCommand();
			debug.emit("message", {}, "Page.javascriptDialogOpening", { type: "confirm" });
			await ended;
			await bridge.beginCommand();
			await expectRPCResult(socket, 3, "Page.handleJavaScriptDialog", { accept: true }, sessionId);
			debug.sendCommand.mockImplementation(answer);
			debug.emit("message", {}, "Page.javascriptDialogClosed", { result: true });
			await bridge.endCommand();

			await bridge.beginCommand();
			expect(methods().at(-1)).toBe("Runtime.enable");

			// A dialog that leaves with its page is reported closed, and Runtime goes quiet.
			debug.emit("message", {}, "Page.javascriptDialogOpening", { type: "confirm" });
			await bridge.endCommand();
			const closed = nextCDPEvent(socket, "Page.javascriptDialogClosed");
			debug.emit("message", {}, "Page.frameNavigated", { frame: { id: "main" } });
			await expect(closed).resolves.toMatchObject({ sessionId });
			await waitFor(() => expect(methods().at(-1)).toBe("Runtime.disable"));
		} finally {
			socket.close();
			await bridge.close();
		}
	});

	it("does not quiet a target whose clients never enabled Runtime", async () => {
		const debug = new FakeDebugger();
		const targets: AgentBrowserTarget[] = [
			{ id: "t1", url: "https://example.com/", title: "Example", debugger: debug },
		];
		const provider = {
			listTargets: () => targets,
			createTarget: vi.fn(async () => targets[0]),
			activateTarget: vi.fn(),
			closeTarget: vi.fn(),
		};
		const bridge = new AgentBrowserCDPBridge(provider);
		const endpoint = await bridge.start();
		const socket = await connect(endpoint);

		try {
			await bridge.beginCommand();
			await rpc(socket, 1, "Target.attachToTarget", { targetId: "t1", flatten: true });
			await bridge.endCommand();
			expect(debug.sendCommand).not.toHaveBeenCalled();
		} finally {
			socket.close();
			await bridge.close();
		}
	});

	it("keeps the page's real viewport and suppresses Page.bringToFront focus steals", async () => {
		const debug = new FakeDebugger();
		const targets: AgentBrowserTarget[] = [
			{ id: "t1", url: "https://example.com/", title: "Example", debugger: debug },
		];
		const provider = {
			listTargets: () => targets,
			createTarget: vi.fn(async () => targets[0]),
			activateTarget: vi.fn(),
			closeTarget: vi.fn(),
		};
		const bridge = new AgentBrowserCDPBridge(provider);
		const endpoint = await bridge.start();
		expect(bridge.hasClient()).toBe(false);
		const socket = await connect(endpoint);
		await vi.waitFor(() => expect(bridge.hasClient()).toBe(true));

		try {
			const attached = await rpc(socket, 1, "Target.attachToTarget", { targetId: "t1", flatten: true });
			const sessionId = (attached.result as { sessionId: string }).sessionId;
			const set = await rpc(
				socket,
				2,
				"Emulation.setDeviceMetricsOverride",
				{ width: 1280, height: 720, deviceScaleFactor: 0, mobile: false },
				sessionId,
			);
			const clear = await rpc(socket, 3, "Emulation.clearDeviceMetricsOverride", {}, sessionId);
			const front = await rpc(socket, 4, "Page.bringToFront", {}, sessionId);
			expect(set.error).toBeUndefined();
			expect(clear.error).toBeUndefined();
			expect(front.error).toBeUndefined();
			expect(debug.sendCommand).not.toHaveBeenCalled();
		} finally {
			socket.close();
			await vi.waitFor(() => expect(bridge.hasClient()).toBe(false));
			await bridge.close();
		}
	});
});

type RPCResponse = {
	id: number;
	result?: unknown;
	error?: { message: string };
};

type CDPEvent = {
	method: string;
	params?: Record<string, unknown>;
	sessionId?: string;
};

function recordLifecycle(socket: WebSocket): Array<{ method: string; params: unknown }> {
	const events: Array<{ method: string; params: unknown }> = [];
	socket.on("message", (raw) => {
		const message: unknown = JSON.parse(raw.toString());
		if (!message || typeof message !== "object" || !("method" in message) || typeof message.method !== "string") return;
		if (!["Target.targetCreated", "Target.targetInfoChanged", "Target.targetDestroyed"].includes(message.method) || "sessionId" in message) return;
		events.push({ method: message.method, params: "params" in message ? message.params : undefined });
	});
	return events;
}

async function connect(endpoint: string): Promise<WebSocket> {
	const socket = new WebSocket(endpoint);
	await new Promise<void>((resolve, reject) => {
		socket.once("open", resolve);
		socket.once("error", reject);
	});
	return socket;
}

async function rpc(
	socket: WebSocket,
	id: number,
	method: string,
	params?: Record<string, unknown>,
	sessionId?: string,
): Promise<RPCResponse> {
	const response = new Promise<RPCResponse>((resolve) => {
		const listener = (data: Buffer) => {
			const message = JSON.parse(data.toString()) as RPCResponse;
			if (message.id !== id) return;
			socket.off("message", listener);
			resolve(message);
		};
		socket.on("message", listener);
	});
	socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
	return response;
}

function nextCDPEvent(socket: WebSocket, method: string): Promise<CDPEvent> {
	return new Promise((resolve) => {
		const listener = (data: Buffer) => {
			const message = JSON.parse(data.toString()) as CDPEvent;
			if (message.method !== method) return;
			socket.off("message", listener);
			resolve(message);
		};
		socket.on("message", listener);
	});
}

async function expectRPCResult(
	socket: WebSocket,
	id: number,
	method: string,
	params: Record<string, unknown>,
	sessionId?: string,
	expectError = false,
): Promise<void> {
	const response = await rpc(socket, id, method, params, sessionId);
	if (expectError) expect(response.error).toBeDefined();
	else expect(response.error).toBeUndefined();
}

async function waitFor(assertion: () => void): Promise<void> {
	for (let attempt = 0; attempt < 50; attempt += 1) {
		try {
			assertion();
			return;
		} catch (error) {
			if (attempt === 49) throw error;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}
}
