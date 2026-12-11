import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionsResponse } from "./api";
import type { ServerConfig } from "./config";

// A launch has no route in use, so its first request used to wait for the whole
// endpoint race, its grace window and an endpoint refresh. The route the last
// launch stored is now rebuilt from the machine as it is paired, asked who it is
// on its own beside the race, and used as soon as it answers as that machine.
const state = vi.hoisted(() => ({
	onState: undefined as ((value: string) => void) | undefined,
	resolve: vi.fn(), sessions: vi.fn(), notifications: vi.fn(), stillAnswers: vi.fn(), capture: vi.fn(),
	endpoints: [] as { kind: string; host: string; port: number; secure: boolean }[],
	stored: null as string | null,
	activeHost: vi.fn(),
}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
	getItem: async (key: string) => key === "ao.serverConfig" ? state.stored : null, setItem: async () => {},
} }));
vi.mock("expo-secure-store", () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));
vi.mock("react-native", () => ({ AppState: { currentState: "active", addEventListener: (_: string, callback: (value: string) => void) => {
	state.onState = callback; return { remove: () => {} };
} } }));
vi.mock("expo-network", () => ({
	getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true, type: "WIFI" }),
	addNetworkStateListener: () => ({ remove: () => {} }),
}));
vi.mock("./api", () => ({ ApiError: class extends Error {}, getSessions: state.sessions, getNotifications: state.notifications }));
vi.mock("./resolveConfig", () => ({ resolveActiveConfig: state.resolve, runtimeResolveDeps: () => ({}) }));
vi.mock("./race", () => ({ IncompatibleHostVersionError: class extends Error {} }));
vi.mock("./connectRuntime", () => ({ endpointStillAnswers: state.stillAnswers, rejectedEndpointNeedsRace: () => false }));
const host = () => ({ id: "a", name: "A", platform: "darwin", endpoints: state.endpoints, token: "aod_secret", lastConnected: 0 });
vi.mock("./hosts", () => ({
	activeHost: () => state.activeHost(),
	loadHosts: async () => [host()], sameHostConnections: (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y),
	setActiveHost: vi.fn(),
}));
vi.mock("./account", () => ({ loadAccount: async () => null }));
vi.mock("./cloud/CloudProvider", () => ({ useCloud: () => ({ org: null, projects: [], sessions: [], connections: [], chatHarnesses: [], client: {}, upsertSession: () => {}, refreshSessions: async () => {}, refresh: async () => {} }) }));
vi.mock("./accountHosts", () => ({ syncAccountHosts: vi.fn(), cancelAccountHostSync: vi.fn() }));
vi.mock("./installId", () => ({ primeInstallId: vi.fn() }));
vi.mock("./telemetry/runtime", () => ({ mobileTelemetry: () => ({ capture: state.capture }), trackFeature: vi.fn() }));
vi.mock("./chat/conversationEvents", () => ({ useConversationEventTransport: () => {} }));
vi.mock("./otherHosts", async (importOriginal) => ({ ...(await importOriginal<typeof import("./otherHosts")>()), useOtherHosts: () => ({ snapshots: {}, refreshHost: vi.fn() }) }));

import { AppProvider, useApp } from "./store";

const tunnelEndpoint = { kind: "tunnel", host: "a.trycloudflare.com", port: 443, secure: true };
const lanEndpoint = { kind: "lan", host: "192.168.1.20", port: 3011, secure: false };
const lan: ServerConfig = { hostId: "a", host: "192.168.1.20", httpPort: "3011", muxPort: "3011", password: "aod_secret", endpointKind: "lan" };
const tunnel: ServerConfig = { hostId: "a", host: "a.trycloudflare.com", httpPort: "443", muxPort: "443", secure: true, password: "aod_secret", endpointKind: "tunnel" };
const board: SessionsResponse = { projects: [], orchestrators: [], orchestratorId: null, stats: {}, sessions: [] };

let app!: ReturnType<typeof useApp>;
let renderer: ReactTestRenderer | undefined;
function Probe() { app = useApp(); return null; }
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const launch = async () => { await act(async () => { renderer = create(<AppProvider><Probe /></AppProvider>); }); await flush(); };
const storedAs = (route: ServerConfig) => JSON.stringify({ host: route.host, httpPort: route.httpPort, secure: !!route.secure, hostId: route.hostId });

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers(); vi.clearAllMocks();
	state.endpoints = [lanEndpoint, tunnelEndpoint];
	state.stored = null;
	state.sessions.mockResolvedValue(board);
	state.notifications.mockResolvedValue({ notifications: [], unreadCount: 0 });
	state.stillAnswers.mockResolvedValue(false);
	state.activeHost.mockImplementation(async () => host());
});
afterEach(async () => {
	await act(async () => { renderer?.unmount(); }); renderer = undefined;
	vi.useRealTimers(); vi.unstubAllGlobals();
});

it("uses the stored route as soon as it answers as the paired machine, while the race still runs", async () => {
	state.stored = storedAs(tunnel);
	const race = deferred<ServerConfig | null>();
	state.resolve.mockReturnValueOnce(race.promise);
	const probe = deferred<boolean>();
	state.stillAnswers.mockReturnValueOnce(probe.promise);
	await launch();
	// Asked who it is with the machine's current credential held back.
	expect(state.stillAnswers).toHaveBeenCalledWith(expect.objectContaining({ host: tunnel.host, hostId: "a" }));
	expect(app.config).toBeNull();
	expect(state.sessions).not.toHaveBeenCalled();

	await act(async () => { probe.resolve(true); });
	await flush();
	expect(app.config).toMatchObject({ host: tunnel.host, httpPort: "443", password: "aod_secret", hostId: "a", endpointKind: "tunnel" });
	expect(state.sessions).toHaveBeenCalledTimes(1);
	const inUse = app.config;

	// The race lands on the same route: the config keeps its identity and nothing is read again.
	await act(async () => { race.resolve({ ...tunnel }); });
	await flush();
	expect(app.config).toBe(inUse);
	expect(state.sessions).toHaveBeenCalledTimes(1);
});

it("sends nothing to a stored address that answers as another machine", async () => {
	state.stored = storedAs(lan);
	const race = deferred<ServerConfig | null>();
	state.resolve.mockReturnValueOnce(race.promise);
	state.stillAnswers.mockResolvedValueOnce(false);
	await launch();
	expect(app.config).toBeNull();
	expect(state.sessions).not.toHaveBeenCalled();

	await act(async () => { race.resolve(tunnel); });
	await flush();
	expect(app.config).toBe(tunnel);
});

it("ignores a stored address the machine no longer has", async () => {
	state.stored = storedAs({ ...tunnel, host: "rotated.trycloudflare.com" });
	state.resolve.mockResolvedValueOnce(tunnel);
	await launch();
	expect(state.stillAnswers).not.toHaveBeenCalled();
	expect(app.config).toBe(tunnel);
});

it("keeps the race's route when the stored one answers after it", async () => {
	state.stored = storedAs(tunnel);
	const probe = deferred<boolean>();
	state.stillAnswers.mockReturnValueOnce(probe.promise);
	state.resolve.mockResolvedValueOnce(lan);
	await launch();
	expect(app.config).toBe(lan);

	await act(async () => { probe.resolve(true); });
	await flush();
	expect(app.config).toBe(lan);
});

// The config and "resolved" used to be set a storage read apart; the poll keys
// on both, so its first read was started, aborted and sent again.
it("starts the first read once when the race gives the route", async () => {
	state.resolve.mockResolvedValueOnce(lan);
	// The read of the machine that follows the config, held as native storage holds it.
	const storage = deferred<ReturnType<typeof host>>();
	state.activeHost.mockImplementationOnce(async () => host()).mockImplementationOnce(() => storage.promise);
	await launch();
	expect(app.config).toBe(lan);
	expect(state.sessions).toHaveBeenCalledTimes(1);

	await act(async () => { storage.resolve(host()); });
	await flush();
	expect(app.configResolved).toBe(true);
	expect(state.sessions).toHaveBeenCalledTimes(1);
});

it("uses a stored route that had already answered when the store asked", async () => {
	// Answered before the selection it belongs to has been committed.
	state.stored = storedAs(tunnel);
	state.resolve.mockReturnValueOnce(deferred<ServerConfig | null>().promise);
	state.stillAnswers.mockResolvedValue(true);
	await launch();
	expect(app.config).toMatchObject({ host: tunnel.host, hostId: "a", endpointKind: "tunnel" });
	expect(state.sessions).toHaveBeenCalledTimes(1);
});
