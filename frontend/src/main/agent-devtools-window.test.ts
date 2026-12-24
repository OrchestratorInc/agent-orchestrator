import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ ipcMain: {} }));
vi.mock("./preview-certificate", () => ({ trustPreviewCertificate: vi.fn() }));

import { agentDevToolsUrls, createAgentDevTools } from "./agent-devtools-window";

const PAGE = "0123456789ABCDEF0123456789ABCDEF";
const VIEWER = "https://ao-preview-abc.localhost:4567/v/cdp?embed=1";

type Navigate = (event: { url: string; isMainFrame: boolean; preventDefault(): void }) => void;

function fakeWindow() {
	let closed: (() => void) | undefined;
	const window = {
		destroyed: false,
		navigate: (() => undefined) as Navigate,
		loaded: [] as string[],
		isDestroyed: () => window.destroyed,
		close: vi.fn(() => {
			window.destroyed = true;
			closed?.();
		}),
		focus: vi.fn(),
		on: (_event: "closed", listener: () => void) => void (closed = listener),
		webContents: {
			loadURL: vi.fn(async (url: string) => void window.loaded.push(url)),
			setWindowOpenHandler: vi.fn(),
			on: (_event: string, listener: Navigate) => void (window.navigate = listener),
		},
	};
	return window;
}

function setup(isCloudAgentViewer = (url: string) => url.startsWith("https://ao-preview-")) {
	const windows: ReturnType<typeof fakeWindow>[] = [];
	const devtools = createAgentDevTools({
		createWindow: () => {
			const window = fakeWindow();
			windows.push(window);
			return window;
		},
		session: () => undefined,
		isCloudAgentViewer,
	});
	return { devtools, windows };
}

describe("agent DevTools window", () => {
	it("points the remote browser's front end at the page's socket on the tab's origin", () => {
		expect(agentDevToolsUrls(VIEWER, PAGE)).toEqual({
			key: `ao-preview-abc.localhost:4567/devtools/page/${PAGE}`,
			frontEnd: `https://ao-preview-abc.localhost:4567/devtools/inspector.html?wss=${encodeURIComponent(`ao-preview-abc.localhost:4567/devtools/page/${PAGE}`)}`,
		});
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
			`https://ao-preview-abc.localhost:4567/devtools/inspector.html?wss=${encodeURIComponent(`ao-preview-abc.localhost:4567/devtools/page/${PAGE}`)}`,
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

	it("tells its listeners when a window closes, however it closed", () => {
		const { devtools, windows } = setup();
		const closed = vi.fn();
		const stop = devtools.onClosed(closed);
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
