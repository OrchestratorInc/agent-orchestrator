import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOSE_SHELL_TERMINAL_SHORTCUT_CHANNEL, APP_MENU_ACTION_CHANNEL, APP_SHORTCUT_CHANNEL, KEYBOARD_SHORTCUTS_HELP_CHANNEL, NEXT_SESSION_SHORTCUT_CHANNEL, NEXT_TAB_SHORTCUT_CHANNEL, NEW_SESSION_SHORTCUT_CHANNEL, NEW_SHELL_TERMINAL_SHORTCUT_CHANNEL, OPEN_SETTINGS_SHORTCUT_CHANNEL, PREVIOUS_SESSION_SHORTCUT_CHANNEL, PREVIOUS_TAB_SHORTCUT_CHANNEL, SET_CLOSE_SHELL_TERMINAL_SHORTCUT_ENABLED_CHANNEL } from "./shared/shortcuts";
import {
	CHAT_DRAFT_FLUSH_REQUEST_CHANNEL,
	CHAT_DRAFT_FLUSH_RESULT_CHANNEL,
	SET_CHAT_DRAFT_RISK_CHANNEL,
} from "./shared/chat-draft-risk";
import { OPEN_SESSION_DEEP_LINK_CHANNEL } from "./shared/deep-links";
import type { AoBridge } from "./preload";

const electronMocks = vi.hoisted(() => {
	const listeners = new Map<string, (...args: unknown[]) => void>();
	return {
		exposeInMainWorld: vi.fn(),
		getPathForFile: vi.fn(),
		invoke: vi.fn(),
		executeInMainWorld: vi.fn(),
		listeners,
		off: vi.fn(),
		on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
			listeners.set(channel, listener);
		}),
		send: vi.fn(),
	};
});

vi.mock("electron", () => ({
	contextBridge: { exposeInMainWorld: electronMocks.exposeInMainWorld, executeInMainWorld: electronMocks.executeInMainWorld },
	ipcRenderer: {
		invoke: (...args: unknown[]) => Promise.resolve(electronMocks.invoke(...args)),
		off: electronMocks.off,
		on: electronMocks.on,
		send: electronMocks.send,
	},
	webUtils: { getPathForFile: electronMocks.getPathForFile },
}));

await import("./preload");

// Captured once, before any test's beforeEach clears the listeners map: this
// is the always-on buffering listener preload.ts registers at module load,
// not the per-call listener onOpenFolderPath registers when invoked.
const openFolderPathBufferListener = electronMocks.listeners.get("app:openFolderPath");
const sessionDeepLinkBufferListener = electronMocks.listeners.get(OPEN_SESSION_DEEP_LINK_CHANNEL);
const openSettingsBufferListener = electronMocks.listeners.get(OPEN_SETTINGS_SHORTCUT_CHANNEL);
const chatDraftFlushRequestListener = electronMocks.listeners.get(CHAT_DRAFT_FLUSH_REQUEST_CHANNEL);
const telemetryPolicyBroadcastListener = electronMocks.listeners.get("telemetry:policyChanged");
const rendererQueuePurgeRequestListener = electronMocks.listeners.get("telemetry:clearRendererQueues");
const initialExposedBridge = electronMocks.exposeInMainWorld.mock.calls.find(([key]) => key === "ao")?.[1] as AoBridge | undefined;

function exposedBridge(): AoBridge {
	if (!initialExposedBridge) throw new Error("preload bridge was not exposed");
	return initialExposedBridge;
}

beforeEach(() => {
	electronMocks.listeners.clear();
	electronMocks.getPathForFile.mockClear();
	electronMocks.invoke.mockClear();
	electronMocks.off.mockClear();
	electronMocks.on.mockClear();
	electronMocks.send.mockClear();
});

describe("preload getPathForFile bridge", () => {
	it("forwards the File to webUtils.getPathForFile without going through IPC", () => {
		electronMocks.getPathForFile.mockReturnValue("/Users/x/dropped-folder");
		const file = new File([], "dropped-folder");

		const path = exposedBridge().app.getPathForFile(file);

		expect(path).toBe("/Users/x/dropped-folder");
		expect(electronMocks.getPathForFile).toHaveBeenCalledWith(file);
		expect(electronMocks.invoke).not.toHaveBeenCalled();
	});
});

describe("preload repository branch bridge", () => {
	it("invokes the main-process branch probe over IPC", async () => {
		electronMocks.invoke.mockResolvedValueOnce("main");

		await expect(exposedBridge().app.getRepositoryBranch("/repo/project")).resolves.toBe("main");

		expect(electronMocks.invoke).toHaveBeenCalledWith("app:getRepositoryBranch", "/repo/project");
	});
});

describe("preload session deep link bridge", () => {
	it("delivers a deep link sent after subscription", () => {
		const listener = vi.fn();
		const dispose = exposedBridge().app.onOpenSessionDeepLink(listener);

		sessionDeepLinkBufferListener?.({}, "ao-app://sessions/proj-1/sess-9");

		expect(listener).toHaveBeenCalledWith("ao-app://sessions/proj-1/sess-9");
		dispose();
	});

	it("buffers a deep link that arrives before ShellLayout subscribes", () => {
		// Mirrors the cold-start race: main flushes on renderer ready (a child
		// effect) before ShellLayout's parent effect has subscribed.
		sessionDeepLinkBufferListener?.({}, "ao-app://sessions/proj-1/sess-9");

		const listener = vi.fn();
		const dispose = exposedBridge().app.onOpenSessionDeepLink(listener);

		expect(listener).toHaveBeenCalledTimes(1);
		expect(listener).toHaveBeenCalledWith("ao-app://sessions/proj-1/sess-9");

		// The buffer is drained, not replayed on later resubscription.
		const lateListener = vi.fn();
		const lateDispose = exposedBridge().app.onOpenSessionDeepLink(lateListener);
		expect(lateListener).not.toHaveBeenCalled();
		lateDispose();
		dispose();
	});

	it("ignores malformed deep-link payloads", () => {
		const listener = vi.fn();
		const dispose = exposedBridge().app.onOpenSessionDeepLink(listener);

		sessionDeepLinkBufferListener?.({}, { url: "ao-app://sessions/proj-1/sess-9" });
		sessionDeepLinkBufferListener?.({}, 42);
		sessionDeepLinkBufferListener?.({}, "");

		expect(listener).not.toHaveBeenCalled();
		dispose();
	});

	it("buffers a deep link that arrives between disposal and resubscription", () => {
		// Same semantics as onOpenFolderPath: disposal is a temporary
		// unsubscribe (effect cleanup/re-subscribe), so nothing is lost.
		const listener = vi.fn();
		const dispose = exposedBridge().app.onOpenSessionDeepLink(listener);
		dispose();

		sessionDeepLinkBufferListener?.({}, "ao-app://sessions/proj-1/sess-9");
		expect(listener).not.toHaveBeenCalled();

		const reListener = vi.fn();
		const reDispose = exposedBridge().app.onOpenSessionDeepLink(reListener);
		expect(reListener).toHaveBeenCalledWith("ao-app://sessions/proj-1/sess-9");
		reDispose();
	});
});

describe("preload Developer Mode updater bridge", () => {
	it("sends only the updater eligibility boolean to the main process", async () => {
		await exposedBridge().updateSettings.setMacDifferentialUpdates(true);

		expect(electronMocks.invoke).toHaveBeenCalledWith(
			"updateSettings:setMacDifferentialUpdates",
			true,
		);
	});
});

describe("preload telemetry generation bridge", () => {
	it("purges early captures before applying the first policy", async () => {
		electronMocks.invoke.mockResolvedValue(false);
		for (let i = 0; i < 25; i++) await exposedBridge().telemetry.capture({ kind: "message", message: "early" });
		expect(electronMocks.invoke).not.toHaveBeenCalled();
		rendererQueuePurgeRequestListener?.({}, { requestId: "early-purge" });
		await exposedBridge().telemetry.capture({ kind: "message", message: "after-purge" });
		telemetryPolicyBroadcastListener?.({}, { eventsEnabled: true, consentGeneration: "generation-first", acknowledged: true, state: "applied" });
		expect(electronMocks.invoke).toHaveBeenCalledExactlyOnceWith("telemetry:capture", { kind: "message", message: "after-purge", consentGeneration: "generation-first" });
	});

	it("forwards at most twenty early captures using the first known generation", async () => {
		vi.resetModules();
		await import("./preload");
		const bridge = electronMocks.exposeInMainWorld.mock.calls.at(-1)?.[1] as AoBridge;
		electronMocks.invoke.mockClear();
		electronMocks.invoke.mockResolvedValue(false);
		for (let i = 0; i < 25; i++) await bridge.telemetry.capture({ kind: "message", message: "early" });
		expect(electronMocks.invoke).not.toHaveBeenCalled();
		electronMocks.listeners.get("telemetry:policyChanged")?.({}, { eventsEnabled: true, consentGeneration: "generation-first", acknowledged: true, state: "applied" });
		expect(electronMocks.invoke).toHaveBeenCalledTimes(20);
		expect(electronMocks.invoke).toHaveBeenLastCalledWith("telemetry:capture", { kind: "message", message: "early", consentGeneration: "generation-first" });
	});

	it("tags captures with the latest broadcast generation without a renderer reload", async () => {
		telemetryPolicyBroadcastListener?.({}, { eventsEnabled: false, consentGeneration: "generation-off", updatedAt: "2026-08-28T10:15:30.000Z", acknowledged: true, state: "applied", environmentVeto: false, durabilitySupported: true });
		await exposedBridge().telemetry.capture({ kind: "message", message: "first" });
		telemetryPolicyBroadcastListener?.({}, { eventsEnabled: true, consentGeneration: "generation-on", updatedAt: "2026-08-28T10:15:31.000Z", acknowledged: true, state: "applied", environmentVeto: false, durabilitySupported: true });
		await exposedBridge().telemetry.capture({ kind: "message", message: "second" });
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(1, "telemetry:capture", { kind: "message", message: "first", consentGeneration: "generation-off" });
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(2, "telemetry:capture", { kind: "message", message: "second", consentGeneration: "generation-on" });
	});

	it("acknowledges renderer queue purge only after every registered cleanup succeeds", async () => {
		const first = vi.fn();
		const second = vi.fn().mockResolvedValue(undefined);
		const disposeFirst = exposedBridge().telemetry.onClearQueues(first);
		const disposeSecond = exposedBridge().telemetry.onClearQueues(second);

		rendererQueuePurgeRequestListener?.({}, { requestId: "purge-1" });

		await vi.waitFor(() => {
			expect(first).toHaveBeenCalledOnce();
			expect(second).toHaveBeenCalledOnce();
			expect(electronMocks.send).toHaveBeenCalledWith("telemetry:rendererQueuesCleared", { requestId: "purge-1", ok: true });
		});
		disposeFirst();
		disposeSecond();
	});

	it("reports renderer queue purge failure instead of over-acknowledging opt-out", async () => {
		const dispose = exposedBridge().telemetry.onClearQueues(vi.fn().mockRejectedValue(new Error("purge failed")));

		rendererQueuePurgeRequestListener?.({}, { requestId: "purge-2" });

		await vi.waitFor(() => expect(electronMocks.send).toHaveBeenCalledWith("telemetry:rendererQueuesCleared", { requestId: "purge-2", ok: false }));
		dispose();
	});
});

describe("preload openFolderPath bridge", () => {
	// The dispatcher's "active listener" is module-level state that outlives a
	// single test, exactly like the real renderer's mounted subscription — so
	// every test below disposes its own subscription before finishing, the same
	// way a real unmount would, to avoid leaking into the next test.
	let dispose: (() => void) | undefined;

	afterEach(() => {
		dispose?.();
		dispose = undefined;
	});

	it("replays a folder path that arrived before onOpenFolderPath was called", () => {
		// Regression: cold start / an early second-instance can flush
		// app:openFolderPath before ShellLayout's own effect has run to call
		// onOpenFolderPath and register its listener (React mounts TrayRuntime's
		// child effect, whose ready-ping triggers the main-process flush, before
		// ShellLayout's own parent effect). Without buffering, that path was lost.
		openFolderPathBufferListener?.({}, "/dropped/via-icon");

		const listener = vi.fn();
		dispose = exposedBridge().app.onOpenFolderPath(listener);

		expect(listener).toHaveBeenCalledWith("/dropped/via-icon");
	});

	it("does not replay an already-consumed buffered path a second time", () => {
		openFolderPathBufferListener?.({}, "/dropped/first");
		const firstListener = vi.fn();
		exposedBridge().app.onOpenFolderPath(firstListener)();
		expect(firstListener).toHaveBeenCalledTimes(1);

		const secondListener = vi.fn();
		dispose = exposedBridge().app.onOpenFolderPath(secondListener);
		expect(secondListener).not.toHaveBeenCalled();
	});

	it("delivers a path that arrives normally, after the listener is already registered", () => {
		const listener = vi.fn();
		dispose = exposedBridge().app.onOpenFolderPath(listener);

		openFolderPathBufferListener?.({}, "/dropped/normal");

		expect(listener).toHaveBeenCalledWith("/dropped/normal");
	});

	it("does not replay a normally delivered path to a later resubscription", () => {
		// Regression: a single dispatcher forwards straight to the active
		// listener without ever touching the buffer, so unsubscribing and
		// resubscribing afterward must not hand the new listener a path that
		// was already delivered while the first listener was active.
		const firstListener = vi.fn();
		const disposeFirst = exposedBridge().app.onOpenFolderPath(firstListener);

		openFolderPathBufferListener?.({}, "/dropped/already-delivered");
		expect(firstListener).toHaveBeenCalledWith("/dropped/already-delivered");
		disposeFirst();

		const secondListener = vi.fn();
		dispose = exposedBridge().app.onOpenFolderPath(secondListener);

		expect(secondListener).not.toHaveBeenCalled();
	});
});

describe("preload cloud sign-in bridge", () => {
	it("delivers each session notification's account and removes the exact wrapped listener", () => {
		const listener = vi.fn();
		const dispose = exposedBridge().cloud.onSessionChanged(listener);
		const wrapped = electronMocks.listeners.get("cloud:sessionChanged");
		const account = { authProvider: "workos", user: { id: "user_1", email: "a@example.com", displayName: "A" }, storedAt: "2026-11-04T00:00:00Z" };

		wrapped?.({}, account);
		wrapped?.({}, null);
		expect(listener.mock.calls).toEqual([[account], [null]]);

		dispose();
		expect(electronMocks.off).toHaveBeenCalledWith("cloud:sessionChanged", wrapped);
	});

	it("delivers sign-in progress and sends a pasted return link to main", async () => {
		const listener = vi.fn();
		const dispose = exposedBridge().cloud.onSignInState(listener);
		const wrapped = electronMocks.listeners.get("cloud:signInState");
		wrapped?.({}, { phase: "waiting", startedAt: 1, linkPrompt: true });
		wrapped?.({}, { phase: "failed", reason: "expired", source: "browser" });
		expect(listener.mock.calls).toEqual([
			[{ phase: "waiting", startedAt: 1, linkPrompt: true }],
			[{ phase: "failed", reason: "expired", source: "browser" }],
		]);
		dispose();
		expect(electronMocks.off).toHaveBeenCalledWith("cloud:signInState", wrapped);

		electronMocks.invoke.mockResolvedValueOnce({ ok: true });
		await expect(exposedBridge().cloud.completeSignInLink("ao-app://callback?code=c&state=s")).resolves.toEqual({ ok: true });
		expect(electronMocks.invoke).toHaveBeenLastCalledWith("cloud:completeSignInLink", "ao-app://callback?code=c&state=s");

		exposedBridge().cloud.setSignInLinkPromptOpen(true);
		expect(electronMocks.send).toHaveBeenLastCalledWith("cloud:signInLinkPromptOpen", true);
	});

	it("takes the pending sign-in's context from main and hands back what main returns", async () => {
		const pending = { account: { authProvider: "workos", user: { id: "user_1", email: "a@example.com", displayName: "A" }, storedAt: "2026-11-04T00:00:00Z" }, signIn: { webDistinctId: "019a3f5e-8c2b" } };
		electronMocks.invoke.mockResolvedValueOnce(pending).mockResolvedValueOnce(null);

		await expect(exposedBridge().cloud.takePendingSignIn()).resolves.toEqual(pending);
		await expect(exposedBridge().cloud.takePendingSignIn()).resolves.toBeNull();
		expect(electronMocks.invoke.mock.calls).toEqual([["cloud:takePendingSignIn"], ["cloud:takePendingSignIn"]]);
	});
});

describe("preload new-session shortcut bridge", () => {
	it("delivers the IPC event and removes the exact wrapped listener", () => {
		const listener = vi.fn();
		const dispose = exposedBridge().app.onNewSessionShortcut(listener);
		const wrapped = electronMocks.listeners.get(NEW_SESSION_SHORTCUT_CHANNEL);
		expect(wrapped).toBeTypeOf("function");

		wrapped?.({});
		expect(listener).toHaveBeenCalledTimes(1);

		dispose();
		expect(electronMocks.off).toHaveBeenCalledWith(NEW_SESSION_SHORTCUT_CHANNEL, wrapped);
	});
});

describe("preload keyboard-shortcuts help bridge", () => {
	it("delivers the IPC event and removes the exact wrapped listener", () => {
		const listener = vi.fn();
		const dispose = exposedBridge().app.onKeyboardShortcutsHelp(listener);
		const wrapped = electronMocks.listeners.get(KEYBOARD_SHORTCUTS_HELP_CHANNEL);
		expect(wrapped).toBeTypeOf("function");

		wrapped?.({});
		expect(listener).toHaveBeenCalledTimes(1);

		dispose();
		expect(electronMocks.off).toHaveBeenCalledWith(KEYBOARD_SHORTCUTS_HELP_CHANNEL, wrapped);
	});
});

describe("preload application shortcut bridges", () => {
	it("reports whether the active view has a closeable shell terminal", () => {
		exposedBridge().app.setCloseShellTerminalShortcutEnabled(true);

		expect(electronMocks.send).toHaveBeenCalledWith(SET_CLOSE_SHELL_TERMINAL_SHORTCUT_ENABLED_CHANNEL, true);
	});

	it("reports whether the active Chat draft has an unsafe unload boundary", () => {
		const copy = { title: "Brouillon", message: "Non enregistré", detail: "Copiez le brouillon", stay: "Rester", leave: "Quitter" };
		exposedBridge().app.setChatDraftRisk(["persistence-failed", "pending-attachments"], copy);

		expect(electronMocks.send).toHaveBeenCalledWith(SET_CHAT_DRAFT_RISK_CHANNEL, [
			"persistence-failed",
			"pending-attachments",
		], copy);
	});

	it("flushes Chat drafts on demand and replies immediately when no shell listener is mounted", () => {
		chatDraftFlushRequestListener?.({}, 7);
		expect(electronMocks.send).toHaveBeenCalledWith(CHAT_DRAFT_FLUSH_RESULT_CHANNEL, 7, []);
		electronMocks.send.mockClear();

		const copy = { title: "Unsaved", message: "Unsaved", detail: "Could not save", stay: "Stay", leave: "Leave" };
		const dispose = exposedBridge().app.onChatDraftFlushRequest((requestId) => {
			exposedBridge().app.resolveChatDraftFlush(requestId, ["persistence-failed"], copy);
		});
		chatDraftFlushRequestListener?.({}, 8);
		expect(electronMocks.send).toHaveBeenCalledWith(CHAT_DRAFT_FLUSH_RESULT_CHANNEL, 8, ["persistence-failed"], copy);
		dispose();

		electronMocks.send.mockClear();
		chatDraftFlushRequestListener?.({}, 9);
		expect(electronMocks.send).toHaveBeenCalledWith(CHAT_DRAFT_FLUSH_RESULT_CHANNEL, 9, []);
	});

	it.each([
		[NEW_SHELL_TERMINAL_SHORTCUT_CHANNEL, (listener: () => void) => exposedBridge().app.onNewShellTerminalShortcut(listener)],
		[CLOSE_SHELL_TERMINAL_SHORTCUT_CHANNEL, (listener: () => void) => exposedBridge().app.onCloseShellTerminalShortcut(listener)],
		[
			PREVIOUS_SESSION_SHORTCUT_CHANNEL,
			(listener: () => void) => exposedBridge().app.onPreviousSessionShortcut(listener),
		],
		[NEXT_SESSION_SHORTCUT_CHANNEL, (listener: () => void) => exposedBridge().app.onNextSessionShortcut(listener)],
		[PREVIOUS_TAB_SHORTCUT_CHANNEL, (listener: () => void) => exposedBridge().app.onPreviousTabShortcut(listener)],
		[NEXT_TAB_SHORTCUT_CHANNEL, (listener: () => void) => exposedBridge().app.onNextTabShortcut(listener)],
		[APP_SHORTCUT_CHANNEL, (listener: () => void) => exposedBridge().app.onShortcut(listener)],
		[APP_MENU_ACTION_CHANNEL, (listener: () => void) => exposedBridge().app.onMenuAction(listener)],
	] as const)("delivers and disposes %s", (channel, subscribe) => {
		const listener = vi.fn();
		const dispose = subscribe(listener);
		const wrapped = electronMocks.listeners.get(channel);

		wrapped?.({});
		expect(listener).toHaveBeenCalledTimes(1);

		dispose();
		expect(electronMocks.off).toHaveBeenCalledWith(channel, wrapped);
	});

	// The settings channel uses the module-load dispatcher-and-buffer instead
	// of a per-subscription listener: a billing return flushed on the shell's
	// readiness ping races ShellLayout's subscription (CodeRabbit round 5).
	it("delivers an open-settings event sent after subscription", () => {
		const listener = vi.fn();
		const dispose = exposedBridge().app.onOpenSettingsShortcut(listener);

		openSettingsBufferListener?.({}, "billing");
		expect(listener).toHaveBeenCalledWith("billing");
		dispose();
	});

	it("buffers an open-settings event that arrives before subscription", () => {
		openSettingsBufferListener?.({}, "billing");

		const listener = vi.fn();
		const dispose = exposedBridge().app.onOpenSettingsShortcut(listener);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(listener).toHaveBeenCalledWith("billing");

		// The buffer drains: a later subscription gets nothing replayed.
		const lateListener = vi.fn();
		const lateDispose = exposedBridge().app.onOpenSettingsShortcut(lateListener);
		expect(lateListener).not.toHaveBeenCalled();
		lateDispose();
		dispose();
	});

	it("replays an open-settings event that arrives after disposal, on resubscription", () => {
		// Disposal is a temporary unsubscribe (effect cleanup/re-subscribe), so
		// an event in that window waits for the next listener, like the folder
		// and deep-link channels.
		const listener = vi.fn();
		const dispose = exposedBridge().app.onOpenSettingsShortcut(listener);
		dispose();

		openSettingsBufferListener?.({}, "billing");
		expect(listener).not.toHaveBeenCalled();

		const reListener = vi.fn();
		const reDispose = exposedBridge().app.onOpenSettingsShortcut(reListener);
		expect(reListener).toHaveBeenCalledWith("billing");
		reDispose();
	});
});

describe("preload keybinding recording bridge", () => {
	it("tells the main process when shortcut capture starts and stops", async () => {
		await exposedBridge().keybindings.setRecording(true);
		await exposedBridge().keybindings.setRecording(false);

		expect(electronMocks.invoke).toHaveBeenNthCalledWith(1, "keybindings:setRecording", true);
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(2, "keybindings:setRecording", false);
	});
});

describe("preload uiSettings bridge", () => {
	it("invokes get and set over IPC", async () => {
		electronMocks.invoke.mockResolvedValueOnce({ locale: "en" });
		electronMocks.invoke.mockResolvedValueOnce({ locale: "zh-CN" });

		await expect(exposedBridge().uiSettings.get()).resolves.toEqual({ locale: "en" });
		await expect(exposedBridge().uiSettings.set({ locale: "zh-CN" })).resolves.toEqual({ locale: "zh-CN" });

		expect(electronMocks.invoke).toHaveBeenNthCalledWith(1, "uiSettings:get");
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(2, "uiSettings:set", { locale: "zh-CN" });
	});
});

describe("preload system load bridge", () => {
	it("reads this computer's load over IPC", async () => {
		const reading = { memory: { usedPct: 86, source: "pressure" }, onBattery: true, readAt: 1 };
		electronMocks.invoke.mockResolvedValueOnce(reading);
		await expect(exposedBridge().systemLoad.read()).resolves.toEqual(reading);
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(1, "systemLoad:read");
	});
});

describe("preload browser profile bridge", () => {
	it("sends revisioned bounds and forwards applied acknowledgements", () => {
		const bridge = exposedBridge();
		const input = {
			viewId: "1:worker-1",
			revision: 7,
			rect: { x: 10, y: 20, width: 300, height: 200 },
			visible: true,
		};
		bridge.browser.setBounds(input);
		expect(electronMocks.send).toHaveBeenCalledWith("browser:setBounds", input);

		const listener = vi.fn();
		const dispose = bridge.browser.onBoundsApplied(listener);
		const wrapped = electronMocks.listeners.get("browser:boundsApplied");
		wrapped?.({}, input);
		expect(listener).toHaveBeenCalledWith(input);
		dispose();
		expect(electronMocks.off).toHaveBeenCalledWith("browser:boundsApplied", wrapped);
	});

	it("routes profile state, native menu, and CRUD calls over IPC", async () => {
		const bridge = exposedBridge();
		await bridge.browser.getProfile("1:worker-1");
		await bridge.browser.showProfileMenu({
			viewId: "1:worker-1",
			bounds: { x: 1, y: 2, width: 3, height: 4 },
			labels: { temporary: "Temporary", manage: "Manage" },
		});
		await bridge.browser.selectProfile({ viewId: "1:worker-1", profileId: null, confirmed: true });
		await bridge.browser.historySuggestions({ viewId: "1:worker-1", query: "git" });
		await bridge.browser.historyFavicon({ viewId: "1:worker-1", url: "https://github.com/openai" });
		await bridge.browser.captureScreenshot("1:worker-1");
		await bridge.browserProfiles.list();
		await bridge.browserProfiles.create("Work");
		await bridge.browserProfiles.rename({ id: "profile-id", name: "Personal" });
		await bridge.browserProfiles.clear("profile-id");
		await bridge.browserProfiles.delete("profile-id", ["1:worker-1"]);
		await bridge.browserProfiles.discoverImportSources();
		await bridge.browserProfiles.import({
			requestId: "11111111-1111-4111-8111-111111111111",
			sourceId: "a".repeat(32),
			profileIds: ["b".repeat(32)],
			includeCookies: true,
			includeHistory: true,
			destination: { mode: "merge", name: "Work" },
		});

		expect(electronMocks.invoke).toHaveBeenNthCalledWith(1, "browser:profile:get", "1:worker-1");
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(2, "browser:profile:menu", expect.objectContaining({ viewId: "1:worker-1" }));
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(3, "browser:profile:select", { viewId: "1:worker-1", profileId: null, confirmed: true });
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(4, "browser:history:suggest", { viewId: "1:worker-1", query: "git" });
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(5, "browser:history:favicon", { viewId: "1:worker-1", url: "https://github.com/openai" });
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(6, "browser:captureScreenshot", "1:worker-1");
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(7, "browserProfiles:list");
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(8, "browserProfiles:create", { name: "Work" });
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(9, "browserProfiles:rename", { id: "profile-id", name: "Personal" });
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(10, "browserProfiles:clear", { id: "profile-id" });
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(11, "browserProfiles:delete", { id: "profile-id", confirmedViewIds: ["1:worker-1"] });
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(12, "browserProfiles:import:discover");
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(13, "browserProfiles:import:start", expect.objectContaining({ destination: { mode: "merge", name: "Work" } }));
	});

	it("requests the sessions affected by profile deletion", async () => {
		await exposedBridge().browserProfiles.usage("profile-id");
		expect(electronMocks.invoke).toHaveBeenCalledWith("browserProfiles:usage", { id: "profile-id" });
	});

	it("validates profile-management event payloads and removes wrapped listeners", () => {
		const bridge = exposedBridge();
		const stateListener = vi.fn();
		const stateDispose = bridge.browser.onProfileState(stateListener);
		const stateWrapped = electronMocks.listeners.get("browser:profileState");
		stateWrapped?.({}, { viewId: "1:worker-1", profileId: null, temporary: true });
		expect(stateListener).toHaveBeenCalledWith({ viewId: "1:worker-1", profileId: null, temporary: true });
		stateDispose();
		expect(electronMocks.off).toHaveBeenCalledWith("browser:profileState", stateWrapped);

		const manageListener = vi.fn();
		const manageDispose = bridge.browser.onProfileManage(manageListener);
		const manageWrapped = electronMocks.listeners.get("browser:profileManage");
		manageWrapped?.({}, { viewId: "1:worker-1" });
		manageWrapped?.({}, { viewId: 42 });
		expect(manageListener).toHaveBeenCalledTimes(1);
		expect(manageListener).toHaveBeenCalledWith("1:worker-1");
		manageDispose();
		expect(electronMocks.off).toHaveBeenCalledWith("browser:profileManage", manageWrapped);

		const confirmListener = vi.fn();
		const confirmDispose = bridge.browser.onProfileSwitchConfirm(confirmListener);
		const confirmWrapped = electronMocks.listeners.get("browser:profileSwitchConfirm");
		confirmWrapped?.({}, { viewId: "1:worker-1", profileId: null });
		confirmWrapped?.({}, { viewId: "1:worker-1", profileId: "work" });
		confirmWrapped?.({}, { viewId: "1:worker-1" });
		confirmWrapped?.({}, { viewId: 42, profileId: null });
		expect(confirmListener.mock.calls).toEqual([
			[{ viewId: "1:worker-1", profileId: null }],
			[{ viewId: "1:worker-1", profileId: "work" }],
		]);
		confirmDispose();
		expect(electronMocks.off).toHaveBeenCalledWith("browser:profileSwitchConfirm", confirmWrapped);

		const failedListener = vi.fn();
		const failedDispose = bridge.browser.onProfileSwitchFailed(failedListener);
		const failedWrapped = electronMocks.listeners.get("browser:profileSwitchFailed");
		failedWrapped?.({}, { viewId: "1:worker-1", message: "Profile storage is unavailable." });
		failedWrapped?.({}, { viewId: "1:worker-1" });
		failedWrapped?.({}, { viewId: "1:worker-1", message: "Busy.", reason: "agent-active" });
		failedWrapped?.({}, { viewId: "1:worker-1", message: "Odd.", reason: "something-else" });
		expect(failedListener.mock.calls).toEqual([
			[{ viewId: "1:worker-1", message: "Profile storage is unavailable." }],
			[{ viewId: "1:worker-1", message: "Busy.", reason: "agent-active" }],
			[{ viewId: "1:worker-1", message: "Odd." }],
		]);
		failedDispose();
		expect(electronMocks.off).toHaveBeenCalledWith("browser:profileSwitchFailed", failedWrapped);

		const progressListener = vi.fn();
		const progressDispose = bridge.browserProfiles.onImportProgress(progressListener);
		const progressWrapped = electronMocks.listeners.get("browserProfiles:import:progress");
		progressWrapped?.({}, { requestId: "request", phase: "reading", completed: 1, total: 2 });
		expect(progressListener).toHaveBeenCalledWith({ requestId: "request", phase: "reading", completed: 1, total: 2 });
		progressDispose();
		expect(electronMocks.off).toHaveBeenCalledWith("browserProfiles:import:progress", progressWrapped);
	});
});

describe("preload browser downloads bridge", () => {
	it("routes download commands and change events over IPC", async () => {
		const downloads = exposedBridge().browser.downloads;
		await downloads.list();
		await downloads.action({ id: "download-1", action: "show" });
		await downloads.clear();
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(1, "browser:downloads:list");
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(2, "browser:downloads:action", { id: "download-1", action: "show" });
		expect(electronMocks.invoke).toHaveBeenNthCalledWith(3, "browser:downloads:clear");

		const listener = vi.fn();
		const dispose = downloads.onChanged(listener);
		const wrapped = electronMocks.listeners.get("browser:downloadsChanged");
		wrapped?.({}, { downloads: [] });
		expect(listener).toHaveBeenCalledWith({ downloads: [] });
		dispose();
		expect(electronMocks.off).toHaveBeenCalledWith("browser:downloadsChanged", wrapped);
	});
});

describe("preload cloud binary requests", () => {
	const init = { baseUrl: "https://cp.example.com", path: "/api/cloud/v1/orgs/o/sessions/s/attachments", method: "POST" };

	it("cancels a request by its id, and every one still running when the page goes away", async () => {
		let finish!: (value: unknown) => void;
		electronMocks.invoke.mockReturnValueOnce(new Promise(() => undefined)).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
		const bridge = exposedBridge().cloudCp;
		void bridge.requestBinary({ ...init, requestId: "running" });
		const done = bridge.requestBinary({ ...init, requestId: "done" });
		expect(electronMocks.invoke).toHaveBeenCalledWith("cloudCp:requestBinary", expect.objectContaining({ requestId: "running" }));
		finish({ status: 201, headers: {}, body: new Uint8Array() });
		await done;

		bridge.cancelBinary("other");
		expect(electronMocks.send).toHaveBeenCalledWith("cloudCp:cancelBinary", "other");
		electronMocks.send.mockClear();
		// A reload: what still runs is cancelled, not what already finished.
		window.dispatchEvent(new Event("pagehide"));
		expect(electronMocks.send.mock.calls).toEqual([["cloudCp:cancelBinary", "running"]]);
		electronMocks.send.mockClear();
		window.dispatchEvent(new Event("pagehide"));
		expect(electronMocks.send).not.toHaveBeenCalled();
	});

	it("cancels in-flight text requests by id and on pagehide", async () => {
		let finish!: (value: unknown) => void;
		electronMocks.invoke.mockReturnValueOnce(new Promise(() => undefined)).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
		const bridge = exposedBridge().cloudCp;
		const reqInit = { baseUrl: "https://cp.example.com", path: "/api/cloud/v1/me", method: "GET" };
		void bridge.request({ ...reqInit, requestId: "running-req" });
		const done = bridge.request({ ...reqInit, requestId: "reused-req" });
		expect(electronMocks.invoke).toHaveBeenCalledWith("cloudCp:request", expect.objectContaining({ requestId: "running-req" }));
		electronMocks.invoke.mockResolvedValueOnce({ status: 200, headers: {}, body: "{}" });
		await bridge.request({ ...reqInit, requestId: "complete" });
		electronMocks.invoke.mockReturnValueOnce(new Promise(() => undefined));
		void bridge.request({ ...reqInit, requestId: "reused-req" });
		finish({ status: 200, headers: {}, body: "{}" });
		await done;

		bridge.cancelRequest("other-req");
		expect(electronMocks.send).toHaveBeenCalledWith("cloudCp:cancelRequest", "other-req");
		electronMocks.send.mockClear();
		window.dispatchEvent(new Event("pagehide"));
		expect(electronMocks.send.mock.calls).toEqual([["cloudCp:cancelRequest", "running-req"], ["cloudCp:cancelRequest", "reused-req"]]);
		electronMocks.send.mockClear();
		window.dispatchEvent(new Event("pagehide"));
		expect(electronMocks.send).not.toHaveBeenCalled();
	});
});
