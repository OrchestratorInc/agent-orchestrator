// @vitest-environment node
import { describe, expect, it } from "vitest";
import { RemoteRegistry } from "./remote-registry";
import type { ActiveProxy } from "./remote-proxy";

const workbox = { label: "workbox", url: "http://192.0.2.1:3011", password: "secret", hostId: "h_workbox" };

describe("connected remote hosts", () => {
	it("returns no live connection for an unpaired legacy host", () => {
		const registry = new RemoteRegistry(async () => { throw new Error("must not start a proxy"); });
		expect(registry.connected({ label: workbox.label, url: workbox.url, password: workbox.password })).toBeUndefined();
	});

	it("closes proxies on account sign-out but permits a later sign-in", async () => {
		let closed = 0;
		const registry = new RemoteRegistry(async () => ({
			base: "http://127.0.0.1:7654/token",
			previewUrl: (_sessionId, sourceUrl) => sourceUrl,
			resolvePreviewUrl: (_sessionId, viewedUrl) => viewedUrl,
			agentBrowserUrl: async () => "", isAgentBrowserUrl: () => false, isRenderUrl: () => false, isArtifactUrl: () => false, externalUrl: (url) => url, openLoopbackTunnel: async () => { throw new Error("no tunnel"); }, loopbackReach: async () => false,
			close: async () => { closed++; },
		}));
		await registry.connect(workbox);
		await expect(registry.connect({ ...workbox, label: "Studio" })).resolves.toMatchObject({ label: "Studio" });
		expect(closed).toBe(0);
		await registry.disconnectAll();
		expect(closed).toBe(1);
		await expect(registry.connect(workbox)).resolves.toMatchObject({ hostId: workbox.hostId });
		await registry.closeAll();
		expect(closed).toBe(2);
	});

	it("keeps two different machines connected at once", async () => {
		const closed: string[] = [];
		const registry = new RemoteRegistry(async (entry) => ({
			base: `http://127.0.0.1:7654/${entry.hostId}`,
			previewUrl: (_sessionId, sourceUrl) => sourceUrl,
			resolvePreviewUrl: (_sessionId, viewedUrl) => viewedUrl,
			agentBrowserUrl: async () => "", isAgentBrowserUrl: () => false, isRenderUrl: () => false, isArtifactUrl: () => false, externalUrl: (url) => url, openLoopbackTunnel: async () => { throw new Error("no tunnel"); }, loopbackReach: async () => false,
			close: async () => { closed.push(entry.url); },
		}));
		await registry.connect(workbox);
		await registry.connect({ hostId: "h_mini", label: "mini", url: "http://192.0.2.9:3011", password: "other" });
		expect(closed).toEqual([]);
		await registry.closeAll();
		expect(closed).toEqual([workbox.url, "http://192.0.2.9:3011"]);
	});

	it("closes an in-flight connection before app shutdown finishes", async () => {
		let finishStart!: (value: ActiveProxy) => void;
		let closeCount = 0;
		const registry = new RemoteRegistry(async () => new Promise((resolve) => { finishStart = resolve; }));
		const connecting = registry.connect(workbox);
		const shutdown = registry.closeAll();
		await Promise.resolve();
		finishStart({
			base: "http://127.0.0.1:7654/token",
			previewUrl: (_sessionId, sourceUrl) => sourceUrl,
			resolvePreviewUrl: (_sessionId, viewedUrl) => viewedUrl,
			agentBrowserUrl: async () => "", isAgentBrowserUrl: () => false, isRenderUrl: () => false, isArtifactUrl: () => false, externalUrl: (url) => url, openLoopbackTunnel: async () => { throw new Error("no tunnel"); }, loopbackReach: async () => false,
			close: async () => { closeCount++; },
		});
		await Promise.all([connecting, shutdown]);
		expect(closeCount).toBe(1);
		await expect(registry.connect(workbox)).rejects.toThrow(/closing/);
	});

	it("replaces a LAN proxy when the same host connects by Tailscale", async () => {
		const closed: string[] = [];
		const registry = new RemoteRegistry(async (entry) => ({
			base: `http://127.0.0.1:7654/${entry.url.includes("https") ? "tailscale" : "lan"}`,
			previewUrl: (_sessionId, sourceUrl) => sourceUrl,
			resolvePreviewUrl: (_sessionId, viewedUrl) => viewedUrl,
			agentBrowserUrl: async () => "", isAgentBrowserUrl: () => false, isRenderUrl: () => false, isArtifactUrl: () => false, externalUrl: (url) => url, openLoopbackTunnel: async () => { throw new Error("no tunnel"); }, loopbackReach: async () => false,
			close: async () => { closed.push(entry.url); },
		}));
		await registry.connect(workbox);
		const updated = await registry.connect({ ...workbox, url: "https://workbox.tailnet" });
		expect(updated).toEqual({
			hostId: "h_workbox",
			label: "workbox",
			url: "https://workbox.tailnet",
			base: "http://127.0.0.1:7654/tailscale",
		});
		expect(closed).toEqual([workbox.url]);
		await registry.closeAll();
		expect(closed).toEqual([workbox.url, "https://workbox.tailnet"]);
	});
	it("does not leave a proxy serving after a connect and disconnect overlap", async () => {
		let finishStart!: (value: ActiveProxy) => void;
		let startCount = 0;
		let closeCount = 0;
		const registry = new RemoteRegistry(async () => {
			startCount++;
			return new Promise((resolve) => {
				finishStart = resolve;
			});
		});
		const first = registry.connect(workbox);
		const second = registry.connect(workbox);
		const disconnect = registry.disconnect(workbox.url);
		await Promise.resolve();
		finishStart({
			base: "http://127.0.0.1:7654/token",
			previewUrl: (_sessionId, sourceUrl) => sourceUrl,
			resolvePreviewUrl: (_sessionId, viewedUrl) => viewedUrl,
			agentBrowserUrl: async () => "", isAgentBrowserUrl: () => false, isRenderUrl: () => false, isArtifactUrl: () => false, externalUrl: (url) => url, openLoopbackTunnel: async () => { throw new Error("no tunnel"); }, loopbackReach: async () => false,
			close: async () => { closeCount++; },
		});
		await Promise.all([first, second, disconnect]);
		expect(startCount).toBe(1);
		expect(closeCount).toBe(1);
	});

	it("still recognises a host's open pages after it disconnects", async () => {
		const page = "http://ao-preview-0123.localhost:4000/q3/report.html";
		const registry = new RemoteRegistry(async () => ({
			base: "http://127.0.0.1:4000/token",
			previewUrl: (_sessionId, sourceUrl) => sourceUrl,
			resolvePreviewUrl: (_sessionId, viewedUrl) => viewedUrl,
			agentBrowserUrl: async () => "", isAgentBrowserUrl: () => false, isRenderUrl: () => false, isArtifactUrl: (url) => url.startsWith("http://ao-preview-0123."), externalUrl: (url) => url, openLoopbackTunnel: async () => { throw new Error("no tunnel"); }, loopbackReach: async () => false,
			close: async () => undefined,
		}));
		await registry.connect(workbox);
		expect(registry.isArtifactUrl(page)).toBe(true);
		await registry.disconnect(workbox.url);
		expect(registry.isArtifactUrl(page)).toBe(true);
		expect(registry.isRenderUrl(page)).toBe(false);
		expect(registry.isArtifactUrl("http://ao-preview-4567.localhost:4000/q3/report.html")).toBe(false);
	});
});
