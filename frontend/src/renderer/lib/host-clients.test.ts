// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";

const remotes = vi.hoisted(() => ({ connect: vi.fn(), disconnect: vi.fn(async () => undefined) }));
vi.mock("./bridge", () => ({ aoBridge: { remotes } }));

import { chatImageHostUrl, clientForHost, connectHost, connectedHosts, disconnectHost, isQuickTunnelHost, subscribeConnectedHosts } from "./host-clients";

afterEach(async () => {
	for (const hostId of connectedHosts()) await disconnectHost(hostId);
	remotes.connect.mockReset();
});

it("never treats the local sentinel as a remote host", () => {
	expect(() => clientForHost("local")).toThrow(/not a remote host/);
});

it("re-pairing an address removes its old host identity from the active map", async () => {
	const url = "http://box:3001";
	remotes.connect
		.mockResolvedValueOnce({ hostId: "h_old", label: "Box", url, base: "http://127.0.0.1:4000/old" })
		.mockResolvedValueOnce({ hostId: "h_new", label: "Box", url, base: "http://127.0.0.1:4001/new" });
	await connectHost(url);
	await connectHost(url);
	expect(connectedHosts()).toEqual(["h_new"]);
});

it("recognizes only a connected Cloudflare quick-tunnel hostname", async () => {
	remotes.connect.mockResolvedValue({ hostId: "h_tunnel", label: "Tunnel", url: "https://box.trycloudflare.com", base: "http://127.0.0.1:4000" });
	await connectHost("https://box.trycloudflare.com");
	expect(isQuickTunnelHost("h_tunnel")).toBe(true);
	expect(isQuickTunnelHost("missing")).toBe(false);
	remotes.connect.mockResolvedValue({ hostId: "h_direct", label: "Direct", url: "https://box.trycloudflare.com.evil.example", base: "http://127.0.0.1:4001" });
	await connectHost("https://box.trycloudflare.com.evil.example");
	expect(isQuickTunnelHost("h_direct")).toBe(false);
});

it("publishes an endpoint change even when its loopback proxy keeps the same base", async () => {
	const changed = vi.fn();
	const stop = subscribeConnectedHosts(changed);
	remotes.connect.mockResolvedValue({ hostId: "h_box", label: "Box", url: "http://box:3001", base: "http://127.0.0.1:4000" });
	await connectHost("http://box:3001");
	changed.mockClear();
	remotes.connect.mockResolvedValue({ hostId: "h_box", label: "Box", url: "https://box.trycloudflare.com", base: "http://127.0.0.1:4000" });
	await connectHost("https://box.trycloudflare.com");
	expect(changed).toHaveBeenCalledOnce();
	expect(isQuickTunnelHost("h_box")).toBe(true);
	stop();
});

it("moves a remote host's picture URLs to the image host only when its proxy listens on [::1]", async () => {
	remotes.connect
		.mockResolvedValueOnce({ hostId: "h_v6", label: "V6", url: "http://v6:3001", base: "http://127.0.0.1:4000/tok", ipv6Loopback: true })
		.mockResolvedValueOnce({ hostId: "h_v4", label: "V4", url: "http://v4:3001", base: "http://127.0.0.1:4001/tok" });
	await connectHost("http://v6:3001");
	await connectHost("http://v4:3001");
	expect(chatImageHostUrl("http://127.0.0.1:4000/tok/api/v1/a.png")).toBe("http://ao-images.localhost:4000/tok/api/v1/a.png");
	expect(chatImageHostUrl("http://127.0.0.1:4001/tok/api/v1/a.png")).toBe("http://127.0.0.1:4001/tok/api/v1/a.png");
	expect(chatImageHostUrl("http://127.0.0.1:4000/tok2/api/v1/a.png")).toBe("http://127.0.0.1:4000/tok2/api/v1/a.png");
	expect(chatImageHostUrl("data:image/png;base64,AA")).toBe("data:image/png;base64,AA");
	expect(chatImageHostUrl(undefined)).toBeUndefined();
});
