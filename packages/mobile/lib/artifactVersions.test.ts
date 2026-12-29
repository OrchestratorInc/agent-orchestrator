import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BASE_PAGE_CSS, THEME_CANVAS_CSS, currentVersionOf, formatVersionTime, parseVersion, parseVersionHistory, parseVersionSummaries, publishedVersionOf, restoredNote, shareVersionList, versionAuthor, versionCompareChoices, versionPageHtml, type ArtifactVersionSummary } from "./artifactVersions";

describe("parseVersionSummaries", () => {
	it("keeps well-formed versions in the daemon's order", () => {
		expect(parseVersionSummaries([
			{ version: 3, size: 120, source: "user", restoredFrom: 1, harness: "codex", fileFingerprint: "abc", createdAt: "2026-10-28T10:00:00Z" },
			{ version: 2, size: 80, source: "agent", createdAt: "2026-10-28T09:00:00Z" },
		])).toEqual([
			{ version: 3, size: 120, source: "user", restoredFrom: 1, harness: "codex", fingerprint: "abc", createdAt: "2026-10-28T10:00:00Z" },
			{ version: 2, size: 80, source: "agent", createdAt: "2026-10-28T09:00:00Z" },
		]);
	});

	it("drops versions without a usable number", () => {
		expect(parseVersionSummaries([{ version: 0 }, { version: 1.5 }, { version: "2" }, null, { version: 4, source: "robot" }])).toEqual([
			{ version: 4, size: 0, source: "agent", createdAt: "" },
		]);
		expect(parseVersionSummaries(undefined)).toEqual([]);
	});

	it("reads a version's content and whether it was cut short", () => {
		expect(parseVersion({ version: 2, createdAt: "x", content: "# Plan", truncated: true })).toEqual({ version: 2, size: 0, source: "agent", createdAt: "x", content: "# Plan", truncated: true });
		expect(parseVersion({ version: 2 })?.truncated).toBe(false);
	});
});

describe("formatVersionTime", () => {
	const now = new Date(2026, 9, 28, 21, 0);

	it("names today and yesterday, and dates anything older", () => {
		expect(formatVersionTime(new Date(2026, 9, 28, 20, 31).toISOString(), now, "en-US")).toBe("Today, 8:31 PM");
		expect(formatVersionTime(new Date(2026, 9, 27, 9, 5).toISOString(), now, "en-US")).toBe("Yesterday, 9:05 AM");
		expect(formatVersionTime(new Date(2026, 9, 11, 9, 5).toISOString(), now, "en-US")).toBe("Oct 11, 9:05 AM");
	});

	it("adds the year for another year, and nothing for a bad date", () => {
		expect(formatVersionTime(new Date(2025, 11, 31, 9, 5).toISOString(), now, "en-US")).toBe("Dec 31, 2025, 9:05 AM");
		expect(formatVersionTime("not a date", now, "en-US")).toBe("");
	});
});

describe("restoredNote", () => {
	const now = new Date(2026, 9, 28, 21, 0);
	const versions: ArtifactVersionSummary[] = [
		{ version: 3, size: 1, source: "user", restoredFrom: 1, createdAt: new Date(2026, 9, 28, 20, 40).toISOString() },
		{ version: 2, size: 1, source: "agent", createdAt: new Date(2026, 9, 28, 20, 35).toISOString() },
		{ version: 1, size: 1, source: "agent", createdAt: new Date(2026, 9, 28, 20, 31).toISOString() },
	];

	it("says which version a restore came from", () => {
		expect(restoredNote(versions[0]!, versions, now, "en-US")).toBe("Restored from Today, 8:31 PM");
		expect(restoredNote(versions[1]!, versions, now, "en-US")).toBeUndefined();
	});

	it("still says it was a restore once the source version is pruned", () => {
		expect(restoredNote({ ...versions[0]!, restoredFrom: 9 }, versions, now, "en-US")).toBe("Restored from an earlier version");
	});
});

describe("versionAuthor", () => {
	it("credits the user, the recorded agent, or the session's agent", () => {
		expect(versionAuthor({ version: 1, size: 0, source: "user", createdAt: "" }, "codex")).toEqual({ kind: "user" });
		expect(versionAuthor({ version: 1, size: 0, source: "agent", harness: "claude-code", createdAt: "" }, "codex")).toEqual({ kind: "agent", harness: "claude-code" });
		expect(versionAuthor({ version: 1, size: 0, source: "agent", createdAt: "" }, "codex")).toEqual({ kind: "agent", harness: "codex" });
	});
});

describe("versionPageHtml", () => {
	const theme = { appearance: "dark" as const, variables: { "--background": "#000", "--foreground": "#fff" } };

	it("writes AO's theme and base style in after the doctype", () => {
		const page = versionPageHtml('<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body>b</body></html>', theme);
		expect(page.startsWith('<!doctype html><style id="ao-theme">:root{color-scheme:dark;--background:#000;--foreground:#fff;}</style><style>html{')).toBe(true);
		expect(page.endsWith('</style><html><head><meta name="viewport" content="width=device-width"></head><body>b</body></html>')).toBe(true);
	});

	it("keeps a leading comment ahead of the doctype and adds a viewport to a page with none", () => {
		const page = versionPageHtml("<!-- made by an agent -->\n<!DOCTYPE html><p>b</p>", theme);
		expect(page.startsWith("<!-- made by an agent -->\n<!DOCTYPE html><style id=\"ao-theme\">")).toBe(true);
		expect(page).toContain('<meta name="viewport" content="width=device-width, initial-scale=1"><p>b</p>');
	});

	it("gives a fragment a doctype", () => {
		expect(versionPageHtml("<p>b</p>", theme)).toMatch(/^<!doctype html><style id="ao-theme">.*<p>b<\/p>$/);
	});

	it("leaves the canvas to a page with its own background, as the daemon does", () => {
		for (const page of [
			"<!doctype html><style>body { background: #f7f1e8 }</style><main>hi</main>",
			"<!doctype html><style>html{background-color:#fff}</style><p>hi</p>",
			'<!doctype html><body class="bg-stone-50"><p>hi</p></body>',
			'<!doctype html><style>body.a.b#c[data-x="a:b"]{background:white}</style><p>hi</p>',
		]) expect(versionPageHtml(page, theme)).not.toContain(THEME_CANVAS_CSS);
		for (const page of [
			'<!doctype html><p style="color:#333">hi</p>',
			'<!doctype html><style>body .card { background: #fff }</style><div class="card">hi</div>',
			"<!doctype html><!-- body { background: red } --><p>hi</p>",
			'<!doctype html><script>const css = "body{background:red}"</script bar><p>hi</p>',
			"<!doctype html><style>html{--background-color:red}</style><p>hi</p>",
			"<!doctype html><style>body::before{background:red}</style><p>hi</p>",
			`<!doctype html><style>body${".a".repeat(5000)} p{}</style><p>hi</p>`,
		]) expect(versionPageHtml(page, theme)).toContain(THEME_CANVAS_CSS);
	});
});

describe("BASE_PAGE_CSS", () => {
	it("matches the base style the daemon writes into a live page", () => {
		const go = readFileSync(new URL("../../../backend/internal/renderpage/renderpage.go", import.meta.url), "utf8");
		const declaration = go.slice(go.indexOf("const baseCSS ="));
		const literals = declaration.slice(0, declaration.indexOf("\n\n"));
		const daemonCss = [...literals.matchAll(/`([^`]*)`/g)].map((match) => match[1]).join("");
		expect(daemonCss.length).toBeGreaterThan(0);
		expect(BASE_PAGE_CSS).toBe(daemonCss);
		expect(go).toContain(`const themeCanvasCSS = \`${THEME_CANVAS_CSS}\``);
	});
});

const summary = (version: number, fingerprint?: string): ArtifactVersionSummary => ({ version, size: 1, source: "agent", createdAt: `2026-12-18T10:0${version % 10}:00Z`, ...(fingerprint ? { fingerprint } : {}) });

describe("parseVersionHistory", () => {
	it("reads whether the machine keeps versions of media files", () => {
		expect(parseVersionHistory({ mediaVersions: true, versions: [{ version: 1 }] })).toEqual({ media: true, versions: [{ version: 1, size: 0, source: "agent", createdAt: "" }] });
		// An older daemon says nothing: its media files have no history to show.
		expect(parseVersionHistory({ versions: [] })).toEqual({ media: false, versions: [] });
		expect(parseVersionHistory(null)).toEqual({ media: false, versions: [] });
	});
});

describe("publishedVersionOf", () => {
	it("is the newest version with the link's content", () => {
		const versions = [summary(5, "c"), summary(4, "B"), summary(3, "a"), summary(2, "b")];
		expect(publishedVersionOf(versions, "b")).toBe(4);
		expect(publishedVersionOf(versions, "A".toLowerCase())).toBe(3);
	});

	it("is none when no kept version has it, or the link is unknown", () => {
		expect(publishedVersionOf([summary(2, "a")], "z")).toBeUndefined();
		expect(publishedVersionOf([summary(2, "a")], undefined)).toBeUndefined();
		expect(publishedVersionOf([summary(2)], "")).toBeUndefined();
	});
});

describe("shareVersionList", () => {
	const versions = [summary(9), summary(8), summary(7), summary(6), summary(5), summary(4)];

	it("lists the newest few, the first current, and says how many there are", () => {
		const { rows, total } = shareVersionList(versions, 8, 9, 4);
		expect(rows.map((row) => [row.version, row.current, row.published])).toEqual([[9, true, false], [8, false, true], [7, false, false], [6, false, false]]);
		expect(total).toBe(6);
	});

	it("keeps the published version in reach when it is older than those", () => {
		expect(shareVersionList(versions, 4, 9, 4).rows.map((row) => row.version)).toEqual([9, 8, 7, 4]);
	});

	it("marks one version both current and published while the link is up to date", () => {
		expect(shareVersionList(versions, 9, 9, 4).rows[0]).toMatchObject({ version: 9, current: true, published: true });
	});

	it("calls no version current when the newest one isn't the file on screen", () => {
		expect(shareVersionList(versions, 8, undefined, 4).rows.some((row) => row.current)).toBe(false);
	});
});

describe("versionCompareChoices", () => {
	it("offers the published version, this one, and the current file", () => {
		expect(versionCompareChoices(7, 9, 8)).toEqual([{ version: 8, label: "Published" }, { version: 7, label: "This version" }, { version: 9, label: "Current" }]);
	});

	it("names a version once when it is also published or current", () => {
		expect(versionCompareChoices(8, 9, 8)).toEqual([{ version: 8, label: "Published" }, { version: 9, label: "Current" }]);
		expect(versionCompareChoices(9, 9, 8)).toEqual([{ version: 8, label: "Published" }, { version: 9, label: "Current" }]);
		expect(versionCompareChoices(9, 9, 9)).toEqual([]);
	});

	it("compares with the current file alone when the published version isn't kept", () => {
		expect(versionCompareChoices(7, 9, undefined)).toEqual([{ version: 7, label: "This version" }, { version: 9, label: "Current" }]);
		expect(versionCompareChoices(9, 9, undefined)).toEqual([]);
	});

	it("leaves out Current when the file on screen isn't a kept version", () => {
		expect(versionCompareChoices(7, undefined, 8)).toEqual([{ version: 8, label: "Published" }, { version: 7, label: "This version" }]);
		expect(versionCompareChoices(8, undefined, 8)).toEqual([]);
	});
});

describe("currentVersionOf", () => {
	it("is the newest version once its hash is the file's", () => {
		expect(currentVersionOf([summary(9, "abc"), summary(8, "def")], "ABC")).toBe(9);
	});

	it("is unknown when the newest version lags the file or has no hash", () => {
		expect(currentVersionOf([summary(9, "abc")], "def")).toBeUndefined();
		expect(currentVersionOf([summary(9)], "abc")).toBeUndefined();
		expect(currentVersionOf([summary(9, "abc")], undefined)).toBeUndefined();
		expect(currentVersionOf([], "abc")).toBeUndefined();
	});
});
