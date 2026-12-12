import type { BrowserWindowConstructorOptions, Session } from "electron";
import { trustPreviewCertificate } from "./preview-certificate";

/** One page's DevTools socket on an agent viewer's origin (Chromium's target ids). */
export const DEVTOOLS_PAGE_TAIL = /^devtools\/page\/[A-F0-9]{32}$/;

// DevTools for a cloud agent tab's remote page, in a window of its own: the
// tab shows the agent browser's stream, so the panel's own DevTools would
// inspect the viewer, not the page. Electron's built-in front end connects to
// that page's DevTools socket, which the cloud agent proxy serves on the tab's
// own preview origin. If the built-in front end does not load, the one the
// remote browser serves (same origin) is used.

type WindowLike = {
	isDestroyed(): boolean;
	close(): void;
	focus(): void;
	on(event: "closed", listener: () => void): unknown;
	webContents: {
		loadURL(url: string): Promise<void>;
		once(event: "did-fail-load", listener: (...args: unknown[]) => void): unknown;
		setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" }): void;
		on(event: "will-navigate", listener: (event: { preventDefault(): void }, url: string) => void): unknown;
	};
};

export type AgentDevToolsDeps = {
	createWindow: (options: BrowserWindowConstructorOptions) => WindowLike;
	/** The session DevTools windows use; it must trust the preview certificate. */
	session: () => Session | undefined;
	/** Whether a tab URL is a cloud agent viewer this desktop proxies now. */
	isCloudAgentViewer: (url: string) => boolean;
};

export type AgentDevTools = {
	/** Opens, or brings forward, DevTools for the page an agent tab shows. False when this tab has none. */
	open: (viewerUrl: string, page: string | undefined, title?: string) => boolean;
	/** Closes it if open; true when it was. */
	close: (viewerUrl: string, page: string | undefined) => boolean;
	/** Opens it, or closes it if open. False when this tab has none. */
	toggle: (viewerUrl: string, page: string | undefined, title?: string) => boolean;
	isOpen: (viewerUrl: string, page: string | undefined) => boolean;
	/** Whether a tab with this viewer gets the page's DevTools window (never the viewer's own). */
	handles: (viewerUrl: string) => boolean;
	closeAll: () => void;
	/** Calls listener when one of its windows closes, however it closed. */
	onClosed: (listener: () => void) => void;
};

/** The socket address (host:port/path) and front-end URLs for one page, or null. */
export function agentDevToolsUrls(viewerUrl: string, page: string | undefined): { key: string; bundled: string; remote: string } | null {
	if (!page) return null;
	let viewer: URL;
	try {
		viewer = new URL(viewerUrl);
	} catch {
		return null;
	}
	const tail = `devtools/page/${page}`;
	if (viewer.protocol !== "https:" || !viewer.port || !DEVTOOLS_PAGE_TAIL.test(tail)) return null;
	const socket = `${viewer.hostname}:${viewer.port}/${tail}`;
	return {
		key: socket,
		bundled: `devtools://devtools/bundled/inspector.html?wss=${encodeURIComponent(socket)}`,
		remote: `${viewer.origin}/devtools/inspector.html?wss=${encodeURIComponent(socket)}`,
	};
}

export function createAgentDevTools(deps: AgentDevToolsDeps): AgentDevTools {
	const windows = new Map<string, WindowLike>();
	const closedListeners: (() => void)[] = [];

	const live = (key: string): WindowLike | undefined => {
		const window = windows.get(key);
		if (window && !window.isDestroyed()) return window;
		windows.delete(key);
		return undefined;
	};

	const urlsFor = (viewerUrl: string, page: string | undefined) =>
		deps.isCloudAgentViewer(viewerUrl) ? agentDevToolsUrls(viewerUrl, page) : null;

	const open = (viewerUrl: string, page: string | undefined, title?: string): boolean => {
		// A window already open for this viewer URL comes forward even if the
		// viewer has since moved (the proxy restarted on another port).
		const owned = agentDevToolsUrls(viewerUrl, page);
		const existing = owned && live(owned.key);
		if (existing) {
			existing.focus();
			return true;
		}
		const urls = urlsFor(viewerUrl, page);
		if (!urls) return false;
		const session = deps.session();
		if (session) trustPreviewCertificate(session);
		const window = deps.createWindow({
			width: 1100,
			height: 760,
			title: title ? `DevTools - ${title}` : "DevTools",
			autoHideMenuBar: true,
			webPreferences: { ...(session ? { session } : {}), sandbox: true, contextIsolation: true, nodeIntegration: false },
		});
		windows.set(urls.key, window);
		window.on("closed", () => {
			if (windows.get(urls.key) === window) windows.delete(urls.key);
			for (const listener of closedListeners) listener();
		});
		// It stays on its front end: links it shows open nowhere.
		window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		window.webContents.on("will-navigate", (event, url) => {
			if (url !== urls.bundled && url !== urls.remote) event.preventDefault();
		});
		window.webContents.once("did-fail-load", () => {
			if (!window.isDestroyed()) void window.webContents.loadURL(urls.remote).catch(() => undefined);
		});
		void window.webContents.loadURL(urls.bundled).catch(() => undefined);
		return true;
	};

	const close = (viewerUrl: string, page: string | undefined): boolean => {
		const urls = agentDevToolsUrls(viewerUrl, page);
		const window = urls && live(urls.key);
		if (!window) return false;
		windows.delete(urls.key);
		window.close();
		return true;
	};

	return {
		open,
		close,
		toggle: (viewerUrl, page, title) => close(viewerUrl, page) || open(viewerUrl, page, title),
		isOpen: (viewerUrl, page) => {
			const urls = agentDevToolsUrls(viewerUrl, page);
			return !!urls && !!live(urls.key);
		},
		onClosed: (listener) => void closedListeners.push(listener),
		handles: (viewerUrl) => deps.isCloudAgentViewer(viewerUrl),
		closeAll: () => {
			for (const window of windows.values()) if (!window.isDestroyed()) window.close();
			windows.clear();
		},
	};
}
