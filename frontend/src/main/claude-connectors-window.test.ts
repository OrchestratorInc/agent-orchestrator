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
	CLAUDE_CONNECTORS_PARTITION,
	CLAUDE_CONNECTORS_URL,
	claudeConnectorsNavigation,
	claudeConnectorsPopupNavigation,
	claudeConnectorsTitle,
	openClaudeConnectors,
} from "./claude-connectors-window";

const closeWindow = (index: number) => {
	state.windows[index].destroyed = true;
	state.windows[index].events.get("closed")?.();
};

describe("claude.ai connectors navigation", () => {
	it("stays on claude.ai and sends its links to other sites to the browser", () => {
		expect(claudeConnectorsNavigation(CLAUDE_CONNECTORS_URL, "https://claude.ai/settings/profile", false)).toBe("allow");
		expect(claudeConnectorsNavigation(CLAUDE_CONNECTORS_URL, "https://www.anthropic.com/legal", false)).toBe("external");
	});

	it("follows sign-in redirects to a provider and the provider's own steps back", () => {
		expect(claudeConnectorsNavigation(CLAUDE_CONNECTORS_URL, "https://accounts.google.com/o/oauth2/auth", true)).toBe("allow");
		expect(claudeConnectorsNavigation("https://accounts.google.com/o/oauth2/auth", "https://accounts.google.com/signin/challenge", false)).toBe("allow");
	});

	it("refuses anything but https", () => {
		expect(claudeConnectorsNavigation(CLAUDE_CONNECTORS_URL, "http://claude.ai/settings", false)).toBe("deny");
		expect(claudeConnectorsNavigation(CLAUDE_CONNECTORS_URL, "file:///etc/passwd", true)).toBe("deny");
		expect(claudeConnectorsNavigation(CLAUDE_CONNECTORS_URL, "not a url", false)).toBe("deny");
		expect(claudeConnectorsPopupNavigation("javascript:alert(1)")).toBe("deny");
		expect(claudeConnectorsPopupNavigation("https://slack.com/oauth/v2/authorize")).toBe("allow");
	});

	it("names the site it shows unless that is claude.ai", () => {
		expect(claudeConnectorsTitle(CLAUDE_CONNECTORS_URL)).toBe("claude.ai connectors · Orchestrator");
		expect(claudeConnectorsTitle("https://accounts.google.com/x")).toBe("accounts.google.com · claude.ai connectors · Orchestrator");
	});
});

describe("openClaudeConnectors", () => {
	beforeEach(() => {
		for (let i = 0; i < state.windows.length; i++) if (!state.windows[i].destroyed) closeWindow(i);
		state.windows.length = 0;
		state.loadURL.mockClear();
		state.current = CLAUDE_CONNECTORS_URL;
	});

	it("opens only claude.ai's connector page in a sandboxed window with its own storage and no permissions", () => {
		const prepareSession = vi.fn();
		openClaudeConnectors({ prepareSession });
		expect(state.loadURL).toHaveBeenCalledWith(CLAUDE_CONNECTORS_URL);
		expect(state.windows[0].options.webPreferences).toMatchObject({
			partition: CLAUDE_CONNECTORS_PARTITION, nodeIntegration: false, contextIsolation: true, sandbox: true,
		});
		expect(prepareSession).toHaveBeenCalledWith(state.session);
		const grant = vi.fn();
		(state.permission.mock.calls.at(-1) as any[])[0](null, "notifications", grant);
		expect(grant).toHaveBeenCalledWith(false);
	});

	it("brings an open window forward instead of opening another, and tells every opener when it closes", () => {
		const first = vi.fn();
		const second = vi.fn();
		openClaudeConnectors({ onClosed: first });
		openClaudeConnectors({ onClosed: second });
		expect(state.windows).toHaveLength(1);
		expect(state.windows[0].focus).toHaveBeenCalled();
		closeWindow(0);
		expect(first).toHaveBeenCalledTimes(1);
		expect(second).toHaveBeenCalledTimes(1);
		openClaudeConnectors();
		closeWindow(1);
		expect(first).toHaveBeenCalledTimes(1);
	});

	it("lets claude.ai open an https sign-in popup in the same storage, and nothing else", () => {
		openClaudeConnectors();
		const popup = state.windows[0].popup!;
		const allowed = popup({ url: "https://accounts.google.com/o/oauth2/auth" });
		expect(allowed.action).toBe("allow");
		expect(allowed.overrideBrowserWindowOptions?.webPreferences).toMatchObject({ partition: CLAUDE_CONNECTORS_PARTITION, sandbox: true });
		expect(popup({ url: "http://example.com" }).action).toBe("deny");
	});
});
