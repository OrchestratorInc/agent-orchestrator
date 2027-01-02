import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionsResponse } from "./api";
import type { ServerConfig } from "./config";

// The selected machine's connection through the real store. Leaving the app
// used to throw the machine back to "unknown": its config, `connection` and
// `loading` all reset, so every surface read "Connecting" again on each return,
// and anything sent before the resume check finished was refused. A machine
// that was connected stays connected while it is checked again, and an action
// can wait for that check instead of failing.
const state = vi.hoisted(() => ({
	onState: undefined as ((value: string) => void) | undefined,
	onNetwork: undefined as ((value: object) => void) | undefined,
	active: undefined as object | undefined,
	resolve: vi.fn(), sessions: vi.fn(), notifications: vi.fn(), pin: vi.fn(async () => {}),
}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: async () => null, setItem: async () => {} } }));
vi.mock("expo-secure-store", () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));
vi.mock("react-native", () => ({ AppState: { currentState: "active", addEventListener: (_: string, callback: (value: string) => void) => {
	state.onState = callback; return { remove: () => {} };
} } }));
vi.mock("expo-network", () => ({
	getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true, type: "WIFI" }),
	addNetworkStateListener: (callback: (value: object) => void) => { state.onNetwork = callback; return { remove: () => {} }; },
}));
vi.mock("./api", () => ({ ApiError: class extends Error {}, getSessions: state.sessions, getNotifications: state.notifications, pinSession: state.pin }));
vi.mock("./resolveConfig", () => ({ resolveActiveConfig: state.resolve, runtimeResolveDeps: () => ({}) }));
vi.mock("./race", () => ({ IncompatibleHostVersionError: class extends Error {} }));
vi.mock("./connectRuntime", () => ({ endpointStillAnswers: async () => false, rejectedEndpointNeedsRace: () => false }));
const hostA = { id: "a", name: "A", platform: "darwin", endpoints: [], token: "secret", lastConnected: 0 };
const hostB = { ...hostA, id: "b", name: "B" };
vi.mock("./hosts", () => ({
	activeHost: async () => state.active ?? hostA,
	loadHosts: async () => (state.active ? [hostA, hostB] : [hostA]), sameHostConnections: (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y),
	setActiveHost: vi.fn(),
}));
vi.mock("./account", () => ({ loadAccount: async () => null }));
vi.mock("./cloud/CloudProvider", () => ({ useCloud: () => ({ org: null, projects: [], sessions: [], connections: [], chatHarnesses: [], client: {}, upsertSession: () => {}, refreshSessions: async () => {}, refresh: async () => {} }) }));
vi.mock("./accountHosts", () => ({ syncAccountHosts: vi.fn(), cancelAccountHostSync: vi.fn() }));
vi.mock("./installId", () => ({ primeInstallId: vi.fn() }));
vi.mock("./telemetry/runtime", () => ({ mobileTelemetry: () => null, trackFeature: vi.fn() }));
vi.mock("./chat/conversationEvents", () => ({ useConversationEventTransport: () => {} }));
vi.mock("./otherHosts", async (importOriginal) => ({ ...(await importOriginal<typeof import("./otherHosts")>()), useOtherHosts: () => ({ snapshots: {}, refreshHost: vi.fn() }) }));

import { environmentStatus } from "./environmentView";
import { MachineUnreachableError } from "./machineConnection";
import { HELD_WAIT_MS } from "./heldBackend";
import { AppProvider, useApp } from "./store";

const lan: ServerConfig = { hostId: "a", host: "192.168.1.20", httpPort: "3011", muxPort: "3011", password: "secret", endpointKind: "lan" };
const tunnel: ServerConfig = { hostId: "a", host: "a.trycloudflare.com", httpPort: "443", muxPort: "443", secure: true, password: "secret", endpointKind: "tunnel" };
const board: SessionsResponse = { projects: [], orchestrators: [], orchestratorId: null, stats: {}, sessions: [] };

let app!: ReturnType<typeof useApp>;
let renderer: ReactTestRenderer | undefined;
function Probe() { app = useApp(); return null; }
const status = () => environmentStatus(app.hostStates.find((host) => host.hostId === "a")).label;
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers(); vi.clearAllMocks();
	state.resolve.mockResolvedValue(lan);
	state.sessions.mockResolvedValue(board);
	state.notifications.mockResolvedValue({ notifications: [], unreadCount: 0 });
});
afterEach(async () => {
	await act(async () => { renderer?.unmount(); }); renderer = undefined; state.active = undefined;
	vi.useRealTimers(); vi.unstubAllGlobals();
});

it("keeps a connected machine connected through leaving the app and the check on return", async () => {
	await act(async () => { renderer = create(<AppProvider><Probe /></AppProvider>); });
	await flush();
	expect(status()).toBe("Connected");

	await act(async () => { state.onState!("background"); });
	expect(status()).toBe("Connected");
	expect(app.loading).toBe(false);

	const race = deferred<ServerConfig>();
	state.resolve.mockReturnValueOnce(race.promise);
	await act(async () => { state.onState!("active"); });
	await flush();
	expect(status()).toBe("Connected");
	expect(app.loading).toBe(false);
	// Still not usable for requests: the route has not been checked again yet.
	expect(app.config).toBeNull();

	// An action taken now waits for the check rather than failing.
	let ready: ServerConfig | undefined;
	void app.waitForConnection().then((config) => { ready = config; });
	await flush();
	expect(ready).toBeUndefined();

	await act(async () => { race.resolve(tunnel); });
	await flush();
	expect(ready).toEqual(tunnel);
	expect(status()).toBe("Connected");
});

it("says a machine that never answered is offline, and keeps saying so while it retries", async () => {
	state.resolve.mockResolvedValue(null);
	await act(async () => { renderer = create(<AppProvider><Probe /></AppProvider>); });
	await flush();
	expect(status()).toBe("Offline");
	expect(app.loading).toBe(false);

	// The reconnect timer's next try, still running.
	state.resolve.mockReturnValue(new Promise(() => {}));
	await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
	expect(state.resolve.mock.calls.length).toBeGreaterThan(1);
	expect(status()).toBe("Offline");
	expect(app.loading).toBe(false);
});

it("fails a wait once the machine's check settles without an answer", async () => {
	await act(async () => { renderer = create(<AppProvider><Probe /></AppProvider>); });
	await flush();
	await act(async () => { state.onState!("background"); });
	const race = deferred<ServerConfig | null>();
	state.resolve.mockReturnValueOnce(race.promise);
	await act(async () => { state.onState!("active"); });
	await flush();

	let failure: unknown;
	void app.waitForConnection().catch((cause: unknown) => { failure = cause; });
	await act(async () => { race.resolve(null); });
	await flush();
	expect(failure).toBeInstanceOf(Error);
	expect(status()).toBe("Offline");
});

it("holds an action taken while the machine reconnects, and runs it once it answers", async () => {
	await act(async () => { renderer = create(<AppProvider><Probe /></AppProvider>); });
	await flush();
	await act(async () => { state.onState!("background"); });
	const race = deferred<ServerConfig>();
	state.resolve.mockReturnValueOnce(race.promise);
	await act(async () => { state.onState!("active"); });
	await flush();

	let done = false;
	void app.setWorkerPinned("w-1", true).then(() => { done = true; });
	await flush();
	expect(state.pin).not.toHaveBeenCalled();
	await act(async () => { race.resolve(tunnel); });
	await flush();
	expect(state.pin).toHaveBeenCalledExactlyOnceWith(tunnel, "w-1");
	expect(done).toBe(true);
});

it("fails a held action by the machine's name when it never answers", async () => {
	await act(async () => { renderer = create(<AppProvider><Probe /></AppProvider>); });
	await flush();
	await act(async () => { state.onState!("background"); });
	state.resolve.mockReturnValue(new Promise(() => {}));
	await act(async () => { state.onState!("active"); });
	await flush();

	let failure: unknown;
	void app.setWorkerPinned("w-1", true).catch((cause: unknown) => { failure = cause; });
	await act(async () => { await vi.advanceTimersByTimeAsync(HELD_WAIT_MS + 1); });
	expect(failure).toBeInstanceOf(MachineUnreachableError);
	expect(state.pin).not.toHaveBeenCalled();
});

it("never runs an action kept from before another machine was selected on that machine", async () => {
	await act(async () => { renderer = create(<AppProvider><Probe /></AppProvider>); });
	await flush();
	const pinOnA = app.setWorkerPinned;
	state.active = hostB;
	state.resolve.mockResolvedValue({ ...lan, hostId: "b" });
	await act(async () => { await app.reloadConfig(); });
	await act(async () => { state.onNetwork!({ isConnected: false, isInternetReachable: false, type: "NONE" }); });

	let failure: unknown;
	void pinOnA("w-1", true, "a").catch((cause: unknown) => { failure = cause; });
	await act(async () => { await vi.advanceTimersByTimeAsync(HELD_WAIT_MS + 1); });
	expect(state.pin).not.toHaveBeenCalled();
	expect(failure).toBeInstanceOf(Error);
});
