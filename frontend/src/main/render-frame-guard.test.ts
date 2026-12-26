// @vitest-environment node
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { blocksRenderFrameNavigation, createCloudArtifactFrameRegistry, guardFrameNavigation } from "./render-frame-guard";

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

	it("holds a remote host's render on its page", () => {
		const remote = "http://ao-preview-0123.localhost:4000/r1";
		const isRemoteRender = (url: string) => new URL(url).host === "ao-preview-0123.localhost:4000";
		expect(blocksRenderFrameNavigation(remote, `${remote}#ao-theme=y`, isRemoteRender)).toBe(false);
		expect(blocksRenderFrameNavigation(remote, "https://phish.example/login", isRemoteRender)).toBe(true);
		expect(blocksRenderFrameNavigation(remote, "http://ao-preview-0123.localhost:4000/r2", isRemoteRender)).toBe(true);
		expect(blocksRenderFrameNavigation(remote, "http://127.0.0.1:3001/api/v1/sessions", isRemoteRender)).toBe(true);
		// Unrecognized, the same URL is not held: the guard depends on the predicate.
		expect(blocksRenderFrameNavigation(remote, "https://phish.example/login")).toBe(false);
	});

	it("keeps a remote host's artifact on its session's artifact origin", () => {
		const remote = "http://ao-preview-0123.localhost:4000/q3/report.html";
		const isRemoteArtifact = (url: string) => /^http:\/\/ao-preview-(0123|4567)\.localhost:4000\//.test(url);
		const blocks = (target: string) => blocksRenderFrameNavigation(remote, target, undefined, isRemoteArtifact);
		expect(blocks(`${remote}#totals`)).toBe(false);
		expect(blocks("http://ao-preview-0123.localhost:4000/q3/appendix.html")).toBe(false);
		for (const other of ["http://ao-preview-4567.localhost:4000/q3/report.html", "http://127.0.0.1:3001/api/v1/sessions", "https://docs.example/", "not a url"]) expect(blocks(other), other).toBe(true);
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

describe("a cloud session's render page", () => {
	const cloud = "https://cloud.example/api/cloud/v1/render-pages/token-1";

	it("holds the frame on its page, as a daemon render's", () => {
		expect(blocksRenderFrameNavigation("about:blank", `${cloud}#ao-theme=x`)).toBe(false);
		expect(blocksRenderFrameNavigation(cloud, `${cloud}#section`)).toBe(false);
		expect(blocksRenderFrameNavigation(cloud, "https://phish.example/login")).toBe(true);
		expect(blocksRenderFrameNavigation(cloud, "https://cloud.example/api/cloud/v1/render-pages/token-2")).toBe(true);
		expect(blocksRenderFrameNavigation(cloud, "https://cloud.example/login")).toBe(true);
		// Under a mount path too.
		expect(blocksRenderFrameNavigation("https://example.test/cp/api/cloud/v1/render-pages/t", "https://phish.example/")).toBe(true);
	});
});

describe("guardFrameNavigation", () => {
	it("holds a framed page to its place and lets the app move its own frames", () => {
		const contents = Object.assign(new EventEmitter(), { mainFrame: { processId: 1, routingId: 1 } });
		const moved = vi.fn();
		guardFrameNavigation(contents as never, { isRenderUrl: () => false, isArtifactUrl: (url) => url.startsWith("http://ao-preview-0123.localhost:4000/") }, moved);
		const frame = { url: "http://ao-preview-0123.localhost:4000/q3/report.html" };
		const navigate = (initiator: object, url: string, isMainFrame = false) => {
			const preventDefault = vi.fn();
			contents.emit("will-frame-navigate", { isMainFrame, frame, initiator, url, preventDefault });
			return preventDefault.mock.calls.length > 0;
		};
		const own = { processId: 2, routingId: 1 };
		expect(navigate(own, "https://docs.example/")).toBe(true);
		expect(navigate(own, "http://ao-preview-0123.localhost:4000/q3/appendix.html")).toBe(false);
		expect(moved).not.toHaveBeenCalled();
		expect(navigate(contents.mainFrame, "http://127.0.0.1:5000/")).toBe(false);
		expect(moved).toHaveBeenCalledExactlyOnceWith(frame);
		expect(navigate(own, "https://docs.example/", true)).toBe(false);
	});
});
