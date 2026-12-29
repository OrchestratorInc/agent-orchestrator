// @vitest-environment node
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { OPEN_SESSION_DEEP_LINK_CHANNEL, normalizeProjectDeepLink, normalizeSessionDeepLink } from "../shared/deep-links";
import { TRAY_RENDERER_READY_CHANNEL } from "../shared/tray";
import { beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({ app: { isPackaged: false, setAsDefaultProtocolClient: vi.fn() } }));
vi.mock("electron", () => electron);

import {
	classifySessionDeepLink,
	findSessionDeepLinkArg,
	registerSessionProtocol,
} from "./session-deep-link";

const ok = (url: string) => ({ ok: true, url });
const rejected = (reason: "malformed" | "unsupported") => ({ ok: false, reason });

describe("classifySessionDeepLink", () => {
	it("accepts a session route and hands it on as the ao-app:// form", () => {
		expect(classifySessionDeepLink("ao://sessions/proj/s-1")).toEqual(ok("ao-app://sessions/proj/s-1"));
		expect(classifySessionDeepLink("AO://Sessions/proj/s-1/")).toEqual(ok("ao-app://sessions/proj/s-1"));
	});

	it("keeps ids stable across decode and re-encode", () => {
		expect(classifySessionDeepLink("ao://sessions/my_project/s%C3%A9")).toEqual(ok("ao-app://sessions/my_project/s%C3%A9"));
		expect(classifySessionDeepLink("ao://sessions/a%2Dz/s%31")).toEqual(ok("ao-app://sessions/a-z/s1"));
	});

	it("accepts artifact routes, which the shell resolves like ao-app:// ones", () => {
		expect(classifySessionDeepLink("ao://sessions/proj/s-1/artifacts/dir/notes%20a.md")).toEqual(
			ok("ao-app://sessions/proj/s-1/artifacts/dir/notes%20a.md"),
		);
		expect(classifySessionDeepLink("ao://sessions/proj/s-1/artifacts/..")).toEqual(rejected("malformed"));
		expect(classifySessionDeepLink("ao://sessions/proj/s-1/artifacts/a%0Ab")).toEqual(rejected("malformed"));
	});

	it.each([
		"",
		"ao://",
		"ao://sessions",
		"ao://sessions/proj",
		"ao://sessions//s-1",
		"ao://sessions/proj/s-1/extra",
		"ao://sessions/proj/s-1?x=1",
		"ao://sessions/proj/s-1#frag",
		"ao://user:pw@sessions/proj/s-1",
		"ao://user@sessions/proj/s-1",
		"ao://sessions:80/proj/s-1",
		"ao://sessions/%E0%A4%A/s-1",
		"ao://sessions/proj%2Fx/s-1",
		"ao://sessions/proj/s-1%00",
		"ao://sessions/proj/s%0A1",
		"ao://sessions/pro j/s-1",
		"ao://sessions/proj/s-1\n",
		"ao://sessions/%20/s-1",
		`ao://sessions/${"a".repeat(3000)}/s-1`,
		"https://sessions/proj/s-1",
		"ao-app://sessions/proj/s-1",
	])("rejects malformed link %j", (link) => {
		expect(classifySessionDeepLink(link)).toEqual(rejected("malformed"));
	});

	it("reports well-formed links to other routes as unsupported", () => {
		expect(classifySessionDeepLink("ao://settings")).toEqual(rejected("unsupported"));
		expect(classifySessionDeepLink("ao://kill/proj/s-1")).toEqual(rejected("unsupported"));
	});

	it("never carries actions: a route-looking verb is not a session link", () => {
		expect(classifySessionDeepLink("ao://sessions/proj/s-1/kill")).toEqual(rejected("malformed"));
	});

	it("produces links the existing ao-app:// handler accepts", () => {
		const verdict = classifySessionDeepLink("ao://sessions/proj/s-1");
		expect(verdict.ok && normalizeSessionDeepLink(verdict.url)).toBe("ao-app://sessions/proj/s-1");
	});
});

describe("findSessionDeepLinkArg", () => {
	it("finds the ao:// entry in argv and ignores ao-app://", () => {
		expect(findSessionDeepLinkArg(["app", "--flag", "ao://sessions/p/s"])).toBe("ao://sessions/p/s");
		expect(findSessionDeepLinkArg(["app", "ao-app://callback?token=1"])).toBeUndefined();
	});
});

describe("registerSessionProtocol", () => {
	beforeEach(() => electron.app.setAsDefaultProtocolClient.mockClear());

	it("claims ao:// for a packaged app (macOS, Windows, a Linux deb/rpm)", () => {
		expect(registerSessionProtocol(true, false)).toBe(true);
		expect(electron.app.setAsDefaultProtocolClient).toHaveBeenCalledWith("ao");
	});

	it("leaves an AppImage's claim to its own desktop entry", () => {
		expect(registerSessionProtocol(true, true)).toBe(true);
		expect(electron.app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
	});

	it("does not take the scheme from the installed app in an unpackaged build", () => {
		expect(registerSessionProtocol(false)).toBe(false);
		expect(registerSessionProtocol()).toBe(false);
		expect(electron.app.setAsDefaultProtocolClient).not.toHaveBeenCalled();
	});
});

const mainSource = ts.createSourceFile("main.ts", readFileSync(new URL("../main.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
const linkFunctions = new Set(["showWindow", "focusMainWindow", "focusCloudWindow", "handleSessionSchemeLink", "handleCloudDeepLinkAndFocus", "isShareDeepLink", "isBillingDeepLink"]);
const linkEvents = new Set(['app.on("open-url"', 'app.on("second-instance"', "ipcMain.on(TRAY_RENDERER_READY_CHANNEL"]);
const linkHandlers = ts.transpileModule(mainSource.statements.filter((node) =>
	ts.isFunctionDeclaration(node)
		? linkFunctions.has(node.name?.text ?? "")
		: linkEvents.has(node.getText(mainSource).split(",")[0]),
).map((node) => node.getText(mainSource)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function desktop() {
	const log: string[] = [];
	const windows: object[] = [];
	function openWindow(name: string, state: { visible?: boolean; minimized?: boolean } = {}) {
		const window = {
			visible: false, minimized: false, ...state,
			isMinimized: () => window.minimized,
			restore: () => { log.push(`${name}:restore`); window.minimized = false; },
			show: () => { log.push(`${name}:show`); window.visible = true; },
			focus: () => { log.push(`${name}:focus`); },
		};
		// Electron lists the newest window first.
		windows.unshift(window);
		return window;
	}
	const app = Object.assign(new EventEmitter(), { isReady: () => true, whenReady: async () => undefined });
	const ipcMain = new EventEmitter();
	const delivered: string[] = [];
	const awaitingFirstShow = new WeakMap<object, () => void>();
	const context = vm.createContext({
		console, URL, app, ipcMain, classifySessionDeepLink, findSessionDeepLinkArg, normalizeSessionDeepLink, normalizeProjectDeepLink,
		OPEN_SESSION_DEEP_LINK_CHANNEL, TRAY_RENDERER_READY_CHANNEL,
		BaseWindow: { getAllWindows: () => [...windows] },
		dialog: { showMessageBox: vi.fn(async () => undefined) },
		parseSharedArtifactLink: () => null, SHARED_ARTIFACT_VIEWER_ORIGINS: [],
		trayLifecycle: { handleRendererReady: vi.fn() },
		windowsAwaitingFirstShow: awaitingFirstShow,
		mainWindow: null, windowRequestedAt: 0,
		pendingFolderPath: null, pendingSessionDeepLink: null, pendingBillingSection: null,
		getShellWebContents: () => shell,
		createWindow: vi.fn(async () => { context.windowRequestedAt = 1; }),
	});
	let shell: { isDestroyed: () => boolean; isLoading: () => boolean; send: (channel: string, url: string) => void } | null = null;
	vm.runInContext(linkHandlers, context);
	return {
		log, delivered, openWindow, createWindow: context.createWindow, showMessageBox: context.dialog.showMessageBox,
		openMain(state: { visible?: boolean; minimized?: boolean; loading?: boolean } = {}) {
			const { loading = false, ...rest } = state;
			const window = openWindow("main", rest);
			if (loading) awaitingFirstShow.set(window, () => window.show());
			context.mainWindow = window;
			context.windowRequestedAt = 1;
			shell = { isDestroyed: () => false, isLoading: () => loading, send: (channel, url) => {
				if (channel === OPEN_SESSION_DEEP_LINK_CHANNEL) delivered.push(url);
			} };
		},
		closeMain() {
			windows.splice(windows.indexOf(context.mainWindow), 1);
			context.mainWindow = null;
			shell = null;
		},
		rendererReady: () => ipcMain.emit(TRAY_RENDERER_READY_CHANNEL, { sender: shell }),
		async open(event: string, url: string) {
			if (event === "open-url") app.emit("open-url", { preventDefault: vi.fn() }, url);
			else app.emit("second-instance", {}, ["orchestrator", url]);
			await new Promise((resolve) => setImmediate(resolve));
		},
	};
}

describe.each(["open-url", "second-instance"])("main.ts session links from %s", (event) => {
	const link = "ao-app://sessions/demo/demo-1";

	it.each([
		["an artifact preview or render check", { visible: false }],
		["a shared artifact", { visible: true }],
	])("brings only the main window forward when %s has a newer window", async (_name, helper) => {
		const h = desktop();
		h.openMain({ visible: true });
		h.openWindow("helper", helper);
		await h.open(event, link);
		await h.open(event, "ao://sessions/demo/demo-2");
		expect(h.log).toEqual(["main:show", "main:focus", "main:show", "main:focus"]);
		expect(h.delivered).toEqual([link, "ao-app://sessions/demo/demo-2"]);
	});

	it("restores a minimized main window, not the helper", async () => {
		const h = desktop();
		h.openMain({ visible: true, minimized: true });
		h.openWindow("helper");
		await h.open(event, link);
		expect(h.log).toEqual(["main:restore", "main:show", "main:focus"]);
		expect(h.delivered).toEqual([link]);
	});

	it("opens a new main window when only a helper is left, and delivers the link once it is ready", async () => {
		const h = desktop();
		h.openMain({ visible: true });
		h.openWindow("helper");
		h.closeMain();
		await h.open(event, link);
		expect(h.createWindow).toHaveBeenCalledOnce();
		expect(h.log).toEqual([]);
		h.openMain({ loading: true });
		expect(h.delivered).toEqual([]);
		h.rendererReady();
		h.rendererReady();
		expect(h.delivered).toEqual([link]);
	});

	it("holds a link for a main window that is still loading, and delivers it once", async () => {
		const h = desktop();
		h.openMain({ loading: true });
		h.openWindow("helper");
		await h.open(event, link);
		expect(h.log).toEqual(["main:show", "main:focus"]);
		expect(h.delivered).toEqual([]);
		h.rendererReady();
		h.rendererReady();
		expect(h.delivered).toEqual([link]);
	});

	it("leaves the first window to startup when a link starts the app", async () => {
		const h = desktop();
		await h.open(event, link);
		expect(h.createWindow).not.toHaveBeenCalled();
		h.openMain({ loading: true });
		h.rendererReady();
		h.rendererReady();
		expect(h.delivered).toEqual([link]);
	});

	it("never reveals a helper or navigates for a rejected link", async () => {
		const h = desktop();
		h.openMain({ visible: true });
		h.openWindow("helper");
		h.closeMain();
		await h.open(event, "ao://sessions/demo/demo-1?run=1");
		expect(h.showMessageBox).toHaveBeenCalledOnce();
		expect(h.log).toEqual([]);
		h.openMain();
		h.rendererReady();
		expect(h.delivered).toEqual([]);
	});
});
