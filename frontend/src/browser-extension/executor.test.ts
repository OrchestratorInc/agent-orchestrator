import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChromeApi, Tab } from "./chrome-api";
import { ConsentManager } from "./consent";
import { handleContentRequest, inputEvents } from "./content";
import { Executor, POLICY_KEY } from "./executor";
import { NetworkCapture } from "./network";
import { DEFAULT_SITE_POLICY } from "./policy";
import { BridgeError } from "./protocol";
import { SessionTabRegistry } from "./sessions";
import { RefRegistry } from "./snapshot";
import { TrustedInput } from "./trusted-input";
import { Bridge } from "./background";

// jsdom marks no event trusted: the events these tests deliver stand for the
// browser's input.
const trustedInput = inputEvents.trusted;
beforeEach(() => {
	inputEvents.trusted = () => true;
});
afterEach(() => {
	inputEvents.trusted = trustedInput;
});

type Callback = (...args: never[]) => unknown;

function event() {
	const listeners = new Set<Callback>();
	return {
		addListener: (callback: Callback) => listeners.add(callback),
		removeListener: (callback: Callback) => listeners.delete(callback),
		fire: (...args: unknown[]) => [...listeners].map((listener) => (listener as (...a: unknown[]) => unknown)(...args)),
	};
}

function storage() {
	const data: Record<string, unknown> = {};
	return {
		data,
		get: async (keys: string | string[]) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((key) => key in data).map((key) => [key, structuredClone(data[key])])),
		set: async (items: Record<string, unknown>) => void Object.assign(data, structuredClone(items)),
		remove: async (keys: string | string[]) => void (Array.isArray(keys) ? keys : [keys]).forEach((key) => delete data[key]),
	};
}

// A 1x1 PNG data URL, as chrome.tabs.captureVisibleTab returns.
const CAPTURE_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

// Pages served to the fake tab by URL.
const PAGES: Record<string, string> = {
	"https://shop.test/": `<h1>Shop</h1><label for="q">Search</label><input id="q"><button id="buy">Buy now</button><a href="/help">Help</a>`,
	"https://shop.test/done": `<h1>Thanks</h1>`,
};

class FakeChrome {
	nextTab = 100;
	nextGroup = 1;
	nextWindow = 10;
	tabs = new Map<number, Tab>();
	groups = new Map<number, { id: number; title?: string; color?: string; windowId: number }>();
	injected = new Set<number>();
	registries = new Map<number, RefRegistry>();
	debuggerCalls: { method: string; params?: Record<string, unknown>; tabId?: number }[] = [];
	attached = 0;
	windowsCreated: string[] = [];
	holdLoad = false;
	/** When set, tabs.update leaves the commit to the test. */
	deferCommit?: () => void;
	holdCommit = false;
	windowsRemoved: number[] = [];
	windowStates = new Map<number, string>();
	/** Debugger screenshots that never produce a frame, like a page that loaded minimized. */
	hangingScreenshots = 0;
	/** The user's last focused window, if they have one open. */
	userWindow?: { id: number; incognito?: boolean };
	windowUpdates: Array<{ windowId: number; state?: string; focused?: boolean }> = [];
	granted = { origins: true, debugger: true };
	events = {
		tabsRemoved: event(),
		tabsUpdated: event(),
		tabsActivated: event(),
		groupsRemoved: event(),
		windowsRemoved: event(),
		runtimeMessage: event(),
		navCommitted: event(),
		navFragment: event(),
		navDomContentLoaded: event(),
		navCompleted: event(),
		navError: event(),
		debuggerEvent: event(),
		debuggerDetach: event(),
		requestStarted: event(),
		requestCompleted: event(),
	};
	local = storage();
	session = storage();
	frames = [{ frameId: 0, parentFrameId: -1, url: "" }];
	/** Which tab was in front of its window at each capture. */
	captures: number[] = [];
	/** Runs during a capture, for example a user switching tabs. */
	duringCapture?: () => void;
	// Runs just before a CDP key event reaches the page, as a page could.
	beforeKey?: () => void;
	// Runs as a CDP mouse event reaches the page.
	onMouse?: (params: Record<string, unknown>) => void;

	activate(tabId: number) {
		const tab = this.tabs.get(tabId)!;
		for (const other of this.tabs.values()) if (other.windowId === tab.windowId) other.active = other.id === tabId;
		this.events.tabsActivated.fire({ tabId, windowId: tab.windowId });
	}
	/** Answers content requests for specific frames (tabId, frameId). */
	frameResponder?: (frameId: number, message: Record<string, unknown>) => unknown;

	load(tabId: number, url: string) {
		if (this.holdCommit) {
			this.holdCommit = false;
			this.deferCommit = () => this.load(tabId, url);
			return;
		}
		const tab = this.tabs.get(tabId)!;
		tab.url = url;
		tab.title = url === "about:blank" ? "" : (PAGES[url]?.match(/<h1>(.*?)<\/h1>/)?.[1] ?? url);
		tab.status = "complete";
		document.body.innerHTML = PAGES[url] ?? "";
		this.injected.delete(tabId);
		this.registries.set(tabId, new RefRegistry());
		this.events.navCommitted.fire({ tabId, frameId: 0, url });
		this.events.navDomContentLoaded.fire({ tabId, frameId: 0, url });
		if (!this.holdLoad) setTimeout(() => this.events.navCompleted.fire({ tabId, frameId: 0, url }), 0);
	}

	api(): ChromeApi {
		const self = this;
		return {
			runtime: {
				id: "ext",
				connectNative: () => {
					throw new Error("unused");
				},
				getManifest: () => ({ version: "0.1.0" }),
				getURL: (path: string) => `chrome-extension://ext/${path}`,
				sendMessage: async () => undefined,
				onMessage: self.events.runtimeMessage,
				onStartup: event(),
				onInstalled: event(),
			},
			tabs: {
				create: async ({ url, windowId, active }) => {
					const id = self.nextTab++;
					const tab: Tab = { id, windowId: windowId ?? 1, groupId: -1, url: url ?? "about:blank", title: "", active: active ?? true, status: "complete" };
					self.tabs.set(id, tab);
					self.registries.set(id, new RefRegistry());
					return { ...tab };
				},
				update: async (tabId, props) => {
					const tab = self.tabs.get(tabId)!;
					if (props.active === true) self.activate(tabId);
					else if (props.active === false) tab.active = false;
					if (props.url) self.load(tabId, props.url);
					return { ...tab };
				},
				get: async (tabId) => {
					const tab = self.tabs.get(tabId);
					if (!tab) throw new Error(`No tab with id: ${tabId}`);
					return { ...tab };
				},
				remove: async (ids) => {
					for (const id of Array.isArray(ids) ? ids : [ids]) {
						self.tabs.delete(id);
						self.events.tabsRemoved.fire(id, { windowId: 1, isWindowClosing: false });
					}
				},
				query: async ({ windowId, active }) =>
					[...self.tabs.values()].filter((tab) => (windowId === undefined || tab.windowId === windowId) && (active === undefined || tab.active === active)),
				group: async ({ tabIds, groupId, createProperties }) => {
					const id = groupId ?? self.nextGroup++;
					if (!self.groups.has(id)) self.groups.set(id, { id, windowId: createProperties?.windowId ?? 1 });
					for (const tabId of Array.isArray(tabIds) ? tabIds : [tabIds]) {
						self.tabs.get(tabId)!.groupId = id;
						// Chrome reports the grouping as a tab update, possibly before
						// the caller has recorded the tab.
						self.events.tabsUpdated.fire(tabId, { groupId: id }, self.tabs.get(tabId));
					}
					return id;
				},
				ungroup: async (ids) => {
					for (const id of Array.isArray(ids) ? ids : [ids]) self.tabs.get(id)!.groupId = -1;
				},
				sendMessage: async (tabId, message, options) => {
					const answer = self.frameResponder?.(options?.frameId ?? 0, message as Record<string, unknown>);
					if (answer !== undefined) return { ok: true, value: answer };
					if (!self.injected.has(tabId)) throw new Error("Could not establish connection. Receiving end does not exist.");
					try {
						const value = await handleContentRequest(document, self.registries.get(tabId)!, message as never);
						// jsdom's document lives at its own address; in Chrome a top
						// frame's document is at the tab's, so report that.
						if ((options?.frameId ?? 0) === 0 && value && typeof value === "object" && "documentId" in value) {
							const tab = self.tabs.get(tabId);
							return { ok: true, value: { ...value, url: tab?.url ?? "", title: tab?.title ?? "" } };
						}
						return { ok: true, value };
					} catch (error) {
						const bridge = error as BridgeError;
						return { ok: false, error: { code: bridge.code ?? "X", message: bridge.message } };
					}
				},
				captureVisibleTab: async (windowId) => {
					await new Promise((resolve) => setTimeout(resolve, 5));
					self.duringCapture?.();
					const front = [...self.tabs.values()].find((tab) => tab.windowId === windowId && tab.active);
					self.captures.push(front?.id ?? -1);
					return CAPTURE_PNG;
				},
				goBack: async () => undefined,
				onRemoved: self.events.tabsRemoved,
				onUpdated: self.events.tabsUpdated,
				onActivated: self.events.tabsActivated,
			},
			tabGroups: {
				update: async (groupId, props) => Object.assign(self.groups.get(groupId)!, props) as never,
				get: async (groupId) => self.groups.get(groupId) as never,
				onRemoved: self.events.groupsRemoved,
			},
			windows: {
				create: async ({ url }) => {
					self.windowsCreated.push(url ?? "");
					return { id: self.nextWindow++, focused: true };
				},
				get: async (windowId) => ({ id: windowId, focused: false, state: self.windowStates.get(windowId) ?? "normal" }),
				getLastFocused: async () => {
					if (!self.userWindow) throw new Error("No last-focused window");
					return { ...self.userWindow, focused: true, type: "normal" };
				},
				update: async (windowId, props) => {
					self.windowUpdates.push({ windowId, ...props });
					if (props.state) self.windowStates.set(windowId, props.state);
					return { id: windowId, focused: false };
				},
				remove: async (windowId) => {
					self.windowsRemoved.push(windowId);
					for (const [id, tab] of self.tabs) if (tab.windowId === windowId) self.tabs.delete(id);
				},
				onRemoved: self.events.windowsRemoved,
			},
			scripting: {
				executeScript: async (injection) => {
					const { target } = injection;
					const url = self.tabs.get(target.tabId)?.url ?? "";
					if (url.startsWith("chrome://")) throw new Error("Cannot access a chrome:// URL");
					self.injected.add(target.tabId);
					// Mouse capture cleanup: one tracked pointer that releases cleanly.
					const capture = "args" in injection ? injection.args[0] : undefined;
					if (capture === "observed") return [{ result: 1 }];
					if (capture === "release") return [{ result: true }];
					return [];
				},
			},
			debugger: {
				attach: async () => void self.attached++,
				detach: async () => undefined,
				sendCommand: async (target, method, params) => {
					self.debuggerCalls.push({ method, params, tabId: target.tabId });
					if (method === "Input.dispatchMouseEvent") self.onMouse?.(params as Record<string, unknown>);
					if (method === "Input.dispatchKeyEvent") {
						// Like Chrome, a CDP key event goes to whatever has focus.
						const key = params as { type?: string; key?: string };
						const type = key.type === "keyUp" ? "keyup" : key.type === "keyDown" || key.type === "rawKeyDown" ? "keydown" : undefined;
						if (type) {
							if (type === "keydown") self.beforeKey?.();
							(document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent(type, { key: key.key, bubbles: true, cancelable: true }));
						}
					}
					if (method === "Page.captureScreenshot") {
						if (self.hangingScreenshots > 0) {
							self.hangingScreenshots--;
							return new Promise(() => undefined);
						}
						return { data: CAPTURE_PNG.slice(CAPTURE_PNG.indexOf(",") + 1) };
					}
					return {};
				},
				onEvent: self.events.debuggerEvent,
				onDetach: self.events.debuggerDetach,
			},
			permissions: {
				contains: async (request) => (request.permissions?.includes("debugger") ? self.granted.debugger : self.granted.origins),
				request: async () => true,
			},
			storage: { local: self.local, session: self.session },
			webNavigation: {
				getAllFrames: async () => self.frames,
				onCommitted: self.events.navCommitted,
				onReferenceFragmentUpdated: self.events.navFragment,
				onDOMContentLoaded: self.events.navDomContentLoaded,
				onCompleted: self.events.navCompleted,
				onErrorOccurred: self.events.navError,
			},
			webRequest: { onBeforeRequest: self.events.requestStarted, onCompleted: self.events.requestCompleted, onErrorOccurred: event() } as never,
			alarms: { create: async () => undefined, onAlarm: event() },
			action: { setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined, setTitle: async () => undefined },
		} as ChromeApi;
	}
}

function setup() {
	const fake = new FakeChrome();
	const chrome = fake.api();
	const sessions = new SessionTabRegistry(chrome);
	sessions.start();
	const consent = new ConsentManager(chrome);
	consent.start();
	const executor = new Executor({ chrome, sessions, consent, trusted: new TrustedInput(chrome), network: new NetworkCapture(chrome, sessions) });
	executor.start();
	const run = (action: string, args: Record<string, unknown> = {}, sessionId = "s1") =>
		executor.execute(sessionId, action, args, new AbortController().signal) as Promise<Record<string, unknown>>;
	const approve = async (sessionId = "s1", trusted = true) => {
		await consent.decide({ type: "ao-consent-decision", sessionId, allow: true, trusted });
	};
	return { fake, chrome, sessions, consent, executor, run, approve };
}

describe("Executor", () => {
	it("revoking approval stops a click waiting for geometry before trusted dispatch", async () => {
		const fake = new FakeChrome();
		const chrome = fake.api();
		const bridge = new Bridge(chrome);
		await bridge.consent.decide({ type: "ao-consent-decision", sessionId: "s1", allow: true, trusted: true });
		const runtime = bridge as unknown as {
			runCommand(message: unknown): Promise<void>;
			handleUi(message: unknown): Promise<unknown>;
			port: { postMessage: ReturnType<typeof vi.fn> };
		};
		runtime.port = { postMessage: vi.fn() };
		await runtime.runCommand({ requestId: "open", sessionId: "s1", action: "open", args: { url: "https://shop.test/" } });
		await runtime.runCommand({ requestId: "snapshot", sessionId: "s1", action: "snapshot", args: { interactive: true } });
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const geometry = vi.fn();
		const original = chrome.tabs.sendMessage;
		vi.spyOn(chrome.tabs, "sendMessage").mockImplementation(async (tabId, message, options) => {
			const result = await original(tabId, message, options);
			if ((message as { op?: string }).op === "geometry") {
				geometry();
				await gate;
			}
			return result;
		});
		const pending = runtime.runCommand({ requestId: "click", sessionId: "s1", action: "click", args: { ref: "e1" } });
		await vi.waitFor(() => expect(geometry).toHaveBeenCalled());
		await runtime.handleUi({ type: "ao-ui-revoke", sessionId: "s1" });
		expect((await bridge.consent.approvals()).s1).toBeUndefined();
		release();
		await pending;
		expect(runtime.port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: "click", ok: false, error: expect.objectContaining({ code: "BROWSER_COMMAND_CANCELED" }) }));
		expect(fake.debuggerCalls.filter((call) => call.method.startsWith("Input."))).toEqual([]);
	});
	it("stops capture immediately when the user reclaims a tab", async () => {
		const { fake, run, approve, sessions } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		await run("network-start", { durationSeconds: 30 });
		const tab = [...fake.tabs.values()][0]!;
		const request = { tabId: tab.id!, requestId: "one", url: "https://shop.test/public", method: "GET", type: "xmlhttprequest", timeStamp: 1, frameId: 0 };
		fake.events.requestStarted.fire(request);
		tab.groupId = -1;
		fake.events.tabsUpdated.fire(tab.id, { groupId: -1 }, tab);
		await vi.waitFor(() => expect(sessions.ownerOf(tab.id!)).toBeUndefined());
		fake.events.requestStarted.fire({ ...request, requestId: "two", url: "https://shop.test/private/records/123" });
		fake.events.requestCompleted.fire({ ...request, statusCode: 200, timeStamp: 2 });
		const result = await run("network-list");
		expect(result).toMatchObject({ active: false, stopReason: "ownership-lost", requestCount: 1 });
		expect(result.requests).toEqual([expect.objectContaining({ url: "https://shop.test/public" })]);
		expect((result.requests as Record<string, unknown>[])[0]).not.toHaveProperty("status");
	});

	it("does not navigate when cancellation happens during policy lookup", async () => {
		const { chrome, fake, executor, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		const controller = new AbortController();
		const original = chrome.storage.local.get;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		vi.spyOn(chrome.storage.local, "get").mockImplementation(async (keys) => {
			const result = await original(keys);
			if (keys === POLICY_KEY) await gate;
			return result;
		});
		const update = vi.spyOn(chrome.tabs, "update");
		const pending = executor.execute("s1", "open", { url: "https://shop.test/done" }, controller.signal);
		await vi.waitFor(() => expect(chrome.storage.local.get).toHaveBeenCalledWith(POLICY_KEY));
		controller.abort();
		release();
		await expect(pending).rejects.toMatchObject({ code: "BROWSER_COMMAND_CANCELED" });
		expect(update).not.toHaveBeenCalled();
		expect([...fake.tabs.values()][0]!.url).toBe("https://shop.test/");
	});

	it("selects a loaded srcdoc child with an empty element source", async () => {
		const { fake, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		fake.frames = [{ frameId: 0, parentFrameId: -1, url: "https://shop.test/" }, { frameId: 1, parentFrameId: 0, url: "about:srcdoc" }];
		fake.frameResponder = (_frameId, message) => message.op === "frameOffset" ? { src: "", name: "Embedded form" } : undefined;
		await expect(run("frame", { target: "eFrame" })).resolves.toMatchObject({ frame: "eFrame", name: "Embedded form" });
	});
	beforeEach(() => {
		vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 10, top: 20, width: 100, height: 30, right: 110, bottom: 50, x: 10, y: 20, toJSON: () => ({}) } as DOMRect);
	});
	afterEach(() => vi.restoreAllMocks());

	it("asks for consent before the first command and honours a denial", async () => {
		const { fake, consent, run } = setup();
		const pending = run("tabs");
		await vi.waitFor(() => expect(fake.windowsCreated).toHaveLength(1));
		expect(fake.windowsCreated[0]).toContain("consent.html?session=s1");
		await consent.decide({ type: "ao-consent-decision", sessionId: "s1", allow: false, trusted: false });
		await expect(pending).rejects.toMatchObject({ code: "BROWSER_CHROME_CONSENT_DENIED" });
		await expect(run("tabs")).rejects.toMatchObject({ code: "BROWSER_CHROME_CONSENT_DENIED" });
		expect(fake.windowsCreated).toHaveLength(1);
	});

	it("opens pages in the session's own AO tab group and snapshots them", async () => {
		const { fake, run, approve } = setup();
		await approve();
		const opened = await run("open", { url: "https://shop.test/" });
		expect(opened).toMatchObject({ url: "https://shop.test/", title: "Shop", isLoading: false, target: { tabId: "t1", origin: "https://shop.test" } });
		const [group] = [...fake.groups.values()];
		expect(group).toMatchObject({ title: "Orchestrator · s1" });
		const [tab] = [...fake.tabs.values()];
		expect(tab!.groupId).toBe(group!.id);
		expect(tab!.active).toBe(false);

		const snapshot = await run("snapshot", { interactive: true });
		expect(snapshot.text).toContain('- button "Buy now" [ref=');
		expect(snapshot).toMatchObject({ untrustedExternalContent: true, target: { tabId: "t1" } });

		const first = await run("snapshot", { interactive: true, delta: true });
		expect(first).toMatchObject({ kind: "full", revision: 1 });
		expect(await run("snapshot", { interactive: true, delta: true })).toMatchObject({ kind: "unchanged", revision: 2, baseRevision: 1 });
	});

	it("opens each session's tab group in the background of the user's window", async () => {
		const { fake, run, approve } = setup();
		fake.userWindow = { id: 1 };
		const mine = await fake.api().tabs.create({ url: "https://personal.test/", active: true, windowId: 1 });
		await approve("s1");
		await approve("s2");
		await run("open", { url: "https://shop.test/" }, "s1");
		const tabOf = (url: string) => [...fake.tabs.values()].find((tab) => tab.url === url)!;
		// The user's tab stays in front while the agent works behind it.
		const { refs } = (await run("snapshot", { interactive: true }, "s1")) as { refs: Record<string, { name: string }> };
		const buy = Object.entries(refs).find(([, info]) => info.name === "Buy now")![0];
		expect(await run("click", { ref: buy }, "s1")).toMatchObject({ inputTier: "trusted" });
		expect(await run("screenshot", {}, "s1")).toMatchObject({ width: 1, height: 1 });
		expect(fake.tabs.get(mine.id!)!.active).toBe(true);
		expect(tabOf("https://shop.test/").active).toBe(false);

		await run("open", { url: "https://shop.test/done" }, "s2");
		expect(fake.windowsCreated).toEqual([]);
		expect(tabOf("https://shop.test/").windowId).toBe(1);
		expect(tabOf("https://shop.test/done").windowId).toBe(1);
		expect(tabOf("https://shop.test/").groupId).not.toBe(tabOf("https://shop.test/done").groupId);
		expect(fake.tabs.get(mine.id!)!.active).toBe(true);

		// Ending a session never closes the user's window.
		await run("__destroy-session", {}, "s1");
		expect(fake.windowsRemoved).toEqual([]);
		expect(fake.tabs.get(mine.id!)).toBeDefined();
	});

	it("never opens a session in an incognito window", async () => {
		const { fake, run, approve } = setup();
		fake.userWindow = { id: 1, incognito: true };
		await approve();
		await run("open", { url: "https://shop.test/" });
		expect(fake.windowsCreated).toHaveLength(1);
		expect([...fake.tabs.values()].find((tab) => tab.url === "https://shop.test/")!.windowId).not.toBe(1);
	});

	it("falls back to an unfocused window of its own when the user has none open", async () => {
		const { fake, run, approve } = setup();
		await approve("s1");
		await approve("s2");
		await run("open", { url: "https://shop.test/" }, "s1");
		await run("open", { url: "https://shop.test/done" }, "s2");
		const windowOf = (url: string) => [...fake.tabs.values()].find((tab) => tab.url === url)!.windowId;
		expect(fake.windowsCreated).toHaveLength(2);
		expect(windowOf("https://shop.test/")).not.toBe(windowOf("https://shop.test/done"));
		// A second tab for a session joins that session's window.
		await run("tab-new", { url: "https://shop.test/more" }, "s1");
		expect(windowOf("https://shop.test/more")).toBe(windowOf("https://shop.test/"));
	});

	it("closes a finished session's window when everything in it was the session's", async () => {
		const { fake, run, approve } = setup();
		await approve("s1");
		await approve("s2");
		await run("open", { url: "https://shop.test/" }, "s1");
		await run("open", { url: "https://shop.test/done" }, "s2");
		await run("tab-new", { url: "https://shop.test/more" }, "s1");
		const windowOf = (url: string) => [...fake.tabs.values()].find((tab) => tab.url === url)!.windowId;
		const own = windowOf("https://shop.test/");
		const other = windowOf("https://shop.test/done");
		await run("__destroy-session", {}, "s1");
		expect(fake.windowsRemoved).toEqual([own]);
		expect(fake.windowsRemoved).not.toContain(other);
	});

	it("keeps the window and the pages when the user has their own tab in it", async () => {
		const { fake, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		const page = [...fake.tabs.values()].find((tab) => tab.url === "https://shop.test/")!;
		const personal = await fake.api().tabs.create({ url: "https://personal.test/", active: true, windowId: page.windowId });
		await run("__destroy-session");
		expect(fake.windowsRemoved).toEqual([]);
		expect(fake.tabs.get(personal.id!)).toBeDefined();
		expect(fake.tabs.get(page.id!)?.groupId).toBe(-1);
	});

	it("keeps the window when the user handed the session one of their tabs", async () => {
		const { fake, run, approve, sessions } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		const page = [...fake.tabs.values()].find((tab) => tab.url === "https://shop.test/")!;
		const handed = await fake.api().tabs.create({ url: "https://personal.test/", active: false, windowId: page.windowId });
		const tab = fake.tabs.get(handed.id!)!;
		tab.groupId = page.groupId;
		fake.events.tabsUpdated.fire(handed.id, { groupId: page.groupId }, tab);
		await vi.waitFor(() => expect(sessions.ownerOf(handed.id!)).toBeDefined());
		await run("__destroy-session");
		expect(fake.windowsRemoved).toEqual([]);
		expect(fake.tabs.get(handed.id!)?.groupId).toBe(-1);
	});

	it("uses trusted input and screenshots while the agent window is minimized or covered, without touching it", async () => {
		const { fake, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		const sessionWindow = [...fake.tabs.values()].find((tab) => tab.url === "https://shop.test/")!.windowId;
		fake.windowStates.set(sessionWindow, "minimized");
		fake.frameResponder = (frameId, message) => (message.op === "ping" && frameId === 0 ? { visibility: "hidden" } : undefined);
		const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
		const buy = Object.entries(refs).find(([, info]) => info.name === "Buy now")![0];
		fake.debuggerCalls.length = 0;
		expect(await run("click", { ref: buy })).toMatchObject({ inputTier: "trusted" });
		expect(await run("press", { key: "Enter" })).toMatchObject({ pressed: "Enter" });
		expect(await run("screenshot")).toMatchObject({ width: 1, height: 1 });
		expect(fake.windowUpdates).toEqual([]);
		expect(fake.captures).toEqual([]);
		// Pages that check focus see the agent's tab as focused while it acts.
		const focus = fake.debuggerCalls.filter((call) => call.method === "Emulation.setFocusEmulationEnabled").map((call) => call.params?.enabled);
		expect(focus).toEqual([true, false, true, false, true, false]);
	});

	it("blocks denied sites and non-web pages", async () => {
		const { fake, run, approve } = setup();
		await approve();
		await expect(run("open", { url: "https://www.paypal.com/" })).rejects.toMatchObject({ code: "BROWSER_SITE_BLOCKED" });
		await expect(run("open", { url: "file:///etc/hosts" })).rejects.toMatchObject({ code: "BROWSER_URL_FORBIDDEN" });
		await run("open", { url: "https://shop.test/" });
		await fake.local.set({ [POLICY_KEY]: { ...DEFAULT_SITE_POLICY, deny: ["shop.test"] } });
		await expect(run("snapshot")).rejects.toMatchObject({ code: "BROWSER_SITE_BLOCKED" });
	});

	it("clicks with trusted input by default and synthetic input where the site requires", async () => {
		const { fake, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
		const buy = Object.entries(refs).find(([, info]) => info.name === "Buy now")![0];
		const clicked = await run("click", { ref: buy });
		expect(clicked).toMatchObject({ inputTier: "trusted" });
		const mouse = fake.debuggerCalls.filter((call) => call.method === "Input.dispatchMouseEvent");
		expect(mouse.map((call) => call.params?.type)).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
		expect(mouse[1]!.params).toMatchObject({ x: 60, y: 35, button: "left" });
		expect(fake.debuggerCalls.some((call) => call.method.startsWith("Runtime."))).toBe(false);

		await fake.local.set({ [POLICY_KEY]: { ...DEFAULT_SITE_POLICY, syntheticInput: ["shop.test"] } });
		const attached = fake.attached;
		let synthetic = 0;
		document.getElementById("buy")!.addEventListener("click", () => synthetic++);
		expect(await run("click", { ref: buy })).toMatchObject({ inputTier: "synthetic" });
		expect(fake.attached).toBe(attached);
		expect(synthetic).toBe(1);
	});

	it("forgets a closed tab's frame commits", async () => {
		const { fake, executor } = setup();
		fake.events.navCommitted.fire({ tabId: 999, frameId: 0 });
		fake.events.navCommitted.fire({ tabId: 999, frameId: 3 });
		fake.events.navCommitted.fire({ tabId: 1000, frameId: 3 });
		const internals = executor as unknown as { frameCommits: Map<string, number>; pendingReleaseDisarms: Map<number, unknown> };
		internals.pendingReleaseDisarms.set(999, { guards: [] });
		fake.events.tabsRemoved.fire(999, {});
		expect([...internals.frameCommits.keys()]).toEqual(["1000:3"]);
		expect(internals.pendingReleaseDisarms.has(999)).toBe(false);
	});

	it("describes an action's target for the approval gate without dispatching input", async () => {
		const { fake, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
		const buy = Object.entries(refs).find(([, info]) => info.name === "Buy now")![0];
		let clicks = 0;
		document.getElementById("buy")!.addEventListener("click", () => clicks++);
		const before = fake.debuggerCalls.length;

		expect(await run("describe", { action: "click", ref: buy })).toMatchObject({
			target: { role: "button", name: "Buy now", tag: "button", pageUrl: "https://shop.test/", pageTitle: "Shop" },
			untrustedExternalContent: true,
		});
		expect(await run("describe", { action: "act", instruction: "the buy now button" })).toMatchObject({
			target: { role: "button", name: "Buy now", instruction: "the buy now button" },
		});
		expect(await run("describe", { action: "act", instruction: "the checkout button" })).toEqual({
			target: { pageUrl: "https://shop.test/", pageTitle: "Shop", instruction: "the checkout button" },
			binding: { tabId: "t1", document: expect.any(String) },
			untrustedExternalContent: true,
		});
		(document.getElementById("q") as HTMLInputElement).focus();
		expect(await run("describe", { action: "press", key: "Enter" })).toMatchObject({
			target: { role: "textbox", name: "Search", isSubmit: false },
		});
		expect(clicks).toBe(0);
		expect(fake.debuggerCalls.slice(before).some((call) => call.method.startsWith("Input."))).toBe(false);
	});

	it("describes without capturing the tab unless an image is asked for", async () => {
		const { fake, run, approve } = setup();
		await approve("s1", false);
		await run("open", { url: "https://shop.test/" });
		const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
		const buy = Object.entries(refs).find(([, info]) => info.name === "Buy now")![0];
		const shots = () => fake.captures.length + fake.debuggerCalls.filter((call) => call.method === "Page.captureScreenshot").length;
		const before = shots();
		const plain = await run("describe", { action: "click", ref: buy });
		expect(plain).toMatchObject({ target: { name: "Buy now" } });
		expect(plain).not.toHaveProperty("image");
		expect(shots()).toBe(before);
		await run("describe", { action: "click", ref: buy, image: true });
		expect(shots()).toBeGreaterThan(before);
	});

	it("drags an approved drag only onto the drop target the user approved", async () => {
		const { fake, run, approve } = setup();
		await approve("s1", true);
		await run("open", { url: "https://shop.test/" });
		const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
		const refOf = (name: string) => Object.entries(refs).find(([, info]) => info.name === name)![0];
		const help = refOf("Help");
		const buy = refOf("Buy now");
		const { binding } = (await run("describe", { action: "drag", ref: buy })) as { binding: Record<string, unknown> };
		const moves = () => fake.debuggerCalls.filter((call) => call.method === "Input.dispatchMouseEvent").length;
		const before = moves();
		for (const stale of [{ ...binding, ref: help }, { ...binding, document: "older-document" }, { ...binding, tabId: "t2" }]) {
			await expect(run("drag", { ref: help, targetRef: buy, approvalBinding: stale })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		}
		expect(moves()).toBe(before);
		// Chrome delivers the release to the approved target under the pointer.
		const target = document.getElementById("buy")!;
		Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => target });
		Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [target, document.body] });
		fake.onMouse = (params) => {
			if (params.type === "mouseReleased") target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, clientX: Number(params.x), clientY: Number(params.y) }));
		};
		try {
			await run("drag", { ref: help, targetRef: buy, approvalBinding: binding });
		} finally {
			delete (document as { elementFromPoint?: unknown }).elementFromPoint;
			delete (document as { elementsFromPoint?: unknown }).elementsFromPoint;
		}
		expect(moves()).toBeGreaterThan(before);
	});

	it("refuses an approved drag whose page is replaced after the first binding check, before any input", async () => {
		const { fake, chrome, run, approve } = setup();
		await approve("s1", true);
		await run("open", { url: "https://shop.test/" });
		const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
		const refOf = (name: string) => Object.entries(refs).find(([, info]) => info.name === name)![0];
		const { binding } = (await run("describe", { action: "drag", ref: refOf("Buy now") })) as { binding: Record<string, unknown> };
		// The page navigates while the drag reads geometry; Chrome has not
		// reported the commit yet.
		let replaced = false;
		fake.frameResponder = (_frameId, message) => (replaced && message.op === "ping" ? { documentId: "replacement-document" } : undefined);
		const original = chrome.tabs.sendMessage;
		const ops: string[] = [];
		vi.spyOn(chrome.tabs, "sendMessage").mockImplementation(async (tabId, message, options) => {
			ops.push(String((message as { op?: string }).op));
			const result = await original(tabId, message, options);
			if ((message as { op?: string }).op === "geometry") replaced = true;
			return result;
		});
		const before = fake.debuggerCalls.length;

		await expect(run("drag", { ref: refOf("Help"), targetRef: refOf("Buy now"), approvalBinding: binding })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		expect(fake.debuggerCalls.slice(before).some((call) => call.method.startsWith("Input."))).toBe(false);
		// Refused before arming a guard, so it has none to disarm.
		expect(ops.filter((op) => op.endsWith("-release"))).toEqual([]);
	});

	it("stops an approved drag before the drop once the page commits another document mid-gesture", async () => {
		const { fake, run, approve } = setup();
		await approve("s1", true);
		await run("open", { url: "https://shop.test/" });
		const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
		const refOf = (name: string) => Object.entries(refs).find(([, info]) => info.name === name)![0];
		const { binding } = (await run("describe", { action: "drag", ref: refOf("Buy now") })) as { binding: Record<string, unknown> };
		const tabId = [...fake.tabs.values()].find((tab) => tab.url === "https://shop.test/")!.id!;
		let held = 0;
		fake.onMouse = (params) => {
			if (params.type === "mouseMoved" && params.buttons === 1 && ++held === 3) fake.events.navCommitted.fire({ tabId, frameId: 0, url: "https://shop.test/done" });
		};
		const before = fake.debuggerCalls.length;

		await expect(run("drag", { ref: refOf("Help"), targetRef: refOf("Buy now"), approvalBinding: binding })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		const mouse = fake.debuggerCalls.slice(before).filter((call) => call.method === "Input.dispatchMouseEvent").map((call) => call.params!);
		expect(mouse.filter((params) => params.type === "mouseMoved" && params.buttons === 1)).toHaveLength(3);
		// Nothing is released over the page: no drop reaches the new document.
		expect(mouse.some((params) => params.type === "mouseReleased" && Number(params.x) >= 0)).toBe(false);
		// The held button is released outside the viewport instead.
		expect(mouse.some((params) => params.type === "mouseReleased" && params.x === -1 && params.y === -1)).toBe(true);
	});

	describe("approved drag release", () => {
		// jsdom has no layout: the test says what is under the release point.
		let under: Element[] = [];
		beforeEach(() => {
			under = [];
			Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => under });
			Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => under[0] ?? null });
		});
		afterEach(() => {
			delete (document as { elementsFromPoint?: unknown }).elementsFromPoint;
			delete (document as { elementFromPoint?: unknown }).elementFromPoint;
		});
		// Chrome delivers the trusted release to whatever is under the pointer.
		const release = (target: Element, params: Record<string, unknown>) =>
			target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, clientX: Number(params.x), clientY: Number(params.y) }));

		it("holds back an approved drag's release when the page swaps the drop target in place", async () => {
			const { fake, run, approve } = setup();
			await approve("s1", true);
			await run("open", { url: "https://shop.test/" });
			const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
			const refOf = (name: string) => Object.entries(refs).find(([, info]) => info.name === name)![0];
			const { binding } = (await run("describe", { action: "drag", ref: refOf("Buy now") })) as { binding: Record<string, unknown> };
			let dropped = 0;
			fake.onMouse = (params) => {
				if (params.type !== "mouseReleased") return;
				// Same document, no navigation: the approved button is replaced
				// by another at the same place just before the release lands.
				const replacement = document.createElement("button");
				replacement.textContent = "Buy now";
				replacement.addEventListener("mouseup", () => dropped++);
				document.getElementById("buy")!.replaceWith(replacement);
				under = [replacement, document.body];
				release(replacement, params);
			};

			await expect(run("drag", { ref: refOf("Help"), targetRef: refOf("Buy now"), approvalBinding: binding })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
			expect(dropped).toBe(0);
		});

		it("refuses an approved drag whose release never reaches the approved frame", async () => {
			const { fake, run, approve } = setup();
			await approve("s1", true);
			await run("open", { url: "https://shop.test/" });
			const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
			const refOf = (name: string) => Object.entries(refs).find(([, info]) => info.name === name)![0];
			const { binding } = (await run("describe", { action: "drag", ref: refOf("Buy now") })) as { binding: Record<string, unknown> };
			// An iframe now covers the drop point: Chrome delivers the release
			// into it, and this document sees nothing.
			fake.onMouse = () => undefined;

			await expect(run("drag", { ref: refOf("Help"), targetRef: refOf("Buy now"), approvalBinding: binding })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		});

		it("drops nothing onto the page once an approved drag's guards could have run out", async () => {
			const { fake, run, approve } = setup();
			await approve("s1", true);
			await run("open", { url: "https://shop.test/" });
			const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
			const refOf = (name: string) => Object.entries(refs).find(([, info]) => info.name === name)![0];
			const { binding } = (await run("describe", { action: "drag", ref: refOf("Buy now") })) as { binding: Record<string, unknown> };
			const start = Date.now();
			let elapsed = 0;
			const clock = vi.spyOn(Date, "now").mockImplementation(() => start + elapsed);
			// The page holds the drag for longer than the guards' window.
			fake.onMouse = (params) => {
				if (params.type === "mousePressed") elapsed = 9_000;
			};
			const before = fake.debuggerCalls.length;
			try {
				await expect(run("drag", { ref: refOf("Help"), targetRef: refOf("Buy now"), approvalBinding: binding })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
			} finally {
				clock.mockRestore();
			}
			const mouse = fake.debuggerCalls.slice(before).filter((call) => call.method === "Input.dispatchMouseEvent").map((call) => call.params!);
			expect(mouse.some((params) => params.type === "mouseReleased" && Number(params.x) >= 0)).toBe(false);
		});

		it("completes an approved drag whose dragged element follows the pointer onto the target", async () => {
			const { fake, run, approve } = setup();
			await approve("s1", true);
			await run("open", { url: "https://shop.test/" });
			const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
			const refOf = (name: string) => Object.entries(refs).find(([, info]) => info.name === name)![0];
			const { binding } = (await run("describe", { action: "drag", ref: refOf("Buy now") })) as { binding: Record<string, unknown> };
			const source = document.querySelector("a")!;
			const buy = document.getElementById("buy")!;
			fake.onMouse = (params) => {
				if (params.type !== "mouseReleased") return;
				// The dragged element sits under the pointer, over the target.
				under = [source, buy, document.body];
				release(source, params);
			};

			await expect(run("drag", { ref: refOf("Help"), targetRef: refOf("Buy now"), approvalBinding: binding })).resolves.toMatchObject({ dragged: true });
		});

		it("fails closed when the approved frame does not answer whether the drop landed", async () => {
			const { fake, chrome, run, approve } = setup();
			await approve("s1", true);
			await run("open", { url: "https://shop.test/" });
			const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
			const refOf = (name: string) => Object.entries(refs).find(([, info]) => info.name === name)![0];
			const { binding } = (await run("describe", { action: "drag", ref: refOf("Buy now") })) as { binding: Record<string, unknown> };
			const buy = document.getElementById("buy")!;
			fake.onMouse = (params) => {
				if (params.type !== "mouseReleased") return;
				under = [buy, document.body];
				release(buy, params);
			};
			// The page stops answering before the guard can report.
			const original = chrome.tabs.sendMessage;
			vi.spyOn(chrome.tabs, "sendMessage").mockImplementation((tabId, message, options) =>
				(message as { op?: string }).op === "disarm-release"
					? Promise.reject(new BridgeError("BROWSER_PAGE_UNRESPONSIVE", "The page did not respond"))
					: original(tabId, message, options),
			);

			await expect(run("drag", { ref: refOf("Help"), targetRef: refOf("Buy now"), approvalBinding: binding })).rejects.toMatchObject({ code: "BROWSER_PAGE_UNRESPONSIVE" });
		});

		it("does not let a frame that never answers hold up an approved drag", async () => {
			const { fake, chrome, run, approve } = setup();
			await approve("s1", true);
			await run("open", { url: "https://shop.test/" });
			const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
			const refOf = (name: string) => Object.entries(refs).find(([, info]) => info.name === name)![0];
			const { binding } = (await run("describe", { action: "drag", ref: refOf("Buy now") })) as { binding: Record<string, unknown> };
			// An ad frame on the page never answers the extension.
			fake.frames = [
				{ frameId: 0, parentFrameId: -1, url: "https://shop.test/" },
				{ frameId: 5, parentFrameId: 0, url: "https://ads.test/slot" },
			];
			const original = chrome.tabs.sendMessage;
			vi.spyOn(chrome.tabs, "sendMessage").mockImplementation((tabId, message, options) =>
				options?.frameId === 5 ? new Promise(() => undefined) : original(tabId, message, options),
			);
			const buy = document.getElementById("buy")!;
			fake.onMouse = (params) => {
				if (params.type !== "mouseReleased") return;
				under = [buy, document.body];
				release(buy, params);
			};

			await expect(run("drag", { ref: refOf("Help"), targetRef: refOf("Buy now"), approvalBinding: binding })).resolves.toMatchObject({ dragged: true });
		});

		it("does not wait on a frame that stalls while letting go of its guard", async () => {
			const { fake, chrome, run, approve } = setup();
			await approve("s1", true);
			await run("open", { url: "https://shop.test/" });
			const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
			const refOf = (name: string) => Object.entries(refs).find(([, info]) => info.name === name)![0];
			const { binding } = (await run("describe", { action: "drag", ref: refOf("Buy now") })) as { binding: Record<string, unknown> };
			// An ad frame arms its guard in time, then is busy when asked to let go.
			fake.frames = [
				{ frameId: 0, parentFrameId: -1, url: "https://shop.test/" },
				{ frameId: 5, parentFrameId: 0, url: "https://ads.test/slot" },
			];
			const original = chrome.tabs.sendMessage;
			vi.spyOn(chrome.tabs, "sendMessage").mockImplementation((tabId, message, options) => {
				if (options?.frameId !== 5) return original(tabId, message, options);
				return (message as { op?: string }).op === "arm-release" ? Promise.resolve({ ok: true, value: { token: "token-5" } }) : new Promise(() => undefined);
			});
			const buy = document.getElementById("buy")!;
			fake.onMouse = (params) => {
				if (params.type !== "mouseReleased") return;
				under = [buy, document.body];
				release(buy, params);
			};

			const started = Date.now();
			await expect(run("drag", { ref: refOf("Help"), targetRef: refOf("Buy now"), approvalBinding: binding })).resolves.toMatchObject({ dragged: true });
			// Not the page's full answer time for the stalled frame.
			expect(Date.now() - started).toBeLessThan(5_000);
		});

		it("completes an approved drag onto an unchanged target, even when the dragged element captures the pointer", async () => {
			const { fake, run, approve } = setup();
			await approve("s1", true);
			await run("open", { url: "https://shop.test/" });
			const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
			const refOf = (name: string) => Object.entries(refs).find(([, info]) => info.name === name)![0];
			const { binding } = (await run("describe", { action: "drag", ref: refOf("Buy now") })) as { binding: Record<string, unknown> };
			const source = document.querySelector("a")!;
			let released = 0;
			source.addEventListener("mouseup", () => released++);
			fake.onMouse = (params) => {
				if (params.type !== "mouseReleased") return;
				// Pointer capture sends the release to the dragged element, though
				// the approved target is what is under the pointer.
				under = [document.getElementById("buy")!, document.body];
				release(source, params);
			};

			await expect(run("drag", { ref: refOf("Help"), targetRef: refOf("Buy now"), approvalBinding: binding })).resolves.toMatchObject({ dragged: true });
			expect(released).toBe(1);
		});
	});

	it("describes a drag's drop target for the approval gate", async () => {
		const { run, approve } = setup();
		await approve("s1", false);
		await run("open", { url: "https://shop.test/" });
		const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
		const buy = Object.entries(refs).find(([, info]) => info.name === "Buy now")![0];
		// The daemon asks about the drop target (the drag's targetRef) as ref.
		expect(await run("describe", { action: "drag", ref: buy })).toMatchObject({
			target: { role: "button", name: "Buy now", pageUrl: "https://shop.test/" },
			binding: { ref: buy },
		});
	});

	it("refuses an approved trusted click whose page is replaced after the first binding check, before any input", async () => {
		const { fake, chrome, run, approve } = setup();
		await approve("s1", true);
		await run("open", { url: "https://shop.test/" });
		const { binding } = (await run("describe", { action: "act", instruction: "the buy now button" })) as { binding: Record<string, unknown> };
		// The page navigates while the click reads geometry; Chrome has not
		// reported the commit yet.
		let replaced = false;
		fake.frameResponder = (_frameId, message) => (replaced && message.op === "ping" ? { documentId: "replacement-document" } : undefined);
		const original = chrome.tabs.sendMessage;
		const ops: string[] = [];
		vi.spyOn(chrome.tabs, "sendMessage").mockImplementation(async (tabId, message, options) => {
			ops.push(String((message as { op?: string }).op));
			const result = await original(tabId, message, options);
			if ((message as { op?: string }).op === "geometry") replaced = true;
			return result;
		});
		const before = fake.debuggerCalls.length;

		await expect(run("click", { ref: binding.ref, approvalBinding: binding })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		expect(fake.debuggerCalls.slice(before).some((call) => call.method.startsWith("Input."))).toBe(false);
		// Refused before arming a guard, so it has none to disarm.
		expect(ops.filter((op) => op.endsWith("-release"))).toEqual([]);
	});

	it("stops an approved trusted click before the release once the page commits another document", async () => {
		const { fake, run, approve } = setup();
		await approve("s1", true);
		await run("open", { url: "https://shop.test/" });
		const { binding } = (await run("describe", { action: "act", instruction: "the buy now button" })) as { binding: Record<string, unknown> };
		const tabId = [...fake.tabs.values()].find((tab) => tab.url === "https://shop.test/")!.id!;
		fake.onMouse = (params) => {
			if (params.type === "mousePressed") fake.events.navCommitted.fire({ tabId, frameId: 0, url: "https://shop.test/done" });
		};
		const before = fake.debuggerCalls.length;

		await expect(run("click", { ref: binding.ref, approvalBinding: binding })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		const mouse = fake.debuggerCalls.slice(before).filter((call) => call.method === "Input.dispatchMouseEvent").map((call) => call.params!);
		expect(mouse.some((params) => params.type === "mousePressed")).toBe(true);
		// The press is not completed into a click on the new document.
		expect(mouse.some((params) => params.type === "mouseReleased" && Number(params.x) >= 0)).toBe(false);
		// The held button is released outside the viewport instead.
		expect(mouse.some((params) => params.type === "mouseReleased" && params.x === -1 && params.y === -1)).toBe(true);
	});

	describe("approved click release", () => {
		// jsdom has no layout: the test says what is under the pointer.
		let under: Element[] = [];
		beforeEach(() => {
			under = [];
			Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => under });
			Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => under[0] ?? null });
		});
		afterEach(() => {
			delete (document as { elementsFromPoint?: unknown }).elementsFromPoint;
			delete (document as { elementFromPoint?: unknown }).elementFromPoint;
		});
		// Chrome delivers the trusted press and release to whatever is under
		// the pointer, then the click.
		const deliver = (target: Element, type: string, params: Record<string, unknown>) =>
			target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: Number(params.x), clientY: Number(params.y) }));

		it("holds back an approved click when the page swaps the button in place", async () => {
			const { fake, run, approve } = setup();
			await approve("s1", true);
			await run("open", { url: "https://shop.test/" });
			const { binding } = (await run("describe", { action: "act", instruction: "the buy now button" })) as { binding: Record<string, unknown> };
			let clicks = 0;
			const buy = document.getElementById("buy")!;
			under = [buy, document.body];
			fake.onMouse = (params) => {
				if (params.type === "mousePressed") deliver(buy, "mousedown", params);
				if (params.type !== "mouseReleased") return;
				// Same document, no navigation: another button takes the approved
				// one's place just before the release lands.
				const replacement = document.createElement("button");
				replacement.textContent = "Buy now";
				replacement.addEventListener("click", () => clicks++);
				buy.replaceWith(replacement);
				under = [replacement, document.body];
				deliver(replacement, "mouseup", params);
				deliver(replacement, "click", params);
			};

			await expect(run("click", { ref: binding.ref, approvalBinding: binding })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
			expect(clicks).toBe(0);
		});

		it("sends nothing more of an approved click once its guards could have run out", async () => {
			const { fake, run, approve } = setup();
			await approve("s1", true);
			await run("open", { url: "https://shop.test/" });
			const { binding } = (await run("describe", { action: "act", instruction: "the buy now button" })) as { binding: Record<string, unknown> };
			const start = Date.now();
			let elapsed = 0;
			const clock = vi.spyOn(Date, "now").mockImplementation(() => start + elapsed);
			// The page holds the press for longer than the guards' window.
			fake.onMouse = (params) => {
				if (params.type === "mousePressed") elapsed = 9_000;
			};
			const before = fake.debuggerCalls.length;
			try {
				await expect(run("click", { ref: binding.ref, approvalBinding: binding })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
			} finally {
				clock.mockRestore();
			}
			const mouse = fake.debuggerCalls.slice(before).filter((call) => call.method === "Input.dispatchMouseEvent").map((call) => call.params!);
			expect(mouse.some((params) => params.type === "mouseReleased" && Number(params.x) >= 0)).toBe(false);
		});

		it("refuses an approved click whose release never reaches the approved frame", async () => {
			const { fake, run, approve } = setup();
			await approve("s1", true);
			await run("open", { url: "https://shop.test/" });
			const { binding } = (await run("describe", { action: "act", instruction: "the buy now button" })) as { binding: Record<string, unknown> };
			// An iframe now covers the button: Chrome delivers the click into it,
			// and this document sees nothing.
			fake.onMouse = () => undefined;

			await expect(run("click", { ref: binding.ref, approvalBinding: binding })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		});

		it("fails closed when the approved frame does not answer whether the click landed", async () => {
			const { fake, chrome, run, approve } = setup();
			await approve("s1", true);
			await run("open", { url: "https://shop.test/" });
			const { binding } = (await run("describe", { action: "act", instruction: "the buy now button" })) as { binding: Record<string, unknown> };
			const buy = document.getElementById("buy")!;
			under = [buy, document.body];
			fake.onMouse = (params) => {
				if (params.type === "mousePressed") deliver(buy, "mousedown", params);
				if (params.type !== "mouseReleased") return;
				deliver(buy, "mouseup", params);
				deliver(buy, "click", params);
			};
			// The page stops answering before the guard can report.
			const original = chrome.tabs.sendMessage;
			vi.spyOn(chrome.tabs, "sendMessage").mockImplementation((tabId, message, options) =>
				(message as { op?: string }).op === "disarm-release"
					? Promise.reject(new BridgeError("BROWSER_PAGE_UNRESPONSIVE", "The page did not respond"))
					: original(tabId, message, options),
			);

			await expect(run("click", { ref: binding.ref, approvalBinding: binding })).rejects.toMatchObject({ code: "BROWSER_PAGE_UNRESPONSIVE" });
		});

		it("does not let a frame that never answers hold up an approved click", async () => {
			const { fake, chrome, run, approve } = setup();
			await approve("s1", true);
			await run("open", { url: "https://shop.test/" });
			const { binding } = (await run("describe", { action: "act", instruction: "the buy now button" })) as { binding: Record<string, unknown> };
			// An ad frame on the page never answers the extension.
			fake.frames = [
				{ frameId: 0, parentFrameId: -1, url: "https://shop.test/" },
				{ frameId: 5, parentFrameId: 0, url: "https://ads.test/slot" },
			];
			const original = chrome.tabs.sendMessage;
			vi.spyOn(chrome.tabs, "sendMessage").mockImplementation((tabId, message, options) =>
				options?.frameId === 5 ? new Promise(() => undefined) : original(tabId, message, options),
			);
			const buy = document.getElementById("buy")!;
			under = [buy, document.body];
			fake.onMouse = (params) => {
				if (params.type === "mousePressed") deliver(buy, "mousedown", params);
				if (params.type !== "mouseReleased") return;
				deliver(buy, "mouseup", params);
				deliver(buy, "click", params);
			};

			await expect(run("click", { ref: binding.ref, approvalBinding: binding })).resolves.toMatchObject({ clicked: true });
		});

		it("does not wait on a frame that stalls while letting go of its guard", async () => {
			const { fake, chrome, run, approve } = setup();
			await approve("s1", true);
			await run("open", { url: "https://shop.test/" });
			const { binding } = (await run("describe", { action: "act", instruction: "the buy now button" })) as { binding: Record<string, unknown> };
			// An ad frame arms its guard in time, then is busy when asked to let go.
			fake.frames = [
				{ frameId: 0, parentFrameId: -1, url: "https://shop.test/" },
				{ frameId: 5, parentFrameId: 0, url: "https://ads.test/slot" },
			];
			const original = chrome.tabs.sendMessage;
			vi.spyOn(chrome.tabs, "sendMessage").mockImplementation((tabId, message, options) => {
				if (options?.frameId !== 5) return original(tabId, message, options);
				return (message as { op?: string }).op === "arm-release" ? Promise.resolve({ ok: true, value: { token: "token-5" } }) : new Promise(() => undefined);
			});
			const buy = document.getElementById("buy")!;
			under = [buy, document.body];
			fake.onMouse = (params) => {
				if (params.type === "mousePressed") deliver(buy, "mousedown", params);
				if (params.type !== "mouseReleased") return;
				deliver(buy, "mouseup", params);
				deliver(buy, "click", params);
			};

			const started = Date.now();
			await expect(run("click", { ref: binding.ref, approvalBinding: binding })).resolves.toMatchObject({ clicked: true });
			// Not the page's full answer time for the stalled frame.
			expect(Date.now() - started).toBeLessThan(5_000);
		});

		it("completes an approved click on an unchanged button", async () => {
			const { fake, run, approve } = setup();
			await approve("s1", true);
			await run("open", { url: "https://shop.test/" });
			const { binding } = (await run("describe", { action: "act", instruction: "the buy now button" })) as { binding: Record<string, unknown> };
			let clicks = 0;
			const buy = document.getElementById("buy")!;
			buy.addEventListener("click", () => clicks++);
			under = [buy, document.body];
			fake.onMouse = (params) => {
				if (params.type === "mousePressed") deliver(buy, "mousedown", params);
				if (params.type !== "mouseReleased") return;
				deliver(buy, "mouseup", params);
				deliver(buy, "click", params);
			};

			await expect(run("click", { ref: binding.ref, approvalBinding: binding })).resolves.toMatchObject({ clicked: true });
			expect(clicks).toBe(1);
		});
	});

	it("refuses an approved action once the page, tab, or element is not the one approved", async () => {
		const { fake, run, approve } = setup();
		await approve("s1", false);
		await run("open", { url: "https://shop.test/" });
		let clicks = 0;
		document.getElementById("buy")!.addEventListener("click", () => clicks++);
		const { binding } = (await run("describe", { action: "act", instruction: "the buy now button" })) as { binding: Record<string, unknown> };
		expect(binding).toMatchObject({ tabId: "t1", ref: expect.any(String), document: expect.any(String) });

		// Another element.
		await expect(run("act", { instruction: "the buy now button", approvalBinding: { ...binding, ref: "e999" } })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		// Another document with the same refs (the page navigated while waiting).
		await expect(run("click", { ref: binding.ref, approvalBinding: { ...binding, document: "older-document" } })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		// Another tab.
		await expect(run("press", { key: "Enter", approvalBinding: { ...binding, tabId: "t2" } })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		expect(clicks).toBe(0);
		expect(fake.debuggerCalls.some((call) => call.method.startsWith("Input."))).toBe(false);

		expect(await run("act", { instruction: "the buy now button", approvalBinding: binding })).toMatchObject({ outcome: "matched" });
		expect(clicks).toBe(1);
	});

	it("refuses an approved line-break type once the page, tab, or element is not the one approved", async () => {
		const { fake, run, approve } = setup();
		await approve("s1", false);
		await run("open", { url: "https://shop.test/" });
		const field = document.getElementById("q") as HTMLInputElement;
		const { binding } = (await run("describe", { action: "act", instruction: "the search box" })) as { binding: Record<string, unknown> };
		expect(binding).toMatchObject({ ref: expect.any(String) });
		const ref = binding.ref as string;
		await expect(run("type", { ref, text: "shoes\n", approvalBinding: { ...binding, ref: "e999" } })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		await expect(run("type", { ref, text: "shoes\n", approvalBinding: { ...binding, document: "older-document" } })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		await expect(run("type", { ref, text: "shoes\n", approvalBinding: { ...binding, tabId: "t2" } })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		expect(field.value).toBe("");
		// Chrome mode inserts text without key events, so the line break
		// itself never presses Enter here.
		const keys: string[] = [];
		field.addEventListener("keydown", (event) => keys.push(event.key));
		await run("type", { ref, text: "shoes\n", approvalBinding: binding });
		expect(field.value).toContain("shoes");
		expect(keys).not.toContain("Enter");
		expect(fake.debuggerCalls.some((call) => call.method === "Input.dispatchKeyEvent")).toBe(false);
	});

	it("refuses an approved synthetic Enter if focus moves after the binding check", async () => {
		const { chrome, run, approve } = setup();
		await approve("s1", false);
		await run("open", { url: "https://shop.test/" });
		const field = document.getElementById("q") as HTMLInputElement;
		const buy = document.getElementById("buy") as HTMLButtonElement;
		field.focus();
		const { binding } = (await run("describe", { action: "press", key: "Enter" })) as { binding: Record<string, unknown> };
		const keys: string[] = [];
		buy.addEventListener("keydown", (event) => keys.push(event.key));
		// The page moves focus between the binding check and the key.
		const original = chrome.tabs.sendMessage;
		vi.spyOn(chrome.tabs, "sendMessage").mockImplementation(async (tabId, message, options) => {
			const result = await original(tabId, message, options);
			if ((message as { op?: string }).op === "ping") buy.focus();
			return result;
		});
		await expect(run("press", { key: "Enter", approvalBinding: binding })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		expect(keys).toEqual([]);
	});

	it("refuses an approved trusted Enter if focus moves before the CDP key lands", async () => {
		const { fake, run, approve } = setup();
		await approve("s1", true);
		await run("open", { url: "https://shop.test/" });
		const field = document.getElementById("q") as HTMLInputElement;
		const buy = document.getElementById("buy") as HTMLButtonElement;
		field.focus();
		const { binding } = (await run("describe", { action: "press", key: "Enter" })) as { binding: Record<string, unknown> };
		const fieldKeys: string[] = [];
		const buyKeys: string[] = [];
		field.addEventListener("keydown", (event) => fieldKeys.push(event.key));
		buy.addEventListener("keydown", (event) => buyKeys.push(event.key));
		// Focus is where it was approved: the trusted Enter goes through.
		expect(await run("press", { key: "Enter", approvalBinding: binding })).toMatchObject({ pressed: "Enter" });
		expect(fieldKeys).toEqual(["Enter"]);
		expect(fake.debuggerCalls.some((call) => call.method === "Input.dispatchKeyEvent")).toBe(true);
		// The page moves focus after every check, just before the key lands.
		fake.beforeKey = () => buy.focus();
		await expect(run("press", { key: "Enter", approvalBinding: binding })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		expect(buyKeys).toEqual([]);
	});

	it("leaves no key guard behind when an approved trusted Enter opens a dialog", async () => {
		const { fake, run, approve } = setup();
		await approve("s1", true);
		await run("open", { url: "https://shop.test/" });
		const field = document.getElementById("q") as HTMLInputElement;
		const buy = document.getElementById("buy") as HTMLButtonElement;
		field.focus();
		const { binding } = (await run("describe", { action: "press", key: "Enter" })) as { binding: Record<string, unknown> };
		const tabId = [...fake.tabs.keys()][0]!;
		// The page answers the Enter with a confirm dialog.
		const opensDialog = () => fake.events.debuggerEvent.fire({ tabId }, "Page.javascriptDialogOpening", { type: "confirm", message: "Sure?" });
		field.addEventListener("keydown", opensDialog, { once: true });
		expect(await run("press", { key: "Enter", approvalBinding: binding })).toMatchObject({ pressed: "Enter", dialogOpened: true });
		fake.events.debuggerEvent.fire({ tabId }, "Page.javascriptDialogClosed", {});
		// Later keys on other controls are the page's own and must not be held.
		const later = new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true });
		buy.dispatchEvent(later);
		expect(later.defaultPrevented).toBe(false);
		expect(await run("get", { property: "title" })).toBeDefined();
	});

	it("disarms an approved drag's release guards once the dialog its drop opened closes", async () => {
		const { fake, run, approve } = setup();
		await approve("s1", true);
		await run("open", { url: "https://shop.test/" });
		const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
		const refOf = (name: string) => Object.entries(refs).find(([, info]) => info.name === name)![0];
		const { binding } = (await run("describe", { action: "drag", ref: refOf("Buy now") })) as { binding: Record<string, unknown> };
		const tabId = [...fake.tabs.keys()][0]!;
		const buy = document.getElementById("buy")!;
		const help = document.querySelector("a")!;
		let under: Element = buy;
		Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => under });
		Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: () => [under, document.body] });
		// The drop lands on the approved target, and the page answers it with a
		// confirm dialog.
		fake.onMouse = (params) => {
			if (params.type !== "mouseReleased") return;
			buy.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, clientX: Number(params.x), clientY: Number(params.y) }));
			fake.events.debuggerEvent.fire({ tabId }, "Page.javascriptDialogOpening", { type: "confirm", message: "Sure?" });
		};
		try {
			expect(await run("drag", { ref: refOf("Help"), targetRef: refOf("Buy now"), approvalBinding: binding })).toMatchObject({ dragged: true, dialogOpened: true });
			fake.onMouse = undefined;
			fake.events.debuggerEvent.fire({ tabId }, "Page.javascriptDialogClosed", {});
			// Once the dialog is gone, the page's own releases elsewhere are not held back.
			under = help;
			await vi.waitFor(() => {
				const later = new MouseEvent("mouseup", { bubbles: true, cancelable: true });
				help.dispatchEvent(later);
				expect(later.defaultPrevented).toBe(false);
			});
		} finally {
			delete (document as { elementFromPoint?: unknown }).elementFromPoint;
			delete (document as { elementsFromPoint?: unknown }).elementsFromPoint;
		}
	});

	it("reports a held-back trusted Enter once its dialog closes", async () => {
		const { fake, run, approve } = setup();
		await approve("s1", true);
		await run("open", { url: "https://shop.test/" });
		const field = document.getElementById("q") as HTMLInputElement;
		const buy = document.getElementById("buy") as HTMLButtonElement;
		field.focus();
		const { binding } = (await run("describe", { action: "press", key: "Enter" })) as { binding: Record<string, unknown> };
		const tabId = [...fake.tabs.keys()][0]!;
		// Focus moves and the page opens a dialog before the key lands: the
		// guard holds the key back, but the page cannot report it yet.
		fake.beforeKey = () => {
			buy.focus();
			fake.events.debuggerEvent.fire({ tabId }, "Page.javascriptDialogOpening", { type: "alert", message: "Hi" });
		};
		await run("press", { key: "Enter", approvalBinding: binding }).catch(() => undefined);
		fake.beforeKey = undefined;
		fake.events.debuggerEvent.fire({ tabId }, "Page.javascriptDialogClosed", {});
		// The next command learns that the approved Enter never went through.
		await expect(run("snapshot", { interactive: true })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		// Reported once; later commands run.
		expect(await run("snapshot", { interactive: true })).toBeDefined();
	});

	it("disarms an approved click's release guards once the dialog it opened closes", async () => {
		const { fake, run, approve } = setup();
		await approve("s1", true);
		await run("open", { url: "https://shop.test/" });
		const { binding } = (await run("describe", { action: "act", instruction: "the buy now button" })) as { binding: Record<string, unknown> };
		const tabId = [...fake.tabs.keys()][0]!;
		const buy = document.getElementById("buy")!;
		const help = document.querySelector("a")!;
		let under: Element = buy;
		Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => under });
		const deliver = (target: Element, type: string, params: Record<string, unknown>) =>
			target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: Number(params.x), clientY: Number(params.y) }));
		// The click lands on the approved button, whose click handler opens a
		// confirm dialog.
		fake.onMouse = (params) => {
			if (params.type === "mousePressed") deliver(buy, "mousedown", params);
			if (params.type !== "mouseReleased") return;
			deliver(buy, "mouseup", params);
			deliver(buy, "click", params);
			fake.events.debuggerEvent.fire({ tabId }, "Page.javascriptDialogOpening", { type: "confirm", message: "Sure?" });
		};
		try {
			expect(await run("click", { ref: binding.ref, approvalBinding: binding })).toMatchObject({ clicked: true, dialogOpened: true });
			fake.onMouse = undefined;
			fake.events.debuggerEvent.fire({ tabId }, "Page.javascriptDialogClosed", {});
			// Once the dialog is gone, the page's own presses elsewhere are not held back.
			under = help;
			await vi.waitFor(() => {
				const later = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
				help.dispatchEvent(later);
				expect(later.defaultPrevented).toBe(false);
			});
		} finally {
			delete (document as { elementFromPoint?: unknown }).elementFromPoint;
		}
	});

	it("answers an approved dialog only on the tab the user approved", async () => {
		const { fake, run, approve } = setup();
		await approve("s1", true);
		await run("open", { url: "https://shop.test/" });
		const tabId = [...fake.tabs.keys()][0]!;
		// A dialog follows an action, which starts the debugger listener.
		await run("press", { key: "Tab" });
		fake.events.debuggerEvent.fire({ tabId }, "Page.javascriptDialogOpening", { type: "confirm", message: "Are you sure?" });
		const answered = () => fake.debuggerCalls.filter((call) => call.method === "Page.handleJavaScriptDialog").length;
		// Approved on another tab: refused, the dialog stays unanswered.
		await expect(run("dialog", { operation: "accept", dialogTab: "t-other" })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		expect(answered()).toBe(0);
		const { target } = (await run("dialog", { operation: "status" })) as { target: { tabId: string } };
		expect(await run("dialog", { operation: "accept", dialogTab: target.tabId })).toMatchObject({ handled: "accept" });
		expect(answered()).toBe(1);
	});

	it("describes with the URL and title of the document it read", async () => {
		const { chrome, run, approve } = setup();
		await approve("s1", false);
		await run("open", { url: "https://shop.test/" });
		// The tab navigated between reading the tab and the content reply.
		const original = chrome.tabs.sendMessage;
		vi.spyOn(chrome.tabs, "sendMessage").mockImplementation(async (tabId, message, options) => {
			const result = (await original(tabId, message, options)) as { ok: boolean; value?: Record<string, unknown> };
			if ((message as { op?: string }).op === "describe" && result?.ok && result.value) {
				return { ...result, value: { ...result.value, url: "https://other.test/after", title: "After" } };
			}
			return result;
		});
		(document.getElementById("q") as HTMLInputElement).focus();
		expect(await run("describe", { action: "press", key: "Enter" })).toMatchObject({
			target: { pageUrl: "https://other.test/after", pageTitle: "After" },
		});
	});

	it("refuses an approved act whose description found no element", async () => {
		const { run, approve } = setup();
		await approve("s1", false);
		await run("open", { url: "https://shop.test/" });
		let clicks = 0;
		document.getElementById("buy")!.addEventListener("click", () => clicks++);
		// Nothing matched when the user was asked, so they approved no element.
		const { binding } = (await run("describe", { action: "act", instruction: "the checkout button" })) as { binding: Record<string, unknown> };
		expect(binding.ref).toBeUndefined();
		await expect(run("act", { instruction: "the buy now button", approvalBinding: binding })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		expect(clicks).toBe(0);
	});

	it("refuses an approved Enter once focus has moved", async () => {
		const { run, approve } = setup();
		await approve("s1", false);
		await run("open", { url: "https://shop.test/" });
		(document.getElementById("q") as HTMLInputElement).focus();
		const { binding } = (await run("describe", { action: "press", key: "Enter" })) as { binding: Record<string, unknown> };
		expect(binding.focus).toEqual(expect.any(String));
		(document.getElementById("buy") as HTMLButtonElement).focus();
		await expect(run("press", { key: "Enter", approvalBinding: binding })).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		(document.getElementById("q") as HTMLInputElement).focus();
		expect(await run("press", { key: "Enter", approvalBinding: binding })).toMatchObject({ pressed: "Enter" });
	});

	it("resolves act instructions and reports unmatched ones with the snapshot", async () => {
		const { run, approve } = setup();
		await approve("s1", false);
		await run("open", { url: "https://shop.test/" });
		const matched = await run("act", { instruction: "the buy now button" });
		expect(matched).toMatchObject({ outcome: "matched", candidate: { role: "button", name: "Buy now" }, inputDispatched: true, retried: false });
		const filled = await run("act", { instruction: "search", action: "fill", value: "socks" });
		expect(filled).toMatchObject({ outcome: "matched" });
		expect((document.getElementById("q") as HTMLInputElement).value).toBe("socks");
		const missing = await run("act", { instruction: "the checkout wizard" });
		expect(missing).toMatchObject({ outcome: "no-match" });
		expect(String(missing.snapshot)).toContain("Buy now");
	});

	it("keeps agents inside their tab group", async () => {
		const { fake, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		const second = await run("tab-new", { url: "https://shop.test/done" });
		expect(second).toMatchObject({ id: "t2", active: true, title: "Thanks" });
		expect((await run("tabs")).tabs).toHaveLength(2);
		const t2 = [...fake.tabs.values()].find((tab) => tab.url === "https://shop.test/done")!;
		t2.groupId = -1; // The user drags it out of the AO group: the agent loses it.
		const tabs = (await run("tabs")).tabs as { id: string }[];
		expect(tabs.map((tab) => tab.id)).toEqual(["t1"]);
		expect(await run("snapshot")).toMatchObject({ target: { tabId: "t1" } });
		await expect(run("tab-select", { tabId: "t2" })).rejects.toMatchObject({ code: "TAB_NOT_FOUND" });
		await expect(run("tab-close", { tabId: "t1" })).rejects.toMatchObject({ code: "CANNOT_CLOSE_LAST_TAB" });
	});

	it("releases the session: closes its window and revokes consent", async () => {
		const { fake, consent, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		await run("tab-new");
		await run("__destroy-session");
		expect([...fake.tabs.values()]).toHaveLength(0);
		expect(await consent.approvals()).toEqual({});
	});

	it("closes blank tabs and keeps pages when the window holds a tab of the user's", async () => {
		const { fake, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		await run("tab-new");
		const windowId = [...fake.tabs.values()][0]!.windowId;
		await fake.api().tabs.create({ url: "https://personal.test/", active: true, windowId });
		await run("__destroy-session");
		expect([...fake.tabs.values()].map((tab) => tab.url).sort()).toEqual(["https://personal.test/", "https://shop.test/"]);
		expect([...fake.tabs.values()].find((tab) => tab.url === "https://shop.test/")).toMatchObject({ groupId: -1 });
	});

	it("guards the documents around a selected frame, and refuses an approved drag that drops in one", async () => {
		const { fake, run, approve } = setup();
		await approve("s1", true);
		await run("open", { url: "https://shop.test/" });
		fake.frames = [
			{ frameId: 0, parentFrameId: -1, url: "https://shop.test/" },
			{ frameId: 1, parentFrameId: 0, url: "https://shop.test/outer" },
			{ frameId: 2, parentFrameId: 1, url: "https://shop.test/inner" },
		];
		const guards: { frameId: number; message: Record<string, unknown> }[] = [];
		fake.frameResponder = (frameId, message) => {
			if (String(message.op).endsWith("-release")) guards.push({ frameId, message });
			if (message.op === "frameOffset" && frameId === 0 && message.ref === "eOuter") return { x: 100, y: 200, src: "https://shop.test/outer", name: "Outer" };
			if (message.op === "frameOffset" && frameId === 1 && message.ref === "eInner") return { x: 20, y: 30, src: "https://shop.test/inner", name: "Inner" };
			if (message.op === "geometry" && frameId === 2) return { x: 10, y: 15, width: 4, height: 4, inViewport: true };
			if (message.op === "ping") return { visibility: "visible", documentId: `doc-${frameId}` };
			if (message.op === "arm-release") return { token: `token-${frameId}` };
			// The page moved the frame: the drop landed in its own document.
			if (message.op === "disarm-release") return { mismatch: frameId === 0 };
			return undefined;
		};
		await run("frame", { target: "eOuter" });
		await run("frame", { target: "eInner" });

		await expect(
			run("drag", { ref: "eSource", targetRef: "eTarget", approvalBinding: { tabId: "t1", document: "doc-2", ref: "eTarget" } }),
		).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		expect(guards.filter((guard) => guard.message.op === "arm-release").map((guard) => [guard.frameId, guard.message.outside === true])).toEqual([
			[2, false],
			[0, true],
			[1, true],
		]);
		// Each guard is disarmed by its own token (in parallel, so in any order).
		expect(
			guards
				.filter((guard) => guard.message.op === "disarm-release")
				.map((guard) => [guard.frameId, guard.message.token])
				.sort(([a], [b]) => Number(a) - Number(b)),
		).toEqual([
			[0, "token-0"],
			[1, "token-1"],
			[2, "token-2"],
		]);
	});

	it("guards a sibling frame too, and refuses an approved drag that drops in it", async () => {
		const { fake, run, approve } = setup();
		await approve("s1", true);
		await run("open", { url: "https://shop.test/" });
		fake.frames = [
			{ frameId: 0, parentFrameId: -1, url: "https://shop.test/" },
			{ frameId: 1, parentFrameId: 0, url: "https://shop.test/outer" },
			{ frameId: 3, parentFrameId: 0, url: "https://shop.test/ad" },
		];
		const guards: { frameId: number; message: Record<string, unknown> }[] = [];
		fake.frameResponder = (frameId, message) => {
			if (String(message.op).endsWith("-release")) guards.push({ frameId, message });
			if (message.op === "frameOffset" && frameId === 0 && message.ref === "eOuter") return { x: 100, y: 200, src: "https://shop.test/outer", name: "Outer" };
			if (message.op === "geometry" && frameId === 1) return { x: 10, y: 15, width: 4, height: 4, inViewport: true };
			if (message.op === "ping") return { visibility: "visible", documentId: `doc-${frameId}` };
			if (message.op === "arm-release") return { token: `token-${frameId}` };
			// A layout change put the sibling frame under the drop point.
			if (message.op === "disarm-release") return frameId === 3 ? { mismatch: true } : { mismatch: false, released: frameId === 1 };
			return undefined;
		};
		await run("frame", { target: "eOuter" });

		await expect(
			run("drag", { ref: "eSource", targetRef: "eTarget", approvalBinding: { tabId: "t1", document: "doc-1", ref: "eTarget" } }),
		).rejects.toMatchObject({ code: "BROWSER_TARGET_CHANGED" });
		expect(guards.filter((guard) => guard.message.op === "arm-release").map((guard) => [guard.frameId, guard.message.outside === true])).toEqual([
			[1, false],
			[0, true],
			[3, true],
		]);
	});

	it("adds every enclosing frame's offset to trusted pointer coordinates", async () => {
		const { fake, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		fake.frames = [
			{ frameId: 0, parentFrameId: -1, url: "https://shop.test/" },
			{ frameId: 1, parentFrameId: 0, url: "https://shop.test/outer" },
			{ frameId: 2, parentFrameId: 1, url: "https://shop.test/inner" },
		];
		fake.frameResponder = (frameId, message) => {
			if (message.op === "frameOffset" && frameId === 0 && message.ref === "eOuter") return { x: 100, y: 200, src: "https://shop.test/outer", name: "Outer" };
			if (message.op === "frameOffset" && frameId === 1 && message.ref === "eInner") return { x: 20, y: 30, src: "https://shop.test/inner", name: "Inner" };
			if (message.op === "geometry" && frameId === 2) return { x: 10, y: 15, width: 4, height: 4, inViewport: true };
			if (message.op === "ping" && frameId === 0) return { visibility: "visible" };
			return undefined;
		};
		expect(await run("frame", { target: "eOuter" })).toMatchObject({ frame: "eOuter", name: "Outer" });
		expect(await run("frame", { target: "eInner" })).toMatchObject({ frame: "eInner", name: "Inner" });
		await run("click", { ref: "eButton" });
		const pressed = fake.debuggerCalls.find((call) => call.params?.type === "mousePressed");
		expect(pressed?.params).toMatchObject({ x: 130, y: 245 });

		// Back to the page clears the whole chain.
		await run("frame", { target: "main" });
		fake.debuggerCalls.length = 0;
		fake.frameResponder = (frameId, message) =>
			message.op === "geometry" && frameId === 0 ? { x: 10, y: 15, width: 4, height: 4, inViewport: true } : message.op === "ping" ? { visibility: "visible" } : undefined;
		await run("click", { ref: "eButton" });
		expect(fake.debuggerCalls.find((call) => call.params?.type === "mousePressed")?.params).toMatchObject({ x: 10, y: 15 });
	});

	it("guards a sibling frame too, and refuses an approved click that lands in it", async () => {
		const { fake, run, approve } = setup();
		await approve("s1", true);
		await run("open", { url: "https://shop.test/" });
		fake.frames = [
			{ frameId: 0, parentFrameId: -1, url: "https://shop.test/" },
			{ frameId: 1, parentFrameId: 0, url: "https://shop.test/outer" },
			{ frameId: 3, parentFrameId: 0, url: "https://shop.test/ad" },
		];
		const guards: { frameId: number; message: Record<string, unknown> }[] = [];
		fake.frameResponder = (frameId, message) => {
			if (String(message.op).endsWith("-release")) guards.push({ frameId, message });
			if (message.op === "frameOffset" && frameId === 0 && message.ref === "eOuter") return { x: 100, y: 200, src: "https://shop.test/outer", name: "Outer" };
			if (message.op === "geometry" && frameId === 1) return { x: 10, y: 15, width: 4, height: 4, inViewport: true };
			if (message.op === "ping") return { visibility: "visible", documentId: `doc-${frameId}` };
			if (message.op === "arm-release") return { token: `token-${frameId}` };
			// A layout change put the sibling frame under the button.
			if (message.op === "disarm-release") return frameId === 3 ? { mismatch: true } : { mismatch: false, released: frameId === 1 };
			return undefined;
		};
		await run("frame", { target: "eOuter" });

		await expect(run("click", { ref: "eButton", approvalBinding: { tabId: "t1", document: "doc-1", ref: "eButton" } })).rejects.toMatchObject({
			code: "BROWSER_TARGET_CHANGED",
		});
		expect(guards.filter((guard) => guard.message.op === "arm-release").map((guard) => [guard.frameId, guard.message.outside === true])).toEqual([
			[1, false],
			[0, true],
			[3, true],
		]);
	});

	it("guards the documents around a selected frame, and refuses an approved click that lands in one", async () => {
		const { fake, run, approve } = setup();
		await approve("s1", true);
		await run("open", { url: "https://shop.test/" });
		fake.frames = [
			{ frameId: 0, parentFrameId: -1, url: "https://shop.test/" },
			{ frameId: 1, parentFrameId: 0, url: "https://shop.test/outer" },
			{ frameId: 2, parentFrameId: 1, url: "https://shop.test/inner" },
		];
		const guards: { frameId: number; message: Record<string, unknown> }[] = [];
		fake.frameResponder = (frameId, message) => {
			if (String(message.op).endsWith("-release")) guards.push({ frameId, message });
			if (message.op === "frameOffset" && frameId === 0 && message.ref === "eOuter") return { x: 100, y: 200, src: "https://shop.test/outer", name: "Outer" };
			if (message.op === "frameOffset" && frameId === 1 && message.ref === "eInner") return { x: 20, y: 30, src: "https://shop.test/inner", name: "Inner" };
			if (message.op === "geometry" && frameId === 2) return { x: 10, y: 15, width: 4, height: 4, inViewport: true };
			if (message.op === "ping") return { visibility: "visible", documentId: `doc-${frameId}` };
			if (message.op === "arm-release") return { token: `token-${frameId}` };
			// The page moved the frame: the click landed in its own document.
			if (message.op === "disarm-release") return { mismatch: frameId === 0 };
			return undefined;
		};
		await run("frame", { target: "eOuter" });
		await run("frame", { target: "eInner" });

		await expect(run("click", { ref: "eButton", approvalBinding: { tabId: "t1", document: "doc-2", ref: "eButton" } })).rejects.toMatchObject({
			code: "BROWSER_TARGET_CHANGED",
		});
		expect(guards.filter((guard) => guard.message.op === "arm-release").map((guard) => [guard.frameId, guard.message.outside === true])).toEqual([
			[2, false],
			[0, true],
			[1, true],
		]);
		// Each guard is disarmed by its own token (in parallel, so in any order).
		expect(
			guards
				.filter((guard) => guard.message.op === "disarm-release")
				.map((guard) => [guard.frameId, guard.message.token])
				.sort(([a], [b]) => Number(a) - Number(b)),
		).toEqual([
			[0, "token-0"],
			[1, "token-1"],
			[2, "token-2"],
		]);
	});

	it("never returns another session's tab when sessions capture the same window at once", async () => {
		const { fake, run, approve } = setup();
		await approve("s1");
		await approve("s2");
		await run("open", { url: "https://shop.test/" }, "s1");
		await run("open", { url: "https://shop.test/done" }, "s2");
		const tabOf = (url: string) => [...fake.tabs.values()].find((tab) => tab.url === url)!.id!;
		const [first, second] = await Promise.all([run("screenshot", {}, "s1"), run("screenshot", {}, "s2")]);
		expect(first).toMatchObject({ target: { url: "https://shop.test/" } });
		expect(second).toMatchObject({ target: { url: "https://shop.test/done" } });
		// Each session's debugger captured its own tab, never the window's front tab.
		const shots = fake.debuggerCalls.filter((call) => call.method === "Page.captureScreenshot").map((call) => call.tabId);
		expect(shots.sort()).toEqual([tabOf("https://shop.test/"), tabOf("https://shop.test/done")].sort());
		expect(fake.captures).toEqual([]);
	});

	it("refuses pixels captured after the window switched tabs on a synthetic-input site", async () => {
		const { fake, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		await fake.local.set({ [POLICY_KEY]: { ...DEFAULT_SITE_POLICY, syntheticInput: ["shop.test"] } });
		const sessionWindow = [...fake.tabs.values()].find((tab) => tab.url === "https://shop.test/")!.windowId;
		const personal = await fake.api().tabs.create({ url: "https://personal.test/", active: false, windowId: sessionWindow });
		// The user switches the session's window to another tab during the capture.
		fake.duringCapture = () => fake.activate(personal.id!);
		await expect(run("screenshot")).rejects.toMatchObject({ code: "BROWSER_TAB_BUSY" });
		expect(fake.captures).toHaveLength(1);
		expect(fake.tabs.get(personal.id!)!.active).toBe(true);
	});

	it("never switches away from a tab the user chose in the agent's window", async () => {
		const { fake, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		const own = [...fake.tabs.values()].find((tab) => tab.url === "https://shop.test/")!;
		const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
		const buy = Object.entries(refs).find(([, info]) => info.name === "Buy now")![0];

		const personal = await fake.api().tabs.create({ url: "https://personal.test/", active: false, windowId: own.windowId });
		fake.activate(personal.id!);
		const inputBefore = fake.debuggerCalls.length;

		// Trusted input and screenshots reach the agent's background tab directly.
		expect(await run("click", { ref: buy })).toMatchObject({ inputTier: "trusted" });
		expect(await run("press", { key: "Enter" })).toBeTruthy();
		expect(await run("screenshot")).toMatchObject({ width: 1, height: 1 });
		expect(fake.tabs.get(personal.id!)!.active).toBe(true);
		expect(own.active).toBe(false);
		const after = fake.debuggerCalls.slice(inputBefore);
		expect(after.filter((call) => call.method.startsWith("Input.")).every((call) => call.tabId === own.id)).toBe(true);
		expect(after.some((call) => call.method === "Page.captureScreenshot" && call.tabId === own.id)).toBe(true);

		// A synthetic-input site falls back to captureVisibleTab, which never takes the user's tab.
		await fake.local.set({ [POLICY_KEY]: { ...DEFAULT_SITE_POLICY, syntheticInput: ["shop.test"] } });
		expect(await run("click", { ref: buy })).toMatchObject({ inputTier: "synthetic" });
		await expect(run("screenshot")).rejects.toMatchObject({ code: "BROWSER_TAB_BUSY" });
		expect(fake.tabs.get(personal.id!)!.active).toBe(true);
	});

	it("still brings an agent's own tab forward for a synthetic-input screenshot when another agent tab is in front", async () => {
		const { fake, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		await fake.local.set({ [POLICY_KEY]: { ...DEFAULT_SITE_POLICY, syntheticInput: ["shop.test"] } });
		await run("screenshot");
		await run("tab-new", { url: "https://shop.test/more" });
		const first = [...fake.tabs.values()].find((tab) => tab.url === "https://shop.test/more")!;
		await run("screenshot");
		expect(first.active).toBe(true);
	});

	it("returns from open once the page is usable, without waiting for every resource", async () => {
		const { fake, run, approve } = setup();
		await approve();
		fake.holdLoad = true;
		const started = Date.now();
		const opened = await run("open", { url: "https://shop.test/" });
		expect(opened).toMatchObject({ url: "https://shop.test/", isLoading: true });
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	it("ignores load events from the page that was already loading when open started", async () => {
		const { fake, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		const tab = [...fake.tabs.values()].find((candidate) => candidate.url === "https://shop.test/")!;
		fake.holdCommit = true;
		let settled = false;
		const opening = run("open", { url: "https://shop.test/done" }).finally(() => (settled = true));
		await vi.waitFor(() => expect(fake.deferCommit).toBeDefined());
		fake.events.navDomContentLoaded.fire({ tabId: tab.id, frameId: 0, url: "https://shop.test/" });
		fake.events.navCompleted.fire({ tabId: tab.id, frameId: 0, url: "https://shop.test/" });
		await new Promise((resolve) => setTimeout(resolve, 1_700));
		expect(settled).toBe(false);
		fake.deferCommit!();
		expect(await opening).toMatchObject({ url: "https://shop.test/done", isLoading: false });
	});

	it("finishes an open that only changes the URL fragment", async () => {
		const { fake, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		const tab = [...fake.tabs.values()].find((candidate) => candidate.url === "https://shop.test/")!;
		fake.holdCommit = true;
		const opening = run("open", { url: "https://shop.test/#more" });
		await vi.waitFor(() => expect(fake.deferCommit).toBeDefined());
		tab.url = "https://shop.test/#more";
		const started = Date.now();
		// A same-document navigation fires no DOMContentLoaded or load event.
		fake.events.navFragment.fire({ tabId: tab.id, frameId: 0, url: tab.url });
		expect(await opening).toMatchObject({ isLoading: false, target: { tabId: "t1" } });
		expect(Date.now() - started).toBeLessThan(1_000);
	});

	it("reports a fully loaded page when load finishes within the grace period", async () => {
		const { run, approve } = setup();
		await approve();
		expect(await run("open", { url: "https://shop.test/" })).toMatchObject({ isLoading: false });
	});

	it("applies the site policy to frames, not just the tab", async () => {
		const { fake, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		const contentOps: string[] = [];
		fake.frames = [
			{ frameId: 0, parentFrameId: -1, url: "https://shop.test/" },
			{ frameId: 1, parentFrameId: 0, url: "https://www.paypal.com/checkout" },
			{ frameId: 2, parentFrameId: 0, url: "https://widgets.test/form" },
		];
		fake.frameResponder = (frameId, message) => {
			if (frameId !== 0) contentOps.push(`${frameId}:${String(message.op)}`);
			if (message.op === "frameOffset" && frameId === 0 && message.ref === "ePay") return { x: 0, y: 0, src: "https://www.paypal.com/checkout", name: "Pay" };
			if (message.op === "frameOffset" && frameId === 0 && message.ref === "eWidget") return { x: 0, y: 0, src: "https://widgets.test/form", name: "Widget" };
			if (message.op === "snapshot") return { snapshot: '- textbox "Card" [ref=e1]', refs: { e1: { role: "textbox", name: "Card" } } };
			if (message.op === "fill") return { filled: true };
			return undefined;
		};

		// An allowed page embedding a denied site cannot select that frame.
		await expect(run("frame", { target: "ePay" })).rejects.toMatchObject({ code: "BROWSER_SITE_BLOCKED" });
		expect(contentOps).toEqual([]);

		// A frame that navigates to a denied site after selection is blocked.
		await run("frame", { target: "eWidget" });
		expect(await run("snapshot", { interactive: true })).toMatchObject({ text: '- textbox "Card" [ref=e1]' });
		fake.frames[2]!.url = "https://www.paypal.com/embedded";
		await expect(run("snapshot", { interactive: true })).rejects.toMatchObject({ code: "BROWSER_SITE_BLOCKED" });
		await expect(run("fill", { ref: "e1", text: "4111" })).rejects.toMatchObject({ code: "BROWSER_SITE_BLOCKED" });
		const dispatched = fake.debuggerCalls.length;
		await expect(run("press", { key: "Enter" })).rejects.toMatchObject({ code: "BROWSER_SITE_BLOCKED" });
		expect(fake.debuggerCalls).toHaveLength(dispatched);
		expect(contentOps).toEqual(["2:snapshot"]);
	});

	it("uses synthetic input when a frame on the way requires it", async () => {
		const { fake, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		await fake.local.set({ [POLICY_KEY]: { ...DEFAULT_SITE_POLICY, syntheticInput: ["widgets.test"] } });
		fake.frames = [
			{ frameId: 0, parentFrameId: -1, url: "https://shop.test/" },
			{ frameId: 2, parentFrameId: 0, url: "https://widgets.test/form" },
		];
		fake.frameResponder = (frameId, message) => {
			if (message.op === "frameOffset" && frameId === 0) return { x: 0, y: 0, src: "https://widgets.test/form", name: "Widget" };
			if (message.op === "click" && frameId === 2) return { clicked: true };
			return undefined;
		};
		await run("frame", { target: "eWidget" });
		const attached = fake.attached;
		expect(await run("click", { ref: "e1" })).toMatchObject({ inputTier: "synthetic" });
		expect(fake.attached).toBe(attached);
	});

	it("refuses panel-only actions", async () => {
		const { run } = setup();
		await expect(run("devtools-open")).rejects.toMatchObject({ code: "BROWSER_ACTION_UNSUPPORTED_IN_TARGET" });
		await expect(run("__render-check")).rejects.toMatchObject({ code: "BROWSER_ACTION_UNSUPPORTED_IN_TARGET" });
	});

	it("captures screenshots of the session tab", async () => {
		const { fake, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		const shot = await run("screenshot");
		expect(shot).toMatchObject({ width: 1, height: 1, target: { tabId: "t1" } });
		expect(fake.debuggerCalls.filter((call) => call.method === "Page.captureScreenshot")).toHaveLength(1);
	});

	it("reports an unpainted tab instead of hanging, and leaves a minimized window alone", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			const { fake, run, approve } = setup();
			await approve();
			await run("open", { url: "https://shop.test/" });
			const sessionWindow = [...fake.tabs.values()].find((tab) => tab.url === "https://shop.test/")!.windowId;
			fake.windowStates.set(sessionWindow, "minimized");
			fake.hangingScreenshots = 1;
			const pending = run("screenshot");
			const outcome = expect(pending).rejects.toMatchObject({ code: "SCREENSHOT_UNAVAILABLE", message: expect.stringContaining("ao browser snapshot") });
			await vi.advanceTimersByTimeAsync(4_500);
			await outcome;
			expect(fake.windowUpdates).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("describes for the approval gate without waiting on a capture that never finishes", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const box = Element.prototype.getBoundingClientRect;
		Element.prototype.getBoundingClientRect = () => ({ x: 10, y: 10, width: 80, height: 20, left: 10, top: 10, right: 90, bottom: 30, toJSON() {} }) as DOMRect;
		try {
			const { fake, run, approve } = setup();
			await approve();
			await run("open", { url: "https://shop.test/" });
			const { refs } = (await run("snapshot", { interactive: true })) as { refs: Record<string, { name: string }> };
			const buy = Object.entries(refs).find(([, info]) => info.name === "Buy now")![0];
			fake.hangingScreenshots = 1;
			let settled = false;
			const pending = run("describe", { action: "click", ref: buy }).finally(() => {
				settled = true;
			});
			await vi.advanceTimersByTimeAsync(2_500);
			// Settled by the prompt's own 2 s bound, not by any later screenshot timeout.
			expect(settled).toBe(true);
			const described = (await pending) as { target: { name: string }; image?: string };
			expect(described.target.name).toBe("Buy now");
			expect(described.image).toBeUndefined();
		} finally {
			Element.prototype.getBoundingClientRect = box;
			vi.useRealTimers();
		}
	});

	it("never restores a minimized window for a synthetic-input screenshot", async () => {
		const { fake, run, approve } = setup();
		await approve();
		await run("open", { url: "https://shop.test/" });
		await fake.local.set({ [POLICY_KEY]: { ...DEFAULT_SITE_POLICY, syntheticInput: ["shop.test"] } });
		const sessionWindow = [...fake.tabs.values()].find((tab) => tab.url === "https://shop.test/")!.windowId;
		fake.windowStates.set(sessionWindow, "minimized");
		await expect(run("screenshot")).rejects.toMatchObject({ code: "BROWSER_TAB_HIDDEN", message: expect.stringContaining("ao browser snapshot") });
		expect(fake.windowUpdates).toEqual([]);
		expect(fake.captures).toEqual([]);
	});

	it("tells the agent to use a snapshot when a synthetic-input site's window is hidden", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			const { fake, run, approve } = setup();
			await approve();
			await run("open", { url: "https://shop.test/" });
			await fake.local.set({ [POLICY_KEY]: { ...DEFAULT_SITE_POLICY, syntheticInput: ["shop.test"] } });
			fake.frameResponder = (frameId, message) => (message.op === "ping" && frameId === 0 ? { visibility: "hidden" } : undefined);
			const pending = run("screenshot");
			const outcome = expect(pending).rejects.toMatchObject({ code: "BROWSER_TAB_HIDDEN", message: expect.stringContaining("ao browser snapshot") });
			await vi.advanceTimersByTimeAsync(2_500);
			await outcome;
		} finally {
			vi.useRealTimers();
		}
	});
});
