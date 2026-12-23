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
