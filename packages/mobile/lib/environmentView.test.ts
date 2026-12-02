import { describe, expect, it } from "vitest";
import type { ServerConfig } from "./config";
import type { Host } from "./hosts";

const host: Host = {
	id: "host-1",
	name: "Studio Mac",
	platform: "darwin",
	token: "secret",
	lastConnected: Date.parse("2026-10-08T10:00:00Z"),
	endpoints: [
		{ kind: "lan", host: "192.168.1.24", port: 3011, secure: false },
		{ kind: "tailscale", host: "studio.tail123.ts.net", port: 3011, secure: true },
		{ kind: "tunnel", host: "studio.example.com", port: 443, secure: true },
	],
};

const activeConfig: ServerConfig = {
	host: "studio.tail123.ts.net",
	httpPort: "3011",
	muxPort: "3012",
	secure: true,
	password: "secret",
	hostId: "host-1",
	endpointKind: "tailscale",
};

describe("environment overview presentation", () => {
	it("shows every saved route and identifies the active connection", async () => {
		const view = await import("./environmentView").catch(() => null);
		expect(view).not.toBeNull();
		if (!view) return;

		expect(view.environmentEndpointRows(host, activeConfig)).toEqual([
			{ key: "lan://192.168.1.24:3011", label: "LAN", address: "http://192.168.1.24:3011", active: false },
			{ key: "tailscale://studio.tail123.ts.net:3011", label: "Tailscale", address: "https://studio.tail123.ts.net:3011", active: true },
			{ key: "tunnel://studio.example.com:443", label: "Tunnel", address: "https://studio.example.com:443", active: false },
		]);
	});

	it("picks a machine's route from the connection it is on, then the first saved one", async () => {
		const view = await import("./environmentView");
		expect(view.primaryEnvironmentEndpoint(view.environmentEndpointRows(host, activeConfig))?.label).toBe("Tailscale");
		expect(view.endpointDisplayAddress("https://studio.tail123.ts.net:3011")).toEqual({ host: "studio.tail123.ts.net", authority: "studio.tail123.ts.net:3011" });
		expect(view.endpointDisplayAddress("not a url:22/")).toEqual({ host: "not a url", authority: "not a url:22" });
	});

	it("names each connection state in words", async () => {
		const view = await import("./environmentView");
		expect(view.environmentStatus({ reach: { phase: "connected", attempting: false } })).toEqual({ kind: "connected", label: "Connected" });
		expect(view.environmentStatus({ reach: { phase: "unknown", attempting: false } })).toEqual({ kind: "connecting", label: "Connecting" });
		expect(view.environmentStatus({ reach: { phase: "connecting", attempting: true } })).toEqual({ kind: "connecting", label: "Connecting" });
		expect(view.environmentStatus({ reach: { phase: "offline", attempting: false } })).toEqual({ kind: "offline", label: "Offline" });
		expect(view.environmentStatus(undefined)).toEqual({ kind: "offline", label: "Offline" });
	});

	// A machine that is down is retried for as long as the app is open, and a
	// connected one's route is checked again after every resume. Neither is the
	// machine becoming unknown again, so neither reads "Connecting".
	it("keeps an offline machine offline while it is retried, and a connected one connected while it is checked", async () => {
		const view = await import("./environmentView");
		expect(view.environmentStatus({ reach: { phase: "offline", attempting: true } }).label).toBe("Offline");
		expect(view.environmentStatus({ reach: { phase: "connected", attempting: true } }).label).toBe("Connected");
	});

	it("presents daemon platform values as human-readable operating systems", async () => {
		const view = await import("./environmentView");
		expect(view.environmentPlatformLabel).toBeTypeOf("function");
		if (!view.environmentPlatformLabel) return;

		expect(view.environmentPlatformLabel("darwin")).toBe("macOS");
		expect(view.environmentPlatformLabel("win32")).toBe("Windows");
		expect(view.environmentPlatformLabel("linux")).toBe("Linux");
		expect(view.environmentPlatformLabel("freebsd")).toBe("freebsd");
		expect(view.environmentPlatformLabel("")).toBe("Unknown platform");
	});
});
