import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const state = vi.hoisted(() => ({
	windows: [] as Array<{
		options: Record<string, unknown>;
		events: Map<string, (...args: any[]) => void>;
		contentsEvents: Map<string, (...args: any[]) => void>;
		popup: null | ((details: { url: string }) => { action: string; overrideBrowserWindowOptions?: Record<string, unknown> });
		focus: Mock<() => void>;
		destroyed: boolean;
	}>,
	current: "",
	loadURL: vi.fn(() => Promise.resolve()),
	openExternal: vi.fn(() => Promise.resolve()),
	permission: vi.fn(),
	checkPermission: vi.fn(),
	session: {} as Record<string, unknown>,
}));

vi.mock("electron", () => {
	state.session = {
		setPermissionRequestHandler: state.permission,
		setPermissionCheckHandler: state.checkPermission,
	};
	return {
		session: { fromPartition: vi.fn(() => state.session) },
		shell: { openExternal: state.openExternal },
		BrowserWindow: class {
			record: (typeof state.windows)[number];
			constructor(options: Record<string, unknown>) {
				this.record = { options, events: new Map(), contentsEvents: new Map(), popup: null, focus: vi.fn<() => void>(), destroyed: false };
				state.windows.push(this.record);
				const record = this.record;
				this.webContents = {
					on: (name: string, callback: (...args: any[]) => void) => record.contentsEvents.set(name, callback),
					getURL: () => state.current,
					setWindowOpenHandler: (callback: typeof record.popup) => { record.popup = callback; },
				};
			}
			webContents: Record<string, unknown>;
			on(name: string, callback: (...args: any[]) => void) { this.record.events.set(name, callback); }
			loadURL = state.loadURL;
			isDestroyed() { return this.record.destroyed; }
			isMinimized() { return false; }
			restore() {}
			focus() { this.record.focus(); }
			setTitle() {}
		},
	};
});

import {
	CONNECTORS_SITES,
	connectorsNavigation,
	connectorsPopupNavigation,
	connectorsStartURL,
	connectorsTitle,
	isConnectorsProvider,
	openConnectorsWindow,
} from "./connectors-window";

const CLAUDE = CONNECTORS_SITES.claude.start;
const CHATGPT = CONNECTORS_SITES.codex.start;

const closeWindow = (index: number) => {
	state.windows[index].destroyed = true;
	state.windows[index].events.get("closed")?.();
};

describe("connectors window navigation", () => {
	it("stays on the provider's site and sends its links to other sites to the browser", () => {
		expect(connectorsNavigation("claude", CLAUDE, "https://claude.ai/settings/profile", false)).toBe("allow");
		expect(connectorsNavigation("claude", CLAUDE, "https://www.anthropic.com/legal", false)).toBe("external");
		expect(connectorsNavigation("codex", CHATGPT, "https://chatgpt.com/apps/gmail/connector_1", false)).toBe("allow");
		expect(connectorsNavigation("codex", CHATGPT, "https://claude.ai/settings", false)).toBe("external");
	});

	it("follows sign-in: known identity providers, redirects, and the provider's own steps back", () => {
		expect(connectorsNavigation("codex", CHATGPT, "https://auth.openai.com/log-in", false)).toBe("allow");
		expect(connectorsNavigation("claude", CLAUDE, "https://accounts.google.com/o/oauth2/auth", false)).toBe("allow");
		expect(connectorsNavigation("claude", CLAUDE, "https://sso.example.com/start", true)).toBe("allow");
		expect(connectorsNavigation("claude", "https://sso.example.com/start", "https://sso.example.com/next", false)).toBe("allow");
	});

	it("refuses anything but https", () => {
		expect(connectorsNavigation("claude", CLAUDE, "http://claude.ai/settings", false)).toBe("deny");
		expect(connectorsNavigation("codex", CHATGPT, "file:///etc/passwd", true)).toBe("deny");
		expect(connectorsNavigation("claude", CLAUDE, "not a url", false)).toBe("deny");
		expect(connectorsPopupNavigation("javascript:alert(1)")).toBe("deny");
		expect(connectorsPopupNavigation("https://slack.com/oauth/v2/authorize")).toBe("allow");
	});

	it("opens only a page on the provider's own site", () => {
		expect(connectorsStartURL("codex", "https://chatgpt.com/apps/gmail/connector_1")).toBe("https://chatgpt.com/apps/gmail/connector_1");
		expect(connectorsStartURL("codex", "https://evil.example/apps")).toBe(CHATGPT);
		expect(connectorsStartURL("codex", "http://chatgpt.com/apps")).toBe(CHATGPT);
		expect(connectorsStartURL("codex", "https://user:pw@chatgpt.com/apps")).toBe(CHATGPT);
		expect(connectorsStartURL("claude", "https://chatgpt.com/apps")).toBe(CLAUDE);
		expect(connectorsStartURL("claude", 42)).toBe(CLAUDE);
		expect(isConnectorsProvider("codex")).toBe(true);
		expect(isConnectorsProvider("gemini")).toBe(false);
	});

	it("names the site it shows unless that is the provider's", () => {
		expect(connectorsTitle("claude", CLAUDE)).toBe("claude.ai connectors · Orchestrator");
		expect(connectorsTitle("codex", "https://auth.openai.com/x")).toBe("auth.openai.com · ChatGPT apps · Orchestrator");
	});
});

describe("openConnectorsWindow", () => {
	beforeEach(() => {
		for (let i = 0; i < state.windows.length; i++) if (!state.windows[i].destroyed) closeWindow(i);
		state.windows.length = 0;
		state.loadURL.mockClear();
		state.current = CLAUDE;
	});

	it("opens the provider's page in a sandboxed window with its own storage and no permissions", () => {
		const prepareSession = vi.fn();
		openConnectorsWindow("codex", { prepareSession });
		expect(state.loadURL).toHaveBeenCalledWith(CHATGPT);
		expect(state.windows[0].options.webPreferences).toMatchObject({
			partition: CONNECTORS_SITES.codex.partition, nodeIntegration: false, contextIsolation: true, sandbox: true,
		});
		expect(prepareSession).toHaveBeenCalledWith(state.session);
		const grant = vi.fn();
		(state.permission.mock.calls.at(-1) as any[])[0](null, "notifications", grant);
		expect(grant).toHaveBeenCalledWith(false);
	});

	it("keeps one window per provider, brings it forward on the page asked for, and tells that provider's openers when it closes", () => {
		const first = vi.fn();
		const second = vi.fn();
		const other = vi.fn();
		openConnectorsWindow("codex", { onClosed: first });
		openConnectorsWindow("codex", { onClosed: second, page: "https://chatgpt.com/apps/gmail/connector_1" });
		openConnectorsWindow("claude", { onClosed: other });
		expect(state.windows).toHaveLength(2);
		expect(state.windows[0].focus).toHaveBeenCalled();
		expect(state.loadURL).toHaveBeenLastCalledWith(CLAUDE);
		expect(state.loadURL).toHaveBeenCalledWith("https://chatgpt.com/apps/gmail/connector_1");
		closeWindow(0);
		expect(first).toHaveBeenCalledTimes(1);
		expect(second).toHaveBeenCalledTimes(1);
		expect(other).not.toHaveBeenCalled();
		closeWindow(1);
		expect(other).toHaveBeenCalledTimes(1);
	});

	it("lets the site open an https sign-in popup in the same storage, and nothing else", () => {
		openConnectorsWindow("claude");
		const popup = state.windows[0].popup!;
		const allowed = popup({ url: "https://accounts.google.com/o/oauth2/auth" });
		expect(allowed.action).toBe("allow");
		expect(allowed.overrideBrowserWindowOptions?.webPreferences).toMatchObject({ partition: CONNECTORS_SITES.claude.partition, sandbox: true });
		expect(popup({ url: "http://example.com" }).action).toBe("deny");
	});
});
