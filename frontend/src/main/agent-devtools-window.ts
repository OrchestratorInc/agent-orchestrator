import { randomUUID } from "node:crypto";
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
	destroy(): void;
	focus(): void;
	on(event: "closed", listener: () => void): unknown;
	webContents: {
		id: number;
		loadURL(url: string): Promise<void>;
		setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" }): void;
		on(event: "did-navigate", listener: (event: unknown, url: string, httpResponseCode: number) => void): unknown;
		on(event: "will-prevent-unload", listener: (event: { preventDefault(): void }) => void): unknown;
		on(event: "will-frame-navigate" | "will-redirect", listener: (event: DevToolsNavigation) => void): unknown;
	};
};

export type AgentDevToolsDeps = {
	createWindow: (options: BrowserWindowConstructorOptions) => WindowLike;
	/** The session DevTools windows use; it must trust the preview certificate. */
	session: () => Session | undefined;
	/** Whether a tab URL is a cloud agent viewer this desktop proxies now. */
	isCloudAgentViewer: (url: string) => boolean;
	/** Called when a window closes because its front end could not load. */
	onLoadFailed: () => void;
	onDisconnected: (decide: (reopen: boolean) => void, startup?: boolean) => void;
	onPageConnected: (listener: (id: string) => void) => () => void;
	/** Calls listener with a window's id once its page connection is lost, or never came up (connected: false); with no id, all are. Returns how to stop. */
	onPageDisconnected?: (listener: (window: string | undefined, connected: boolean) => void) => () => void;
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
	/** Calls listener when a window closes or reopens after disconnect. Returns how to stop. */
	onStateChange: (listener: () => void) => () => void;
};

/** The socket address (host:port/path) for one page and the front end for one window on it, or null. */
export function agentDevToolsUrls(viewerUrl: string, page: string | undefined): { key: string; socket: (window: string) => string; frontEnd: (window: string) => string } | null {
	if (!page) return null;
	let viewer: URL;
	try {
		viewer = new URL(viewerUrl);
	} catch {
		return null;
	}
	const tail = `devtools/page/${page}`;
	if (viewer.protocol !== "https:" || !viewer.port || !DEVTOOLS_PAGE_TAIL.test(tail)) return null;
	const key = `${viewer.hostname}:${viewer.port}/${tail}`;
	// The window's id tells the proxy whose connection it is.
	const socket = (window: string) => `${key}?window=${window}`;
	return {
		key,
		socket,
		frontEnd: (window) => `${viewer.origin}/devtools/inspector.html?wss=${encodeURIComponent(socket(window))}`,
	};
}

type WindowPolicy = { host: string; socket: string };

const policies = new Map<number, WindowPolicy>();
const guarded = new WeakSet<Session>();

function allows({ host, socket }: WindowPolicy, method: string, url: URL): boolean {
	if (url.protocol === "wss:") return url.href === `wss://${socket}`;
	return url.protocol === "https:" && url.host === host && method === "GET" &&
		url.pathname.startsWith("/devtools/") && !url.pathname.startsWith("/devtools/page/");
}

function guardSession(session: Session): void {
	if (guarded.has(session)) return;
	guarded.add(session);
	session.webRequest.onBeforeRequest(({ url: href, method, webContentsId }, callback) => {
		const url = URL.canParse(href) ? new URL(href) : undefined;
		const inline = url?.protocol === "data:" || url?.protocol === "blob:";
		// Chromium names no window for some worker requests: any open window's front end may be theirs.
		const candidates = webContentsId === undefined ? [...policies.values()] : [policies.get(webContentsId)];
		callback({ cancel: !url || (webContentsId === undefined && url.protocol === "wss:") || !(inline || candidates.some((policy) => policy && allows(policy, method, url))) });
	});
	// Copying from DevTools is the one permission it needs.
	session.setPermissionRequestHandler((_contents, permission, decide) => decide(permission === "clipboard-sanitized-write"));
	session.setPermissionCheckHandler((_contents, permission) => permission === "clipboard-sanitized-write");
}

export function createAgentDevTools(deps: AgentDevToolsDeps): AgentDevTools {
	const windows = new Map<string, WindowLike>();
	const pendingReopen = new Map<string, string>();
	const stateListeners = new Set<() => void>();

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
		if (session) {
			trustPreviewCertificate(session);
			guardSession(session);
		}
		const window = deps.createWindow({
			width: 1100,
			height: 760,
			title: title ? `DevTools - ${title}` : "DevTools",
			autoHideMenuBar: true,
			webPreferences: { ...(session ? { session } : {}), sandbox: true, contextIsolation: true, nodeIntegration: false },
		});
		pendingReopen.delete(urls.key);
		windows.set(urls.key, window);
		const windowId = randomUUID();
		const contentsId = window.webContents.id;
		const frontEnd = urls.frontEnd(windowId);
		policies.set(contentsId, { host: new URL(frontEnd).host, socket: urls.socket(windowId) });
		const drop = (explain: boolean) => {
			if (windows.get(urls.key) !== window || window.isDestroyed()) return;
			windows.delete(urls.key);
			window.close();
			if (explain) deps.onLoadFailed();
		};
		const offerReopen = (startup: boolean) => {
			if (live(urls.key) !== window) return;
			// A disconnected front end cannot finish an unload reliably. Remove
			// the dead window even if minimized, then offer a fresh connection.
			windows.delete(urls.key);
			pendingReopen.set(urls.key, windowId);
			window.destroy();
			deps.onDisconnected((reopen) => {
				if (pendingReopen.get(urls.key) !== windowId) return;
				pendingReopen.delete(urls.key);
				if (!reopen) return;
				if (!open(viewerUrl, page, title)) return deps.onLoadFailed();
				for (const listener of stateListeners) listener();
			}, startup);
		};
		// The HTML can load even when a required script never starts the socket.
		const startup = setTimeout(() => offerReopen(true), 30_000);
		const stopPageConnected = deps.onPageConnected(id => {
			if (id === windowId) clearTimeout(startup);
		});
		const stopPageDisconnected = deps.onPageDisconnected?.((id, connected) => {
			if (id !== undefined && id !== windowId) return;
			if (id === undefined || !connected) return drop(!connected);
			offerReopen(false);
		});
		window.on("closed", () => {
			clearTimeout(startup);
			stopPageConnected();
			stopPageDisconnected?.();
			policies.delete(contentsId);
			if (windows.get(urls.key) === window) windows.delete(urls.key);
			for (const listener of stateListeners) listener();
		});
		// It stays on its front end: links it shows open nowhere.
		window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		const frontEndFiles = new URL(".", frontEnd).href;
		const stay = (event: DevToolsNavigation) => {
			if (event.isMainFrame ? event.url !== frontEnd : !event.url.startsWith(frontEndFiles)) event.preventDefault();
		};
		window.webContents.on("will-frame-navigate", stay);
		window.webContents.on("will-redirect", stay);
		// The remote front end cannot keep its window open.
		window.webContents.on("will-prevent-unload", (event) => event.preventDefault());
		window.webContents.on("did-navigate", (_event, _url, status) => {
			if (status >= 400) drop(true);
		});
		void window.webContents.loadURL(frontEnd).catch(() => drop(true));
		return true;
	};

	const close = (viewerUrl: string, page: string | undefined): boolean => {
		const urls = agentDevToolsUrls(viewerUrl, page);
		if (urls) pendingReopen.delete(urls.key);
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
		onStateChange: (listener) => {
			stateListeners.add(listener);
			return () => void stateListeners.delete(listener);
		},
		handles: (viewerUrl) => deps.isCloudAgentViewer(viewerUrl),
		closeAll: () => {
			pendingReopen.clear();
			for (const window of windows.values()) if (!window.isDestroyed()) window.close();
			windows.clear();
		},
	};
}
