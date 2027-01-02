// @vitest-environment node
import { createHash } from "node:crypto";
import { promises as fs, readFileSync } from "node:fs";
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
	MAX_BARE_GUESSES,
	MAX_PAGE_LOOKUPS,
	MAX_SCRIPT_GUESSES,
	pageFileReferences,
	pageImportMap,
	readLocalPageFile,
	resolveImport,
	scriptBuiltReferences,
	scriptReferences,
	servedPath,
	stylesheetReferences,
	maskedSource,
	MAX_SCANNED_PAGE_FILES_BYTES,
} from "./cloud-share-page-files";

const SHARED_CASES = JSON.parse(readFileSync(path.resolve(__dirname, "../../../backend/pkg/sharepage/testdata/script_guesses.json"), "utf8")) as Array<{ name: string; js: string; guesses: string[]; loads: string[] }>;

describe("pageFileReferences", () => {
	it("takes a script's src only for a type a browser runs, or one a library on the page fetches", () => {
		const html = `<script src="app.js"></script><script type="module" src="mod.js"></script><script type="text/plain" src="customers.csv"></script><script type="application/json" src="data.json"></script><script type="text/babel" src="App.jsx"></script>`;
		expect(pageFileReferences(html).map((reference) => reference.url)).toEqual(["app.js", "mod.js", "App.jsx"]);
	});
	it("reads only the script blocks a browser runs", () => {
		const html = `<script>fetch("plain.json")</script>
<script type="module">import "./mod.js"</script>
<script type=" Text/JavaScript ">fetch("typed.json")</script>
<script language="JavaScript">fetch("language.json")</script>
<script type="text/plain">fetch("secret.csv")</script>
<script type="text/template"><img src="x"> fetch("template.json")</script>
<script type="application/json">{"file": "fetch('data.json')"}</script>
<script type="text/javascript; charset=utf-8">fetch("params.json")</script>
<script language="vbscript">fetch("vb.json")</script>`;
		expect(pageFileReferences(html).map((reference) => reference.url)).toEqual(["plain.json", "./mod.js", "typed.json", "language.json"]);
	});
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
			"favicon.png", "bg.jpg", "img/a.webp", "photos/team.jpg", "photos/team-2x.jpg", "photos/team-3x.jpg",
			"wide.avif", "narrow.png", "clip.mp4", "clip-poster.png", "clip.webm", "subs.vtt", "sound.mp3",
			"icon.svg", "sprite.svg#x", "old.gif", "cell.png", "a&b.png",
		]);
		// Only the <use> is marked: a sandboxed page cannot load another file's symbol.
		expect(pageFileReferences(html).filter((reference) => reference.svgUse).map((reference) => reference.url)).toEqual(["sprite.svg#x"]);
	});

	it("skips comments and markup a script's strings hold", () => {
		const html = `<!-- <img src="hidden.png"> --><script>const s = '<img src="script.png">';</script><img src="shown.png">`;
		// Markup a script holds may still reach the page (innerHTML): its names are only guessed, kept when the file is there.
		expect(pageFileReferences(html)).toEqual([{ url: "shown.png" }, { url: "script.png", fromDocument: true, guessed: true }]);
	});

	it("skips comments that end with --!> or run to the end of the page", () => {
		const html = `<img src="live.png"><!-- <img src="draft.png"> --!><img alt="a <!-- b" src="quoted.png"><!--><img src="empty.png"><!-- <img src="missing.png">`;
		expect(pageFileReferences(html).map((reference) => reference.url)).toEqual(["live.png", "quoted.png", "empty.png"]);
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
	it("follows a link only to a page, with or without a download attribute", () => {
		const html = `<a href="data.csv" download="Q3 data.csv">CSV</a><a href="report.pdf#page=3">PDF</a><a download href="bundle.zip">Zip</a>
<area href="map.png" download=""><a href="notes.md">Notes</a><a href="files/">Folder</a><a href="docs/Guide.HTM#top" download>Guide</a>
<a href="https://x.test/file.zip" download>Away</a><a href="//cdn.test/a.zip">Away</a><a href="mailto:a@b.test">Mail</a><a href="javascript:void(0)">JS</a>
<a href="#top">Top</a><a href="?tab=2">Tab</a><a>Anchor</a><a href="">Here</a>`;
		// A plain link to a file that isn't a page is left alone: sharing a page never publishes notes.md or data.csv beside it.
		expect(pageFileReferences(html)).toEqual([{ url: "docs/Guide.HTM#top" }]);
	});
});

describe("importMapFiles", () => {
	it("is nothing for a map that is not JSON or names no paths", () => {
		expect(importMapFiles("{ not json")).toEqual([]);
		expect(importMapFiles(`{"imports": {"a": 1, "b": "https://x.test/b.js"}}`)).toEqual([]);
		expect(importMapFiles("[]")).toEqual([]);
	});

	it("is nothing for a map a browser ignores: its imports, its scopes or a scope an array", () => {
		expect(importMapFiles(`{"imports": ["./private.json"]}`)).toEqual([]);
		expect(importMapFiles(`{"imports": {"a": "./a.js"}, "scopes": []}`)).toEqual([]);
		expect(importMapFiles(`{"scopes": {"./x/": ["./private.json"]}}`)).toEqual([]);
		expect(pageImportMap(`<script type="importmap">{"imports": {"a": "https://x.test/a.js"}, "scopes": {"./x/": []}}</script>`)).toBeUndefined();
	});

	it("lists each of many paths once, in time in step with the map", () => {
		const imports = Object.fromEntries(Array.from({ length: 50000 }, (_, index) => [`m${index}`, `./m/${index % 40000}.js`]));
		const started = performance.now();
		const files = importMapFiles(JSON.stringify({ imports }));
		expect(performance.now() - started).toBeLessThan(500);
		expect(files).toHaveLength(40000);
		expect(files.slice(0, 2)).toEqual(["./m/0.js", "./m/1.js"]);
	});
});

describe("resolveImport", () => {
	it("refuses a specifier that climbs out of the folder its prefix maps to", () => {
		const map = [{ key: "utils/", value: "./lib/utils/" }];
		expect(resolveImport(map, "utils/math.js")).toEqual({ url: "./lib/utils/math.js", value: "./lib/utils/", prefix: true });
		for (const specifier of ["utils/../private.js", "utils/%2e%2e/private.js", "utils/a/../../private.js", "utils/..\\private.js"]) {
			expect(resolveImport(map, specifier), specifier).toBeUndefined();
		}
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

	it("finds an @import string with a comment before it", () => {
		const css = `@import /* t */ "theme.css"; @import/**/'b.css'; .a::before { content: /* x */ "url(c.png)" }`;
		expect(stylesheetReferences(css).map((reference) => reference.url)).toEqual(["theme.css", "b.css"]);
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
		expect(urls(String.raw`const r = x.test(y) ? /a\/b/g : 1; import b from "./b.js";`)).toEqual(["./b.js"]);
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
			// A plain link to report.zip is left alone: a link brings along only a page.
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
		const read = vi.fn(async () => null);
		const large = async (relative: string) => ({ relativePath: relative, size: MAX_SCANNED_PAGE + 1 });
		const { files } = await findPageFiles("site/index.html", `<link rel="stylesheet" href="css/site.css">`, large, read);
		expect(read).not.toHaveBeenCalled();
		expect(files[0].scannedFingerprint).toBeUndefined();
		expect(files.map((file) => file.path)).toEqual(["css/site.css"]);
	});

	it("marks a file that grew past its size since it was looked up as read at no version", async () => {
		const { files } = await findPageFiles("site/index.html", `<link rel="stylesheet" href="css/site.css">`, resolve, async () => null);
		// No copy matches "", so the publish offers the page again, to read what the file uses now.
		expect(files[0].scannedFingerprint).toBe("");
		expect(files.map((file) => file.path)).toEqual(["css/site.css"]);
	});

	it("stops looking files up once its signal is aborted", async () => {
		const controller = new AbortController();
		const looked: string[] = [];
		const html = Array.from({ length: 50 }, (_, index) => `<img src="img/${index}.png">`).join("");
		await findPageFiles("site/index.html", html, async (relative) => {
			looked.push(relative);
			if (looked.length === 3) controller.abort();
			return { relativePath: relative, size: 1 };
		}, undefined, { signal: controller.signal });
		expect(looked.length).toBeLessThan(12);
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
		const held: Array<() => void> = [];
		const read = vi.fn(async () => {
			await new Promise<void>((resolve) => held.push(resolve));
			return { text: "a {}" };
		});
		const done = findPageFiles(
			"site/index.html",
			names.map((name) => `<link rel="stylesheet" href="${name}">`).join(""),
			async (relative) => ({ relativePath: relative, size: 4 }),
			read,
		);
		// Room for the most a file may be would let two read at once; a small file's own size lets more.
		await vi.waitFor(() => expect(held.length).toBeGreaterThan(2));
		const releasing = setInterval(() => held.splice(0).forEach((resolve) => resolve()), 1);
		await done.finally(() => clearInterval(releasing));
		expect(read).toHaveBeenCalledTimes(40);
	});

	it("starts no read waiting for room once its signal is aborted", async () => {
		const controller = new AbortController();
		const held: Array<() => void> = [];
		const read = vi.fn(async () => {
			await new Promise<void>((resolve) => held.push(resolve));
			return { text: "" };
		});
		const done = findPageFiles(
			"site/index.html",
			Array.from({ length: 8 }, (_, index) => `<link rel="stylesheet" href="css/${index}.css">`).join(""),
			async (relative) => ({ relativePath: relative, size: MAX_SCANNED_PAGE }),
			read,
			{ signal: controller.signal },
		);
		await vi.waitFor(() => expect(held).toHaveLength(2));
		controller.abort();
		held.splice(0).forEach((resolve) => resolve());
		await done;
		expect(read).toHaveBeenCalledTimes(2);
	});

	it("fails only once every read running has settled, starting none after the failure", async () => {
		const held: Array<() => void> = [];
		let calls = 0;
		const read = vi.fn(async () => {
			calls += 1;
			if (calls === 2) throw new Error("disk on fire");
			await new Promise<void>((resolve) => held.push(resolve));
			return { text: "" };
		});
		let settled = false;
		const outcome = findPageFiles(
			"site/index.html",
			Array.from({ length: 8 }, (_, index) => `<link rel="stylesheet" href="css/${index}.css">`).join(""),
			async (relative) => ({ relativePath: relative, size: MAX_SCANNED_PAGE }),
			read,
		).then(() => "done", (error: Error) => error.message).finally(() => {
			settled = true;
		});
		await vi.waitFor(() => expect(held).toHaveLength(1));
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(settled).toBe(false);
		held.splice(0).forEach((resolve) => resolve());
		expect(await outcome).toBe("disk on fire");
		expect(read).toHaveBeenCalledTimes(2);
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
			expect(await readLocalPageFile(file)).toEqual({ text: "a { }", fingerprint: `${stat.size}:${Math.trunc(stat.mtimeMs)}`, sha256: createHash("sha256").update("a { }").digest("hex") });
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

describe("findPageFiles with the page's links", () => {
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

	it("includes a page a link opens, and no other file a link opens, on the page or a linked page", async () => {
		const html = `<img src="img/chart.png"><a href="img/chart.png" download="Chart.png">Save chart</a>
<a href="data.csv?v=2" download="Q3/data.csv">CSV</a><a href="data.csv" download="Other.csv">Again</a>
<a href="report.pdf">Report</a><a href="about.html">About</a><a href="gone.zip" download>Gone</a><a href="files/">Folder</a>`;
		const found = await findPageFiles("site/index.html", html, resolve, read);
		// The image goes because the page shows it; data.csv, report.pdf, gone.zip, the folder and
		// about.html's own link to files/notes.txt are plain links to files that aren't pages.
		expect(found.files.map((file) => file.path).sort()).toEqual(["about.html", "img/chart.png"]);
		expect(found.files.some((file) => "downloadName" in file)).toBe(false);
		expect(found.skipped).toEqual([]);
	});
});

describe("pageFileReferences reading markup as a browser does", () => {
	const urls = (html: string) => pageFileReferences(html).map((reference) => reference.url);

	it("finds no markup a text element or an attribute's value holds, and keeps the page's order", () => {
		expect(urls(`<textarea><script>fetch("private.json")</script></textarea><img src="shown.png">`)).toEqual(["shown.png"]);
		expect(urls(`<div title="<script>fetch('a.json')</script>"><img src="shown.png">`)).toEqual(["shown.png"]);
		expect(urls(`<textarea><img src=t.png></TEXTAREA><title><img src=u.png></title><xmp><img src=v.png></xmp><noembed><img src=w.png></noembed>`)).toEqual([]);
		expect(urls(`<img src=first><style>x{background:url(second)}</style>`)).toEqual(["first", "second"]);
		// An import map a text element holds is no import map.
		expect(pageImportMap(`<textarea><script type="importmap">{"imports":{"a":"https://x.test/a.js"}}</script></textarea>`)).toBeUndefined();
	});

	it("reads a page that never closes a tag or comment in time in step with its size", () => {
		for (const html of ["<a ".repeat(80000), "<script>".repeat(40000), "<!--".repeat(40000), `<img src="x${"<img src=".repeat(40000)}`]) {
			const started = performance.now();
			pageFileReferences(html);
			pageImportMap(html);
			expect(performance.now() - started, html.slice(0, 12)).toBeLessThan(500);
		}
	});

	it("lists every reference of a page that names hundreds of thousands", () => {
		expect(pageFileReferences(`<script>${"fetch('a.json');".repeat(200000)}</script>`)).toHaveLength(200000);
	});
});

describe("scriptReferences reading code as a browser does", () => {
	const urls = (js: string) => scriptReferences(js).map((reference) => reference.url);

	it("tells a regular expression after a condition from a division by a name", () => {
		expect(urls(`if (ok) /fetch("private.json")/.test(s); while (x) /fetch("b.json")/g.exec(s);`)).toEqual([]);
		expect(urls(`const of = 4; r = of / 2; fetch("data.json"); r = of / 2;`)).toEqual(["data.json"]);
		expect(urls(`for (const x of /fetch("c.json")/.exec(s)) {} fetch("d.json")`)).toEqual(["d.json"]);
		// A call's parentheses hold no condition: a "/" after them divides.
		expect(urls(`const half = f(x) / 2; fetch("e.json"); const r = g(y) / 3;`)).toEqual(["e.json"]);
	});

	it("finds only the browser's fetch, not another object's method", () => {
		expect(urls(`c.fetch("private.json"); api . fetch("b.json"); $fetch("c.json"); x.window.fetch("x.json");
window.fetch("w.json"); self . fetch("s.json"); globalThis.fetch("g.json"); fetch("f.json")`)).toEqual(["w.json", "s.json", "g.json", "f.json"]);
	});

	it("reads a string's escapes as the browser does, and a comment in a template's ${} as a comment", () => {
		expect(urls(String.raw`fetch("data\u002ejson"); fetch('a\x2fb.json'); fetch("c\u{2e}json"); import "./d\.js";`)).toEqual(["data.json", "a/b.json", "c.json", "./d.js"]);
		expect(urls("const t = `${/* } */ fetch(\"data.json\")}`;")).toEqual(["data.json"]);
	});

	it("reads a regular expression in a template's ${} as one, so its quote or brace hides nothing after it", () => {
		expect(urls("const a = `${s.replace(/'/g, \"\\\\'\")}`;\nfetch(\"after.json\");")).toEqual(["after.json"]);
		expect(urls("const a = `${s.replace(/\\{/g, \"\")}`;\nfetch(\"brace.json\");")).toEqual(["brace.json"]);
		expect(urls("const t = `${/}/.test(v) ? fetch(\"data.json\") : \"\"}`;")).toEqual(["data.json"]);
		// A division is still a division.
		expect(urls("const t = `${a / b}${'}'}`; fetch(\"div.json\"); const u = `${c / d / e}`;")).toEqual(["div.json"]);
	});

	it("reads a \"/\" after a postfix increment or decrement as a division", () => {
		expect(urls("const s = `${n++ / 2}`; fetch(\"data.json\");")).toEqual(["data.json"]);
		expect(urls("const t = `${a[i]-- / 2}`; fetch(\"b.json\");")).toEqual(["b.json"]);
		expect(urls(`const u = x++ / 2; fetch("c.json"); const v = u / 2;`)).toEqual(["c.json"]);
		// A prefix one still starts a regular expression.
		expect(urls(`n = ++/fetch("d.json")/.lastIndex;`)).toEqual([]);
		// So does one a line break parts from the name before it: the browser reads it as prefix.
		expect(urls(`let n = 0; n\n++/fetch("e.json")/.lastIndex;`)).toEqual([]);
	});

	it("finds only a dynamic import, not a method or name that ends in import", () => {
		expect(urls(`loader.import("./a.js"); System . import("./b.js"); $import("./c.js"); my_import("./d.js");
import("./e.js"); x = import ("./f.js"); await import("./g.js"); p = {...import("./h.js")}; q = [... import("./i.js")];`)).toEqual(["./e.js", "./f.js", "./g.js", "./h.js", "./i.js"]);
	});

	it("reads a call with a space before its parenthesis", () => {
		expect(urls(`fetch ("a.json"); import ("./b.js"); new URL ("c.png", import.meta.url);`)).toEqual(["a.json", "./b.js", "c.png"]);
	});

	it("reads templates nested past any real script's depth without running out of stack", () => {
		const deep = "`${".repeat(10000) + "x" + "}`".repeat(10000);
		const started = performance.now();
		expect(() => scriptReferences(`${deep}; fetch("after.json")`)).not.toThrow();
		expect(maskedSource(deep, "js")).toHaveLength(deep.length);
		expect(performance.now() - started).toBeLessThan(500);
	});

	it("reads many export lines in time in step with the script", () => {
		const js = Array.from({ length: 20000 }, (_, index) => `export { b${index} }\n`).join("") + `import "./last.js";`;
		const started = performance.now();
		expect(scriptReferences(js)).toEqual([{ url: "./last.js" }]);
		expect(performance.now() - started).toBeLessThan(500);
	});
});

describe("findPageFiles leaving out what the shared page never asks for", () => {
	const fromTree = (tree: Record<string, string>) => ({
		resolve: async (relative: string) => {
			if (!(relative in tree)) throw new CloudShareError("file_missing", "gone");
			return { relativePath: relative, size: tree[relative].length };
		},
		read: async (file: { relativePath: string }) => ({ text: tree[file.relativePath] ?? "" }),
	});
	const anything = async (relative: string) => ({ relativePath: relative });

	it("leaves out what only a file the link cannot serve names, and never reads one no root can serve", async () => {
		const tree: Record<string, string> = {
			"_ao/app.js": `fetch("fixture.json")`,
			"_ao/details.html": `<img src="../secret.png">`,
			"_ao/theme.css": `.a { background: url(../site/private.png) }`,
			"fixture.json": "{}",
			"secret.png": "png",
			"site/_ao/app.js": `import "https://esm.sh/x@1"; fetch("data.json");`,
			"site/data.json": "{}",
			"site/private.png": "png",
		};
		const { resolve } = fromTree(tree);
		const read = vi.fn(fromTree(tree).read);
		const atRoot = await findPageFiles("index.html", `<script src="_ao/app.js"></script><iframe src="_ao/details.html"></iframe>`, resolve, read);
		expect(atRoot.files).toEqual([]);
		expect(atRoot.skipped).toEqual([{ reference: "_ao/app.js", reason: "unservable" }, { reference: "_ao/details.html", reason: "unservable" }]);
		const beside = await findPageFiles("site/index.html", `<link rel="stylesheet" href="../_ao/theme.css">`, resolve, read, { outside: true });
		expect(beside.files).toEqual([]);
		expect(beside.skipped).toEqual([{ reference: "../_ao/theme.css", reason: "unservable" }]);
		expect(read).not.toHaveBeenCalled();
		// Servable from a wider root, so read, but the link's root is the page's folder: what it fetches is left out with it.
		const inFolder = await findPageFiles("site/index.html", `<script src="_ao/app.js"></script>`, resolve, read, { outside: true });
		expect(inFolder.files).toEqual([]);
		expect(inFolder.skipped).toEqual([{ reference: "_ao/app.js", reason: "unservable" }]);
		expect(inFolder.external).toEqual([]);
	});

	it("does not count a path beside the folder that no root can serve against the most files it takes", async () => {
		const reserved = Array.from({ length: MAX_PAGE_FILES + 10 }, (_, index) => `../_ao/${index}.png`);
		const found = await findPageFiles("site/index.html", [...reserved, "photo.png"].map((name) => `<img src="${name}">`).join(""), anything, undefined, { outside: true });
		expect(found.entryPath).toBeUndefined();
		expect(found.files.map((file) => file.path)).toEqual(["photo.png"]);
		expect(found.skipped.filter((skip) => skip.reason === "unservable")).toHaveLength(reserved.length);
	});

	it("marks a file gone since it was looked up as read at no version", async () => {
		const { files } = await findPageFiles("site/index.html", `<link rel="stylesheet" href="css/site.css">`, async (relative) => ({ relativePath: relative, size: 4 }), async () => {
			throw new CloudShareError("file_missing", "gone");
		});
		expect(files.map((file) => [file.path, file.scannedFingerprint])).toEqual([["css/site.css", ""]]);
	});

	it("keeps a library a shared script imports for each page it runs in", async () => {
		const map = `<script type="importmap">{"imports":{"lib":"https://esm.sh/lib@1"}}</script>`;
		const { resolve, read } = fromTree({ "site/js/app.js": `import "lib";`, "site/embed/frame.html": `${map}<script type="module" src="../js/app.js"></script>` });
		const found = await findPageFiles("site/index.html", `${map}<script type="module" src="js/app.js"></script><iframe src="embed/frame.html"></iframe>`, resolve, read);
		expect(found.external.filter((used) => used.url === "https://esm.sh/lib@1").map((used) => used.document)).toEqual(["site/index.html", "site/embed/frame.html"]);
	});

	it("resolves a bare import through the page's whole import map, a path of its own under a CDN's prefix included", async () => {
		const { resolve, read } = fromTree({ "site/vendor/local/a.js": "export {}", "site/exact.js": "export {}" });
		const page = `<script type="importmap">{"imports":{"lib/":"https://esm.sh/lib/","lib/local/":"./vendor/local/","lib/exact.js":"./exact.js","utils/":"./lib/utils/"}}</script>
<script type="module">import "lib/local/a.js"; import "lib/exact.js"; import "lib/remote.js"; import "utils/../private.js";</script>`;
		const found = await findPageFiles("site/index.html", page, resolve, read);
		expect(found.files.map((file) => file.path)).toEqual(["exact.js", "vendor/local/a.js"]);
		expect(found.external.map((used) => used.url)).toEqual(["https://esm.sh/lib/remote.js"]);
		expect(found.skipped).toEqual([]);
	});

	it("resolves a module's bare import through the import map scope that holds it", async () => {
		const { resolve, read } = fromTree({
			"site/js/app.js": `import "ui/button.js"; import "lib/x.js"; import "other"; import "cdn/a.js";`,
			"site/js/ui/button.js": "export {}",
			"site/top/x.js": "export {}",
			"site/scoped/x.js": "export {}",
		});
		const page = `<script type="importmap">{"imports":{"lib/":"./top/","other":"https://esm.sh/other@1","cdn/":"https://esm.sh/cdn@1/"},
"scopes":{"./js/":{"ui/":"./js/ui/","other":"https://esm.sh/other@2","cdn/":"https://esm.sh/cdn@2/"},"./js/app.js":{"lib/":"./scoped/"},"./elsewhere/":{"ui/":"./nowhere/"}}}</script>
<script type="module" src="js/app.js"></script><script type="module">import "ui/button.js"; import "lib/x.js"; import "other";</script>`;
		const found = await findPageFiles("site/index.html", page, resolve, read);
		// The page's own module is in no scope: its "ui/" import goes through no entry, and its "lib/" through the imports.
		// app.js's most specific scope maps "lib/", and the next one "ui/".
		expect(found.files.map((file) => file.path)).toEqual(["js/app.js", "top/x.js", "js/ui/button.js", "scoped/x.js"]);
		// The scope's own entry on another site, as the browser loads it, written where the page's map has it.
		expect(found.external.map(({ written, url, in: inFile, namedBy }) => ({ written, url, in: inFile, namedBy }))).toEqual([
			{ written: "https://esm.sh/other@1", url: "https://esm.sh/other@1", in: "site/index.html", namedBy: "site/index.html" },
			{ written: "https://esm.sh/other@2", url: "https://esm.sh/other@2", in: "site/index.html", namedBy: "site/js/app.js" },
		]);
		// A scope's prefix on another site is not copied: the copy's folder would not hold every file it maps.
		expect(found.skipped).toEqual([{ reference: "js/app.js → cdn/a.js", reason: "library_host" }]);
	});

	it("does not follow a script fetched by new URL(), unless something also runs it", async () => {
		const { resolve, read } = fromTree({
			"site/js/app.js": `fetch(new URL("./sample.js", import.meta.url)).then((r) => r.text());`,
			"site/js/sample.js": `import "./demo.js";`,
			"site/js/demo.js": "export {}",
			"site/js/both.js": `fetch(new URL("./sample.js", import.meta.url)); new Worker(new URL("./sample.js", import.meta.url), { type: "module" });`,
		});
		const inline = await findPageFiles("site/index.html", `<script type="module">fetch(new URL("./js/sample.js", import.meta.url));</script>`, resolve, read);
		expect(inline.files.map((file) => file.path)).toEqual(["js/sample.js"]);
		const fetched = await findPageFiles("site/index.html", `<script type="module" src="js/app.js"></script>`, resolve, read);
		expect(fetched.files.map((file) => file.path)).toEqual(["js/app.js", "js/sample.js"]);
		const run = await findPageFiles("site/index.html", `<script type="module" src="js/both.js"></script>`, resolve, read);
		expect(run.files.map((file) => file.path)).toEqual(["js/both.js", "js/sample.js", "js/demo.js"]);
	});

	it("stops a bare import at an import map entry that blocks it, falling back only when nothing matches", async () => {
		const { resolve, read } = fromTree({
			"site/js/app.js": `import "lib/x.js"; import "lib/y.js"; import "lib/z/q.js"; import "lib/w.js"; import "u/../v.js";`,
			"site/vendor/x.js": "export {}",
			"site/vendor/y.js": "export {}",
			"site/vendor/z/q.js": "export {}",
			"site/vendor/w.js": "export {}",
		});
		const page = `<script type="importmap">{"imports":{"lib/":"./vendor/","u/../v.js":"https://esm.sh/v@1"},
"scopes":{"./js/":{"lib/x.js":null,"lib/y.js":5,"lib/z/":"./notfolder","u/":"./u/"}}}</script><script type="module" src="js/app.js"></script>`;
		const found = await findPageFiles("site/index.html", page, resolve, read);
		expect(found.files.map((file) => file.path)).toEqual(["js/app.js", "vendor/w.js"]);
		expect(found.skipped).toEqual([]);
		// A climb out of the scope's prefix is blocked too, not left to the imports' own entry for it.
		expect(found.external).toEqual([]);
	});

	it("includes what a shared script fetches for a page left out only with that page", async () => {
		const { resolve, read } = fromTree({
			"site/js/app.js": `fetch("data.json"); import "lib";`,
			"site/sub/doc.html": `<script type="importmap">{"imports":{"lib":"./lib.js"}}</script><script type="module" src="../js/app.js"></script>`,
			"site/data.json": "{}",
			"site/sub/data.json": "{}",
			"site/sub/lib.js": "export {}",
		});
		const outside = vi.fn(async () => false);
		const found = await findPageFiles("site/index.html", `<script type="module" src="js/app.js"></script><a href="../site/sub/doc.html">Doc</a>`, resolve, read, { outside });
		expect(found.files.map((file) => file.path)).toEqual(["js/app.js", "data.json"]);
		expect(found.skipped).toEqual([{ reference: "../site/sub/doc.html", reason: "cloud_outdated" }]);
	});

	it("includes a file a script only fetches without reading what it names, unless a page also runs it", async () => {
		const tree = { "site/example.js": `import "./demo.js";`, "site/demo.js": "export {}", "site/sample.css": ".a { background: url(a.png) }", "site/a.png": "png" };
		const { resolve } = fromTree(tree);
		const read = vi.fn(fromTree(tree).read);
		const fetched = await findPageFiles("site/index.html", `<script>fetch("example.js").then((r) => r.text()); fetch("sample.css");</script>`, resolve, read);
		expect(fetched.files.map((file) => file.path)).toEqual(["example.js", "sample.css"]);
		expect(read).not.toHaveBeenCalled();
		// A framed page runs it, found after the fetch: what it imports goes too.
		const both = { ...tree, "site/frame.html": `<script type="module" src="example.js"></script>` };
		const run = await findPageFiles("site/index.html", `<script>fetch("example.js")</script><iframe src="frame.html"></iframe>`, fromTree(both).resolve, fromTree(both).read);
		expect(run.files.map((file) => file.path)).toEqual(["example.js", "frame.html", "demo.js"]);
	});

	it("leaves out what a script loads when only a page left out runs it, though the page fetches it", async () => {
		const { resolve, read } = fromTree({
			"site/app.js": `import "./demo.js"; import "https://esm.sh/lib@1"; fetch("data.json");`,
			"site/demo.js": "export {}",
			"site/sub/doc.html": `<script type="module" src="../app.js"></script>`,
			"site/sub/data.json": "{}",
		});
		const outside = vi.fn(async () => false);
		const found = await findPageFiles("site/index.html", `<script>fetch("app.js").then((r) => r.text())</script><a href="../site/sub/doc.html">Doc</a>`, resolve, read, { outside });
		expect(found.files.map((file) => file.path)).toEqual(["app.js"]);
		expect(found.skipped).toEqual([{ reference: "../site/sub/doc.html", reason: "cloud_outdated" }]);
		expect(found.external).toEqual([]);
	});

	it("looks at a file the page names thousands of times once for each time", async () => {
		const outside = vi.fn(async () => false);
		const html = `<img src="../site/a.png">`.repeat(16000);
		const started = performance.now();
		const found = await findPageFiles("site/index.html", html, anything, undefined, { outside });
		expect(performance.now() - started).toBeLessThan(2000);
		expect(found.files).toEqual([]);
		expect(found.skipped).toEqual([{ reference: "../site/a.png", reason: "cloud_outdated" }]);
	});

	it("serves the page from a wider root when a linked page links back to it by climbing above its folder", async () => {
		const { resolve, read } = fromTree({ "site/sub/about.html": `<a href="../../site/index.html">Home</a>` });
		const found = await findPageFiles("site/index.html", `<a href="sub/about.html">About</a>`, resolve, read, { outside: true });
		expect(found.entryPath).toBe("site/index.html");
		expect(found.files.map((file) => file.path)).toEqual(["site/sub/about.html"]);
		expect(found.skipped).toEqual([]);
		const outside = vi.fn(async () => false);
		const older = await findPageFiles("site/index.html", `<a href="sub/about.html">About</a>`, resolve, read, { outside });
		expect(older.entryPath).toBeUndefined();
		expect(older.files.map((file) => file.path)).toEqual(["sub/about.html"]);
		expect(older.skipped).toEqual([{ reference: "sub/about.html → ../../site/index.html", reason: "cloud_outdated" }]);
		expect(outside).toHaveBeenCalledTimes(1);
	});

	it("does not let an SVG <use> that climbs above the folder hold back an image the page shows", async () => {
		const outside = vi.fn(async () => false);
		const found = await findPageFiles("site/index.html", `<svg><use href="../site/a.svg#i"/></svg><img src="a.svg">`, anything, undefined, { outside });
		expect(found.files.map((file) => file.path)).toEqual(["a.svg"]);
		expect(found.skipped).toEqual([{ reference: "../site/a.svg#i", reason: "svg_use" }]);
		expect(outside).not.toHaveBeenCalled();
	});

	it("reads an encoded or backslashed climb as the browser does", async () => {
		const found = await findPageFiles("site/index.html", `<img src="%2e%2e/site/a.png"><img src="..\\site\\b.png">`, anything, undefined, { outside: true });
		expect(found.entryPath).toBe("site/index.html");
		expect(found.files.map((file) => file.path)).toEqual(["site/a.png", "site/b.png"]);
	});

	it("leaves out a reference that climbs above a page the link serves only at its root", async () => {
		const found = await findPageFiles("~drafts/index.html", `<img src="a.png"><img src="../~drafts/b.png">`, anything, undefined, { outside: true });
		expect(found.entryPath).toBeUndefined();
		expect(found.files.map((file) => file.path)).toEqual(["a.png"]);
		expect(found.skipped).toEqual([{ reference: "../~drafts/b.png", reason: "unservable" }]);
	});

	it("includes a file for the reference that works, leaving out only the one that climbs", async () => {
		const outside = vi.fn(async () => false);
		const found = await findPageFiles("site/index.html", `<img src="img/a.png"><img src="../site/img/a.png">`, anything, undefined, { outside });
		expect(found.files.map((file) => file.path)).toEqual(["img/a.png"]);
		expect(found.skipped).toEqual([{ reference: "../site/img/a.png", reason: "cloud_outdated" }]);
		expect(outside).toHaveBeenCalledTimes(1);
	});
});

describe("findPageFiles with paths a script builds", () => {
	// Like the sidebar prototype in #8614: most images are put on the page by a script, from names in its data.
	const page = `<img src="sidebar-options/ao-mascot.svg">
<div id="scroll"></div>
<script>
const PROJECTS = {
	landing: { name: "landing", logo: "org-vercel.png" },
	api: { name: "api", logo: "org-supabase.png" },
	docs: { name: "docs", logo: "org-gone.png" },
};
const AGENTS = { claude: "claude-code.svg", codex: "codex.svg" };
const mark = (p) => \`<img class="chip" src="sidebar-options/\${p.logo}" alt="">\`;
const agent = (a) => \`<span class="marks"><img src="sidebar-options/\${AGENTS[a]}" alt=""></span>\`;
document.getElementById("scroll").innerHTML = Object.values(PROJECTS).map(mark).join("") + agent("claude");
</script>`;
	const tree: Record<string, string> = {
		"proto/sidebar-options/ao-mascot.svg": "svg",
		"proto/sidebar-options/org-vercel.png": "png",
		"proto/sidebar-options/org-supabase.png": "png",
		"proto/sidebar-options/claude-code.svg": "svg",
		"proto/sidebar-options/codex.svg": "svg",
		// Beside the page, but nothing names it: it stays out.
		"proto/sidebar-options/person-5.jpg": "jpg",
	};
	const resolve = async (relative: string) => {
		if (!(relative in tree)) throw new CloudShareError("file_missing", "gone");
		return { relativePath: relative, size: tree[relative].length };
	};

	it("includes the files a script's names complete, and leaves the rest out unreported", async () => {
		const { files, skipped } = await findPageFiles("proto/sidebar-prototype.html", page, resolve);
		expect(files.map((file) => file.path)).toEqual([
			"sidebar-options/ao-mascot.svg",
			"sidebar-options/org-vercel.png",
			"sidebar-options/org-supabase.png",
			"sidebar-options/claude-code.svg",
			"sidebar-options/codex.svg",
		]);
		// org-gone.png, and each bare name guessed beside the page, is not there: no file the page asked for.
		expect(skipped).toEqual([]);
	});

	it("reports a built path no name in the script completes", async () => {
		const html = `<div id="team"></div><script>
const people = [5, 12];
team.innerHTML = people.map((n) => \`<img src="photos/person-\${n}.jpg">\`).join("");
const icon = new Image(); icon.src = "icons/" + kind;
</script>`;
		const { files, skipped } = await findPageFiles("proto/index.html", html, resolve);
		expect(files).toEqual([]);
		expect(skipped).toEqual([
			{ reference: "icons/…", reason: "script_path" },
			{ reference: "photos/person-….jpg", reason: "script_path" },
		]);
	});

	it("guesses from a script file the page runs, resolving from the page", async () => {
		const js = `const LOGOS = ["org-vercel.png"]; el.innerHTML = LOGOS.map((l) => \`<img src="sidebar-options/\${l}">\`).join("");`;
		const read = vi.fn(async (file: { relativePath: string }) => (file.relativePath === "proto/js/app.js" ? { text: js } : null));
		const withScript = async (relative: string) => (relative === "proto/js/app.js" ? { relativePath: relative, size: js.length } : resolve(relative));
		const { files, skipped } = await findPageFiles("proto/index.html", `<script src="js/app.js"></script>`, withScript, read);
		expect(files.map((file) => file.path)).toEqual(["js/app.js", "sidebar-options/org-vercel.png"]);
		expect(skipped).toEqual([]);
	});

	it("lets a path the page writes outrank the same file guessed, and still reports it missing", async () => {
		const html = `<img src="hero.png"><script>const h = "hero.png";</script>`;
		const { skipped } = await findPageFiles("proto/index.html", html, resolve);
		expect(skipped).toEqual([{ reference: "hero.png", reason: "missing", relativePath: "proto/hero.png" }]);
	});

	it("fills in a guess only after every file the page names, in any round", async () => {
		const js = `fetch("needed.json");`;
		const files: Record<string, string> = { "proto/app.js": js, "proto/needed.json": "{}", "proto/extra.png": "png" };
		const resolveAll = async (relative: string) => {
			if (!(relative in files)) throw new CloudShareError("file_missing", "gone");
			return { relativePath: relative, size: files[relative].length };
		};
		const read = async (file: { relativePath: string }) => (file.relativePath === "proto/app.js" ? { text: js } : null);
		const html = `<script src="app.js"></script><script>const x = "extra.png";</script>`;
		const found = await findPageFiles("proto/index.html", html, resolveAll, read, { limits: { files: 2, lookups: 50 } });
		expect(found.files.map((file) => file.path)).toEqual(["app.js", "needed.json"]);
		expect(found.skipped).toEqual([{ reference: "extra.png", reason: "limit" }]);
	});

	it("keeps guesses in the page's folder, even when files beside it may go", async () => {
		const outside = vi.fn(async () => true);
		// A symlink in the page's folder that leads out of it.
		const leadsOut = async (relative: string) => {
			if (relative !== "proto/linked.png") throw new CloudShareError("file_missing", "gone");
			return { relativePath: "private/linked.png", size: 3 };
		};
		const { files, skipped, outside: beside } = await findPageFiles("proto/index.html", `<script>const a = "linked.png";</script>`, leadsOut, undefined, { outside });
		expect(files).toEqual([]);
		expect(skipped).toEqual([]);
		expect(beside).toEqual([]);
		expect(outside).not.toHaveBeenCalled();
	});

	it("looks a guessed file up again as named once a later file names it", async () => {
		const js = `fetch("linked.png");`;
		const outside = vi.fn(async () => true);
		const resolveAll = async (relative: string) => {
			if (relative === "proto/app.js") return { relativePath: relative, size: js.length };
			// A symlink in the page's folder that leads beside it.
			if (relative === "proto/linked.png") return { relativePath: "shared/linked.png", size: 3 };
			throw new CloudShareError("file_missing", "gone");
		};
		const read = async (file: { relativePath: string }) => (file.relativePath === "proto/app.js" ? { text: js } : null);
		const html = `<script>const a = "linked.png";</script><script src="app.js"></script>`;
		const found = await findPageFiles("proto/index.html", html, resolveAll, read, { outside });
		expect(found.files.map((file) => file.path)).toEqual(["app.js", "linked.png"]);
		expect(outside).toHaveBeenCalledTimes(1);
	});

	it("leaves out a guess that resolves to a file that isn't media", async () => {
		// A media-named symlink in the page's folder to a note beside it.
		const aliased = async (relative: string) => {
			if (relative !== "proto/a.png") throw new CloudShareError("file_missing", "gone");
			return { relativePath: "proto/notes.md", size: 3 };
		};
		const { files, skipped } = await findPageFiles("proto/index.html", `<script>const a = "a.png";</script>`, aliased);
		expect(files).toEqual([]);
		expect(skipped).toEqual([]);
	});

	it("shares the page when a guess's lookup fails", async () => {
		const failing = async (relative: string) => {
			if (relative === "proto/hero.png") return { relativePath: relative, size: 3 };
			throw new Error("host timed out");
		};
		const { files, skipped } = await findPageFiles("proto/index.html", `<img src="hero.png"><script>const a = "other.png";</script>`, failing);
		expect(files.map((file) => file.path)).toEqual(["hero.png"]);
		expect(skipped).toEqual([]);
	});

	const anyFile = async (relative: string) => ({ relativePath: relative, size: 3 });

	it("reports each guessed file that is there but over the limit", async () => {
		const html = `<script>const all = ["a.png", "b.png", "c.png"]; i.src = "photos/" + all[0];</script>`;
		const only = async (relative: string) => {
			if (!relative.startsWith("proto/photos/")) throw new CloudShareError("file_missing", "gone");
			return anyFile(relative);
		};
		const { files, skipped } = await findPageFiles("proto/index.html", html, only, undefined, { limits: { files: 2, lookups: 50 } });
		expect(files.map((file) => file.path)).toEqual(["photos/a.png", "photos/b.png"]);
		expect(skipped).toEqual([{ reference: "photos/c.png", reason: "limit" }]);
	});

	it("asks for the real limits when guessed files pass the listed ones", async () => {
		const names = Array.from({ length: MAX_PAGE_FILES + 1 }, (_, i) => `"p${i}.jpg"`).join(",");
		const only = async (relative: string) => {
			if (!relative.startsWith("proto/photos/")) throw new CloudShareError("file_missing", "gone");
			return anyFile(relative);
		};
		const limits = vi.fn(async () => ({ files: 1000, lookups: 5000 }));
		const { files, skipped } = await findPageFiles("proto/index.html", `<script>const all = [${names}]; i.src = "photos/" + all[0];</script>`, only, undefined, { limits });
		expect(files).toHaveLength(MAX_PAGE_FILES + 1);
		expect(skipped).toEqual([]);
		expect(limits).toHaveBeenCalledTimes(1);
	});

	it("asks for the real limits when the page names exactly the listed ones and a guess is left", async () => {
		const images = Array.from({ length: MAX_PAGE_FILES }, (_, i) => `<img src="n${i}.jpg">`).join("");
		const limits = vi.fn(async () => ({ files: 1000, lookups: 5000 }));
		const { files, skipped } = await findPageFiles("proto/index.html", `${images}<script>const n = "logo"; i.src = "icons/" + n + ".png";</script>`, anyFile, undefined, { limits });
		expect(files.map((file) => file.path)).toContain("icons/logo.png");
		expect(skipped).toEqual([]);
		expect(limits).toHaveBeenCalledTimes(1);
	});

	it("reports a limit, not a missing file, for a built path it had no lookups left for", async () => {
		const gone = async () => {
			throw new CloudShareError("file_missing", "gone");
		};
		const names = (folder: string) => Array.from({ length: MAX_PAGE_LOOKUPS / 2 }, (_, i) => `"${folder}${i}.jpg"`).join(",");
		const read = async (file: { relativePath: string }) => (file.relativePath === "proto/app.js" ? { text: `i.src = "late/" + n; const n = "a.png";` } : null);
		const html = `<script src="app.js"></script><script>const all = [${names("a")},${names("b")}]; i.src = "photos/" + all[0];</script>`;
		const { skipped } = await findPageFiles("proto/index.html", html, async (relative) => (relative === "proto/app.js" ? { relativePath: relative, size: 9 } : gone()), read);
		expect(skipped).toContainEqual({ reference: "late/…", reason: "limit" });
	});

	it("looks up a name written whole after all the built paths' guesses", async () => {
		const words = Array.from({ length: MAX_SCRIPT_GUESSES + 200 }, (_, i) => `x("word${i}");`).join("");
		const only = async (relative: string) => {
			if (relative !== "proto/images/hero.png") throw new CloudShareError("file_missing", "gone");
			return anyFile(relative);
		};
		const { files } = await findPageFiles("proto/index.html", `<script>${words}i.src = \`icons/\${n}.png\`; hero.src = "images/hero.png";</script>`, only);
		expect(files.map((file) => file.path)).toEqual(["images/hero.png"]);
	});

	it("reports a whole name left untried, unless the page names it another way", async () => {
		const names = Array.from({ length: MAX_BARE_GUESSES + 1 }, (_, i) => `"p${i}.png"`).join(",");
		const last = `p${MAX_BARE_GUESSES}.png`;
		const only = async (relative: string) => {
			if (relative !== `proto/${last}`) throw new CloudShareError("file_missing", "gone");
			return anyFile(relative);
		};
		const script = `<script>const all = [${names}];</script>`;
		expect((await findPageFiles("proto/index.html", script, only)).skipped).toEqual([{ reference: last, reason: "limit" }]);
		const named = await findPageFiles("proto/index.html", `<img src="${last}">${script}`, only);
		expect(named.files.map((file) => file.path)).toEqual([last]);
		expect(named.skipped).toEqual([]);
	});

	it.each([
		["an outdated host", new CloudShareError("host_unsupported", "old"), "host_outdated"],
		["a lookup that fails", new Error("host timed out"), "unchecked"],
		["a file that isn't there", new CloudShareError("file_missing", "gone"), "script_path"],
	])("says why a built path has no file: %s", async (_, error, reason) => {
		const { skipped } = await findPageFiles("proto/index.html", `<script>const n = "a.png"; i.src = "icons/" + n;</script>`, async () => {
			throw error;
		});
		expect(skipped).toEqual([{ reference: "icons/…", reason }]);
	});

	it("says a path built in a framed page outside the page's folder can't be shared", async () => {
		const frame = `<script>const n = "a.png"; i.src = "icons/" + n;</script>`;
		const read = async (file: { relativePath: string }) => (file.relativePath === "other/frame.html" ? { text: frame } : null);
		const { files, skipped } = await findPageFiles("proto/index.html", `<iframe src="../other/frame.html"></iframe>`, anyFile, read, { outside: true });
		expect(files.map((file) => file.path)).toEqual(["other/frame.html"]);
		expect(skipped).toEqual([{ reference: "../other/frame.html → icons/…", reason: "unservable" }]);
	});

	it("lists a video once when the page names it and a script builds its path", async () => {
		const html = `<video src="clips/a.ogv"></video><script>const n = "a.ogv"; v.src = "clips/" + n;</script>`;
		const { skipped } = await findPageFiles("proto/index.html", html, anyFile);
		expect(skipped.filter((skip) => skip.reference.startsWith("clips/"))).toEqual([{ reference: "clips/a.ogv", reason: "video_format" }]);
	});

	it("says a guessed video's format, not that no file was found", async () => {
		const html = `<script>const n = "a.ogv"; v.src = "clips/" + n;</script>`;
		const only = async (relative: string) => {
			if (relative !== "proto/clips/a.ogv") throw new CloudShareError("file_missing", "gone");
			return anyFile(relative);
		};
		const { files, skipped } = await findPageFiles("proto/index.html", html, only);
		expect(files).toEqual([]);
		expect(skipped).toEqual([{ reference: "clips/a.ogv", reason: "video_format" }]);
	});

	it("keeps a file only a left-out script names behind the ones the page names", async () => {
		const texts: Record<string, string> = { "proto/_ao/bad.js": `fetch("extra.png")`, "proto/good.js": `fetch("needed.json")` };
		const read = async (file: { relativePath: string }) => (texts[file.relativePath] ? { text: texts[file.relativePath] } : null);
		const html = `<script src="_ao/bad.js"></script><script src="good.js"></script><script>const x = "extra.png";</script>`;
		const { files } = await findPageFiles("proto/index.html", html, anyFile, read, { limits: { files: 2, lookups: 50 } });
		expect(files.map((file) => file.path)).toEqual(["good.js", "needed.json"]);
	});

	it("fills in a built path only from the page its script runs in", async () => {
		const frame = `<script>const n = "star.svg"; icon.src = "icons/" + n;</script>`;
		const html = `<iframe src="sub/frame.html"></iframe>${frame}`;
		const files: Record<string, string> = { "proto/sub/frame.html": frame, "proto/icons/star.svg": "svg" };
		const resolveAll = async (relative: string) => {
			if (!(relative in files)) throw new CloudShareError("file_missing", "gone");
			return { relativePath: relative, size: files[relative].length };
		};
		const read = async (file: { relativePath: string }) => (file.relativePath === "proto/sub/frame.html" ? { text: frame } : null);
		const found = await findPageFiles("proto/index.html", html, resolveAll, read);
		expect(found.files.map((file) => file.path)).toEqual(["sub/frame.html", "icons/star.svg"]);
		expect(found.skipped).toEqual([{ reference: "sub/frame.html → icons/…", reason: "script_path" }]);
	});
});

describe("scriptBuiltReferences", () => {
	it("fills built paths with the script's names, and guesses media names alone", () => {
		const js = `const a = { logo: "x.png", label: "Launch" }; el.innerHTML = \`<img src="img/\${a.logo}">\`;`;
		expect(scriptBuiltReferences(js)).toEqual([
			{ url: "img/x.png", fromDocument: true, guessed: true, patterns: ["img/…"] },
			{ url: "x.png", fromDocument: true, guessed: true },
			{ url: "", fromDocument: true, guessed: true, patterns: ["img/…"] },
		]);
	});
	it("guesses nothing on another site, above the page's folder, or that is not media", () => {
		const js = `const urls = ["https://cdn.example/a.png", "../up.png", "/abs.png", "data.json", "notes.md"]; img.src = \`\${base}/\${name}\`;`;
		expect(scriptBuiltReferences(js)).toEqual([]);
	});
	it("guesses nothing that climbs out of the page's folder escaped", () => {
		expect(scriptBuiltReferences(`const a = ["%2e%2e/private.png", "%2E%2E%2Fp.png", "%zz.png"];`)).toEqual([]);
		expect(scriptBuiltReferences(`const a = "my%20photo.png";`)).toEqual([{ url: "my%20photo.png", fromDocument: true, guessed: true }]);
	});
	it("guesses no name with a query or fragment, nor a built path too long to be one", () => {
		expect(scriptBuiltReferences(`const a = ["notes.md?x.png", "data.json#a.svg"];`)).toEqual([]);
		expect(scriptBuiltReferences(`const n = "a.png"; img.src = \`${"d".repeat(201)}/\${n}\`;`)).toEqual([{ url: "a.png", fromDocument: true, guessed: true }]);
	});
	const built = (js: string) => scriptBuiltReferences(js).filter((reference) => reference.patterns);
	it.each(SHARED_CASES)("agrees with the Go scanner: $name", ({ js, guesses, loads }) => {
		const references = scriptBuiltReferences(js);
		expect(references.filter((reference) => reference.url).map((reference) => reference.url)).toEqual(guesses);
		expect(references.filter((reference) => !reference.url).flatMap((reference) => reference.patterns)).toEqual(loads);
	});
	it("guesses from a Babel script, which the browser doesn't run itself", () => {
		const html = `<script type="text/babel">const n = "logo"; const A = () => <img src={\`icons/\${n}.png\`}/></script>`;
		expect(pageFileReferences(html).map((reference) => reference.url)).toEqual(["icons/logo.png", ""]);
	});
	it("tries the names nearest a built path first", () => {
		const library = Array.from({ length: 3 * MAX_SCRIPT_GUESSES }, (_, i) => `x("word${i}");`).join("");
		const references = built(`${library}y(\`other/\${z}.png\`); const n = "logo"; i.src = \`icons/\${n}.png\`;`);
		expect(references.some((reference) => reference.url === "icons/logo.png")).toBe(true);
		expect(references.filter((reference) => reference.url).length).toBeLessThanOrEqual(MAX_SCRIPT_GUESSES);
		expect(references.at(-1)).toMatchObject({ url: "", patterns: ["icons/….png"], cut: true });
	});
	it("guesses built paths before bare names, and says when it stops early", () => {
		const gallery = (count: number) => `const all = [${Array.from({ length: count }, (_, i) => `"p${i}.jpg"`).join(",")}]; i.src = \`photos/\${x}\`;`;
		expect(built(gallery(300)).filter((reference) => reference.url)).toHaveLength(300);
		expect(built(gallery(300)).at(-1)).not.toHaveProperty("cut");
		expect(built(gallery(1001))).toContainEqual({ url: "", fromDocument: true, guessed: true, patterns: ["photos/…"], cut: true });
	});
	it("fills a path one inline script builds from the names another holds", () => {
		const html = `<script>const DATA = ["a.png"];</script><script>i.src = "icons/" + DATA[0];</script>`;
		expect(pageFileReferences(html)).toContainEqual({ url: "icons/a.png", fromDocument: true, guessed: true, patterns: ["icons/…"] });
	});
	it("names a built path only where the page loads it", () => {
		const js = `const route = \`users/\${id}\`; const cls = \`chip-\${kind}\`;`;
		expect(scriptBuiltReferences(js)).toEqual([]);
	});
});
