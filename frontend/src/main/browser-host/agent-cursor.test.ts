// @vitest-environment node
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_CURSOR_CHANNEL, type AgentCursorEvent } from "../../shared/browser-agent-cursor";
import type { AgentBrowserTargetProvider } from "./engine-contract";

const engine = vi.hoisted(() => {
	const state = {
		script: async (_provider: AgentBrowserTargetProvider): Promise<unknown> => undefined,
	};
	class PanelBrowserRuntime {
		closeSession = async () => {};
		getFrameManager = () => ({ registerPressGuard: async () => "guard-id", getPendingDialog: () => undefined });
		getActiveTargetId = () => undefined;
		setActiveTargetId = () => undefined;
		reconcileTargets = () => undefined;
		runAction = (_session: string, _action: string, { url }: { url?: string }, provider: AgentBrowserTargetProvider) =>
			provider.createTarget(url ?? "https://example.test/");
	}
	class BrowserReplSession {
		dispose = async () => {};
		constructor(private readonly options: import("./engine-contract").BrowserReplSessionOptions) {}
		emitPageEvent = () => {};
		run = async () => {
			await state.script(this.options.targetProvider);
			return { output: "", logs: [] };
		};
	}
	class SerialTaskQueue {
		run = (task: () => Promise<unknown>) => task();
	}
	return { state, module: () => ({ PanelBrowserRuntime, BrowserReplSession, SerialTaskQueue, validateReplRunTimeoutMs: () => 60_000 }) };
});
vi.mock("@ao/browser-engine-optional/cdp", engine.module);
vi.mock("@ao/browser-engine-optional/repl", engine.module);

import { createBrowserViewHost } from "../browser-view-host";
import { createAgentCursor } from "./agent-cursor";

function fakePage() {
	const page = {
		send: vi.fn(),
		executeJavaScriptInIsolatedWorld: vi.fn(async (_world: number, _scripts: { code: string }[]) => undefined),
		isDestroyed: () => false,
	};
	const sendCommand = vi.fn(async (..._args: unknown[]) => "result");
	const state = { canShow: true };
	const cursor = createAgentCursor(page as never, { sendCommand, isAttached: () => true } as never, () => state.canShow);
	const mouse = (type: string, x = 10, y = 20) => cursor.debugger.sendCommand("Input.dispatchMouseEvent", { type, x, y });
	const events = () => page.send.mock.calls.filter(([ch]) => ch === AGENT_CURSOR_CHANNEL).map(([, ev]) => ev as AgentCursorEvent);
	return { page, sendCommand, state, cursor, mouse, events };
}

describe("createAgentCursor", () => {
	afterEach(() => { vi.useRealTimers(); });

	it("forwards every command unchanged and at once, with monotonic sequence numbers", async () => {
		const { mouse, events, sendCommand, cursor } = fakePage();
		const params = { type: "mouseMoved", x: 1, y: 2, buttons: 0 };
		const sent = cursor.debugger.sendCommand("Input.dispatchMouseEvent", params);
		expect(sendCommand).toHaveBeenCalledWith("Input.dispatchMouseEvent", params);
		expect(sendCommand.mock.calls[0]![1]).toBe(params);
		await expect(sent).resolves.toBe("result");
		void mouse("mousePressed");
		void mouse("mouseReleased");
		expect(sendCommand).toHaveBeenCalledTimes(3);
		expect(events()).toEqual([
			{ seq: 1, kind: "move", x: 1, y: 2 },
			{ seq: 2, kind: "down", x: 10, y: 20 },
			{ seq: 3, kind: "up", x: 10, y: 20 },
		]);
	});

	it("preserves rejections and never fails a command when drawing throws", async () => {
		const { page, mouse, sendCommand } = fakePage();
		page.send.mockImplementation(() => { throw new Error("gone"); });
		await expect(mouse("mousePressed")).resolves.toBe("result");
		sendCommand.mockRejectedValueOnce(new Error("cdp-boom"));
		await expect(mouse("mouseMoved")).rejects.toThrow("cdp-boom");
	});

	it("ignores typing, wheel, non-finite coordinates and child-frame input", () => {
		const { cursor, mouse, events } = fakePage();
		void cursor.debugger.sendCommand("Input.insertText", { text: "secret" });
		void mouse("mouseWheel");
		void mouse("mouseMoved", Number.NaN, 10);
		void mouse("mouseMoved", 10, Number.POSITIVE_INFINITY);
		void cursor.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }, "child");
		expect(events()).toEqual([]);
	});

	it("clears once it may not show, and a late release does not bring it back", () => {
		const { mouse, state, events, cursor, sendCommand } = fakePage();
		void mouse("mousePressed");
		state.canShow = false;
		void mouse("mouseMoved");
		cursor.clear();
		state.canShow = true;
		void mouse("mouseReleased");
		expect(events()).toEqual([
			{ seq: 1, kind: "down", x: 10, y: 20 },
			{ seq: 2, kind: "clear" },
		]);
		expect(sendCommand).toHaveBeenCalledTimes(3);
		void mouse("mouseMoved");
		expect(events().at(-1)).toEqual({ seq: 3, kind: "move", x: 10, y: 20 });
	});

	it("fades out cleanly, drops late releases while fading, and settles to hidden", async () => {
		vi.useFakeTimers();
		const { mouse, events, cursor, page } = fakePage();
		await mouse("mouseMoved");
		cursor.fade();
		await mouse("mouseReleased");
		expect(events()).toEqual([
			{ seq: 1, kind: "move", x: 10, y: 20 },
			{ seq: 2, kind: "fade" },
		]);
		await vi.advanceTimersByTimeAsync(500);
		await cursor.hiddenDuring(async () => "ok");
		expect(page.executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled();
	});

	it("suppresses new mouse draws during capture (even when starting hidden or after navigation) and skips frame wait when hidden", async () => {
		const { page, mouse, cursor, sendCommand, events } = fakePage();
		const finishHidden = Promise.withResolvers<string>();
		sendCommand.mockReturnValueOnce(finishHidden.promise);
		const hiddenShot = cursor.debugger.sendCommand("Page.captureScreenshot");
		expect(page.executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled();
		expect(events()).toEqual([{ seq: 1, kind: "suspend", hidden: true }]);
		// Mid-capture navigation clears, then fresh mouse input must stay suppressed until capture ends.
		cursor.clear();
		void mouse("mouseMoved", 40, 50);
		expect(events()).toEqual([{ seq: 1, kind: "suspend", hidden: true }]);
		finishHidden.resolve("ok");
		await expect(hiddenShot).resolves.toBe("ok");
		expect(events()).toEqual([
			{ seq: 1, kind: "suspend", hidden: true },
			{ seq: 2, kind: "suspend", hidden: false },
		]);

		// Fresh move after capture completes draws normally.
		await mouse("mouseMoved", 10, 20);
		expect(events().at(-1)).toMatchObject({ kind: "move", x: 10, y: 20 });

		// Overlapping captures keep suspension active until every capture settles.
		const finishA = Promise.withResolvers<string>();
		const finishB = Promise.withResolvers<string>();
		const a = cursor.hiddenDuring(() => finishA.promise);
		const b = cursor.hiddenDuring(() => finishB.promise);
		await Promise.resolve();
		await Promise.resolve();
		expect(page.executeJavaScriptInIsolatedWorld).toHaveBeenCalledTimes(1);
		const suspendsBefore = events().filter((e) => e.kind === "suspend");
		expect(suspendsBefore.at(-1)).toMatchObject({ kind: "suspend", hidden: true });

		finishA.resolve("a");
		await expect(a).resolves.toBe("a");
		expect(events().filter((e) => e.kind === "suspend")).toHaveLength(suspendsBefore.length);

		finishB.resolve("b");
		await expect(b).resolves.toBe("b");
		expect(events().filter((e) => e.kind === "suspend").at(-1)).toMatchObject({ kind: "suspend", hidden: false });

		// Page.captureScreenshot itself hides before calling real.sendCommand.
		sendCommand.mockClear();
		page.executeJavaScriptInIsolatedWorld.mockClear();
		await expect(cursor.debugger.sendCommand("Page.captureScreenshot")).resolves.toBe("result");
		expect(page.executeJavaScriptInIsolatedWorld.mock.invocationCallOrder[0]!).toBeLessThan(
			sendCommand.mock.invocationCallOrder[0]!,
		);
	});

	it("hard-clears a fading cursor, captures if hiding hangs, and restores visibility if a timed-out hide finishes late", async () => {
		vi.useFakeTimers();
		const { page, mouse, cursor, events } = fakePage();
		await mouse("mouseMoved");
		cursor.fade();
		const lateScript = Promise.withResolvers<undefined>();
		page.executeJavaScriptInIsolatedWorld.mockReturnValue(lateScript.promise);
		const shot = cursor.debugger.sendCommand("Page.captureScreenshot");
		await vi.advanceTimersByTimeAsync(400);
		await expect(shot).resolves.toBe("result");
		expect(events().map((e) => e.kind)).toEqual(["move", "fade", "clear", "suspend", "suspend"]);

		// Late rAF completes after capture resumed -> re-sends suspend:false so the cursor is not stuck hidden.
		lateScript.resolve(undefined);
		await Promise.resolve();
		expect(events().at(-1)).toMatchObject({ kind: "suspend", hidden: false });
	});
});

const noop = () => undefined;

class WiringContents extends EventEmitter {
	url = "https://example.test/";
	id = Math.random();
	sent: Array<{ channel: string; payload: unknown }> = [];
	isolatedCalls = 0;
	captureCalls = 0;
	send = vi.fn((channel: string, payload: unknown) => { this.sent.push({ channel, payload }); });
	executeJavaScript = vi.fn(async () => undefined);
	executeJavaScriptInIsolatedWorld = vi.fn(async () => { this.isolatedCalls += 1; });
	capturePage = vi.fn(async () => {
		this.captureCalls += 1;
		return { isEmpty: () => false, getSize: () => ({ width: 800, height: 600 }), resize: () => ({ toPNG: () => Buffer.from("png") }), toPNG: () => Buffer.from("png") };
	});
	debugger = {
		attach: noop,
		detach: noop,
		isAttached: () => true,
		on: noop,
		removeListener: noop,
		sendCommand: vi.fn(async () => ({})),
	};
	getURL = () => this.url;
	getTitle = () => "Example";
	canGoBack = () => false;
	canGoForward = () => false;
	isLoading = () => false;
	isAudioMuted = () => false;
	getZoomFactor = () => 1;
	setZoomMode = noop;
	setZoomFactor = noop;
	setWindowOpenHandler = noop;
	loadURL = async (url: string) => {
		this.url = url;
		this.emit("did-navigate", {}, url, 200, "OK");
	};
	cursorEvents(): AgentCursorEvent[] {
		return this.sent.filter((s) => s.channel === AGENT_CURSOR_CHANNEL).map((s) => s.payload as AgentCursorEvent);
	}
}

describe("browser-view-host agent cursor wiring", () => {
	let pages: WiringContents[];
	let handlers: Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>;
	let listeners: Map<string, (event: unknown, ...args: unknown[]) => void>;
	let clipboardWrite: ReturnType<typeof vi.fn>;
	let host: ReturnType<typeof createBrowserViewHost>;
	let viewId: string;

	beforeEach(async () => {
		pages = [];
		handlers = new Map();
		listeners = new Map();
		clipboardWrite = vi.fn(async () => undefined);
		host = createBrowserViewHost({
			mainWindow: {
				contentView: { children: [], addChildView: noop, removeChildView: noop },
				webContents: { id: 1, focus: noop, send: noop, executeJavaScript: async () => undefined },
				getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
				isVisible: () => true,
			} as never,
			ipcMain: {
				handle: (channel: string, fn: never) => handlers.set(channel, fn),
				on: (channel: string, fn: never) => listeners.set(channel, fn),
				removeHandler: noop,
				off: noop,
			} as never,
			shell: { openExternal: async () => undefined },
			clipboard: { writeImage: clipboardWrite as never },
			WebContentsView: function () {
				const wc = new WiringContents();
				pages.push(wc);
				return { webContents: wc, setBounds: noop, setBorderRadius: noop, setVisible: noop, getVisible: () => true, getBounds: () => ({ x: 0, y: 0, width: 1000, height: 700 }) };
			} as never,
			annotatePreloadPath: "/preload.js",
			rendererOrigin: "http://localhost:5173",
			agentBrowserRuntime: new (engine.module().PanelBrowserRuntime)() as never,
		});
		const ensure = await handlers.get("browser:ensure")!({ sender: { id: 1 } }, "sess-1") as { viewId: string };
		viewId = ensure.viewId;
		listeners.get("browser:setBounds")!(
			{ sender: { id: 1, getZoomFactor: () => 1, send: noop } },
			{ viewId, revision: 1, visible: true, rect: { x: 0, y: 0, width: 1000, height: 700 } },
		);
		await handlers.get("browser:navigate")!({ sender: { id: 1 } }, { viewId, url: "https://example.test/" });
	});

	const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!({ sender: { id: 1 } }, ...args);

	const runWithTarget = async (fn: (provider: AgentBrowserTargetProvider) => Promise<void>) => {
		engine.state.script = fn;
		await host.execute("sess-1", "run", { code: "script" });
	};

	it("shows on visible tab, rests between commands, and fades out at turn end", async () => {
		await invoke("browser:agentTurns", [{ sessionId: "sess-1", turn: true, composer: true }]);
		const page = pages[0]!;
		await runWithTarget(async (provider) => {
			const target = provider.listTargets()[0]!;
			await target.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: 120, y: 80 });
			await target.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mousePressed", x: 120, y: 80 });
			await target.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseReleased", x: 120, y: 80 });
		});
		// Command ended inside turn: cursor rests, no clear or fade yet.
		expect(page.cursorEvents().map((e) => e.kind)).toEqual(["move", "down", "up"]);
		// Turn ends: cursor fades out smoothly.
		await invoke("browser:agentTurns", [{ sessionId: "sess-1", turn: false, composer: true }]);
		expect(page.cursorEvents().at(-1)?.kind).toBe("fade");
	});

	it("hides immediately on person click/Take control and stays hidden on Give back until new agent activity", async () => {
		await invoke("browser:agentTurns", [{ sessionId: "sess-1", turn: true, composer: true }]);
		const page = pages[0]!;
		let targetDbg!: AgentBrowserTargetProvider extends { listTargets(): Array<{ debugger: infer D }> } ? D : never;
		await runWithTarget(async (provider) => {
			targetDbg = provider.listTargets()[0]!.debugger;
			await targetDbg.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: 50, y: 60 });
		});
		expect(page.cursorEvents().map((e) => e.kind)).toEqual(["move"]);

		// Person clicks the page -> takeover clears the cursor at once.
		page.emit("before-mouse-event", {}, { type: "mouseDown" });
		expect(page.cursorEvents().map((e) => e.kind)).toEqual(["move", "clear"]);

		// Give back does not resurrect the cursor.
		await invoke("browser:giveBack", { viewId });
		expect(page.cursorEvents().map((e) => e.kind)).toEqual(["move", "clear"]);

		// A late mouseReleased does not bring it back either.
		await targetDbg.sendCommand("Input.dispatchMouseEvent", { type: "mouseReleased", x: 50, y: 60 });
		expect(page.cursorEvents().map((e) => e.kind)).toEqual(["move", "clear"]);

		// First command after Give back gets the return notice; next command draws fresh activity.
		await runWithTarget(async () => {});
		await runWithTarget(async (provider) => {
			await provider.listTargets()[0]!.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: 90, y: 95 });
		});
		expect(page.cursorEvents().at(-1)).toMatchObject({ kind: "move", x: 90, y: 95 });
	});

	it("hides immediately on tab switch, cross-document navigation, and main-frame in-page navigation", async () => {
		await invoke("browser:agentTurns", [{ sessionId: "sess-1", turn: true, composer: true }]);
		const page = pages[0]!;
		const showAt = async (x: number, y: number) =>
			runWithTarget(async (provider) => {
				await provider.listTargets()[0]!.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
			});

		// Main-frame in-page navigation clears; subframe in-page navigation does not.
		await showAt(10, 20);
		page.emit("did-navigate-in-page", {}, "https://example.test/#sub", false);
		expect(page.cursorEvents().at(-1)?.kind).toBe("move");
		page.emit("did-navigate-in-page", {}, "https://example.test/#main", true);
		expect(page.cursorEvents().at(-1)?.kind).toBe("clear");

		// Cross-document navigation clears.
		await showAt(30, 40);
		page.emit("did-navigate", {}, "https://example.test/next", 200, "OK");
		expect(page.cursorEvents().at(-1)?.kind).toBe("clear");

		// Tab switch clears previous tab's cursor and does not show on background tabs.
		await showAt(50, 60);
		const tabs = await invoke("browser:openTab", { viewId, url: "https://second.test/" }) as { activeTabId: string; tabs: Array<{ id: string }> };
		expect(page.cursorEvents().at(-1)?.kind).toBe("clear");
		expect(tabs.tabs).toHaveLength(2);
		// Background tab (`pages[0]`) receives agent mouse event -> does NOT draw.
		const before = page.cursorEvents().length;
		await runWithTarget(async (provider) => {
			await provider.listTargets()[0]!.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: 70, y: 80 });
		});
		expect(page.cursorEvents()).toHaveLength(before);
	});

	it("hides the cursor during toolbar and annotation screenshots", async () => {
		const page = pages[0]!;
		await runWithTarget(async (provider) => {
			await provider.listTargets()[0]!.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: 100, y: 100 });
		});
		page.executeJavaScriptInIsolatedWorld.mockClear();
		page.capturePage.mockClear();

		await invoke("browser:captureScreenshot", viewId);
		expect(clipboardWrite).toHaveBeenCalledTimes(1);
		expect(page.executeJavaScriptInIsolatedWorld.mock.invocationCallOrder[0]!).toBeLessThan(
			page.capturePage.mock.invocationCallOrder[0]!,
		);
		expect(page.cursorEvents().filter((e) => e.kind === "suspend").map((e) => e.hidden)).toEqual([true, false]);

		// Annotate capture button also hides cursor before capturePage.
		page.executeJavaScriptInIsolatedWorld.mockClear();
		page.capturePage.mockClear();
		const copied = await handlers.get("browser:annotation:capture")!({ sender: { id: page.id } });
		expect(copied).toBe(true);
		expect(page.executeJavaScriptInIsolatedWorld.mock.invocationCallOrder[0]!).toBeLessThan(
			page.capturePage.mock.invocationCallOrder[0]!,
		);

		// A hung hide aborts within ANNOTATION_SNAPSHOT_TIMEOUT_MS (200 ms), skips capturePage, and releases suspension.
		vi.useFakeTimers();
		try {
			page.capturePage.mockClear();
			page.executeJavaScriptInIsolatedWorld.mockImplementationOnce(() => new Promise(() => {}));
			const hungHide = handlers.get("browser:annotation:capture")!({ sender: { id: page.id } });
			await vi.advanceTimersByTimeAsync(205);
			expect(await hungHide).toBe(false);
			expect(page.capturePage).not.toHaveBeenCalled();
			expect(page.cursorEvents().filter((e) => e.kind === "suspend").at(-1)).toMatchObject({ hidden: false });

			// A hung capturePage also aborts within 200 ms and releases suspension.
			page.capturePage.mockImplementationOnce(() => new Promise(() => {}));
			const hungCapture = handlers.get("browser:annotation:capture")!({ sender: { id: page.id } });
			await vi.advanceTimersByTimeAsync(205);
			expect(await hungCapture).toBe(false);
			expect(page.cursorEvents().filter((e) => e.kind === "suspend").at(-1)).toMatchObject({ hidden: false });
		} finally {
			vi.useRealTimers();
		}

		// Navigation during an active capture does not allow fresh mouse events to reveal the cursor before capture ends.
		const finishCapture = Promise.withResolvers<Awaited<ReturnType<WiringContents["capturePage"]>>>();
		page.capturePage.mockReturnValueOnce(finishCapture.promise);
		const tbShot = invoke("browser:captureScreenshot", viewId);
		await Promise.resolve();
		await Promise.resolve();
		page.emit("did-navigate", {}, "https://example.test/reloaded", 200, "OK");
		const beforeMidMove = page.cursorEvents().length;
		await runWithTarget(async (provider) => {
			await provider.listTargets()[0]!.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x: 60, y: 70 });
		});
		expect(page.cursorEvents().slice(beforeMidMove).filter((e) => e.kind === "move")).toEqual([]);
		finishCapture.resolve({ isEmpty: () => false, getSize: () => ({ width: 800, height: 600 }), resize: () => ({ toPNG: () => Buffer.from("png") }), toPNG: () => Buffer.from("png") });
		await tbShot;
		expect(page.cursorEvents().filter((e) => e.kind === "suspend").at(-1)).toMatchObject({ hidden: false });
	});
});
