import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true });

const env = vi.hoisted(() => ({
	listeners: new Set<(state: string) => void>(),
	pathname: "/",
	appState: "active",
	running: {} as { importantUpdate?: number },
	opened: new Set<() => void>(),
	screenVisible: false,
	reload: vi.fn(async (_background?: string, _stillWanted?: () => boolean) => {}),
	updates: {
		isUpdatePending: false,
		downloadedUpdate: undefined as { updateId: string; manifest?: unknown } | undefined,
		lastCheckForUpdateTimeSinceRestart: undefined as Date | undefined,
	},
	check: vi.fn(async () => ({ kind: "up-to-date" as const })),
	show: vi.fn(),
}));

vi.mock("react-native", () => ({
	AppState: {
		get currentState() { return env.appState; },
		addEventListener: (_: string, listener: (state: string) => void) => {
			env.listeners.add(listener);
			return { remove: () => env.listeners.delete(listener) };
		},
	},
}));

const openedListener = (listener: () => void) => {
	env.opened.add(listener);
	return { remove: () => env.opened.delete(listener) };
};
vi.mock("expo-linking", () => ({ addEventListener: (_: string, listener: () => void) => openedListener(listener) }));
vi.mock("expo-notifications", () => ({ addNotificationResponseReceivedListener: (listener: () => void) => openedListener(listener) }));
vi.mock("expo-constants", () => ({ default: { get expoConfig() { return { extra: env.running }; } } }));
vi.mock("./ThemeProvider", () => ({ useTheme: () => ({ bgBase: "#0a0b0d" }) }));
vi.mock("./updateResumeStore", () => ({ reloadIntoUpdate: env.reload }));

vi.mock("expo-router", () => ({ usePathname: () => env.pathname }));
vi.mock("expo-network", () => ({ NetworkStateType: { CELLULAR: "CELLULAR" }, getNetworkStateAsync: async () => ({ type: "WIFI" }) }));

vi.mock("expo-updates", () => ({
	isEnabled: true,
	useUpdates: () => env.updates,
}));

vi.mock("./updates", async (importOriginal) => ({
	...(await importOriginal<typeof import("./updates")>()),
	checkAndDownload: env.check,
}));

vi.mock("./updateScreenState", () => ({ showUpdateReady: env.show, getUpdateScreen: () => ({ visible: env.screenVisible }) }));

import { UpdatesManager } from "./UpdatesManager";
import { CHECK_STALE_MS, QUIET_RESTART_AWAY_MS, QUIET_RESTART_SETTLE_MS } from "./updates";

const T0 = new Date("2026-11-27T10:00:00Z").getTime();
let renderer: ReactTestRenderer;

function rerender() {
	act(() => renderer.update(createElement(UpdatesManager)));
}

function appState(state: string) {
	env.appState = state;
	act(() => {
		for (const listener of env.listeners) listener(state);
	});
}

/** A trip out of the app and back that takes `ms`, `meanwhile` happening before it is back in front. */
function returnAfter(ms: number, meanwhile?: () => void) {
	appState("background");
	vi.setSystemTime(Date.now() + ms);
	meanwhile?.();
	appState("active");
}

const settle = () => act(() => { vi.advanceTimersByTime(QUIET_RESTART_SETTLE_MS); });

/** An update lands, published with `importantUpdate` (none: before the number existed). */
function download(updateId: string, importantUpdate?: number) {
	const manifest = { id: updateId, extra: { expoClient: { extra: { importantUpdate } } } };
	env.updates = { ...env.updates, isUpdatePending: true, downloadedUpdate: { updateId, manifest } };
	rerender();
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
	vi.setSystemTime(T0);
	env.listeners.clear();
	env.pathname = "/";
	env.appState = "active";
	env.running = { importantUpdate: 1 };
	env.opened.clear();
	env.screenVisible = false;
	env.reload.mockClear();
	env.updates = { isUpdatePending: false, downloadedUpdate: undefined, lastCheckForUpdateTimeSinceRestart: undefined };
	env.check.mockClear();
	env.show.mockClear();
	act(() => {
		renderer = create(createElement(UpdatesManager));
	});
});

afterEach(() => {
	act(() => renderer.unmount());
	vi.useRealTimers();
});

describe("UpdatesManager resume check", () => {
	it("leaves the first minutes to the native launch check", () => {
		returnAfter(CHECK_STALE_MS - 1);
		expect(env.check).not.toHaveBeenCalled();
	});

	it("checks on a short return once the last check is stale", () => {
		returnAfter(CHECK_STALE_MS);
		expect(env.check).toHaveBeenCalledTimes(1);
		// Our own check counts: an immediate second return does not check again.
		returnAfter(1_000);
		expect(env.check).toHaveBeenCalledTimes(1);
	});

	it("counts a later native check (from Settings) as fresh", () => {
		vi.setSystemTime(T0 + CHECK_STALE_MS);
		env.updates = { ...env.updates, lastCheckForUpdateTimeSinceRestart: new Date(Date.now()) };
		rerender();
		returnAfter(CHECK_STALE_MS - 1);
		expect(env.check).not.toHaveBeenCalled();
	});
});

describe("UpdatesManager offers", () => {
	it("never raises the screen for an ordinary update", () => {
		download("u1", 1);
		returnAfter(24 * 60 * 60 * 1000);
		expect(env.show).not.toHaveBeenCalled();
	});

	it("raises it once for an important update, with no reminder after Not now", () => {
		download("u1", 2);
		expect(env.show).toHaveBeenCalledTimes(1);
		env.pathname = "/session/abc";
		returnAfter(24 * 60 * 60 * 1000);
		expect(env.show).toHaveBeenCalledTimes(1);
	});

	it("raises it for an ordinary update when the important one before it was never run", () => {
		download("u2", 2);
		expect(env.show).toHaveBeenCalledTimes(1);
	});

	it("does not raise it again when an ordinary update follows an important one put off", () => {
		download("u1", 2);
		download("u2", 2);
		expect(env.show).toHaveBeenCalledTimes(1);
		download("u3", 3);
		expect(env.show).toHaveBeenCalledTimes(2);
	});

	it("waits until the user leaves onboarding or pairing", () => {
		env.pathname = "/pair";
		download("u1", 2);
		expect(env.show).not.toHaveBeenCalled();
		env.pathname = "/";
		rerender();
		expect(env.show).toHaveBeenCalledTimes(1);
	});

	it("treats an app from before the number existed as 0", () => {
		env.running = {};
		download("u1", 0);
		expect(env.show).not.toHaveBeenCalled();
		download("u2", 1);
		expect(env.show).toHaveBeenCalledTimes(1);
	});
});

describe("UpdatesManager quiet restart", () => {
	it("restarts on the board after a while away, in the app's own background", () => {
		download("u1", 1);
		returnAfter(QUIET_RESTART_AWAY_MS);
		expect(env.reload).not.toHaveBeenCalled();
		settle();
		expect(env.reload).toHaveBeenCalledExactlyOnceWith("#0a0b0d", expect.any(Function));
	});

	it("calls the restart off when the user moves on while the page is being saved", () => {
		download("u1", 1);
		returnAfter(QUIET_RESTART_AWAY_MS);
		settle();
		const stillWanted = env.reload.mock.calls[0]![1]!;
		expect(stillWanted()).toBe(true);
		env.pathname = "/session/abc";
		rerender();
		expect(stillWanted()).toBe(false);
	});

	it("does not restart after a short absence, nor add short ones up", () => {
		download("u1", 1);
		returnAfter(QUIET_RESTART_AWAY_MS - 1);
		settle();
		returnAfter(QUIET_RESTART_AWAY_MS - 1);
		settle();
		expect(env.reload).not.toHaveBeenCalled();
	});

	it("does not restart in a chat", () => {
		env.pathname = "/session/abc";
		download("u1", 1);
		returnAfter(QUIET_RESTART_AWAY_MS);
		settle();
		expect(env.reload).not.toHaveBeenCalled();
	});

	it.each(["before", "just after"])("does not restart when a link or notification arrives %s the app is back", (when) => {
		download("u1", 1);
		const open = () => { for (const listener of env.opened) listener(); };
		returnAfter(QUIET_RESTART_AWAY_MS, when === "before" ? open : undefined);
		if (when === "just after") open();
		settle();
		expect(env.reload).not.toHaveBeenCalled();
	});

	it("does not restart when the user opens something first", () => {
		download("u1", 1);
		returnAfter(QUIET_RESTART_AWAY_MS);
		env.pathname = "/session/abc";
		rerender();
		settle();
		expect(env.reload).not.toHaveBeenCalled();
	});

	it("does not restart when the user leaves again at once", () => {
		download("u1", 1);
		returnAfter(QUIET_RESTART_AWAY_MS);
		appState("background");
		settle();
		expect(env.reload).not.toHaveBeenCalled();
	});

	it("does not restart under the update screen, but does after Not now", () => {
		download("u1", 2);
		env.screenVisible = true;
		returnAfter(QUIET_RESTART_AWAY_MS);
		settle();
		expect(env.reload).not.toHaveBeenCalled();
		env.screenVisible = false;
		returnAfter(QUIET_RESTART_AWAY_MS);
		settle();
		expect(env.reload).toHaveBeenCalledTimes(1);
	});
});
