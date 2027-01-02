// @vitest-environment node
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Provider = import("./engine-contract").AgentBrowserTargetProvider;

// Stands in for the optional engine: a run calls `script` with the host's
// target provider. Both module names resolve to one stub file without the engine.
const engine = vi.hoisted(() => {
	const state = { register: vi.fn(async (_debug: unknown, _signal?: AbortSignal) => "guard-id"), events: [] as unknown[][], script: async (_provider: Provider): Promise<unknown> => undefined };
	class PanelBrowserRuntime {
		closeSession = async () => {};
		getFrameManager = () => ({ registerPressGuard: state.register, getPendingDialog: () => undefined });
		getActiveTargetId = () => undefined;
		setActiveTargetId = () => undefined;
		reconcileTargets = () => undefined;
		runAction = (_session: string, _action: "tab-new", { url }: { url: string }, provider: Provider) => provider.createTarget(url);
	}
	class BrowserReplSession {
		dispose = async () => {};
		constructor(private readonly options: import("./engine-contract").BrowserReplSessionOptions) {}
		emitPageEvent = (...args: unknown[]) => state.events.push(args);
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

const SLOW = "https://slow.example.test/";
const FAST = "https://fast.example.test/";
const noop = () => undefined;

// Electron's loadURL: pending until the test says how the navigation went.
class FakeContents extends EventEmitter {
	url = "";
	loading = false;
	alerting = false;
	load = { resolve: noop as () => void, reject: noop as (error: Error) => void };
	debugger = { attach: noop, detach: noop, isAttached: () => true, on: noop, removeListener: noop, sendCommand: () => (this.alerting ? new Promise(noop) : Promise.resolve({})) };
	id = Math.random();
	getURL = () => this.url;
	getTitle = () => "";
	canGoBack = () => false;
	canGoForward = () => false;
	isLoading = () => this.loading;
	isAudioMuted = () => false;
	popup = () => {};
	nativeBox = vi.fn();
	constructor() {
		super();
		this.on("-run-dialog", this.nativeBox);
	}
	setWindowOpenHandler = (handler: (details: { url: string }) => { createWindow?: (opts: object) => unknown }) => {
		this.popup = () => { handler({ url: "about:blank" }).createWindow?.({}); };
	};
	loadURL = async (url: string) => {
		if (url === "about:blank") return;
		this.loading = true;
		await new Promise<void>((resolve, reject) => (this.load = { resolve, reject }));
	};
	commit(url: string) {
		this.url = url;
		this.emit("did-navigate", {}, url, 200, "OK");
	}
}

function setup() {
	const pages: FakeContents[] = [];
	const handlers = new Map<string, (event: unknown, input: unknown) => Promise<never>>();
	const host = createBrowserViewHost({
		mainWindow: {
			contentView: { children: [], addChildView: noop, removeChildView: noop },
			webContents: { id: 1, focus: noop, send: noop },
		} as never,
		ipcMain: { handle: (channel: string, fn: never) => handlers.set(channel, fn), on: noop, removeHandler: noop, off: noop } as never,
		shell: { openExternal: async () => undefined },
		WebContentsView: function () {
			pages.push(new FakeContents());
			return { webContents: pages.at(-1), setBounds: noop, setBorderRadius: noop, setVisible: noop };
		} as never,
		annotatePreloadPath: "/preload.js",
		rendererOrigin: "http://localhost:5173",
		agentBrowserRuntime: new (engine.module().PanelBrowserRuntime)() as never,
	});
	const invoke = (channel: string, input: unknown) => handlers.get(channel)!({ sender: { id: 1 } }, input);
	// A run's openTab: what has come of the call, and of the run, by now.
	const open = async (url: string, signal?: AbortSignal, awaited = true) => {
		let opened: ReturnType<typeof track> = {};
		engine.state.script = async (provider) => {
			const opening = provider.createTarget(url);
			opened = track(opening);
			if (awaited) await opening.catch(noop);
		};
		const running = track(host.execute("sess-1", "run", { code: "script" }, signal));
		await tick();
		return { running, opened };
	};
	return { host, invoke, open, last: () => pages.at(-1)! };
}

function track<T>(promise: Promise<T>) {
	const seen: { value?: T; error?: Error } = {};
	promise.then((value) => (seen.value = value), (error) => (seen.error = error));
	return seen;
}
const tick = (ms = 1) => vi.advanceTimersByTimeAsync(ms);

describe("browser_run openTab", () => {
	let test: ReturnType<typeof setup>;
	// Opening FAST in beforeEach reclaims the initial blank t1, leaving t2; each test opens t3.
	beforeEach(async () => {
		vi.useFakeTimers();
		engine.state.register.mockReset();
		engine.state.events.length = 0;
		test = setup();
		const { opened } = await test.open(FAST);
		test.last().commit(FAST);
		await tick();
		// Returned at commit: the page's load never ends in these tests.
		expect(opened.value).toMatchObject({ url: FAST });
	});
	afterEach(() => void vi.useRealTimers());

	it("shows a page's dialogs to the person while they have the browser", async () => {
		await test.invoke("browser:agentTurns", [{ sessionId: "sess-1", turn: true, composer: true }]);
		const page = test.last();
		page.emit("-run-dialog", { messageText: "already open" }, noop);
		expect(page.nativeBox).not.toHaveBeenCalled();
		engine.state.script = vi.fn(async () => undefined);
		track(test.host.execute("sess-1", "run", { code: "script" }));
		await tick();
		page.emit("before-mouse-event", {}, { type: "mouseDown" });
		await tick();
		expect(page.nativeBox).toHaveBeenCalledOnce();
		page.emit("-run-dialog", { messageText: "opened later" }, noop);
		expect(page.nativeBox).toHaveBeenCalledTimes(2);
	});

	it("shows a dialog on the agent's own tab natively once the agent has stopped", async () => {
		await test.invoke("browser:agentTurns", [{ sessionId: "sess-1", turn: true, composer: true }]);
		const page = test.last();
		page.emit("-run-dialog", { messageText: "left open" }, noop);
		expect(page.nativeBox).not.toHaveBeenCalled();
		await test.invoke("browser:agentTurns", [{ sessionId: "sess-1", turn: false, composer: true }]);
		expect(page.nativeBox).toHaveBeenCalledOnce();
		// Agent-owned tab, no run, no turn: the person's checkout asks "Pay $120?".
		page.emit("-run-dialog", { messageText: "Pay $120?" }, noop);
		expect(page.nativeBox).toHaveBeenCalledTimes(2);
	});

	it.each(["cancel", "close", "destroy"])("never dispatches after %s during pending preparation", async how => {
		const page = test.last();
		let release!: () => void;
		const delayed = new Promise<object>(resolve => { release = () => resolve({}); });
		const debug = vi.spyOn(page.debugger, "sendCommand").mockImplementationOnce(() => delayed);
		const script = vi.fn(async () => undefined);
		engine.state.script = script;
		const cancel = new AbortController();
		const run = track(test.host.execute("sess-1", "run", { code: "script" }, cancel.signal));
		await tick();
		expect(debug).toHaveBeenCalled();
		expect(script).not.toHaveBeenCalled();
		if (how === "cancel") cancel.abort();
		if (how === "close") page.emit("destroyed");
		if (how === "destroy") await test.host.execute("sess-1", "__destroy-session", {});
		release();
		await tick(5000);
		expect(script).not.toHaveBeenCalled();
		expect(run.error).toBeDefined();
		if (how === "cancel") {
			await test.host.execute("sess-1", "run", { code: "next" });
			expect(script).toHaveBeenCalledTimes(1);
		}
	});

	it("requires a separate guard acknowledgement per tab before either first URL", async () => {
		let first!: FakeContents;
		let second!: FakeContents;
		const confirm: ((id: string) => void)[] = [];
		engine.state.register.mockClear().mockImplementation(() => new Promise(resolve => confirm.push(resolve)));
		engine.state.script = async provider => {
			const a = provider.createBackgroundTarget!(SLOW);
			first = test.last();
			const b = provider.createBackgroundTarget!(FAST);
			second = test.last();
			await Promise.all([a, b]);
		};
		const run = track(test.host.execute("sess-1", "run", { code: "parallel" }));
		await tick();
		expect(engine.state.register.mock.calls.map(call => call[0])).toEqual([first.debugger, second.debugger]);
		expect([first.loading, second.loading]).toEqual([false, false]);
		confirm[1]!("second");
		await tick();
		expect([first.loading, second.loading]).toEqual([false, true]);
		second.commit(FAST);
		confirm[0]!("first");
		await tick();
		expect(first.loading).toBe(true);
		first.commit(SLOW);
		await tick();
		expect(run.value).toBeDefined();
	});

	it.each(["cancel", "close", "missing", "reject"])("never starts navigation on guard %s", async how => {
		let finish!: (id: string) => void;
		let fail!: (error: Error) => void;
		const cancel = new AbortController();
		engine.state.register.mockImplementationOnce(() => new Promise((resolve, reject) => {
			finish = resolve;
			fail = reject;
		}));
		let opening: ReturnType<typeof track> = {};
		engine.state.script = async provider => {
			const pending = provider.createBackgroundTarget!(SLOW, cancel.signal);
			opening = track(pending);
			await pending.catch(noop);
		};
		const run = track(test.host.execute("sess-1", "run", { code: "guard" }));
		await tick();
		const page = test.last();
		if (how === "close") page.emit("destroyed");
		if (how === "cancel") cancel.abort();
		if (how === "missing") finish("");
		if (how === "reject") fail(Error("guard rejected"));
		await tick();
		expect(opening.error).toBeDefined();
		expect(run.value).toBeDefined();
		finish("late");
		await tick();
		expect(page.loading).toBe(false);
		expect(await test.host.execute("sess-1", "tabs")).toMatchObject({
			activeTabId: "t2", tabs: [{ id: "t2" }],
		});
	});

	it("paints only the parked target and cleans up after success or missing frames", async () => {
		const selected = test.last();
		const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
		const capture = vi.fn(async () => "image");
		engine.state.script = async (provider) => {
			const pending = provider.createBackgroundTarget!(FAST);
			const parked = test.last();
			const bus = new EventEmitter();
			let frames = true;
			Object.assign(parked.debugger, {
				on: bus.on.bind(bus), removeListener: bus.removeListener.bind(bus),
				sendCommand: async (method: string, params?: Record<string, unknown>) => {
					calls.push({ method, params });
					if (frames && method === "Page.startScreencast")
						bus.emit("message", {}, "Page.screencastFrame", { sessionId: 1 });
				},
			});
			const tab = await pending;
			const signal = new AbortController().signal;
			const take = () => provider.withScreenshotTarget!(tab.id, tab.debugger, signal, capture);
			await expect(provider.withScreenshotTarget!(tab.id, selected.debugger, signal, capture))
				.rejects.toMatchObject({ code: "BROWSER_TARGET_MISMATCH" });
			await expect(take()).resolves.toBe("image");
			frames = false;
			await expect(take()).rejects.toMatchObject({ code: "SCREENSHOT_UNAVAILABLE" });
			expect(bus.listenerCount("message")).toBe(0);
		};
		const running = track(test.host.execute("sess-1", "run", { code: "capture" }));
		await tick();
		test.last().commit(FAST);
		await tick(1600);
		expect(running.error).toBeUndefined();
		expect(running.value).toBeDefined();
		expect(capture).toHaveBeenCalledTimes(1);
		expect(calls.filter(c => c.method === "Page.startScreencast").every(c => c.params?.everyNthFrame === 1)).toBe(true);
		expect(calls.filter(c => c.method === "Page.stopScreencast")).toHaveLength(2);
		expect(calls.some(c => c.method === "Emulation.setFocusEmulationEnabled")).toBe(false);
		expect(await test.host.execute("sess-1", "tabs")).toMatchObject({ activeTabId: "t2" });
	});

	it("allocates disjoint target IDs across live sessions sharing one runtime", async () => {
		const targets: string[][] = [];
		engine.state.script = async (provider) => {
			targets.push(provider.listTargets().map((target) => target.id));
		};
		await Promise.all(["sess-1", "sess-2"].map((id) => test.host.execute(id, "run", { code: "ids" })));
		expect(targets).toHaveLength(2);
		expect(targets.every((ids) => ids.length > 0)).toBe(true);
		expect(new Set(targets.flat()).size).toBe(targets.flat().length);
	});

	it("keeps ownership and popup routing without moving either selection during background opens", async () => {
		const { viewId } = (await test.invoke("browser:ensure", "sess-1")) as { viewId: string };
		let tabs!: Provider;
		let first!: FakeContents;
		let last!: FakeContents;
		let firstId = "";
		engine.state.script = async (provider) => {
			tabs = provider;
			const a = provider.createBackgroundTarget!(SLOW);
			first = test.last();
			const b = provider.createBackgroundTarget!(FAST);
			last = test.last();
			const ready = await b;
			await provider.activateTarget(ready.id);
			firstId = (await a).id;
		};
		const run = track(test.host.execute("sess-1", "run", { code: "parallel" }));
		await tick();
		expect(tabs.getTabOwnership!("t3")).toBe("owned");
		expect(tabs.getTabOwnership!("t4")).toBe("owned");
		first.popup();
		await tick();
		expect(tabs.getTabOwnership!("t5")).toBe("owned");
		expect(engine.state.events).toContainEqual(["t3", "popup", expect.objectContaining({ targetId: "t5" })]);
		expect(await test.invoke("browser:getTabs", viewId)).toMatchObject({ activeTabId: "t2" });
		expect(await test.host.execute("sess-1", "tabs")).toMatchObject({ activeTabId: "t2" });
		last.commit(FAST);
		await tick();
		first.commit(SLOW);
		await tick();
		expect(run.error).toBeUndefined();
		expect(run.value).toBeDefined();
		expect(firstId).toBe("t3");
		expect(await test.host.execute("sess-1", "tabs")).toMatchObject({ activeTabId: "t4" });
		expect(await test.invoke("browser:getTabs", viewId)).toMatchObject({ activeTabId: "t2" });
	});

	it.each(["cancel", "close", "fail"])("cleans pending background tabs on %s and ignores late commits", async (how) => {
		const cancel = new AbortController();
		let opening: ReturnType<typeof track> = {};
		let page!: FakeContents;
		engine.state.script = async (provider) => {
			const pending = provider.createBackgroundTarget!(SLOW, cancel.signal);
			page = test.last();
			opening = track(pending);
			await pending.catch(noop);
		};
		const run = track(test.host.execute("sess-1", "run", { code: "background" }));
		await tick();
		const listeners = page.listenerCount("did-navigate");
		page.popup();
		await tick();
		if (how === "cancel") cancel.abort();
		if (how === "close") page.emit("destroyed");
		if (how === "fail") page.load.reject(new Error("ERR_CONNECTION_REFUSED"));
		await tick();
		expect(opening.error).toMatchObject({ code: how === "fail" ? "NAVIGATION_FAILED" : "BROWSER_COMMAND_CANCELED" });
		expect(page.listenerCount("did-navigate")).toBeLessThan(listeners);
		expect(run.value).toBeDefined();
		const next = await test.open(FAST);
		test.last().commit(FAST);
		await tick();
		page.commit(SLOW);
		await tick();
		expect(next.opened.value).toMatchObject({ url: FAST });
		expect(await test.host.execute("sess-1", "tabs")).toMatchObject({
			activeTabId: "t5", tabs: [{ id: "t2" }, { id: "t5" }],
		});
	});

	it.each([
		["a refused load", "ERR_CONNECTION_REFUSED (-102)", "openTab failed: ERR_CONNECTION_REFUSED (-102)"],
		["a download or a 204", "ERR_FAILED (-2)", "openTab opened no page: it may be a download or an empty response"],
	])("rejects %s, closes its tab, and keeps the earlier one", async (_name, error, message) => {
		const { opened } = await test.open(SLOW);
		const listeners = test.last().listenerCount("did-navigate");
		test.last().loading = false;
		test.last().load.reject(new Error(error));
		await tick();
		expect(opened.error?.message).toBe(message);
		expect(test.last().listenerCount("did-navigate")).toBe(listeners - 1);
		expect(await test.host.execute("sess-1", "tabs")).toMatchObject({ tabs: [{ id: "t2" }], activeTabId: "t2" });
	});

	it("returns a silent tab after 15 s and says so in the output", async () => {
		const { opened, running } = await test.open(SLOW);
		await tick(14_900);
		expect(opened).toEqual({});
		await tick(200);
		expect(opened.value).toMatchObject({ url: "about:blank" });
		expect(running.value).toMatchObject({ output: expect.stringContaining(`${SLOW} did not respond within 15 s`) });
	});

	it("does not hang this run or the next when the page opens an alert() while loading", async () => {
		const { running } = await test.open(SLOW);
		test.last().alerting = true;
		test.last().commit(SLOW);
		await tick(2_500);
		expect(running.value).toBeDefined();

		const next = await test.open(FAST);
		await tick(2_500);
		test.last().commit(FAST);
		await tick();
		expect(next.running.value).toBeDefined();
	});

	it.each(["canceled", "over"])("stops waiting once its run is %s, and the next call works", async (how) => {
		const canceled = new AbortController();
		const { opened } = await test.open(SLOW, canceled.signal, how === "canceled");
		if (how === "canceled") canceled.abort();
		await tick();
		expect(opened.error).toMatchObject({ code: "BROWSER_COMMAND_CANCELED" });
		expect(await test.host.execute("sess-1", "tabs")).toMatchObject({ activeTabId: "t2" });

		const next = await test.open(FAST);
		test.last().commit(FAST);
		await tick();
		expect(next.opened.value).toMatchObject({ url: FAST });
	});

	it.each(["the person's tab", "ao browser tab new"])("%s still waits for the full load", async (who) => {
		const { viewId } = (await test.invoke("browser:ensure", "sess-1")) as { viewId: string };
		engine.state.register.mockClear();
		const opened = track<unknown>(
			who === "the person's tab" ? test.invoke("browser:openTab", { viewId, url: SLOW }) : test.host.execute("sess-1", "tab-new", { url: SLOW }),
		);
		await tick();
		test.last().commit(SLOW);
		await tick(20_000);
		expect(engine.state.register).toHaveBeenCalledTimes(who === "the person's tab" ? 0 : 1);
		expect(opened).toEqual({});
		test.last().load.resolve();
		await tick();
		expect(opened.value).toBeDefined();
	});

	it("reclaims a lone untouched blank tab on openTab(url) via background open+activate, but keeps navigated or failed tabs", async () => {
		const fresh = setup();
		const { viewId } = (await fresh.invoke("browser:ensure", "sess-bg")) as { viewId: string };
		// Failing first openTab keeps the lone blank t1 alive.
		engine.state.script = async (provider) => {
			await provider.createBackgroundTarget!(SLOW).catch(noop);
		};
		const failedRun = track(fresh.host.execute("sess-bg", "run", { code: "fail-first" }));
		await tick();
		fresh.last().loading = false;
		fresh.last().load.reject(new Error("ERR_CONNECTION_REFUSED (-102)"));
		await tick();
		expect(failedRun.value).toBeDefined();
		expect(await fresh.invoke("browser:getTabs", viewId)).toMatchObject({
			activeTabId: "t1", tabs: [{ id: "t1" }],
		});

		// Succeeding background open + activate reclaims untouched blank t1 and shows t3 in front.
		engine.state.script = async (provider) => {
			const created = await provider.createBackgroundTarget!(FAST);
			await provider.activateTarget(created.id);
		};
		const okRun = track(fresh.host.execute("sess-bg", "run", { code: "open-ok" }));
		await tick();
		fresh.last().commit(FAST);
		await tick();
		expect(okRun.value).toBeDefined();
		expect(await fresh.invoke("browser:getTabs", viewId)).toMatchObject({
			activeTabId: "t3", tabs: [{ id: "t3", url: FAST }],
		});

		// A navigated user tab t1 is never closed when openTab(url) runs.
		const navigated = setup();
		const navView = (await navigated.invoke("browser:ensure", "sess-nav")) as { viewId: string };
		navigated.last().commit(SLOW);
		await tick();
		engine.state.script = async (provider) => {
			const created = await provider.createBackgroundTarget!(FAST);
			await provider.activateTarget(created.id);
		};
		const navRun = track(navigated.host.execute("sess-nav", "run", { code: "keep-user" }));
		await tick();
		navigated.last().commit(FAST);
		await tick();
		expect(navRun.value).toBeDefined();
		expect(await navigated.invoke("browser:getTabs", navView.viewId)).toMatchObject({
			activeTabId: "t1", tabs: [{ id: "t1", url: SLOW }, { id: "t2", url: FAST }],
		});
	});

	it("puts a background tab in front when the person closed every tab, and later ones behind it", async () => {
		const { viewId } = (await test.invoke("browser:ensure", "sess-1")) as { viewId: string };
		engine.state.script = async (provider) => {
			await test.invoke("browser:closeTab", { viewId, tabId: "t2" });
			for (const url of [SLOW, FAST]) await provider.createBackgroundTarget!(url);
		};
		const run = track(test.host.execute("sess-1", "run", { code: "reopen" }));
		await tick();
		test.last().commit(SLOW);
		await tick();
		test.last().commit(FAST);
		await tick();
		expect(run.value).toBeDefined();
		expect(await test.invoke("browser:ensure", "sess-1")).toMatchObject({ url: SLOW });
		expect(await test.invoke("browser:getTabs", viewId)).toMatchObject({
			activeTabId: "t3", tabs: [{ id: "t3" }, { id: "t4" }],
		});
	});
});
