import { afterEach, beforeEach, expect, it, vi } from "vitest";

let desktop: PropertyDescriptor | undefined;
beforeEach(() => {
	desktop = Object.getOwnPropertyDescriptor(window, "ao");
	Object.defineProperty(window, "ao", { configurable: true, value: undefined });
	vi.resetModules();
	vi.stubEnv("VITE_NO_ELECTRON", "1");
});
afterEach(() => { if (desktop) Object.defineProperty(window, "ao", desktop); else Reflect.deleteProperty(window, "ao"); vi.unstubAllEnvs(); vi.resetModules(); });

it("explains the desktop requirement when looking up an issue in the browser", async () => {
	const { aoBridge } = await import("./bridge");
	await expect(aoBridge.app.findArtifactIssues("acme/web", "12")).rejects.toThrow("Open the desktop app");
});

it("stops reading a cloud artifact in the browser once it passes the limit", async () => {
	const { aoBridge } = await import("./bridge");
	let pulled = 0;
	const body = () => new ReadableStream<Uint8Array>({ pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(10)); if (pulled === 100) controller.close(); } });
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(body()));
	await expect(aoBridge.cloudArtifact.fetch("https://cloud.example/a", 25)).rejects.toThrow("Artifact is too large");
	expect(pulled).toBeLessThan(10);
	pulled = 95;
	expect((await aoBridge.cloudArtifact.fetch("https://cloud.example/a", 50)).byteLength).toBe(50);
	fetchSpy.mockRestore();
});
