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
import type { Endpoint } from "./endpoints";
import type { Host } from "./hosts";
import { lastVerifiedRoute } from "./launchRoute";

const lan: Endpoint = { kind: "lan", host: "192.168.1.42", port: 3011, secure: false };
const tunnel: Endpoint = { kind: "tunnel", host: "abc.trycloudflare.com", port: 443, secure: true };

const host = (over: Partial<Host> = {}): Host => ({
	id: "h_paired",
	name: "mbp",
	platform: "darwin",
	endpoints: [lan, tunnel],
	token: "aod_current",
	lastConnected: 1,
	...over,
});

const stored = (endpoint: Endpoint, hostId = "h_paired") => ({ host: endpoint.host, httpPort: String(endpoint.port), secure: endpoint.secure, hostId });

describe("lastVerifiedRoute", () => {
	it("rebuilds the stored route with the machine's current credential", () => {
		// The stored blob never holds the credential in use; the pairing does.
		const route = lastVerifiedRoute(host(), stored(tunnel));
		expect(route).toMatchObject({ host: tunnel.host, httpPort: "443", secure: true, password: "aod_current", hostId: "h_paired", endpointKind: "tunnel" });
	});

	it("has nothing for a launch with no stored connection", () => {
		expect(lastVerifiedRoute(host(), null)).toBeNull();
	});

	it("ignores a connection stored for another machine", () => {
		// The address may be shared (two machines behind one tunnel host over time).
		expect(lastVerifiedRoute(host(), stored(lan, "h_other"))).toBeNull();
	});

	it("ignores a connection stored without an identity", () => {
		// Nothing to check the answer against before the credential goes out.
		expect(lastVerifiedRoute(host(), { ...stored(lan), hostId: undefined })).toBeNull();
		expect(lastVerifiedRoute(host({ id: "" }), { ...stored(lan), hostId: "" })).toBeNull();
	});

	it("ignores an address the machine no longer has", () => {
		// A rotated tunnel hostname: the old one may answer for someone else.
		expect(lastVerifiedRoute(host({ endpoints: [lan] }), stored(tunnel))).toBeNull();
		expect(lastVerifiedRoute(host(), { ...stored(lan), httpPort: "3012" })).toBeNull();
		expect(lastVerifiedRoute(host(), { ...stored(lan), secure: true })).toBeNull();
	});

	it("leaves a pairing password to the race, which swaps it first", () => {
		expect(lastVerifiedRoute(host({ token: "hunter2" }), stored(lan))).toBeNull();
		expect(lastVerifiedRoute(host({ token: "" }), stored(lan))).toBeNull();
	});
});
