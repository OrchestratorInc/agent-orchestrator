import { describe, expect, it } from "vitest";
import {
	isAbsoluteMarkdownAssetSrc,
	webMarkdownAssetAddress,
	resolveMarkdownAssetPath,
	resolveArtifactImageSrc,
	resolveMarkdownImageSrc,
} from "./markdown-image-resolver";

describe("webMarkdownAssetAddress", () => {
	it.each([
		["https://example.com/a.png?run=1", "https://example.com/a.png?run=1"],
		["HTTP://127.0.0.1:3001/api/v1/a", "http://127.0.0.1:3001/api/v1/a"],
		[" https://example.com/a.png", "https://example.com/a.png"],
		["//example.com/a.png", "https://example.com/a.png"],
		["/\\example.com/a.png", "https://example.com/a.png"],
		["\\\\example.com\\a.png", "https://example.com/a.png"],
		["http:127.0.0.1:3001/a", "http://127.0.0.1:3001/a"],
		["http:/example.com/a.png", "http://example.com/a.png"],
		["HTTP:localhost:3001/a", "http://localhost:3001/a"],
		["https:example.com/a.png", "https://example.com/a.png"],
	])("names a web host: %s", (src, address) => {
		expect(webMarkdownAssetAddress(src)).toBe(address);
	});

	it.each(["./a.png", "../a.png", "assets/a.png", "/assets/a.png", "data:image/png;base64,AAA", "blob:app://renderer/1", "app://renderer/a.png", "http://"])("names no web host: %s", (src) => {
		expect(webMarkdownAssetAddress(src)).toBeUndefined();
	});
});

describe("isAbsoluteMarkdownAssetSrc", () => {
	it("treats scheme-qualified and root-relative sources as absolute", () => {
		expect(isAbsoluteMarkdownAssetSrc("https://example.com/a.png")).toBe(true);
		expect(isAbsoluteMarkdownAssetSrc("data:image/png;base64,AAA")).toBe(true);
		expect(isAbsoluteMarkdownAssetSrc("/assets/a.png")).toBe(true);
	});

	it("treats worktree-relative sources as relative", () => {
		expect(isAbsoluteMarkdownAssetSrc("./a.png")).toBe(false);
		expect(isAbsoluteMarkdownAssetSrc("../a.png")).toBe(false);
		expect(isAbsoluteMarkdownAssetSrc("assets/a.png")).toBe(false);
	});
});

describe("resolveMarkdownAssetPath", () => {
	it("resolves against the markdown file's own directory", () => {
		expect(resolveMarkdownAssetPath("docs/guide.md", "./assets/flow.png")).toBe("docs/assets/flow.png");
		expect(resolveMarkdownAssetPath("docs/guide.md", "assets/flow.png")).toBe("docs/assets/flow.png");
	});

	it("resolves a file at the workspace root", () => {
		expect(resolveMarkdownAssetPath("README.md", "./logo.png")).toBe("logo.png");
	});

	it("walks up for `..`", () => {
		expect(resolveMarkdownAssetPath("docs/deep/guide.md", "../assets/flow.png")).toBe("docs/assets/flow.png");
	});

	it("clamps at the workspace root instead of escaping it", () => {
		expect(resolveMarkdownAssetPath("docs/guide.md", "../../../../etc/passwd")).toBe("etc/passwd");
	});

	it("drops a trailing query or fragment", () => {
		expect(resolveMarkdownAssetPath("docs/guide.md", "./flow.png?v=2")).toBe("docs/flow.png");
		expect(resolveMarkdownAssetPath("docs/guide.md", "./flow.svg#layer")).toBe("docs/flow.svg");
	});

	it("decodes URI-encoded filenames before building the workspace path", () => {
		expect(resolveMarkdownAssetPath("docs/guide.md", "./flow%20chart.png")).toBe("docs/flow chart.png");
	});

	it("does not throw on malformed percent encoding", () => {
		expect(() => resolveMarkdownAssetPath("docs/guide.md", "./bad%2name.png")).not.toThrow();
	});
});

describe("resolveMarkdownImageSrc", () => {
	it("passes an absolute source through untouched", () => {
		expect(resolveMarkdownImageSrc("s1", "README.md", "https://example.com/a.png", 7)).toBe(
			"https://example.com/a.png",
		);
	});

	it("returns undefined for an empty source", () => {
		expect(resolveMarkdownImageSrc("s1", "README.md", undefined, 7)).toBeUndefined();
		expect(resolveMarkdownImageSrc("s1", "README.md", "", 7)).toBeUndefined();
	});

	it("points a relative source at the workspace blob route", () => {
		const url = resolveMarkdownImageSrc("session-1", "docs/guide.md", "./assets/flow%20chart.png", 7);
		expect(url).toContain("/api/v1/sessions/session-1/workspace/file/blob?");
		expect(url).toContain("path=docs%2Fassets%2Fflow+chart.png");
		expect(url).toContain("side=after");
	});

	it("keeps the remote proxy token when resolving a session image", () => {
		const url = resolveMarkdownImageSrc("session-1", "README.md", "./flow.png", 7, "http://127.0.0.1:4000/token-a");
		expect(url).toMatch(/^http:\/\/127\.0\.0\.1:4000\/token-a\/api\/v1\/sessions\/session-1\/workspace\/file\/blob\?/);
	});

	it("carries the version so an edited image is refetched rather than served from cache", () => {
		const before = resolveMarkdownImageSrc("session-1", "docs/guide.md", "./flow.png", 100);
		const after = resolveMarkdownImageSrc("session-1", "docs/guide.md", "./flow.png", 200);
		expect(before).toContain("v=100");
		expect(after).toContain("v=200");
		expect(before).not.toBe(after);
	});
});

describe("resolveArtifactImageSrc", () => {
	const origin = "http://ao-preview-artifact.abc.localhost:3001";
	it("resolves a relative image against the artifact origin and the markdown file's directory", () => {
		expect(resolveArtifactImageSrc(origin, "docs/report.md", "./img/a b.png")).toBe(`${origin}/docs/img/a%20b.png`);
	});
	it("clamps a parent escape at the artifact root", () => {
		expect(resolveArtifactImageSrc(origin, "report.md", "../../x.png")).toBe(`${origin}/x.png`);
	});
	it("passes absolute sources through unchanged", () => {
		expect(resolveArtifactImageSrc(origin, "report.md", "https://example.com/a.png")).toBe("https://example.com/a.png");
	});
});
