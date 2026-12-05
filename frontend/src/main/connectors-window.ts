import { BrowserWindow, session as electronSession, shell, type Session } from "electron";

/** The providers whose connectors open in an Orchestrator window. */
export type ConnectorsProvider = "claude" | "codex";

type ProviderSite = {
	/** The provider's site: the window stays on it except for sign-in. */
	origin: string;
	/** The page the window opens when no specific page is asked for. */
	start: string;
	/** Its own persistent storage under ~/.ao (the app's userData), apart from the Browser panel's profiles. */
	partition: string;
	title: string;
};

export const CONNECTORS_SITES: Record<ConnectorsProvider, ProviderSite> = {
	// claude.ai's connector settings: where a Claude account adds connectors
	// (Gmail, Calendar, Drive, ...) and signs in to them.
	claude: {
		origin: "https://claude.ai",
		start: "https://claude.ai/settings/connectors",
		partition: "persist:claude-connectors",
		title: "claude.ai connectors · Orchestrator",
	},
	// ChatGPT's app directory: where a Codex (ChatGPT) account connects apps.
	codex: {
		origin: "https://chatgpt.com",
		start: "https://chatgpt.com/apps",
		partition: "persist:chatgpt-apps",
		title: "ChatGPT apps · Orchestrator",
	},
};

/**
 * Identity providers a provider's own sign-in sends the page to. Signing in to
 * claude.ai or ChatGPT often navigates there directly rather than through a
 * server redirect, so the window follows these instead of handing them to the
 * person's browser, where the sign-in could not come back.
 */
export const SIGN_IN_ORIGINS: readonly string[] = [
	"https://accounts.google.com",
	"https://appleid.apple.com",
	"https://login.microsoftonline.com",
	"https://login.live.com",
	"https://auth.openai.com",
	"https://github.com",
	"https://slack.com",
];

export function isConnectorsProvider(value: unknown): value is ConnectorsProvider {
	return value === "claude" || value === "codex";
}

function originOf(raw: string): string | null {
	try {
		return new URL(raw).origin;
	} catch {
		return null;
	}
}

/**
 * The page to open: a page the caller names on the provider's own site, or its
 * start page. The window never opens another site, whatever it is given.
 */
export function connectorsStartURL(provider: ConnectorsProvider, page?: unknown): string {
	const site = CONNECTORS_SITES[provider];
	if (typeof page !== "string") return site.start;
	try {
		const url = new URL(page);
		if (url.protocol === "https:" && url.origin === site.origin && !url.username && !url.password) return url.toString();
	} catch { /* fall back to the start page */ }
	return site.start;
}

/**
 * Where the window's page may go next. On the provider's site it may follow
 * its own links, and it may go to a known sign-in site. It leaves the site
 * through a server redirect, which is how a sign-in reaches an identity
 * provider, and the provider may take its own steps until it sends the person
 * back. A link the site follows to anywhere else opens in the person's browser.
 */
export function connectorsNavigation(provider: ConnectorsProvider, current: string, target: string, redirect: boolean): "allow" | "external" | "deny" {
	let next: URL;
	try {
		next = new URL(target);
	} catch {
		return "deny";
	}
	if (next.protocol !== "https:") return "deny";
	const site = CONNECTORS_SITES[provider].origin;
	if (next.origin === site || redirect || SIGN_IN_ORIGINS.includes(next.origin)) return "allow";
	const from = originOf(current);
	return from && from !== site ? "allow" : "external";
}

/** Where a sign-in popup the site opens may go: any https page of the flow. */
export function connectorsPopupNavigation(target: string): "allow" | "deny" {
	try {
		return new URL(target).protocol === "https:" ? "allow" : "deny";
	} catch {
		return "deny";
	}
}

/** A window's title: the host it shows, so no page can pose as Orchestrator. */
export function connectorsTitle(provider: ConnectorsProvider, current: string): string {
	const site = CONNECTORS_SITES[provider];
	try {
		const url = new URL(current);
		return url.origin === site.origin ? site.title : `${url.host} · ${site.title}`;
	} catch {
		return site.title;
	}
}

function secureWebPreferences(provider: ConnectorsProvider) {
	return {
		partition: CONNECTORS_SITES[provider].partition,
		nodeIntegration: false,
		contextIsolation: true,
		sandbox: true,
		webviewTag: false,
	} as const;
}

function keepTitle(provider: ConnectorsProvider, window: BrowserWindow): void {
	const contents = window.webContents;
	window.on("page-title-updated", (event) => event.preventDefault());
	const retitle = () => {
		if (!window.isDestroyed()) window.setTitle(connectorsTitle(provider, contents.getURL()));
	};
	contents.on("did-navigate", retitle);
	contents.on("did-navigate-in-page", retitle);
}

function openOutside(target: string): void {
	try {
		if (new URL(target).protocol === "https:") void shell.openExternal(target).catch(() => {});
	} catch { /* refuse invalid URLs */ }
}

// A sign-in popup (a connector's OAuth window) keeps its opener so it can hand
// the result back to the site, and stays in the window's own storage.
function guardPopup(provider: ConnectorsProvider, popup: BrowserWindow): void {
	keepTitle(provider, popup);
	const contents = popup.webContents;
	const guard = (event: Electron.Event, target: string, _isInPlace: boolean, isMainFrame: boolean) => {
		if (isMainFrame && connectorsPopupNavigation(target) === "deny") event.preventDefault();
	};
	contents.on("will-navigate", guard);
	contents.on("will-redirect", guard);
	contents.setWindowOpenHandler(({ url }) => {
		openOutside(url);
		return { action: "deny" };
	});
}

const windows = new Map<ConnectorsProvider, BrowserWindow>();
const closedListeners = new Map<ConnectorsProvider, Set<() => void>>();

export type ConnectorsWindowOptions = {
	/** A page on the provider's site to open, such as one ChatGPT app's page; anything else opens the start page. */
	page?: unknown;
	/** Gives the window's session the Browser panel's Chrome-like identity, before its first page. */
	prepareSession?: (session: Session) => void;
	/** Runs once when the window closes, so the opener can read the connector list again. */
	onClosed?: () => void;
};

/**
 * Opens a provider's connector page in an Orchestrator window, or brings its
 * open one forward on the page asked for. The page has no preload, no
 * permissions and none of the shell's credentials or IPC; the provider
 * enforces its own sign-in.
 */
export function openConnectorsWindow(provider: ConnectorsProvider, options: ConnectorsWindowOptions = {}): void {
	const url = connectorsStartURL(provider, options.page);
	if (options.onClosed) {
		const listeners = closedListeners.get(provider) ?? new Set();
		listeners.add(options.onClosed);
		closedListeners.set(provider, listeners);
	}
	const open = windows.get(provider);
	if (open && !open.isDestroyed()) {
		if (open.isMinimized()) open.restore();
		open.focus();
		if (options.page !== undefined) void open.loadURL(url).catch(() => {});
		return;
	}
	const site = CONNECTORS_SITES[provider];
	const session = electronSession.fromPartition(site.partition);
	options.prepareSession?.(session);
	session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
	session.setPermissionCheckHandler(() => false);

	const window = new BrowserWindow({ title: site.title, width: 1100, height: 820, webPreferences: secureWebPreferences(provider) });
	windows.set(provider, window);
	window.on("closed", () => {
		if (windows.get(provider) === window) windows.delete(provider);
		const listeners = [...(closedListeners.get(provider) ?? [])];
		closedListeners.delete(provider);
		for (const listener of listeners) listener();
	});
	keepTitle(provider, window);
	const contents = window.webContents;
	const guard = (redirect: boolean) => (event: Electron.Event, target: string, _isInPlace: boolean, isMainFrame: boolean) => {
		if (!isMainFrame) return;
		const verdict = connectorsNavigation(provider, contents.getURL(), target, redirect);
		if (verdict === "allow") return;
		event.preventDefault();
		if (verdict === "external") openOutside(target);
	};
	contents.on("will-navigate", guard(false));
	contents.on("will-redirect", guard(true));
	contents.setWindowOpenHandler(({ url: target }) => {
		if (connectorsPopupNavigation(target) === "deny") return { action: "deny" };
		return {
			action: "allow",
			overrideBrowserWindowOptions: { parent: window, width: 560, height: 720, title: site.title, webPreferences: secureWebPreferences(provider) },
		};
	});
	contents.on("did-create-window", (popup) => guardPopup(provider, popup));
	void window.loadURL(url).catch(() => {
		if (!window.isDestroyed()) window.setTitle(`Could not load · ${site.title}`);
	});
}
