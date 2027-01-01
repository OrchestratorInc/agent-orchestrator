import type { Session } from "electron";
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ ipcMain: {} }));
vi.mock("./preview-certificate", () => ({ trustPreviewCertificate: vi.fn() }));

import { agentDevToolsUrls, createAgentDevTools } from "./agent-devtools-window";

const PAGE = "0123456789ABCDEF0123456789ABCDEF";
const VIEWER = "https://ao-preview-abc.localhost:4567/v/cdp?embed=1";

type Navigate = (event: { url: string; isMainFrame: boolean; preventDefault(): void }) => void;

let contentsId = 0;

function fakeWindow() {
	let closed: (() => void) | undefined;
	const window = {
		destroyed: false,
		navigate: (() => undefined) as Navigate,
		listeners: new Map<string, (...args: never[]) => void>(),
		loaded: [] as string[],
		isDestroyed: () => window.destroyed,
		close: vi.fn(() => { window.destroy(); }),
		destroy: () => {
			window.destroyed = true;
			closed?.();
		},
		focus: vi.fn(),
		on: (_event: "closed", listener: () => void) => void (closed = listener),
		webContents: {
			id: ++contentsId,
			loadURL: vi.fn(async (url: string) => void window.loaded.push(url)),
			setWindowOpenHandler: vi.fn(),
			on: (event: string, listener: (...args: never[]) => void) => {
				window.listeners.set(event, listener);
				if (event === "will-redirect") window.navigate = listener as Navigate;
			},
		},
	};
	return window;
}

const windowId = (window: { loaded: string[] }) => new URL(`wss://${new URL(window.loaded[0]!).searchParams.get("wss")}`).searchParams.get("window")!;

function setup(isCloudAgentViewer = (url: string) => url.startsWith("https://ao-preview-"), session?: Session, failLoads = 0) {
	const windows: ReturnType<typeof fakeWindow>[] = [];
	const onDisconnected = vi.fn();
	const connections = new Set<(id: string) => void>();
	const disconnected = new Set<(window: string | undefined, connected: boolean) => void>();
	const devtools = createAgentDevTools({
		onDisconnected,
		onPageConnected: (listener) => { connections.add(listener); return () => void connections.delete(listener); },
		onPageDisconnected: (listener) => { disconnected.add(listener); return () => void disconnected.delete(listener); },
		createWindow: () => {
			const window = fakeWindow();
			if (failLoads-- > 0) window.webContents.loadURL.mockRejectedValueOnce(new Error("ERR_CONNECTION_REFUSED"));
			windows.push(window);
			return window;
		},
		session: () => session,
		isCloudAgentViewer,
	});
	return { devtools, windows, onDisconnected, connect: (index: number) => {
		for (const listener of connections) listener(windowId(windows[index]!));
	}, disconnect: (index: number | undefined, connected: boolean) => {
		const id = index === undefined ? undefined : windowId(windows[index]!);
		for (const listener of [...disconnected]) listener(id, connected);
	} };
}

describe("agent DevTools window", () => {
	it("points the remote browser's front end at the page's socket on the tab's origin", () => {
		const socket = `ao-preview-abc.localhost:4567/devtools/page/${PAGE}`;
		const urls = agentDevToolsUrls(VIEWER, PAGE);
		expect(urls?.key).toBe(socket);
		expect(urls?.frontEnd("7")).toBe(`https://ao-preview-abc.localhost:4567/devtools/inspector.html?wss=${encodeURIComponent(`${socket}?window=7`)}`);
		expect(agentDevToolsUrls(VIEWER, undefined)).toBeNull();
		expect(agentDevToolsUrls(VIEWER, "../browser")).toBeNull();
		expect(agentDevToolsUrls("http://127.0.0.1:4567/v/cdp", PAGE)).toBeNull();
	});

	it("opens one window per tab, toggles it, and closes it with the tab", () => {
		const { devtools, windows } = setup();
		expect(devtools.handles(VIEWER)).toBe(true);
		expect(devtools.toggle(VIEWER, PAGE, "Shop")).toBe(true);
		expect(windows).toHaveLength(1);
		expect(windows[0]?.loaded).toEqual([
			`https://ao-preview-abc.localhost:4567/devtools/inspector.html?wss=${encodeURIComponent(`ao-preview-abc.localhost:4567/devtools/page/${PAGE}?window=${windowId(windows[0]!)}`)}`,
		]);
		expect(devtools.open(VIEWER, PAGE)).toBe(true);
		expect(windows).toHaveLength(1);
		expect(windows[0]?.focus).toHaveBeenCalled();
		const other = "FEDCBA9876543210FEDCBA9876543210";
		expect(devtools.open(VIEWER, other)).toBe(true);
		expect(windows).toHaveLength(2);
		expect(devtools.toggle(VIEWER, PAGE)).toBe(true);
		expect(windows[0]?.close).toHaveBeenCalled();
		expect(devtools.isOpen(VIEWER, PAGE)).toBe(false);
		expect(devtools.close(VIEWER, other)).toBe(true);
		expect(devtools.isOpen(VIEWER, other)).toBe(false);
		expect(devtools.close(VIEWER, other)).toBe(false);
	});

	it("keeps the window and its frames on the DevTools front end", () => {
		const { devtools, windows } = setup();
		devtools.open(VIEWER, PAGE);
		const window = windows[0]!;
		const refused = (url: string, isMainFrame: boolean) => {
			const preventDefault = vi.fn();
			window.navigate({ url, isMainFrame, preventDefault });
			return preventDefault.mock.calls.length > 0;
		};
		expect(refused(window.loaded[0]!, true)).toBe(false);
		expect(refused(VIEWER, true)).toBe(true);
		expect(refused("https://evil.example/", true)).toBe(true);
		expect(refused("https://ao-preview-abc.localhost:4567/devtools/frame.html", false)).toBe(false);
		expect(refused("https://evil.example/", false)).toBe(true);
	});

	it("lets each window reach only its own front end and page socket", () => {
		const onBeforeRequest = vi.fn();
		const setPermissionRequestHandler = vi.fn();
		const setPermissionCheckHandler = vi.fn();
		const session = { webRequest: { onBeforeRequest }, setPermissionRequestHandler, setPermissionCheckHandler } as unknown as Session;
		const { devtools, windows } = setup(undefined, session);
		const other = "https://ao-preview-def.localhost:4567/v/cdp";
		devtools.open(VIEWER, PAGE);
		devtools.open(other, PAGE);
		devtools.open(VIEWER, "FEDCBA9876543210FEDCBA9876543210");
		expect(onBeforeRequest).toHaveBeenCalledTimes(1);
		const id = windows[0]!.webContents.id;
		const allowed = (url: string, webContentsId: number | undefined = id, method = "GET") => {
			const callback = vi.fn();
			onBeforeRequest.mock.calls[0]![0]({ url, method, webContentsId }, callback);
			return !callback.mock.calls[0]![0].cancel;
		};
		const host = "ao-preview-abc.localhost:4567";
		expect(allowed(windows[0]!.loaded[0]!)).toBe(true);
		expect(allowed(`https://${host}/devtools/core/i18n/locales/en-US.json`)).toBe(true);
		expect(allowed(`wss://${host}/devtools/page/${PAGE}?window=${windowId(windows[0]!)}`)).toBe(true);
		expect(allowed(`wss://${host}/devtools/page/${PAGE}?window=${windowId(windows[1]!)}`)).toBe(false);
		expect(allowed("data:image/png;base64,AAAA")).toBe(true);
		for (const url of [
			"https://evil.example/devtools/a.js",
			"wss://evil.example/",
			`wss://${host}/ws/cdp`,
			`wss://${host}/devtools/page/FEDCBA9876543210FEDCBA9876543210`,
			`https://${host}/v/cdp`,
			`https://${host}/devtools/../stats`,
			`http://${host}/devtools/a.js`,
			"https://ao-preview-def.localhost:4567/devtools/a.js",
			"not a url",
		]) expect(allowed(url), url).toBe(false);
		expect(allowed(`https://${host}/devtools/a.js`, id, "POST")).toBe(false);
		const fromWorker = (url: string) => {
			const callback = vi.fn();
			onBeforeRequest.mock.calls[0]![0]({ url, method: "GET" }, callback);
			return !callback.mock.calls[0]![0].cancel;
		};
		expect(fromWorker(`https://${host}/devtools/worker.js`)).toBe(true);
		expect(fromWorker("https://evil.example/")).toBe(false);
		expect(fromWorker(`wss://${host}/devtools/page/${PAGE}`)).toBe(false);
		expect(fromWorker(`wss://${host}/devtools/page/FEDCBA9876543210FEDCBA9876543210`)).toBe(false);
		expect(fromWorker(`wss://ao-preview-def.localhost:4567/devtools/page/${PAGE}`)).toBe(false);
		devtools.closeAll();
		expect(allowed(`https://${host}/devtools/a.js`)).toBe(false);
		const decide = vi.fn();
		setPermissionRequestHandler.mock.calls[0]![0](null, "media", decide);
		expect(decide).toHaveBeenCalledWith(false);
		expect(setPermissionCheckHandler.mock.calls[0]![0](null, "media")).toBe(false);
	});

	it.each([true, false])("drops an inspector that lost its page (was connected: %s) and opens its live replacement in one action", (connected) => {
		const { devtools, windows, disconnect, onDisconnected } = setup();
		devtools.open(VIEWER, PAGE);
		disconnect(0, connected);
		expect(onDisconnected).toHaveBeenCalledWith(expect.any(Function), !connected);
		expect(devtools.isOpen(VIEWER, PAGE)).toBe(false);
		expect(windows[0]?.destroyed).toBe(true);
		const moved = VIEWER.replace("4567", "9999");
		expect(devtools.open(moved, PAGE)).toBe(true);
		expect(windows).toHaveLength(2);
		expect(windows[1]?.loaded[0]).toContain(":9999/devtools/inspector.html");
	});

	it("offers one fresh connection after the page handshake fails", () => {
		const { devtools, windows, disconnect, onDisconnected } = setup();
		devtools.open(VIEWER, PAGE);
		disconnect(0, false);
		disconnect(0, false);
		expect(onDisconnected).toHaveBeenCalledOnce();
		onDisconnected.mock.calls[0]![0](true);
		expect(windows).toHaveLength(2);
		expect(windowId(windows[1]!)).not.toBe(windowId(windows[0]!));
	});

	it("offers a fresh window if navigation succeeds but no page socket connects", async () => {
		vi.useFakeTimers();
		try {
			const { devtools, windows, onDisconnected, connect } = setup();
			devtools.open(VIEWER, PAGE);
			await windows[0]!.webContents.loadURL.mock.results[0]!.value;
			await vi.advanceTimersByTimeAsync(30_000);
			expect(windows[0]!.destroyed).toBe(true);
			expect(devtools.isOpen(VIEWER, PAGE)).toBe(false);
			expect(onDisconnected).toHaveBeenCalledOnce();
			onDisconnected.mock.calls[0]![0](true);
			expect(windowId(windows[1]!)).not.toBe(windowId(windows[0]!));
			expect(onDisconnected.mock.calls[0]![1]).toBe(true);
			connect(1);
			await vi.advanceTimersByTimeAsync(30_000);
			expect(devtools.isOpen(VIEWER, PAGE)).toBe(true);
			devtools.closeAll();
			await vi.advanceTimersByTimeAsync(30_000);
			expect(onDisconnected).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	it("offers to reopen a disconnected inspector even while minimized", () => {
		const { devtools, windows, disconnect, onDisconnected } = setup();
		devtools.open(VIEWER, PAGE);
		const states: boolean[] = [];
		devtools.onStateChange(() => states.push(devtools.isOpen(VIEWER, PAGE)));
		windows[0]!.close.mockImplementationOnce(() => {});
		disconnect(0, true);
		expect(windows[0]!.destroyed).toBe(true);
		expect(onDisconnected).toHaveBeenCalledOnce();
		onDisconnected.mock.calls[0]![0](true);
		expect(states).toEqual([false, true]);
		expect(windows).toHaveLength(2);
		expect(windows[1]!.loaded[0]).toContain("/devtools/inspector.html");
	});

	it.each(["tab", "host"])("invalidates pending reopen after closing the %s", (owner) => {
		const { devtools, windows, disconnect, onDisconnected } = setup();
		devtools.open(VIEWER, PAGE);
		disconnect(0, true);
		if (owner === "tab") devtools.close(VIEWER, PAGE);
		else devtools.closeAll();
		onDisconnected.mock.calls[0]![0](true);
		expect(windows).toHaveLength(1);
	});

	it("keeps a replacement open when the window before it loses its page", () => {
		const { devtools, windows, disconnect } = setup();
		devtools.open(VIEWER, PAGE);
		devtools.close(VIEWER, PAGE);
		devtools.open(VIEWER, PAGE);
		disconnect(0, true);
		expect(windows[1]?.destroyed).toBe(false);
		expect(devtools.isOpen(VIEWER, PAGE)).toBe(true);
		// The proxy going takes every window with it.
		disconnect(undefined, true);
		expect(windows[1]?.destroyed).toBe(true);
	});

	it.each(["connection refused", "HTTP 502"])("drops a window whose front end failed to load (%s), so the next open starts fresh", async (failure) => {
		const { devtools, windows, onDisconnected } = setup(undefined, undefined, failure === "HTTP 502" ? 0 : 1);
		const closed = vi.fn();
		devtools.onStateChange(closed);
		devtools.open(VIEWER, PAGE);
		const navigated = windows[0]!.listeners.get("did-navigate") as unknown as (event: unknown, url: string, status: number) => void;
		navigated({}, windows[0]!.loaded[0] ?? "", failure === "HTTP 502" ? 502 : 200);
		await vi.waitFor(() => expect(onDisconnected).toHaveBeenCalledWith(expect.any(Function), true));
		expect(onDisconnected).toHaveBeenCalledOnce();
		expect(closed).toHaveBeenCalledTimes(1);
		expect(devtools.isOpen(VIEWER, PAGE)).toBe(false);
		onDisconnected.mock.calls[0]![0](true);
		expect(windows).toHaveLength(2);
		expect(devtools.isOpen(VIEWER, PAGE)).toBe(true);
	});

	it("tells its listeners when a window closes, however it closed", () => {
		const { devtools, windows } = setup();
		const closed = vi.fn();
		const stop = devtools.onStateChange(closed);
		devtools.open(VIEWER, PAGE);
		devtools.open(VIEWER, "FEDCBA9876543210FEDCBA9876543210");
		windows[0]?.close();
		expect(closed).toHaveBeenCalledTimes(1);
		expect(devtools.isOpen(VIEWER, PAGE)).toBe(false);
		devtools.closeAll();
		expect(closed).toHaveBeenCalledTimes(2);
		stop();
		devtools.open(VIEWER, PAGE);
		devtools.closeAll();
		expect(closed).toHaveBeenCalledTimes(2);
	});

	it("brings an open window forward after its viewer moved, but opens none for a viewer that is gone", () => {
		let liveViewer = VIEWER;
		const { devtools, windows } = setup((url) => url === liveViewer);
		expect(devtools.open(VIEWER, PAGE)).toBe(true);
		liveViewer = "https://ao-preview-abc.localhost:9999/v/cdp";
		expect(devtools.open(VIEWER, PAGE)).toBe(true);
		expect(windows).toHaveLength(1);
		expect(windows[0]?.focus).toHaveBeenCalled();
		windows[0]?.close();
		expect(devtools.open(VIEWER, PAGE)).toBe(false);
		expect(windows).toHaveLength(1);
	});

	it("leaves tabs that are not cloud agent viewers to the panel's DevTools", () => {
		const { devtools, windows } = setup(() => false);
		expect(devtools.handles(VIEWER)).toBe(false);
		expect(devtools.toggle(VIEWER, PAGE)).toBe(false);
		expect(windows).toHaveLength(0);
	});
});
