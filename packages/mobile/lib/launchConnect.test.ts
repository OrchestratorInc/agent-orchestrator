import { describe, expect, it, vi } from "vitest";

// config.ts reaches native storage at import time; the rule only needs its
// shape, so the natives are stubbed rather than pulled into a pure-logic test.
vi.mock("@react-native-async-storage/async-storage", () => ({
	default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() },
}));
vi.mock("expo-secure-store", () => ({
	getItemAsync: vi.fn(),
	setItemAsync: vi.fn(),
	deleteItemAsync: vi.fn(),
}));
import type { ServerConfig } from "./config";
import type { Endpoint } from "./endpoints";
import type { Host } from "./hosts";
import { createLaunchConnect, LAUNCH_SESSIONS_FRESH_MS, type LaunchConnectDeps } from "./launchConnect";

const lan: Endpoint = { kind: "lan", host: "192.168.1.42", port: 3011, secure: false };
const tunnel: Endpoint = { kind: "tunnel", host: "abc.trycloudflare.com", port: 443, secure: true };
const paired: Host = { id: "h_paired", name: "mbp", platform: "darwin", endpoints: [lan, tunnel], token: "aod_current", lastConnected: 1 };
const storedTunnel = { host: tunnel.host, httpPort: "443", secure: true, hostId: "h_paired" };

function lab(over: Partial<LaunchConnectDeps<string>> = {}) {
	const calls: string[] = [];
	let clock = 1_000;
	const deps: LaunchConnectDeps<string> = {
		activeHost: async () => paired,
		storedConfig: async () => storedTunnel,
		answers: async (route) => { calls.push(`identity ${route.host}`); return true; },
		sessions: async (route) => { calls.push(`sessions ${route.host} ${route.password}`); return "live list"; },
		now: () => clock,
		...over,
	};
	return { connect: createLaunchConnect(deps), calls, advance: (ms: number) => { clock += ms; } };
}

describe("launch connect", () => {
	it("asks the stored route who it is before the credential goes anywhere", async () => {
		const { connect, calls } = lab();
		connect.start();
		const route = await connect.route(paired);
		expect(route).toMatchObject({ host: tunnel.host, password: "aod_current", hostId: "h_paired" });
		expect(calls).toEqual([`identity ${tunnel.host}`, `sessions ${tunnel.host} aod_current`]);
	});

	it("sends nothing to a route that answers as another machine", async () => {
		const { connect, calls } = lab({ answers: async (route) => { calls.push(`identity ${route.host}`); return false; } });
		connect.start();
		expect(await connect.route(paired)).toBeNull();
		expect(calls).toEqual([`identity ${tunnel.host}`]);
		expect(connect.takeSessions({ ...storedTunnel, password: "aod_current" } as ServerConfig)).toBeNull();
	});

	it("hands the read made ahead to the store once", async () => {
		const { connect } = lab();
		connect.start();
		const route = await connect.route(paired);
		expect(await connect.takeSessions(route!)).toBe("live list");
		expect(connect.takeSessions(route!)).toBeNull();
	});

	it("keeps the read from a store that ended up on another route", async () => {
		const { connect } = lab();
		connect.start();
		const route = await connect.route(paired);
		expect(connect.takeSessions({ ...route!, host: lan.host, httpPort: "3011", secure: false })).toBeNull();
	});

	it("does not show a read that sat while the app was not in front", async () => {
		const { connect, advance } = lab();
		connect.start();
		const route = await connect.route(paired);
		advance(LAUNCH_SESSIONS_FRESH_MS + 1);
		expect(connect.takeSessions(route!)).toBeNull();
	});

	it("leaves a failed read to the store, without an unhandled rejection", async () => {
		const { connect } = lab({ sessions: async () => { throw new Error("401"); } });
		connect.start();
		const route = await connect.route(paired);
		await expect(connect.takeSessions(route!)).rejects.toThrow("401");
	});

	it("stops asking once the app leaves the front, before or after the store took the read", async () => {
		// Every request marks the phone live on the machine, so none may outlast the stay in front.
		let signal: AbortSignal | undefined;
		const sent = lab({ sessions: (_route, s) => { signal = s; return new Promise<string>(() => {}); } });
		sent.connect.start();
		const route = await sent.connect.route(paired);
		expect(sent.connect.takeSessions(route!)).not.toBeNull();
		sent.connect.leftFront();
		expect(signal?.aborted).toBe(true);

		let answer!: (ok: boolean) => void;
		const asking = lab({ answers: () => new Promise<boolean>((resolve) => { answer = resolve; }) });
		asking.connect.start();
		await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
		asking.connect.leftFront();
		answer(true);
		await new Promise((done) => setTimeout(done, 0));
		expect(asking.calls).toEqual([]);
		expect(asking.connect.takeSessions(route!)).toBeNull();
	});

	it("asks the address who it is again once the app has been away", async () => {
		// It can be another machine's by the time the phone wakes; the credential waits for a fresh answer.
		const { connect, calls } = lab();
		connect.start();
		await connect.route(paired);
		connect.leftFront();
		expect(await connect.route(paired)).not.toBeNull();
		expect(calls).toEqual([`identity ${tunnel.host}`, `sessions ${tunnel.host} aod_current`, `identity ${tunnel.host}`]);
	});

	it("gives no route to a machine paired again since the bundle loaded", async () => {
		const { connect } = lab();
		connect.start();
		expect(await connect.route({ ...paired, token: "aod_new" })).toBeNull();
		expect(await connect.route({ ...paired, id: "h_other" })).toBeNull();
	});

	it("checks the route when asked if nothing started ahead, and reads nothing ahead", async () => {
		// A launch in the background: the store asks once the app is in front.
		const { connect, calls } = lab();
		const route = await connect.route(paired);
		expect(route).toMatchObject({ host: tunnel.host });
		expect(calls).toEqual([`identity ${tunnel.host}`]);
		expect(connect.takeSessions(route!)).toBeNull();
	});

	it("has nothing when storage fails or no machine is selected", async () => {
		const broken = lab({ storedConfig: async () => { throw new Error("storage"); } });
		broken.connect.start();
		expect(await broken.connect.route(paired)).toBeNull();
		const unpaired = lab({ activeHost: async () => null });
		unpaired.connect.start();
		expect(await unpaired.connect.route(paired)).toBeNull();
	});
});
