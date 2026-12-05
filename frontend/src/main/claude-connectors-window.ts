import { BrowserWindow, session as electronSession, shell, type Session } from "electron";

/**
 * claude.ai's connector settings: where a Claude account adds connectors
 * (Gmail, Calendar, Drive, ...) and signs in to them. The window opens only
 * this page; the renderer cannot point it anywhere else.
 */
export const CLAUDE_CONNECTORS_URL = "https://claude.ai/settings/connectors";
const CLAUDE_ORIGIN = "https://claude.ai";

/**
 * The window keeps its own claude.ai sign-in under ~/.ao (the app's userData),
 * apart from the Browser panel's profiles and the shell's own storage.
 */
export const CLAUDE_CONNECTORS_PARTITION = "persist:claude-connectors";

const TITLE = "claude.ai connectors · Orchestrator";

function originOf(raw: string): string | null {
	try {
		return new URL(raw).origin;
	} catch {
		return null;
	}
}

/**
 * Where the window's page may go next. On claude.ai it may follow its own
 * links. It leaves claude.ai through a server redirect, which is how claude.ai
 * sign-in and a connector's sign-in reach their identity provider (Google,
 * Slack, ...), and the provider may take its own steps until it sends the
 * person back. A link claude.ai's page follows to another site opens in the
 * person's browser instead.
 */
export function claudeConnectorsNavigation(current: string, target: string, redirect: boolean): "allow" | "external" | "deny" {
	let next: URL;
	try {
		next = new URL(target);
	} catch {
		return "deny";
	}
	if (next.protocol !== "https:") return "deny";
	if (next.origin === CLAUDE_ORIGIN || redirect) return "allow";
	const from = originOf(current);
	return from && from !== CLAUDE_ORIGIN ? "allow" : "external";
}

/** Where a sign-in popup claude.ai opens may go: any https page of the flow. */
export function claudeConnectorsPopupNavigation(target: string): "allow" | "deny" {
	try {
		return new URL(target).protocol === "https:" ? "allow" : "deny";
	} catch {
		return "deny";
	}
}

/** A window's title: the host it shows, so no page can pose as Orchestrator. */
export function claudeConnectorsTitle(current: string): string {
	try {
		const url = new URL(current);
		return url.origin === CLAUDE_ORIGIN ? TITLE : `${url.host} · ${TITLE}`;
	} catch {
		return TITLE;
	}
}

const secureWebPreferences = {
	partition: CLAUDE_CONNECTORS_PARTITION,
	nodeIntegration: false,
	contextIsolation: true,
	sandbox: true,
	webviewTag: false,
} as const;

function keepTitle(window: BrowserWindow): void {
	const contents = window.webContents;
	window.on("page-title-updated", (event) => event.preventDefault());
	const retitle = () => {
		if (!window.isDestroyed()) window.setTitle(claudeConnectorsTitle(contents.getURL()));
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
// the result back to claude.ai, and stays in the window's own storage.
function guardPopup(popup: BrowserWindow): void {
	keepTitle(popup);
	const contents = popup.webContents;
	const guard = (event: Electron.Event, target: string, _isInPlace: boolean, isMainFrame: boolean) => {
		if (isMainFrame && claudeConnectorsPopupNavigation(target) === "deny") event.preventDefault();
	};
	contents.on("will-navigate", guard);
	contents.on("will-redirect", guard);
	contents.setWindowOpenHandler(({ url }) => {
		openOutside(url);
		return { action: "deny" };
	});
}

let current: BrowserWindow | undefined;
const closedListeners = new Set<() => void>();

export type ClaudeConnectorsWindowOptions = {
	/** Gives the window's session the Browser panel's Chrome-like identity, before its first page. */
	prepareSession?: (session: Session) => void;
	/** Runs once when the window closes, so the opener can read the connector list again. */
	onClosed?: () => void;
};

/**
 * Opens claude.ai's connector settings in an Orchestrator window, or brings an
 * open one forward. The page has no preload, no permissions and none of the
 * shell's credentials or IPC; claude.ai enforces its own sign-in.
 */
export function openClaudeConnectors(options: ClaudeConnectorsWindowOptions = {}): void {
	if (options.onClosed) closedListeners.add(options.onClosed);
	if (current && !current.isDestroyed()) {
		if (current.isMinimized()) current.restore();
		current.focus();
		return;
	}
	const session = electronSession.fromPartition(CLAUDE_CONNECTORS_PARTITION);
	options.prepareSession?.(session);
	session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
	session.setPermissionCheckHandler(() => false);

	const window = new BrowserWindow({ title: TITLE, width: 1100, height: 820, webPreferences: secureWebPreferences });
	current = window;
	window.on("closed", () => {
		if (current === window) current = undefined;
		const listeners = [...closedListeners];
		closedListeners.clear();
		for (const listener of listeners) listener();
	});
	keepTitle(window);
	const contents = window.webContents;
	const guard = (redirect: boolean) => (event: Electron.Event, target: string, _isInPlace: boolean, isMainFrame: boolean) => {
		if (!isMainFrame) return;
		const verdict = claudeConnectorsNavigation(contents.getURL(), target, redirect);
		if (verdict === "allow") return;
		event.preventDefault();
		if (verdict === "external") openOutside(target);
	};
	contents.on("will-navigate", guard(false));
	contents.on("will-redirect", guard(true));
	contents.setWindowOpenHandler(({ url }) => {
		if (claudeConnectorsPopupNavigation(url) === "deny") return { action: "deny" };
		return {
			action: "allow",
			overrideBrowserWindowOptions: { parent: window, width: 560, height: 720, title: TITLE, webPreferences: secureWebPreferences },
		};
	});
	contents.on("did-create-window", guardPopup);
	void window.loadURL(CLAUDE_CONNECTORS_URL).catch(() => {
		if (!window.isDestroyed()) window.setTitle(`Could not load claude.ai · ${TITLE}`);
	});
}
