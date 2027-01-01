// @vitest-environment node
import { describe, expect, it } from "vitest";
import { blocksRenderFrameNavigation, createCloudArtifactFrameRegistry } from "./render-frame-guard";

const page = "http://127.0.0.1:3001/api/v1/sessions/p-1/renders/r1";

describe("blocksRenderFrameNavigation", () => {
	it("lets a frame load its render and move within it", () => {
		expect(blocksRenderFrameNavigation("about:blank", `${page}#ao-theme=x`)).toBe(false);
		expect(blocksRenderFrameNavigation(page, `${page}#section`)).toBe(false);
	});

	it("blocks a render frame from leaving its page", () => {
		expect(blocksRenderFrameNavigation(page, "https://phish.example/login")).toBe(true);
		expect(blocksRenderFrameNavigation(page, "http://127.0.0.1:3001/api/v1/sessions/p-1/renders/r2")).toBe(true);
		expect(blocksRenderFrameNavigation(page, "not a url")).toBe(true);
	});

	it("holds an artifact frame on its page too", () => {
		const artifact = "http://127.0.0.1:3001/api/v1/sessions/p-1/artifact-files/report/index.html";
		expect(blocksRenderFrameNavigation(artifact, `${artifact}#totals`)).toBe(false);
		expect(blocksRenderFrameNavigation(artifact, "http://127.0.0.1:3001/api/v1/sessions/p-1/artifact-files/report/other.html")).toBe(true);
		expect(blocksRenderFrameNavigation(artifact, "https://phish.example/login")).toBe(true);
	});

	it("holds an artifact framed from its own inline origin on its page", () => {
		const inline = "http://ao-inline-artifact.x.localhost:3001/q3/report.html";
		expect(blocksRenderFrameNavigation(inline, `${inline}#totals`)).toBe(false);
		expect(blocksRenderFrameNavigation(inline, "http://ao-inline-artifact.x.localhost:3001/q3/other.html")).toBe(true);
		expect(blocksRenderFrameNavigation(inline, "https://phish.example/login")).toBe(true);
	});

	it("keeps a cloud artifact frame under its access prefix", () => {
		const prefix = "https://api.aoagents.dev/api/cloud/v1/artifact-files/token-1/";
		const page = `${prefix}report.html?v=2026-10-16T09%3A55%3A07Z`;
		expect(blocksRenderFrameNavigation(page, `${prefix}appendix/notes.html`)).toBe(false);
		expect(blocksRenderFrameNavigation(page, `${page}#totals`)).toBe(false);
		expect(blocksRenderFrameNavigation(page, "https://api.aoagents.dev/api/cloud/v1/artifact-files/token-2/report.html")).toBe(true);
		expect(blocksRenderFrameNavigation(page, "https://api.aoagents.dev/api/cloud/v1/me")).toBe(true);
		expect(blocksRenderFrameNavigation(page, "http://127.0.0.1:3002/api/v1/sessions")).toBe(true);
		expect(blocksRenderFrameNavigation(page, "https://phish.example/login")).toBe(true);
	});

	it("leaves every other frame alone", () => {
		expect(blocksRenderFrameNavigation("https://docs.example/", "https://elsewhere.example/")).toBe(false);
	});
});

describe("createCloudArtifactFrameRegistry", () => {
	it("pins each frameTreeNodeId to its initial tracked name and blocks spoofing", () => {
		const registry = createCloudArtifactFrameRegistry();
		expect(registry.pin(10, "ao-artifact-frame-1")).toBe("ao-artifact-frame-1");
		// Page mutating window.name cannot overwrite the pinned name.
		expect(registry.pin(10, "ao-artifact-frame-2")).toBe("ao-artifact-frame-1");
		expect(registry.resolve(10)).toBe("ao-artifact-frame-1");
		// Another frame cannot claim an already-pinned name or an untracked name.
		expect(registry.pin(11, "ao-artifact-frame-1")).toBeUndefined();
		expect(registry.pin(11, "custom-name")).toBeUndefined();
		expect(registry.resolve(11)).toBeUndefined();
		expect(registry.pin(12, "ao-cloud-frame-r1")).toBe("ao-cloud-frame-r1");
		registry.clear();
		expect(registry.resolve(10)).toBeUndefined();
	});
});

it("holds an in-memory chat render on its sandbox page", () => {
	const page = "app://chat-render/chat-render.html#ao-theme=x";
	expect(blocksRenderFrameNavigation(page, "app://chat-render/chat-render.html#section")).toBe(false);
	expect(blocksRenderFrameNavigation(page, "app://renderer/chat-render.html")).toBe(true);
	expect(blocksRenderFrameNavigation(page, "app://renderer/index.html")).toBe(true);
	expect(blocksRenderFrameNavigation(page, "https://example.test/")).toBe(true);
});
