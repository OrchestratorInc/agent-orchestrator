import { describe, expect, it } from "vitest";
import { artifactFrameExternalLink, blocksRenderFrameNavigation } from "./render-frame-guard";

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

describe("artifactFrameExternalLink", () => {
	const shared = "https://abc123.orchestratorusercontent.com/index.html";
	const cloud = "https://api.aoagents.dev/api/cloud/v1/artifact-files/token/report/index.html";

	it("names a link from a shared or cloud artifact page to another site", () => {
		expect(artifactFrameExternalLink(shared, "https://github.com/o/r/pull/1")).toBe("https://github.com/o/r/pull/1");
		expect(artifactFrameExternalLink("https://x.orchestratorusercontent-staging.com/", "http://example.com/a")).toBe("http://example.com/a");
		expect(artifactFrameExternalLink(cloud, "https://github.com/o/r")).toBe("https://github.com/o/r");
	});

	it("leaves the page's own site, other schemes and other frames alone", () => {
		expect(artifactFrameExternalLink(shared, "https://abc123.orchestratorusercontent.com/other.html")).toBeUndefined();
		expect(artifactFrameExternalLink(cloud, "https://api.aoagents.dev/api/cloud/v1/artifact-files/token/report/b.html")).toBeUndefined();
		expect(artifactFrameExternalLink(shared, "javascript:alert(1)")).toBeUndefined();
		expect(artifactFrameExternalLink(shared, "file:///etc/passwd")).toBeUndefined();
		expect(artifactFrameExternalLink(shared, "not a url")).toBeUndefined();
		expect(artifactFrameExternalLink(page, "https://github.com/")).toBeUndefined();
		expect(artifactFrameExternalLink("https://orchestratorusercontent.com.evil.test/", "https://github.com/")).toBeUndefined();
		expect(artifactFrameExternalLink("http://abc.orchestratorusercontent.com/", "https://github.com/")).toBeUndefined();
	});
});
