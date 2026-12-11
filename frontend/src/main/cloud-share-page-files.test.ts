// @vitest-environment node
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ ipcMain: {} }));
vi.mock("./cloud-auth", () => ({ getCloudAccessToken: vi.fn(async () => "token-1") }));

import { CloudShareError, MAX_SCANNED_PAGE } from "./cloud-share";
import {
	collectPageFiles,
	findPageFiles,
	importMapFiles,
	isSharePage,
	MAX_PAGE_FILES,
	MAX_PAGE_LOOKUPS,
	pageFileReferences,
	readLocalPageFile,
	scriptReferences,
	servedPath,
	stylesheetReferences,
	maskedSource,
	MAX_SCANNED_PAGE_FILES_BYTES,
	MAX_DOWNLOAD_NAME_BYTES,
	downloadName,
} from "./cloud-share-page-files";

describe("pageFileReferences", () => {
	it("finds what the page's markup and styles load", () => {
		const html = `<!doctype html>
<link rel="icon" href="favicon.png">
<style>body { background: url("bg.jpg") } .a { background-image: url(img/a.webp) }</style>
<img src="photos/team.jpg" srcset="photos/team-2x.jpg 2x, photos/team-3x.jpg 3x" alt="">
<picture><source srcset='wide.avif 1200w'><img src=narrow.png></picture>
<video src="clip.mp4" poster="clip-poster.png"><source src="clip.webm"><track src="subs.vtt"></video>
<audio src="sound.mp3"></audio>
<svg><image href="icon.svg"/><use xlink:href="sprite.svg#x"/></svg>
<table background="old.gif"><td style="background: url('cell.png')">x</td></table>
<img src="a&amp;b.png">`;
		const urls = (references: ReturnType<typeof pageFileReferences>) => references.map((reference) => reference.url);
		expect(urls(pageFileReferences(html))).toEqual([
			"bg.jpg", "img/a.webp", "favicon.png", "photos/team.jpg", "photos/team-2x.jpg", "photos/team-3x.jpg",
			"wide.avif", "narrow.png", "clip.mp4", "clip-poster.png", "clip.webm", "subs.vtt", "sound.mp3",
			"icon.svg", "sprite.svg#x", "old.gif", "cell.png", "a&b.png",
		]);
		// Only the <use> is marked: a sandboxed page cannot load another file's symbol.
		expect(pageFileReferences(html).filter((reference) => reference.svgUse).map((reference) => reference.url)).toEqual(["sprite.svg#x"]);
	});

	it("skips comments and markup a script's strings hold", () => {
		const html = `<!-- <img src="hidden.png"> --><script>const s = '<img src="script.png">';</script><img src="shown.png">`;
		expect(pageFileReferences(html)).toEqual([{ url: "shown.png" }]);
	});

	it("finds the stylesheets, scripts, frames, and the pages its links open, not other files they open", () => {
		const html = `<link rel="stylesheet" href="css/site.css"><link rel="modulepreload" href="js/util.mjs"><link rel="preload" href="fonts/a.woff2" as="font"><link rel="canonical" href="https://x.test/">
<script src="js/app.js"></script><script type="module">import { a } from "./js/a.mjs"; import lib from "lodash"; fetch("data/rows.json");</script>
<!-- <script src="js/old.js"></script> -->
<iframe src="embed/chart.html"></iframe><a href="about.html#team">About</a><a href="docs/guide.htm?x=1">Guide</a><a href="report.pdf">PDF</a><a href="#top">Top</a><area href="map.html">`;
		expect(pageFileReferences(html).map((reference) => reference.url)).toEqual([
			"js/app.js", "./js/a.mjs", "lodash", "data/rows.json",
			"css/site.css", "js/util.mjs", "fonts/a.woff2", "embed/chart.html", "about.html#team", "docs/guide.htm?x=1", "map.html",
		]);
	});

	it("finds the files an import map names, in its imports and scopes", () => {
		const html = `<script type="importmap">{
	"imports": { "helper": "./lib/helper.js", "app/": "./src/app/", "chart": "https://cdn.jsdelivr.net/npm/chart.js", "root": "/abs.js", "proto": "//x.test/a.js" },
	"scopes": { "./vendor/": { "helper": "../lib/helper-v2.js", "same": "./lib/helper.js" } }
}</script><script type="module">import { hi } from "helper";</script>`;
		// The map names paths only: a folder for a prefix and another site's URL are not files of the page.
		// The module's bare import is kept, marked, to resolve through the map.
		expect(pageFileReferences(html).map((reference) => reference.url)).toEqual(["./lib/helper.js", "/abs.js", "../lib/helper-v2.js", "helper"]);
		expect(pageFileReferences(html).filter((reference) => reference.bare).map((reference) => reference.url)).toEqual(["helper"]);
	});
	it("finds every file a link saves, with its download attribute, and no other file a link opens", () => {
		const html = `<a href="data.csv" download="Q3 data.csv">CSV</a><a href="report.pdf#page=3">PDF</a><a download href="bundle.zip">Zip</a>
<area href="map.png" download="">
<a href="https://x.test/file.zip" download>Away</a><a href="//cdn.test/a.zip">Away</a><a href="mailto:a@b.test">Mail</a><a href="javascript:void(0)">JS</a>
<a href="#top">Top</a><a href="?tab=2">Tab</a><a>Anchor</a><a href="">Here</a>`;
		expect(pageFileReferences(html)).toEqual([
			{ url: "data.csv", download: "Q3 data.csv" },
			{ url: "bundle.zip", download: "" },
			{ url: "map.png", download: "" },
		]);
	});
});

describe("importMapFiles", () => {
	it("is nothing for a map that is not JSON or names no paths", () => {
		expect(importMapFiles("{ not json")).toEqual([]);
		expect(importMapFiles(`{"imports": {"a": 1, "b": "https://x.test/b.js"}}`)).toEqual([]);
		expect(importMapFiles("[]")).toEqual([]);
	});
});


describe("downloadName", () => {
	it("is the name the page gives, made one file name", () => {
		expect(downloadName("Q3 data (final).csv", "data/q3.csv")).toBe("Q3 data (final).csv");
		expect(downloadName("../reports/q3.csv", "data/q3.csv")).toBe("_reports_q3.csv");
		expect(downloadName("a\\b\u0007.csv", "data/q3.csv")).toBe("a_b.csv");
		expect(downloadName("  .hidden.  ", "data/q3.csv")).toBe("hidden");
	});

	it("is the file's own name when the page gives none, or nothing is left", () => {
		expect(downloadName("", "data/q3.csv")).toBe("q3.csv");
		expect(downloadName(" .. ", "data/q3.csv")).toBe("q3.csv");
		expect(downloadName("", "q3.csv")).toBe("q3.csv");
	});

	it("is cut to MAX_DOWNLOAD_NAME_BYTES, keeping its extension and whole characters", () => {
		const long = downloadName(`${"é".repeat(200)}.csv`, "a.csv");
		expect(Buffer.byteLength(long)).toBeLessThanOrEqual(MAX_DOWNLOAD_NAME_BYTES);
		expect(long).toBe(`${"é".repeat(125)}.csv`);
		expect(downloadName("a".repeat(300), "a.csv")).toBe("a".repeat(MAX_DOWNLOAD_NAME_BYTES));
	});
});

describe("stylesheetReferences", () => {
	it("finds url() and @import, not what a comment holds", () => {
		const css = `@import "theme.css"; @import url('print.css') print;
/* .old { background: url(old.png) } */
@font-face { src: url(fonts/a.woff2) format("woff2"), url("fonts/a.woff") }
.hero { background: url(../img/bg.png) }`;
		expect(stylesheetReferences(css).map((reference) => reference.url)).toEqual(["theme.css", "print.css", "fonts/a.woff2", "fonts/a.woff", "../img/bg.png"]);
	});
});

describe("scriptReferences", () => {
	it("finds module imports and fixed-path loads, marks packages bare, and skips comments", () => {
		const js = `import a from "./a.mjs";
import * as b from '../lib/b.js';
import "./side-effect.js";
export { c } from "./c.mjs";
import React from "react";
const d = await import("./d.mjs");
const worker = new URL("./w.js", import.meta.url);
const rows = await fetch("data/rows.json").then((r) => r.json());
const api = "https://api.test/x"; // fetch("./commented.json")
/* import "./old.mjs"; */
fetch(\`data/static.csv\`); fetch(\`data/\${name}.csv\`);`;
		expect(scriptReferences(js)).toEqual([
			{ url: "./a.mjs" },
			{ url: "../lib/b.js" },
			{ url: "./side-effect.js" },
			{ url: "./c.mjs" },
			// A package loads a file only through the page's import map.
			{ url: "react", bare: true },
			{ url: "./d.mjs" },
			{ url: "./w.js" },
			{ url: "data/rows.json", fromDocument: true },
			{ url: "data/static.csv", fromDocument: true },
		]);
	});

	it("keeps what strings, templates and regular expressions hold, so a comment opener in one hides nothing", () => {
		const urls = (js: string) => scriptReferences(js).map((reference) => reference.url);
		expect(urls(`import a from "./a.js"; const h={Accept:"*/*"}; import b from "./b.js"; fetch("./data.json"); const g="*/*"; import c from "./c.js"`)).toEqual([
			"./a.js", "./b.js", "./data.json", "./c.js",
		]);
		expect(urls(String.raw`s.replace(/\/*$/,"");import b from "./b.js";/*! x */`)).toEqual(["./b.js"]);
		expect(urls("const u = `${o}//x`;import b from \"./b.js\";")).toEqual(["./b.js"]);
		expect(urls("const u = `${`a${'}'}`}//x`; import b from \"./b.js\"; // import c from \"./c.js\"")).toEqual(["./b.js"]);
		// A division is not a regular expression: what follows it is still read, and a comment after it still dropped.
		expect(urls(`const half = total / 2; import b from "./b.js"; // import c from "./c.js"`)).toEqual(["./b.js"]);
		expect(urls(`const r = x.test(y) ? /a\/b/g : 1; import b from "./b.js";`)).toEqual(["./b.js"]);
	});

	it("finds no load a string, template or regular expression only spells out", () => {
		const urls = (js: string) => scriptReferences(js).map((reference) => reference.url);
		expect(urls(`const example = 'fetch("private.json")'; fetch("public.json");`)).toEqual(["public.json"]);
		expect(urls("const doc = `import x from \"./secret.js\"`; const r = /fetch\(\"a.json\"\)/;")).toEqual([]);
		// A template's ${} is code: what it calls is found, though the template's text is not.
		expect(urls("const t = `${fetch(\"inner.json\")} import x from \"./no.js\"`;")).toEqual(["inner.json"]);
		expect(urls("const t = `a${`b${fetch(\"deep.json\")}`}`;")).toEqual(["deep.json"]);
	});
});

describe("maskedSource", () => {
	it("drops a stylesheet's comments, not what its strings or unquoted url() hold", () => {
		expect(stylesheetReferences(`.a { background: url("img/*.png") } .b { background: url(b.png) } /* c */`).map((reference) => reference.url)).toEqual([
			"img/*.png", "b.png",
		]);
		expect(stylesheetReferences(`.a { background: url(img/*.png) } /* gone: url(old.png) */ .b { background: url(b.png) }`).map((reference) => reference.url)).toEqual([
			"img/*.png", "b.png",
		]);
		// Same length, so a match's place is its place in the source.
		expect(maskedSource(`a /* x */ b`, "css")).toBe(`a ${" ".repeat(7)} b`);
		// A string loads a file only as url("x")'s or @import "x"'s argument.
		expect(stylesheetReferences(`.a::before { content: "url(secret.png)" } .b { background: url( "b.png" ) } @import 'c.css';`).map((reference) => reference.url)).toEqual(["b.png", "c.css"]);
		expect(maskedSource(`a /* x
 y */ b`, "css")).toBe(`a ${" ".repeat(4)}
${" ".repeat(5)} b`);
	});
});

describe("servedPath", () => {
	it("serves a relative reference where the browser asks for it", () => {
		expect(servedPath("images/a.png")).toEqual({ path: "images/a.png" });
		expect(servedPath("./images/../b.png?v=2#top")).toEqual({ path: "b.png" });
		expect(servedPath("my%20photo.jpg")).toEqual({ path: "my photo.jpg" });
		expect(servedPath("sprite.svg#icon")).toEqual({ path: "sprite.svg" });
	});

	it("resolves from the file that names it", () => {
		expect(servedPath("../img/bg.png", "css/site.css")).toEqual({ path: "img/bg.png" });
		expect(servedPath("fonts/a.woff2", "css/site.css")).toEqual({ path: "css/fonts/a.woff2" });
		expect(servedPath("../../x.png", "css/site.css")).toEqual({ skip: "outside" });
		expect(servedPath("b.png", "my css/a#1.css")).toEqual({ path: "my css/b.png" });
	});

	it("ignores what loads no file of the page", () => {
		for (const reference of ["", "  ", "#x", "https://cdn.test/a.png", "data:image/png;base64,AA", "//cdn.test/a.png", "blob:x", "mailto:a@b.c"]) {
			expect(servedPath(reference), reference).toBeNull();
		}
	});

	it("skips what leaves the page's folder or the share host keeps", () => {
		for (const reference of ["../a.png", "a/../../b.png", "/abs.png", "\\\\abs.png"]) {
			expect(servedPath(reference), reference).toEqual({ skip: "outside" });
		}
		for (const reference of ["raw", "_ao/x.png", "~vt/x.png", "a%2F..%2F..%2Fb", "%E0%A4%A.png", "a%5Cb.png", "a%00.png"]) {
			expect(servedPath(reference), reference).toEqual({ skip: "unservable" });
		}
	});
});

describe("page names", () => {
	it("tells a page by extension", () => {
		expect([isSharePage("a.html"), isSharePage("A.HTM"), isSharePage("a.svg")]).toEqual([true, true, false]);
	});
});

describe("collectPageFiles", () => {
	let dataDir: string;
	let artifacts: string;

	beforeEach(async () => {
		dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ao-page-files-"));
		artifacts = path.join(dataDir, "artifacts", "sess-1");
		await fs.mkdir(path.join(artifacts, "docs", "images"), { recursive: true });
		await fs.writeFile(path.join(artifacts, "docs", "images", "a.png"), "a");
		await fs.writeFile(path.join(artifacts, "docs", "b.jpg"), "bb");
		await fs.writeFile(path.join(artifacts, "docs", "clip.mp4"), "video");
		await fs.writeFile(path.join(artifacts, "top.png"), "top");
		await fs.writeFile(path.join(dataDir, "secret.png"), "secret");
		await fs.symlink(path.join(dataDir, "secret.png"), path.join(artifacts, "docs", "link.png"));
	});

	afterEach(async () => {
		await fs.rm(dataDir, { recursive: true, force: true });
	});

	it("includes the files beside the page once each and says what it leaves out", async () => {
		const html = `<img src="images/a.png"><img src="./images/a.png"><img src="b.jpg"><img src="report.html">
<video src="clip.mp4" poster="b.jpg"></video><video src="take.mkv"></video><video src="theora.ogv"></video><video><source src="live.m3u8"></video><video src="live.mpd"></video><img src="../top.png"><img src="missing.png"><img src="link.png">
<img src="https://cdn.test/x.png"><img src="_ao/x.png">`;
		const { files, skipped } = await collectPageFiles(dataDir, "sess-1", "docs/report.html", html);
		expect(files.map((file) => [file.path, file.file.relativePath, file.file.size])).toEqual([
			["images/a.png", "docs/images/a.png", 1],
			["b.jpg", "docs/b.jpg", 2],
			["clip.mp4", "docs/clip.mp4", 5],
		]);
		expect(skipped).toEqual([
			{ reference: "take.mkv", reason: "video_format" },
			{ reference: "theora.ogv", reason: "video_format" },
			// A streaming playlist's segments are video the share host doesn't serve.
			{ reference: "live.m3u8", reason: "video_stream" },
			{ reference: "live.mpd", reason: "video_stream" },
			// Beside the page's folder: only a control plane that serves the page at its own path takes it.
			{ reference: "../top.png", reason: "cloud_outdated" },
			{ reference: "missing.png", reason: "missing", relativePath: "docs/missing.png" },
			{ reference: "link.png", reason: "outside" },
			// Looked up: which paths the share host keeps depends on the link's root, known once all are found.
			{ reference: "_ao/x.png", reason: "missing", relativePath: "docs/_ao/x.png" },
		]);
	});

	it("leaves out a file a symlink in the page's folder leads out of it to, without the control plane's say", async () => {
		await fs.symlink(path.join(artifacts, "top.png"), path.join(artifacts, "docs", "up.png"));
		await fs.symlink(path.join(artifacts, "docs", "b.jpg"), path.join(artifacts, "docs", "images", "same.jpg"));
		const { files, skipped } = await collectPageFiles(dataDir, "sess-1", "docs/report.html", `<img src="up.png"><img src="images/same.jpg">`);
		expect(files.map((file) => [file.path, file.file.relativePath])).toEqual([["images/same.jpg", "docs/b.jpg"]]);
		expect(skipped).toEqual([{ reference: "up.png", reason: "cloud_outdated" }]);
	});

	it("leaves out another file's SVG symbol, and keeps the page's own", async () => {
		await fs.writeFile(path.join(artifacts, "docs", "sprite.svg"), "<svg/>");
		const html = `<svg><use href="sprite.svg#mark"/><use xlink:href="sprite.svg#other"/><use href="#local"/></svg><img src="sprite.svg">`;
		const { files, skipped } = await collectPageFiles(dataDir, "sess-1", "docs/report.html", html);
		// The <img> still loads it as an image.
		expect(files.map((file) => file.path)).toEqual(["sprite.svg"]);
		expect(skipped).toEqual([{ reference: "sprite.svg#mark", reason: "svg_use" }]);
	});

	it("resolves a page at the top of the artifacts folder", async () => {
		const { files } = await collectPageFiles(dataDir, "sess-1", "page.html", `<img src="top.png"><img src="docs/b.jpg">`);
		expect(files.map((file) => file.file.relativePath)).toEqual(["top.png", "docs/b.jpg"]);
	});

	it("stops at the most files a link serves", async () => {
		const many = path.join(artifacts, "many");
		await fs.mkdir(many);
		for (let index = 0; index <= MAX_PAGE_FILES; index++) await fs.writeFile(path.join(many, `${index}.png`), "x");
		const html = Array.from({ length: MAX_PAGE_FILES + 1 }, (_, index) => `<img src="many/${index}.png">`).join("");
		const { files, skipped } = await collectPageFiles(dataDir, "sess-1", "page.html", html);
		expect(files).toHaveLength(MAX_PAGE_FILES);
		expect(skipped).toEqual([{ reference: `many/${MAX_PAGE_FILES}.png`, reason: "limit" }]);
	});

	it("asks about at most MAX_PAGE_LOOKUPS files, though none is found", async () => {
		const html = Array.from({ length: MAX_PAGE_LOOKUPS + 5 }, (_, index) => `<img src="gone/${index}.png">`).join("");
		let asked = 0;
		const { files, skipped } = await findPageFiles("page.html", html, async (): Promise<{ relativePath: string }> => {
			asked += 1;
			throw new CloudShareError("file_missing", "gone");
		});
		expect(asked).toBe(MAX_PAGE_LOOKUPS);
		expect(files).toEqual([]);
		expect(skipped.filter((skip) => skip.reason === "missing")).toHaveLength(MAX_PAGE_LOOKUPS);
		expect(skipped.filter((skip) => skip.reason === "limit")).toHaveLength(5);
	});

	it("stops looking files up once the most a link serves are found", async () => {
		const count = MAX_PAGE_FILES + 100;
		const html = Array.from({ length: count }, (_, index) => `<img src="${index}.png">`).join("");
		let lookups = 0;
		const { files, skipped } = await findPageFiles("page.html", html, async (relative) => {
			lookups++;
			await new Promise((resolve) => setTimeout(resolve, 0));
			return { relativePath: relative };
		});
		expect(files).toHaveLength(MAX_PAGE_FILES);
		expect(skipped).toHaveLength(count - MAX_PAGE_FILES);
		expect(skipped.every((skip) => skip.reason === "limit")).toBe(true);
		// At most the lookups already in flight when the last one resolved.
		expect(lookups).toBeLessThan(MAX_PAGE_FILES + 8);
	});
});

describe("findPageFiles following what the page's files use", () => {
	// A session's artifacts in memory: the page is site/index.html.
	const tree: Record<string, string> = {
		"site/css/site.css": `@import "theme.css"; .hero { background: url(../img/bg.png) } @font-face { src: url(fonts/a.woff2) }`,
		"site/css/theme.css": `.x { background: url(../img/bg.png) } .y { background: url(../../outside.png) }`,
		"site/css/fonts/a.woff2": "font",
		"site/img/bg.png": "png",
		"site/js/app.mjs": `import { u } from "./util.mjs"; import "./gone.mjs"; const rows = await fetch("data/rows.json");`,
		// A cycle: util imports app back.
		"site/js/util.mjs": `import "./app.mjs"; export const u = 1;`,
		"site/data/rows.json": "[]",
		"site/embed/chart.html": `<img src="chart.png"><script src="../js/app.mjs" type="module"></script>`,
		"site/embed/chart.png": "png",
		"site/about.html": `<a href="index.html">Home</a><img src="img/team.png">`,
		"site/img/team.png": "png",
		"site/report.zip": "zip",
	};
	const html = `<link rel="stylesheet" href="css/site.css"><script type="module" src="js/app.mjs"></script>
<iframe src="embed/chart.html"></iframe><a href="about.html">About</a><a href="report.zip">Download</a>`;
	const resolve = async (relative: string) => {
		if (!(relative in tree)) throw new CloudShareError("file_missing", "gone");
		return { relativePath: relative, size: tree[relative].length };
	};

	it("includes what stylesheets, scripts, frames and linked pages use, each once", async () => {
		const read = vi.fn(async (file: { relativePath: string }) => (file.relativePath in tree ? { text: tree[file.relativePath], fingerprint: `v:${file.relativePath}` } : null));
		const { files, skipped } = await findPageFiles("site/index.html", html, resolve, read);
		expect(files.map((file) => file.path)).toEqual([
			// A plain link to report.zip is left alone: only pages and files a link saves go along.
			"js/app.mjs", "css/site.css", "embed/chart.html", "about.html",
			"js/util.mjs",
			// A script's fetch() resolves from the page, not from js/.
			"data/rows.json",
			"css/theme.css", "img/bg.png", "css/fonts/a.woff2",
			"embed/chart.png", "img/team.png",
		]);
		expect(skipped).toEqual([
			{ reference: "js/app.mjs → ./gone.mjs", reason: "missing", relativePath: "site/js/gone.mjs" },
			// Beside the page's folder, in the session's artifacts: looked up, and missing there.
			{ reference: "css/theme.css → ../../outside.png", reason: "missing", relativePath: "outside.png" },
			// js/app.mjs runs in the framed page too, where its fetch("data/rows.json") asks for embed/data/rows.json.
			{ reference: "embed/chart.html → data/rows.json", reason: "missing", relativePath: "site/embed/data/rows.json" },
		]);
		// What was read carries the version read; what was not read carries none.
		expect(files.find((file) => file.path === "css/site.css")?.scannedFingerprint).toBe("v:site/css/site.css");
		expect(files.find((file) => file.path === "img/bg.png")?.scannedFingerprint).toBeUndefined();
		// Each stylesheet, script and page is read once, the cycle and the page's own link included; nothing else is read.
		expect(read.mock.calls.map(([file]) => file.relativePath).sort()).toEqual([
			"site/about.html", "site/css/site.css", "site/css/theme.css", "site/embed/chart.html", "site/js/app.mjs", "site/js/util.mjs",
		]);
	});

	it("resolves a framed page's bare imports through its own import map, and keeps each integrity a tag asks for", async () => {
		const frames: Record<string, string> = {
			"site/embed/chart.html": `<script type="importmap">{"imports":{"charts":"https://esm.sh/charts@2"}}</script><script type="module">import "charts";</script>`,
		};
		const page = `<script type="importmap">{"imports":{"charts":"https://esm.sh/charts@1"}}</script><iframe src="embed/chart.html"></iframe>
<script src="https://unpkg.com/a.js" integrity="sha384-A"></script><script src="https://unpkg.com/a.js" integrity="sha384-B"></script>`;
		const found = await findPageFiles("site/index.html", page, async (relative) => {
			if (!(relative in frames)) throw new CloudShareError("file_missing", "gone");
			return { relativePath: relative, size: frames[relative].length };
		}, async (file) => ({ text: frames[file.relativePath] }));
		expect(found.external.filter((used) => used.url.startsWith("https://esm.sh/"))).toEqual([
			expect.objectContaining({ written: "https://esm.sh/charts@2", url: "https://esm.sh/charts@2", in: "site/embed/chart.html", document: "site/embed/chart.html" }),
		]);
		expect(found.importMaps.get("site/embed/chart.html")).toEqual([{ key: "charts", value: "https://esm.sh/charts@2" }]);
		expect(found.external.filter((used) => used.url === "https://unpkg.com/a.js").map((used) => used.integrity)).toEqual(["sha384-A", "sha384-B"]);
	});

	it("includes the files an import map names, and what they import", async () => {
		const files: Record<string, string> = {
			"site/lib/helper.js": `import "./dep.js"; export const hi = 1;`,
			"site/lib/dep.js": "export {}",
		};
		const page = `<script type="importmap">{"imports": {"helper": "./lib/helper.js", "gone": "./lib/gone.js"}}</script>
<script type="module">import { hi } from "helper";</script>`;
		const found = await findPageFiles(
			"site/index.html",
			page,
			async (relative) => {
				if (!(relative in files)) throw new CloudShareError("file_missing", "gone");
				return { relativePath: relative, size: files[relative].length };
			},
			async (file) => (file.relativePath in files ? { text: files[file.relativePath] } : null),
		);
		expect(found.files.map((file) => file.path)).toEqual(["lib/helper.js", "lib/dep.js"]);
		// A mapped file that is not there is listed, as any other is.
		expect(found.skipped).toEqual([{ reference: "./lib/gone.js", reason: "missing", relativePath: "site/lib/gone.js" }]);
	});

	it("includes what a bare import loads through a prefix the import map gives a folder of the page's", async () => {
		const files: Record<string, string> = {
			"site/lib/utils/math.js": "export const add = (a, b) => a + b;",
			"site/framed/inner.html": `<script type="importmap">{"imports": {"u/": "../lib/utils/"}}</script><script type="module">import "u/math.js"; import "u/none.js";</script>`,
		};
		const page = `<script type="importmap">{"imports": {"utils/": "./lib/utils/", "cdn/": "https://esm.sh/x/"}}</script>
<script type="module">import { add } from "utils/math.js"; import "unmapped";</script><iframe src="framed/inner.html"></iframe>`;
		const found = await findPageFiles(
			"site/index.html",
			page,
			async (relative) => {
				if (!(relative in files)) throw new CloudShareError("file_missing", "gone");
				return { relativePath: relative, size: files[relative].length };
			},
			async (file) => (file.relativePath in files ? { text: files[file.relativePath] } : null),
		);
		// The framed page's map resolves from the framed page; a bare import no map gives a path is left alone.
		expect(found.files.map((file) => file.path)).toEqual(["lib/utils/math.js", "framed/inner.html"]);
		expect(found.skipped).toEqual([{ reference: "framed/inner.html → u/none.js", reason: "missing", relativePath: "site/lib/utils/none.js" }]);
	});

	it("reads only the page without a way to read its files", async () => {
		const { files } = await findPageFiles("site/index.html", html, resolve);
		expect(files.map((file) => file.path)).toEqual(["js/app.mjs", "css/site.css", "embed/chart.html", "about.html"]);
	});

	it("takes a script's fetch() paths from every page that loads it, reading it once", async () => {
		const pages: Record<string, string> = {
			"site/js/app.js": `fetch("data.json")`,
			"site/sub/page.html": `<script src="../js/app.js"></script>`,
			"site/data.json": "{}",
			"site/sub/data.json": "{}",
		};
		const read = vi.fn(async (file: { relativePath: string }) => ({ text: pages[file.relativePath] ?? "" }));
		const { files } = await findPageFiles(
			"site/index.html",
			`<script src="js/app.js"></script><a href="sub/page.html">Sub</a>`,
			async (relative) => {
				if (!(relative in pages)) throw new CloudShareError("file_missing", "gone");
				return { relativePath: relative, size: pages[relative].length };
			},
			read,
		);
		expect(files.map((file) => file.path)).toEqual(["js/app.js", "sub/page.html", "data.json", "sub/data.json"]);
		expect(read.mock.calls.filter(([file]) => file.relativePath === "site/js/app.js")).toHaveLength(1);
	});

	it("follows a shared script's imports from every page that loads it, so what they fetch is found for each", async () => {
		const pages: Record<string, string> = {
			"site/js/app.js": `import "./util.js";`,
			"site/js/util.js": `fetch("data.json")`,
			"site/sub/page.html": `<script type="module" src="../js/app.js"></script>`,
			"site/data.json": "{}",
			"site/sub/data.json": "{}",
		};
		const read = vi.fn(async (file: { relativePath: string }) => ({ text: pages[file.relativePath] ?? "" }));
		const { files } = await findPageFiles(
			"site/index.html",
			`<script type="module" src="js/app.js"></script><a href="sub/page.html">Sub</a>`,
			async (relative) => {
				if (!(relative in pages)) throw new CloudShareError("file_missing", "gone");
				return { relativePath: relative, size: pages[relative].length };
			},
			read,
		);
		expect(files.map((file) => file.path)).toEqual(expect.arrayContaining(["data.json", "sub/data.json"]));
		expect(read.mock.calls.filter(([file]) => file.relativePath === "site/js/util.js")).toHaveLength(1);
	});

	it("finds what one file served at two paths uses from each, reading it once", async () => {
		const pages: Record<string, string> = {
			"site/shared/theme.css": `.a { background: url(logo.png) }`,
			"site/desktop/logo.png": "png",
			"site/print/logo.png": "png",
		};
		const read = vi.fn(async (file: { relativePath: string }) => ({ text: pages[file.relativePath] ?? "", fingerprint: "v1" }));
		const { files } = await findPageFiles(
			"site/index.html",
			`<link rel="stylesheet" href="desktop/theme.css"><link rel="stylesheet" href="print/theme.css">`,
			async (relative) => {
				// Two symlinks to one stylesheet.
				if (relative.endsWith("/theme.css")) return { relativePath: "site/shared/theme.css", size: pages["site/shared/theme.css"].length };
				if (!(relative in pages)) throw new CloudShareError("file_missing", "gone");
				return { relativePath: relative, size: pages[relative].length };
			},
			read,
		);
		expect(files.map((file) => [file.path, file.scannedFingerprint])).toEqual([
			["desktop/theme.css", "v1"], ["print/theme.css", "v1"], ["desktop/logo.png", undefined], ["print/logo.png", undefined],
		]);
		expect(read).toHaveBeenCalledTimes(1);
	});

	it("still includes a file too large to read, without what it uses", async () => {
		const { files } = await findPageFiles("site/index.html", `<link rel="stylesheet" href="css/site.css">`, resolve, async () => null);
		expect(files[0].scannedFingerprint).toBeUndefined();
		expect(files.map((file) => file.path)).toEqual(["css/site.css"]);
	});

	it("sets room aside before reading, so reads at once stay within the budget, and reads the rest as room comes back", async () => {
		const count = Math.ceil(MAX_SCANNED_PAGE_FILES_BYTES / MAX_SCANNED_PAGE) + 4;
		const names = Array.from({ length: count }, (_, index) => `css/${index}.css`);
		let held = 0;
		let peak = 0;
		const read = vi.fn(async (_file: unknown, limit: number) => {
			held += limit;
			peak = Math.max(peak, held);
			await new Promise((resolve) => setTimeout(resolve, 1));
			held -= limit;
			// Empty: all the room it held comes back.
			return { text: "" };
		});
		const { files } = await findPageFiles(
			"site/index.html",
			names.map((name) => `<link rel="stylesheet" href="${name}">`).join(""),
			async (relative) => ({ relativePath: relative, size: MAX_SCANNED_PAGE }),
			read,
		);
		expect(files).toHaveLength(count);
		expect(peak).toBeLessThanOrEqual(MAX_SCANNED_PAGE_FILES_BYTES);
		expect(read).toHaveBeenCalledTimes(count);
	});

	it("reads a small stylesheet queued behind ones too large to read", async () => {
		const read = vi.fn(async (file: { relativePath: string }) => (file.relativePath.endsWith("small.css") ? { text: "a { background: url(a.png) }" } : null));
		const sizes: Record<string, number> = { "site/css/big1.css": MAX_SCANNED_PAGE + 1, "site/css/big2.css": MAX_SCANNED_PAGE + 1, "site/css/small.css": 30, "site/css/a.png": 3 };
		const { files } = await findPageFiles(
			"site/index.html",
			["big1", "big2", "small"].map((name) => `<link rel="stylesheet" href="css/${name}.css">`).join(""),
			async (relative) => ({ relativePath: relative, size: sizes[relative] ?? 1 }),
			read,
		);
		expect(files.map((file) => file.path)).toContain("css/a.png");
		// Too large to read: never asked for.
		expect(read.mock.calls.map(([file]) => file.relativePath)).toEqual(["site/css/small.css"]);
	});

	it("sets aside a file's own size, not the most one may be", async () => {
		const names = Array.from({ length: 40 }, (_, index) => `css/${index}.css`);
		const read = vi.fn(async () => ({ text: "a {}" }));
		await findPageFiles(
			"site/index.html",
			names.map((name) => `<link rel="stylesheet" href="${name}">`).join(""),
			async (relative) => ({ relativePath: relative, size: 4 }),
			read,
		);
		expect(read).toHaveBeenCalledTimes(40);
	});

	it("still includes a file gone since it was looked up, and fails on anything else", async () => {
		const page = `<link rel="stylesheet" href="css/site.css">`;
		const gone = await findPageFiles("site/index.html", page, resolve, async () => {
			throw new CloudShareError("file_missing", "gone");
		});
		expect(gone.files.map((file) => file.path)).toEqual(["css/site.css"]);
		await expect(findPageFiles("site/index.html", page, resolve, async () => {
			throw new Error("disk on fire");
		})).rejects.toThrow("disk on fire");
		// A host that stopped answering fails the publish, as it does when a file is looked up.
		await expect(findPageFiles("site/index.html", page, resolve, async () => {
			throw new CloudShareError("host_unavailable", "away", 429);
		})).rejects.toThrow("away");
	});

	it("reads a local file gone since it was looked up as missing, not as a failure", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ao-page-read-"));
		try {
			await fs.writeFile(path.join(dir, "site.css"), "a { }");
			const stat = await fs.stat(path.join(dir, "site.css"));
			const file = { realPath: path.join(dir, "site.css"), relativePath: "site.css", name: "site.css", size: stat.size, dev: stat.dev, ino: stat.ino } as Parameters<typeof readLocalPageFile>[0];
			expect(await readLocalPageFile(file)).toEqual({ text: "a { }", fingerprint: `${stat.size}:${Math.trunc(stat.mtimeMs)}` });
			await fs.rm(path.join(dir, "site.css"));
			await expect(readLocalPageFile(file)).rejects.toMatchObject({ code: "file_missing" });
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});

describe("findPageFiles beside the page's folder", () => {
	const tree: Record<string, string> = {
		"site/img/a.png": "png",
		"shared/theme.css": `.x { background: url(fonts/f.woff2) }`,
		"shared/fonts/f.woff2": "font",
		"shared/logo.png": "png",
		"_ao/x.png": "png",
		raw: "raw",
	};
	const resolve = async (relative: string) => {
		// A symlink in the page's folder that leads beside it.
		if (relative === "site/link.png") return { relativePath: "shared/logo.png" };
		if (!(relative in tree)) throw new CloudShareError("file_missing", "gone");
		return { relativePath: relative, size: tree[relative].length };
	};
	const read = async (file: { relativePath: string }) => ({ text: tree[file.relativePath] ?? "" });
	const html = `<img src="img/a.png"><link rel="stylesheet" href="../shared/theme.css">`;

	it("serves the page at its own path under the folder it shares with its files", async () => {
		const found = await findPageFiles("site/index.html", html, resolve, read, { outside: true });
		expect(found.entryPath).toBe("site/index.html");
		expect(found.files.map((file) => [file.path, file.referencedPath])).toEqual([
			["site/img/a.png", "site/img/a.png"],
			["shared/theme.css", "shared/theme.css"],
			["shared/fonts/f.woff2", "shared/fonts/f.woff2"],
		]);
		expect(found.skipped).toEqual([]);
		expect(found.outside).toEqual([
			{ referencedPath: "shared/theme.css", relativePath: "shared/theme.css" },
			{ referencedPath: "shared/fonts/f.woff2", relativePath: "shared/fonts/f.woff2" },
		]);
	});

	it("leaves files beside the folder out as needing a newer control plane, asking it once", async () => {
		const ask = vi.fn(async () => false);
		const found = await findPageFiles("site/index.html", `${html}<img src="../shared/logo.png">`, resolve, read, { outside: ask });
		expect(ask).toHaveBeenCalledTimes(1);
		expect(found.entryPath).toBeUndefined();
		expect(found.files.map((file) => file.path)).toEqual(["img/a.png"]);
		expect(found.skipped).toEqual([
			{ reference: "../shared/theme.css", reason: "cloud_outdated" },
			{ reference: "../shared/logo.png", reason: "cloud_outdated" },
		]);
		expect(found.outside).toEqual([]);
	});

	it("asks nothing when every file is in the page's folder", async () => {
		const ask = vi.fn(async () => true);
		const found = await findPageFiles("site/index.html", `<img src="img/a.png">`, resolve, read, { outside: ask });
		expect(ask).not.toHaveBeenCalled();
		expect(found.entryPath).toBeUndefined();
		expect(found.files.map((file) => file.path)).toEqual(["img/a.png"]);
	});

	it("includes a symlink in the folder that leads beside it at the path the page asks for", async () => {
		const found = await findPageFiles("site/index.html", `<img src="link.png">`, resolve, read, { outside: true });
		expect(found.entryPath).toBeUndefined();
		expect(found.files.map((file) => [file.path, file.file.relativePath])).toEqual([["link.png", "shared/logo.png"]]);
		expect(found.outside).toEqual([{ referencedPath: "site/link.png", relativePath: "shared/logo.png" }]);
	});

	it("never climbs above the session's artifacts, though a path back down looks the same", async () => {
		const found = await findPageFiles("site/index.html", `<img src="../../site/img/a.png"><img src="../../../x/../site/img/a.png">`, resolve, read, { outside: true });
		expect(found.files).toEqual([]);
		expect(found.skipped.map((skip) => skip.reason)).toEqual(["outside", "outside"]);
	});

	it("leaves out a file the share host keeps for itself once the paths are rebased", async () => {
		const found = await findPageFiles("site/index.html", `<img src="../_ao/x.png"><img src="../raw"><img src="../shared/logo.png">`, resolve, read, { outside: true });
		expect(found.entryPath).toBe("site/index.html");
		expect(found.files.map((file) => file.path)).toEqual(["shared/logo.png"]);
		expect(found.skipped).toEqual([
			{ reference: "../_ao/x.png", reason: "unservable" },
			{ reference: "../raw", reason: "unservable" },
		]);
	});

	it("serves the page from a wider root when it writes a file's path by climbing above its folder", async () => {
		const found = await findPageFiles("site/index.html", `<img src="../site/img/a.png">`, resolve, read, { outside: true });
		// The browser asks for /site/img/a.png from the page at /site/index.html.
		expect(found.entryPath).toBe("site/index.html");
		expect(found.files.map((file) => file.path)).toEqual(["site/img/a.png"]);
		// The same file written plainly needs no wider root.
		expect((await findPageFiles("site/index.html", `<img src="img/a.png">`, resolve, read, { outside: true })).entryPath).toBeUndefined();
	});

	it("leaves out a file written by climbing above the folder for a control plane that serves pages only at the root", async () => {
		const outside = vi.fn(async () => false);
		const found = await findPageFiles("site/index.html", `<img src="../site/img/a.png">`, resolve, read, { outside });
		expect(found.entryPath).toBeUndefined();
		expect(found.files).toEqual([]);
		expect(found.skipped).toEqual([{ reference: "../site/img/a.png", reason: "cloud_outdated" }]);
		expect(outside).toHaveBeenCalledTimes(1);
	});

	it("does not count a path the link cannot serve against the most files it takes", async () => {
		const reserved = Array.from({ length: MAX_PAGE_FILES + 8 }, (_, index) => `_ao/${index}.png`);
		const found = await findPageFiles("index.html", [...reserved, "photo.png"].map((name) => `<img src="${name}">`).join(""), async (relative) => ({ relativePath: relative }));
		expect(found.files.map((file) => file.path)).toEqual(["photo.png"]);
		expect(found.skipped.filter((skip) => skip.reason === "unservable")).toHaveLength(reserved.length);
	});

	it("keeps a page the link cannot serve at its own path at the root, with its folder's files", async () => {
		const pages: Record<string, string> = { "~drafts/a.png": "png", "shared/logo.png": "png" };
		const found = await findPageFiles("~drafts/index.html", `<img src="a.png"><img src="../shared/logo.png">`, async (relative) => {
			if (!(relative in pages)) throw new CloudShareError("file_missing", "gone");
			return { relativePath: relative };
		}, undefined, { outside: true });
		expect(found.entryPath).toBeUndefined();
		expect(found.files.map((file) => file.path)).toEqual(["a.png"]);
		expect(found.skipped).toEqual([{ reference: "../shared/logo.png", reason: "unservable" }]);
	});
});

describe("findPageFiles with the files the page's links save", () => {
	const tree: Record<string, string> = {
		"site/data.csv": "a,b",
		"site/img/chart.png": "png",
		"site/report.pdf": "pdf",
		"site/about.html": `<a href="data.csv" download="From about.csv">CSV</a><a href="files/notes.txt" download>Notes</a>`,
		"site/files/notes.txt": "notes",
	};
	const resolve = async (relative: string) => {
		if (!(relative in tree)) throw new CloudShareError("file_missing", "gone");
		return { relativePath: relative, size: tree[relative].length };
	};
	const read = async (file: { relativePath: string }) => (file.relativePath in tree ? { text: tree[file.relativePath] } : null);

	it("names each file a link saves by the first name the page gives it, wherever else it is used", async () => {
		const html = `<img src="img/chart.png"><a href="img/chart.png" download="Chart.png">Save chart</a>
<a href="data.csv?v=2" download="Q3/data.csv">CSV</a><a href="data.csv" download="Other.csv">Again</a>
<a href="report.pdf">Report</a><a href="about.html">About</a><a href="gone.zip" download>Gone</a><a href="files/" download>Folder</a><a href="notes/">Plain folder</a>`;
		const found = await findPageFiles("site/index.html", html, resolve, read);
		const names = Object.fromEntries(found.files.map((file) => [file.path, file.downloadName]));
		expect(names).toEqual({
			// An image the page shows and also saves keeps showing: browsers ignore the name for an <img>.
			"img/chart.png": "Chart.png",
			// The query names the same file; the first name, made one file name, wins.
			"data.csv": "Q3_data.csv",
			// A plain link brings along a page, which opens. report.pdf, linked the same way, stays behind.
			"about.html": undefined,
			// A linked page's own download links count too.
			"files/notes.txt": "notes.txt",
		});
		expect(found.skipped).toEqual([
			{ reference: "gone.zip", reason: "missing", relativePath: "site/gone.zip" },
			// A folder can't be saved; a plain link to one is left alone, as any plain link to a file that isn't a page.
			{ reference: "files/", reason: "unservable" },
		]);
	});
});
