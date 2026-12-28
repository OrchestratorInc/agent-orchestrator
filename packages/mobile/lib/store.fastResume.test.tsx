import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionsResponse } from "./api";
import type { ServerConfig } from "./config";

// Coming back to the app re-checks the route before any request goes out (a
// LAN address can be another machine's when the phone wakes). That check was
// the whole endpoint race, then an endpoint refresh: on a slow link, seconds in
// which a chat action had to wait. The route in use before leaving is now asked
// who it is on its own, alongside the race, and used as soon as it answers as
// the same machine. The race still runs and can move to a better route.
const state = vi.hoisted(() => ({
	onState: undefined as ((value: string) => void) | undefined,
	resolve: vi.fn(), sessions: vi.fn(), notifications: vi.fn(), stillAnswers: vi.fn(), capture: vi.fn(),
	endpoints: [] as { kind: string; host: string; port: number; secure: boolean }[],
}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: async () => null, setItem: async () => {} } }));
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
const host = () => ({ id: "a", name: "A", platform: "darwin", endpoints: state.endpoints, token: "secret", lastConnected: 0 });
vi.mock("./hosts", () => ({
	activeHost: async () => host(),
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

const lan: ServerConfig = { hostId: "a", host: "192.168.1.20", httpPort: "3011", muxPort: "3011", password: "secret", endpointKind: "lan" };
const tunnel: ServerConfig = { hostId: "a", host: "a.trycloudflare.com", httpPort: "443", muxPort: "443", secure: true, password: "secret", endpointKind: "tunnel" };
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
const resumes = () => state.capture.mock.calls.filter(([event]) => event === "mobile.resumes.timed").map(([, props]) => props);

async function connectThenLeave(route: ServerConfig, awayMs = 30_000) {
	state.resolve.mockResolvedValue(route);
	await act(async () => { renderer = create(<AppProvider><Probe /></AppProvider>); });
	await flush();
	expect(app.config).toBe(route);
	await act(async () => { state.onState!("background"); });
	expect(app.config).toBeNull();
	await act(async () => { await vi.advanceTimersByTimeAsync(awayMs); });
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers(); vi.clearAllMocks();
	state.endpoints = [];
	state.sessions.mockResolvedValue(board);
	state.notifications.mockResolvedValue({ notifications: [], unreadCount: 0 });
	state.stillAnswers.mockResolvedValue(false);
});
afterEach(async () => {
	await act(async () => { renderer?.unmount(); }); renderer = undefined;
	vi.useRealTimers(); vi.unstubAllGlobals();
});

it("uses the route from before leaving as soon as it answers as the same machine, while the race still runs", async () => {
	await connectThenLeave(tunnel, 42_000);
	const race = deferred<ServerConfig | null>();
	state.resolve.mockReturnValueOnce(race.promise);
	const probe = deferred<boolean>();
	state.stillAnswers.mockReturnValueOnce(probe.promise);
	await act(async () => { state.onState!("active"); });
	await flush();
	expect(state.stillAnswers).toHaveBeenCalledWith(tunnel);
	expect(app.config).toBeNull();

	let ready: ServerConfig | undefined;
	void app.waitForConnection().then((config) => { ready = config; });
	const polls = state.sessions.mock.calls.length;
	await act(async () => { probe.resolve(true); });
	await flush();
	expect(app.config).toBe(tunnel);
	expect(ready).toBe(tunnel);
	expect(state.sessions.mock.calls.length).toBeGreaterThan(polls);
	expect(resumes()).toEqual([expect.objectContaining({ outcome: "connected", route: "previous", endpoint_kind: "tunnel", away_seconds: 42, had_previous_route: true })]);

	// The race lands on the same route: nothing is torn down, nothing re-sent.
	await act(async () => { race.resolve({ ...tunnel }); });
	await flush();
	expect(app.config).toBe(tunnel);
	expect(resumes()).toHaveLength(1);
});

it("waits for the race when the previous route no longer answers as this machine", async () => {
	await connectThenLeave(lan);
	const race = deferred<ServerConfig | null>();
	state.resolve.mockReturnValueOnce(race.promise);
	state.stillAnswers.mockResolvedValueOnce(false);
	await act(async () => { state.onState!("active"); });
	await flush();
	expect(app.config).toBeNull();

	await act(async () => { race.resolve(tunnel); });
	await flush();
	expect(app.config).toBe(tunnel);
	expect(resumes()).toEqual([expect.objectContaining({ outcome: "connected", route: "raced", endpoint_kind: "tunnel" })]);
});

it("keeps the race's route when the previous one answers after it", async () => {
	await connectThenLeave(tunnel);
	const probe = deferred<boolean>();
	state.stillAnswers.mockReturnValueOnce(probe.promise);
	state.resolve.mockResolvedValueOnce(lan);
	await act(async () => { state.onState!("active"); });
	await flush();
	expect(app.config).toBe(lan);

	await act(async () => { probe.resolve(true); });
	await flush();
	expect(app.config).toBe(lan);
});

it("ignores an answer that lands after the app left again", async () => {
	await connectThenLeave(tunnel);
	state.resolve.mockReturnValueOnce(new Promise(() => {}));
	const probe = deferred<boolean>();
	state.stillAnswers.mockReturnValueOnce(probe.promise);
	await act(async () => { state.onState!("active"); });
	await flush();
	await act(async () => { state.onState!("background"); });
	await act(async () => { probe.resolve(true); });
	await flush();
	expect(app.config).toBeNull();
	expect(resumes()).toEqual([expect.objectContaining({ outcome: "backgrounded", had_previous_route: true })]);
});

it("reports a return whose check found no route", async () => {
	await connectThenLeave(lan);
	state.resolve.mockResolvedValueOnce(null);
	await act(async () => { state.onState!("active"); });
	await flush();
	expect(app.config).toBeNull();
	expect(resumes()).toEqual([expect.objectContaining({ outcome: "unreachable", had_previous_route: true })]);
});

it("does not start a second race on resume while the resume's own race is running", async () => {
	// A better kind of route is known than the tunnel in use, which is what the
	// upgrade check races for. The resume race is already trying it.
	state.endpoints = [{ kind: "lan", host: "192.168.1.20", port: 3011, secure: false }, { kind: "tunnel", host: "a.trycloudflare.com", port: 443, secure: true }];
	await connectThenLeave(tunnel, 60_000);
	const races = state.resolve.mock.calls.length;
	state.resolve.mockReturnValueOnce(new Promise(() => {}));
	state.stillAnswers.mockResolvedValueOnce(true);
	await act(async () => { state.onState!("active"); });
	await flush();
	expect(app.config).toBe(tunnel);
	expect(state.resolve.mock.calls.length).toBe(races + 1);
});

// The race can give up before the previous route answers (a slow link: both
// wait for the slow-link limit). The waiting send must not fail while that
// route is about to be used: the race's "nothing answered" waits for it.
it("lets the previous route answer before the race gives up on the machine", async () => {
	await connectThenLeave(tunnel);
	const race = deferred<ServerConfig | null>();
	state.resolve.mockReturnValueOnce(race.promise);
	const probe = deferred<boolean>();
	state.stillAnswers.mockReturnValueOnce(probe.promise);
	await act(async () => { state.onState!("active"); });
	await flush();
	let ready: unknown;
	void app.waitForConnection().then((config) => { ready = config; }, (error: unknown) => { ready = error; });
	await act(async () => { race.resolve(null); });
	await flush();
	expect(ready).toBeUndefined();

	await act(async () => { probe.resolve(true); });
	await flush();
	expect(ready).toBe(tunnel);
	expect(app.config).toBe(tunnel);
	expect(app.connection).toBe("open");
	expect(state.stillAnswers).toHaveBeenCalledTimes(1);
	expect(resumes()).toEqual([expect.objectContaining({ outcome: "connected", route: "previous" })]);
});

it("still fails the waiting send when neither the race nor the previous route answers", async () => {
	await connectThenLeave(tunnel);
	const race = deferred<ServerConfig | null>();
	state.resolve.mockReturnValueOnce(race.promise);
	const probe = deferred<boolean>();
	state.stillAnswers.mockReturnValueOnce(probe.promise);
	await act(async () => { state.onState!("active"); });
	await flush();
	let ready: unknown;
	void app.waitForConnection().then((config) => { ready = config; }, (error: unknown) => { ready = error; });
	await act(async () => { race.resolve(null); });
	await act(async () => { probe.resolve(false); });
	await flush();
	expect(ready).toBeInstanceOf(Error);
	expect(app.config).toBeNull();
	expect(resumes()).toEqual([expect.objectContaining({ outcome: "unreachable" })]);
});
