import type { BrowserWindowConstructorOptions, Session } from "electron";
import { DEVTOOLS_PAGE_TAIL } from "./agent-viewer";
import { trustPreviewCertificate } from "./preview-certificate";

// DevTools for a cloud agent tab's remote page, in a window of its own: the
// tab shows the agent browser's stream, so the panel's own DevTools would
// inspect the viewer, not the page. The window loads the DevTools front end the
// remote browser serves, through the cloud agent proxy on the tab's own
// preview origin, and it connects to that page's DevTools socket on the same
// origin. Electron's built-in front end cannot: its content security policy
// only lets it open ws://127.0.0.1 sockets.

type DevToolsNavigation = { url: string; isMainFrame: boolean; preventDefault(): void };

type WindowLike = {
	isDestroyed(): boolean;
	close(): void;
	focus(): void;
	on(event: "closed", listener: () => void): unknown;
	webContents: {
		loadURL(url: string): Promise<void>;
		setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" }): void;
		on(event: "will-frame-navigate" | "will-redirect", listener: (event: DevToolsNavigation) => void): unknown;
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
	/** Calls listener when one of its windows closes, however it closed. Returns how to stop. */
	onClosed: (listener: () => void) => () => void;
};

/** The socket address (host:port/path) and front-end URLs for one page, or null. */
export function agentDevToolsUrls(viewerUrl: string, page: string | undefined): { key: string; frontEnd: string } | null {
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
		frontEnd: `${viewer.origin}/devtools/inspector.html?wss=${encodeURIComponent(socket)}`,
	};
}

export function createAgentDevTools(deps: AgentDevToolsDeps): AgentDevTools {
	const windows = new Map<string, WindowLike>();
	const closedListeners = new Set<() => void>();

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
		const frontEndFiles = new URL(".", urls.frontEnd).href;
		const stay = (event: DevToolsNavigation) => {
			if (event.isMainFrame ? event.url !== urls.frontEnd : !event.url.startsWith(frontEndFiles)) event.preventDefault();
		};
		window.webContents.on("will-frame-navigate", stay);
		window.webContents.on("will-redirect", stay);
		void window.webContents.loadURL(urls.frontEnd).catch(() => undefined);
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
		onClosed: (listener) => {
			closedListeners.add(listener);
			return () => void closedListeners.delete(listener);
		},
		handles: (viewerUrl) => deps.isCloudAgentViewer(viewerUrl),
		closeAll: () => {
			for (const window of windows.values()) if (!window.isDestroyed()) window.close();
			windows.clear();
		},
	};
}
