// @vitest-environment node
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import { PassThrough } from "node:stream";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const network = vi.hoisted(() => ({ respond: undefined as undefined | (() => unknown) }));
const room = vi.hoisted(() => ({ asked: [] as number[] }));

vi.mock("electron", () => ({ ipcMain: {} }));
vi.mock("./cloud-auth", () => ({ getCloudAccessToken: vi.fn(async () => "token-1") }));
vi.mock("./cloud-share", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./cloud-share")>();
	return {
		...actual,
		ensureSnapshotRoom: async (dir: string, bytes: number) => {
			room.asked.push(bytes);
			return actual.ensureSnapshotRoom(dir, bytes);
		},
	};
});
vi.mock("node:https", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:https") & { default: typeof import("node:https") }>();
	// The server's answer, network.respond's, given to the request's callback.
	const request = (...args: unknown[]) => {
		const callback = args.at(-1) as (response: unknown) => void;
		return { on: () => undefined, end: () => setImmediate(() => callback(network.respond?.())) };
	};
	return { ...actual, default: { ...actual.default, request } };
});

import type { ShareSnapshot } from "./cloud-share";
import {
	fetchLibraryOverNetwork,
	includePageLibraries,
	isPublicAddress,
	libraryPath,
	libraryURL,
	linkRelativeURL,
	MAX_LIBRARY_BYTES,
	rewriteReferences,
	type LibraryFetch,
} from "./cloud-share-libraries";
import { findPageFiles, pageImportMap } from "./cloud-share-page-files";

describe("libraryURL", () => {
	it("copies https from a listed CDN, upgrading http and a scheme-relative URL", () => {
		expect((libraryURL("https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.js#x") as URL).href).toBe("https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.js");
		expect((libraryURL("http://unpkg.com/react@18") as URL).href).toBe("https://unpkg.com/react@18");
		expect((libraryURL("//fonts.googleapis.com/css2?family=Inter") as URL).href).toBe("https://fonts.googleapis.com/css2?family=Inter");
	});

	it("names another site, a port or a user as a host it cannot copy from", () => {
		expect(libraryURL("https://evil.example/x.js")).toBe("host");
		expect(libraryURL("https://unpkg.com:8443/x.js")).toBe("host");
		expect(libraryURL("https://user@unpkg.com/x.js")).toBe("host");
		// A subdomain of a listed host is another host.
		expect(libraryURL("https://x.cdn.jsdelivr.net/a.js")).toBe("host");
	});

	it("leaves what is not a URL on another site", () => {
		expect(libraryURL("img/a.png")).toBeUndefined();
		expect(libraryURL("data:text/css,a")).toBeUndefined();
		expect(libraryURL("javascript:alert(1)")).toBeUndefined();
	});

	it("resolves a library's own references against its URL", () => {
		expect((libraryURL("../fonts/a.woff2", "https://cdnjs.cloudflare.com/ajax/libs/fa/6.0/css/all.css") as URL).href).toBe("https://cdnjs.cloudflare.com/ajax/libs/fa/6.0/fonts/a.woff2");
	});
});

describe("libraryPath", () => {
	it("mirrors the URL's path under ~lib/<host>", () => {
		expect(libraryPath(new URL("https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js"), ".js")).toBe("~lib/cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js");
	});

	it("gives a query or a path without its type's extension a hashed name", () => {
		const css = libraryPath(new URL("https://fonts.googleapis.com/css2?family=Inter:wght@400;700&display=swap"), ".css");
		expect(css).toMatch(/^~lib\/fonts\.googleapis\.com\/css2~[0-9a-f]{8}\.css$/);
		const other = libraryPath(new URL("https://fonts.googleapis.com/css2?family=Roboto"), ".css");
		expect(other).not.toBe(css);
		expect(libraryPath(new URL("https://unpkg.com/react@18"), ".js")).toMatch(/^~lib\/unpkg\.com\/react@18~[0-9a-f]{8}\.js$/);
	});

	it("falls back to a hash for a path the link cannot serve", () => {
		expect(libraryPath(new URL("https://unpkg.com/a%2Fb/c.js"), ".js")).toMatch(/^~lib\/unpkg\.com\/~[0-9a-f]{64}\.js$/);
	});
});

describe("linkRelativeURL", () => {
	it("is relative to where the link serves the file, never from the root", () => {
		expect(linkRelativeURL("", "~lib/unpkg.com/a.js")).toBe("./~lib/unpkg.com/a.js");
		expect(linkRelativeURL("~lib/esm.sh/three@1", "~lib/esm.sh/three@1/three.mjs")).toBe("./three@1/three.mjs");
		expect(linkRelativeURL("site/pages/index.html", "~lib/unpkg.com/a.js")).toBe("../../~lib/unpkg.com/a.js");
		expect(linkRelativeURL("~lib/fonts.googleapis.com/css2~1.css", "~lib/fonts.gstatic.com/s/inter/a.woff2")).toBe("../fonts.gstatic.com/s/inter/a.woff2");
	});

	it("escapes what would end an unquoted url() or a quoted attribute, keeping @ and +", () => {
		expect(linkRelativeURL("", `~lib/unpkg.com/a@1+b/font(demo)'s "x".woff2`)).toBe("./~lib/unpkg.com/a@1+b/font%28demo%29%27s%20%22x%22.woff2");
	});
});

describe("rewriteReferences", () => {
	it("rewrites a page in time in step with its size, leaving what follows an unclosed tag as it is", () => {
		const url = "https://cdn.jsdelivr.net/npm/x@1/x.js";
		const page = `<script src="${url}"></script>` + "<a ".repeat(80000);
		const started = performance.now();
		const out = rewriteReferences(page, "html", new Map([[url, "./~lib/x.js"]]));
		expect(performance.now() - started).toBeLessThan(500);
		expect(out).toBe(`<script src="./~lib/x.js"></script>` + "<a ".repeat(80000));
	});
	it("leaves a URL inside a comment or a textarea as it is", () => {
		const url = "https://cdn.jsdelivr.net/npm/x@1/x.js";
		const page = `<!-- <script src="${url}"> --><textarea><script src="${url}"></script></textarea><img src="${url}">`;
		expect(rewriteReferences(page, "html", new Map([[url, "./x.js"]]))).toBe(
			`<!-- <script src="${url}"> --><textarea><script src="${url}"></script></textarea><img src="./x.js">`,
		);
	});
	const replacements = new Map([["https://unpkg.com/a.js?x=1&y=2", "~lib/unpkg.com/a~1.js"]]);

	it("rewrites where the page loads a URL, not its text or comments", () => {
		const html = `<!-- https://unpkg.com/a.js?x=1&y=2 --><p>See https://unpkg.com/a.js?x=1&y=2</p><script src="https://unpkg.com/a.js?x=1&amp;y=2" integrity="sha384-x" crossorigin></script><script>import("https://unpkg.com/a.js?x=1&y=2")</script>`;
		const out = rewriteReferences(html, "html", replacements, new Set(["https://unpkg.com/a.js?x=1&y=2"]));
		expect(out).toBe(`<!-- https://unpkg.com/a.js?x=1&y=2 --><p>See https://unpkg.com/a.js?x=1&y=2</p><script src="~lib/unpkg.com/a~1.js" crossorigin></script><script>import("~lib/unpkg.com/a~1.js")</script>`);
	});

	it("keeps an integrity attribute unless asked to drop it", () => {
		const out = rewriteReferences(`<script src="https://unpkg.com/a.js?x=1&y=2" integrity="sha384-x"></script>`, "html", replacements);
		expect(out).toBe(`<script src="~lib/unpkg.com/a~1.js" integrity="sha384-x"></script>`);
	});

	it("rewrites a stylesheet's url() and @import", () => {
		const css = `@import "https://unpkg.com/a.js?x=1&y=2"; a { background: url(https://unpkg.com/a.js?x=1&y=2) } /* https://unpkg.com/a.js?x=1&y=2 */`;
		expect(rewriteReferences(css, "css", replacements)).toBe(`@import "~lib/unpkg.com/a~1.js"; a { background: url(~lib/unpkg.com/a~1.js) } /* https://unpkg.com/a.js?x=1&y=2 */`);
	});

	it("rewrites a stylesheet's URL only as written, in its case", () => {
		const css = `a { background: URL(Logo.svg) } b { background: url(logo.svg) } @IMPORT "Logo.svg"; @import "logo.svg";`;
		expect(rewriteReferences(css, "css", new Map([["Logo.svg", "./copy.svg"]]))).toBe(`a { background: URL(./copy.svg) } b { background: url(logo.svg) } @IMPORT "./copy.svg"; @import "logo.svg";`);
	});

	it("rewrites a script's string only where it loads the URL, and an import map's keys and values", () => {
		const url = "https://unpkg.com/a.js?x=1&y=2";
		const js = `import a from "${url}"; export * from '${url}'; import("${url}"); new URL("${url}", import.meta.url); fetch("${url}"); credit.textContent = "${url}"; // import "${url}"`;
		expect(rewriteReferences(js, "js", replacements)).toBe(`import a from "~lib/unpkg.com/a~1.js"; export * from '~lib/unpkg.com/a~1.js'; import("~lib/unpkg.com/a~1.js"); new URL("~lib/unpkg.com/a~1.js", import.meta.url); fetch("~lib/unpkg.com/a~1.js"); credit.textContent = "${url}"; // import "${url}"`);
		const html = `<script type="importmap">{"imports":{"${url}":"${url}"}}</script><script>credit.textContent = "${url}";</script><script type="application/json">{"u":"${url}"}</script>`;
		expect(rewriteReferences(html, "html", replacements)).toBe(`<script type="importmap">{"imports":{"~lib/unpkg.com/a~1.js":"~lib/unpkg.com/a~1.js"}}</script><script>credit.textContent = "${url}";</script><script type="application/json">{"u":"${url}"}</script>`);
	});

	it("leaves a script body the browser does not run as it is", () => {
		const url = "https://unpkg.com/a.js?x=1&y=2";
		const html = `<script type="text/plain">import "${url}";</script><script type="text/template">fetch("${url}")</script><script type="module">import "${url}";</script>`;
		expect(rewriteReferences(html, "html", replacements)).toBe(`<script type="text/plain">import "${url}";</script><script type="text/template">fetch("${url}")</script><script type="module">import "~lib/unpkg.com/a~1.js";</script>`);
	});
});

describe("fetchLibraryOverNetwork", () => {
	afterEach(() => {
		network.respond = undefined;
	});

	const answer = (statusCode: number, headers: Record<string, string>, body?: Buffer) => {
		const response = Object.assign(new PassThrough(), { statusCode, headers });
		if (body) response.end(body);
		network.respond = () => response;
		return response;
	};
	const fetchOnce = () => fetchLibraryOverNetwork("https://unpkg.com/a.js", { signal: new AbortController().signal, headers: {} });
	const settled = () => new Promise((resolve) => setImmediate(resolve));

	it("answers a 205 or a redirect with no body, never decoding what it sent", async () => {
		answer(205, { "content-encoding": "gzip" }, Buffer.from("not gzip"));
		const reset = await fetchOnce();
		expect(reset.status).toBe(205);
		expect(reset.body).toBeNull();
		const response = answer(302, { "content-encoding": "gzip", location: "/b.js" }, Buffer.from("not gzip"));
		const moved = await fetchOnce();
		expect([moved.status, moved.headers.get("location"), moved.body]).toEqual([302, "/b.js", null]);
		await settled();
		expect(response.readableEnded).toBe(true);
	});

	it("rejects an answer a Response cannot hold, closing it", async () => {
		const response = answer(999, {}, Buffer.from("x"));
		await expect(fetchOnce()).rejects.toThrow(RangeError);
		expect(response.destroyed).toBe(true);
	});

	it("closes the connection when a compressed body is cancelled", async () => {
		const response = answer(200, { "content-encoding": "gzip" });
		response.write(zlib.gzipSync(Buffer.alloc(1000)).subarray(0, 10));
		const got = await fetchOnce();
		await got.body?.cancel();
		await settled();
		expect(response.destroyed).toBe(true);
	});
});

describe("isPublicAddress", () => {
	it("refuses this computer, private and reserved networks", () => {
		for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "0.0.0.0", "100.64.0.1", "::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1", "0:0:0:0:0:ffff:7f00:1", "::ffff:7f00:1", "0:0:0:0:0:0:0:1", "FE80::1%eth0", "not-an-address"]) {
			expect(isPublicAddress(address), address).toBe(false);
		}
		expect(isPublicAddress("151.101.1.1")).toBe(true);
		expect(isPublicAddress("2606:4700::1")).toBe(true);
	});
});

describe("includePageLibraries", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "ao-share-libraries-"));
	});

	afterEach(async () => {
		await fs.rm(dir, { recursive: true, force: true });
	});

	const snapshotOf = async (name: string, text: string): Promise<ShareSnapshot> => {
		const target = path.join(dir, name);
		await fs.writeFile(target, text);
		return { path: target, size: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex"), fingerprint: `fp-${name}` };
	};

	type Served = { status?: number; type?: string; body?: string | Buffer; location?: string; length?: number };
	const fetcherOf = (served: Record<string, Served>) => {
		const asked: string[] = [];
		const fetcher: LibraryFetch = async (url) => {
			asked.push(url);
			const answer = served[url];
			if (!answer) return new Response("not found", { status: 404 });
			const headers = new Headers();
			if (answer.type) headers.set("content-type", answer.type);
			if (answer.location) headers.set("location", answer.location);
			if (answer.length !== undefined) headers.set("content-length", String(answer.length));
			return new Response(answer.status && answer.status >= 300 && answer.status < 400 ? null : typeof answer.body === "string" || answer.body === undefined ? answer.body ?? "" : new Uint8Array(answer.body), { status: answer.status ?? 200, headers });
		};
		return { fetcher, asked };
	};

	const publish = async (html: string, served: Record<string, Served>, options: { takesCopies?: boolean; entryPath?: string; maxCopies?: number; prepare?: () => void } = {}) => {
		const page = await snapshotOf("page.html", html);
		const found = await findPageFiles("site/index.html", html, async (relative) => { throw new Error(`unexpected lookup ${relative}`); });
		const { fetcher, asked } = fetcherOf(served);
		const importMap = pageImportMap(html);
		options.prepare?.();
		const result = await includePageLibraries({
			external: found.external,
			...(importMap ? { importMap } : {}),
			page: { relativePath: "site/index.html", served: options.entryPath ?? "", snapshot: page },
			files: [],
			takesCopies: async () => options.takesCopies ?? true,
			snapshotDir: dir,
			fetcher,
			...(options.maxCopies === undefined ? {} : { maxCopies: options.maxCopies }),
		});
		const text = await fs.readFile(result.page.path, "utf8");
		const files = await Promise.all(result.files.map(async (file) => ({ ...file, text: await fs.readFile(file.snapshot.path, "utf8") })));
		return { result, text, files, asked, page };
	};

	it("copies a page's scripts, stylesheets and the fonts they load, and rewrites the page to load the copies", async () => {
		const html = `<!doctype html>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter&display=swap">
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js"></script>
<script src="https://evil.example/track.js"></script>
<p>Chart.js from https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js</p>`;
		const { result, text, files, page } = await publish(html, {
			"https://fonts.googleapis.com/css2?family=Inter&display=swap": { type: "text/css; charset=utf-8", body: `@font-face { src: url(https://fonts.gstatic.com/s/inter/v13/a.woff2) format("woff2") }` },
			"https://fonts.gstatic.com/s/inter/v13/a.woff2": { type: "font/woff2", body: Buffer.from([0x77, 0x4f, 0x46, 0x32]) },
			"https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js": { type: "application/javascript", body: "window.Chart = 1;" },
		});
		const css = files.find((file) => file.sourceUrl?.startsWith("https://fonts.googleapis.com/"));
		expect(css?.path).toMatch(/^~lib\/fonts\.googleapis\.com\/css2~[0-9a-f]{8}\.css$/);
		expect(css?.text).toBe(`@font-face { src: url(../fonts.gstatic.com/s/inter/v13/a.woff2) format("woff2") }`);
		expect(files.map((file) => [file.path, file.sourceUrl]).filter(([at]) => !at?.startsWith("~lib/fonts.googleapis.com"))).toEqual([
			["~lib/cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js", "https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js"],
			["~lib/fonts.gstatic.com/s/inter/v13/a.woff2", "https://fonts.gstatic.com/s/inter/v13/a.woff2"],
		]);
		expect(text).toContain(`<link rel="stylesheet" href="./${css?.path}">`);
		expect(text).toContain(`<script src="./~lib/cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js"></script>`);
		// Text is not a reference, and another site's script is left, and said.
		expect(text).toContain("<p>Chart.js from https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js</p>");
		expect(text).toContain(`<script src="https://evil.example/track.js"></script>`);
		expect(result.skipped).toEqual([{ reference: "https://evil.example/track.js", reason: "library_host" }]);
		expect(result.copied).toEqual({
			count: 3,
			hosts: ["cdn.jsdelivr.net", "fonts.googleapis.com", "fonts.gstatic.com"],
			files: expect.arrayContaining(["https://fonts.gstatic.com/s/inter/v13/a.woff2"]),
		});
		// The rewritten page keeps the file's own fingerprint; the copies have none.
		expect(result.page.fingerprint).toBe(page.fingerprint);
		expect(result.page.path).not.toBe(page.path);
		expect(result.snapshots).toHaveLength(4);
	});

	it("loads the copies relative to a page served below the link's root", async () => {
		const { text } = await publish(`<script src="https://unpkg.com/a@1/a.js"></script>`, {
			"https://unpkg.com/a@1/a.js": { type: "text/javascript", body: "1" },
		}, { entryPath: "site/index.html" });
		expect(text).toBe(`<script src="../~lib/unpkg.com/a@1/a.js"></script>`);
	});

	it("leaves a file whose bytes do not match its integrity, and drops a checked one's integrity only when its copy changed", async () => {
		const good = "export const a = 1;";
		const sri = `sha384-${createHash("sha384").update(good).digest("base64")}`;
		const html = `<script src="https://unpkg.com/good@1/a.js" integrity="${sri}" crossorigin="anonymous"></script>
<script src="https://unpkg.com/bad@1/b.js" integrity="sha384-AAAA"></script>`;
		const { result, text } = await publish(html, {
			"https://unpkg.com/good@1/a.js": { type: "text/javascript", body: good },
			"https://unpkg.com/bad@1/b.js": { type: "text/javascript", body: "tampered" },
		});
		expect(text).toContain(`<script src="./~lib/unpkg.com/good@1/a.js" integrity="${sri}" crossorigin="anonymous"></script>`);
		expect(text).toContain(`<script src="https://unpkg.com/bad@1/b.js" integrity="sha384-AAAA"></script>`);
		expect(result.skipped).toEqual([{ reference: "https://unpkg.com/bad@1/b.js", reason: "library_integrity" }]);
	});

	it("drops the integrity of a checked stylesheet rewritten to load its fonts' copies", async () => {
		const css = `@font-face { src: url(https://fonts.gstatic.com/a.woff2) }`;
		const sri = `sha256-${createHash("sha256").update(css).digest("base64")}`;
		const { text } = await publish(`<link rel="stylesheet" href="https://cdnjs.cloudflare.com/x/a.css" integrity="${sri}">`, {
			"https://cdnjs.cloudflare.com/x/a.css": { type: "text/css", body: css },
			"https://fonts.gstatic.com/a.woff2": { type: "font/woff2", body: "w" },
		});
		expect(text).toBe(`<link rel="stylesheet" href="./~lib/cdnjs.cloudflare.com/x/a.css">`);
	});

	it("follows redirects on listed hosts, storing the copy at where it ended up", async () => {
		const { result, text, asked } = await publish(`<script src="https://unpkg.com/react@18"></script><script src="https://unpkg.com/away"></script>`, {
			"https://unpkg.com/react@18": { status: 302, location: "/react@18.3.1/index.js" },
			"https://unpkg.com/react@18.3.1/index.js": { type: "application/javascript", body: "react" },
			"https://unpkg.com/away": { status: 301, location: "http://127.0.0.1/secret.js" },
		});
		expect(text).toBe(`<script src="./~lib/unpkg.com/react@18.3.1/index.js"></script><script src="https://unpkg.com/away"></script>`);
		expect(result.files.map((file) => file.sourceUrl)).toEqual(["https://unpkg.com/react@18.3.1/index.js"]);
		expect(result.skipped).toEqual([{ reference: "https://unpkg.com/away", reason: "library_host" }]);
		expect(asked).not.toContain("https://127.0.0.1/secret.js");
	});

	it("leaves what is too large, of another type, or unreachable, and says why", async () => {
		const { result, files } = await publish(`<script src="https://unpkg.com/big.js"></script>
<script src="https://unpkg.com/page.js"></script>
<script src="https://unpkg.com/gone.js"></script>
<img src="https://picsum.photos/200">`, {
			"https://unpkg.com/big.js": { type: "text/javascript", body: "x", length: MAX_LIBRARY_BYTES + 1 },
			"https://unpkg.com/page.js": { type: "text/html", body: "<html>" },
			"https://picsum.photos/200": { type: "image/jpeg", body: "jpg" },
		});
		expect(result.skipped).toEqual([
			{ reference: "https://unpkg.com/big.js", reason: "library_too_large" },
			{ reference: "https://unpkg.com/page.js", reason: "library_type" },
			{ reference: "https://unpkg.com/gone.js", reason: "library_unreachable" },
		]);
		expect(files.map((file) => file.path)).toEqual([expect.stringMatching(/^~lib\/picsum\.photos\/200~[0-9a-f]{8}\.jpg$/)]);
	});

	it("copies a module's bare imports through the page's import map", async () => {
		const html = `<script type="importmap">{"imports":{"three":"https://esm.sh/three@0.160.0","three/addons/":"https://esm.sh/three@0.160.0/examples/jsm/"}}</script>
<script type="module">import * as THREE from "three"; import { OrbitControls } from "three/addons/controls/OrbitControls.js";</script>`;
		const { text, files } = await publish(html, {
			"https://esm.sh/three@0.160.0": { type: "application/javascript", body: `export * from "/three@0.160.0/es2022/three.mjs";` },
			"https://esm.sh/three@0.160.0/es2022/three.mjs": { type: "application/javascript", body: "export const a = 1;" },
			"https://esm.sh/three@0.160.0/examples/jsm/controls/OrbitControls.js": { type: "application/javascript", body: `import { a } from "three"; export const b = a;` },
		});
		expect(files.map((file) => file.path).sort()).toEqual([
			"~lib/esm.sh/three@0.160.0/es2022/three.mjs",
			"~lib/esm.sh/three@0.160.0/examples/jsm/controls/OrbitControls.js",
			expect.stringMatching(/^~lib\/esm\.sh\/three@0\.160\.0~[0-9a-f]{8}\.js$/),
		]);
		const entry = files.find((file) => file.sourceUrl === "https://esm.sh/three@0.160.0");
		expect(entry?.text).toBe(`export * from "./three@0.160.0/es2022/three.mjs";`);
		expect(text).toContain(`"three":"./${entry?.path}"`);
		expect(text).toContain(`"three/addons/":"./~lib/esm.sh/three@0.160.0/examples/jsm/"`);
		// The module's own bare import is left for the import map.
		expect(text).toContain(`import * as THREE from "three"`);
	});

	it("copies nothing on a control plane that takes no copies, and says so", async () => {
		const { result, text, asked, page } = await publish(`<script src="https://unpkg.com/a.js"></script>`, {}, { takesCopies: false });
		expect(asked).toEqual([]);
		expect(result.page).toBe(page);
		expect(text).toBe(`<script src="https://unpkg.com/a.js"></script>`);
		expect(result.skipped).toEqual([{ reference: "https://unpkg.com/a.js", reason: "cloud_outdated" }]);
	});

	it("shares one copy between URLs that redirect to one file", async () => {
		const { files, text } = await publish(`<script src="https://unpkg.com/a@1"></script><script src="https://unpkg.com/a@latest"></script>`, {
			"https://unpkg.com/a@1": { status: 302, location: "/a@1.0.0/a.js" },
			"https://unpkg.com/a@latest": { status: 302, location: "/a@1.0.0/a.js" },
			"https://unpkg.com/a@1.0.0/a.js": { type: "text/javascript", body: "a" },
		});
		expect(files.map((file) => file.path)).toEqual(["~lib/unpkg.com/a@1.0.0/a.js"]);
		expect(text).toBe(`<script src="./~lib/unpkg.com/a@1.0.0/a.js"></script><script src="./~lib/unpkg.com/a@1.0.0/a.js"></script>`);
	});

	it("checks each tag's integrity on its own: a changed copy loads where it matches, the original where it does not", async () => {
		const css = `@font-face { src: url(https://fonts.gstatic.com/a.woff2) }`;
		const sri = `sha256-${createHash("sha256").update(css).digest("base64")}`;
		const html = `<link rel="stylesheet" href="https://cdnjs.cloudflare.com/x/a.css" integrity="${sri}"><link rel="stylesheet" href="https://cdnjs.cloudflare.com/x/a.css" integrity="sha256-AAAA">`;
		const { result, text } = await publish(html, {
			"https://cdnjs.cloudflare.com/x/a.css": { type: "text/css", body: css },
			"https://fonts.gstatic.com/a.woff2": { type: "font/woff2", body: "w" },
		});
		expect(text).toBe(`<link rel="stylesheet" href="./~lib/cdnjs.cloudflare.com/x/a.css"><link rel="stylesheet" href="https://cdnjs.cloudflare.com/x/a.css" integrity="sha256-AAAA">`);
		expect(result.skipped).toEqual([{ reference: "https://cdnjs.cloudflare.com/x/a.css", reason: "library_integrity" }]);
	});

	it("uploads no copy only uses whose integrity does not match load", async () => {
		const { result, text } = await publish(`<script src="https://unpkg.com/a@1/a.js" integrity="sha384-AAAA"></script>`, {
			"https://unpkg.com/a@1/a.js": { type: "text/javascript", body: "tampered" },
		});
		expect(text).toBe(`<script src="https://unpkg.com/a@1/a.js" integrity="sha384-AAAA"></script>`);
		expect(result.files).toEqual([]);
		expect(result.copied).toBeUndefined();
	});

	it("keeps each use's fragment on its copy's URL, in the page and in a copied stylesheet", async () => {
		const { text, files } = await publish(`<img src="https://unpkg.com/i@1/icons.svg#dark"><link rel="stylesheet" href="https://unpkg.com/i@1/a.css">`, {
			"https://unpkg.com/i@1/icons.svg": { type: "image/svg+xml", body: "<svg/>" },
			"https://unpkg.com/i@1/a.css": { type: "text/css", body: `a { background: url(https://unpkg.com/i@1/icons.svg#light) }` },
		});
		expect(text).toContain(`<img src="./~lib/unpkg.com/i@1/icons.svg#dark">`);
		expect(files.find((file) => file.path.endsWith("a.css"))?.text).toBe(`a { background: url(./icons.svg#light) }`);
	});

	it("leaves a library whose URL after redirects is longer than the link takes", async () => {
		const long = `/a@1/${"x".repeat(2100)}.js`;
		const { result, text } = await publish(`<script src="https://unpkg.com/a@1"></script>`, {
			"https://unpkg.com/a@1": { status: 302, location: long },
			[`https://unpkg.com${long}`]: { type: "text/javascript", body: "a" },
		});
		expect(text).toBe(`<script src="https://unpkg.com/a@1"></script>`);
		expect(result.skipped).toEqual([{ reference: "https://unpkg.com/a@1", reason: "library_unreachable" }]);
	});

	it("copies at most maxCopies files and says what it left", async () => {
		const { result, text } = await publish(`<script src="https://unpkg.com/a@1/a.js"></script><script src="https://unpkg.com/b@1/b.js"></script>`, {
			"https://unpkg.com/a@1/a.js": { type: "text/javascript", body: "a" },
			"https://unpkg.com/b@1/b.js": { type: "text/javascript", body: "b" },
		}, { maxCopies: 1 });
		expect(result.files).toHaveLength(1);
		expect(result.skipped).toEqual([{ reference: expect.stringMatching(/^https:\/\/unpkg\.com\/[ab]@1\/[ab]\.js$/), reason: "library_limit" }]);
		expect(text.match(/\.\/~lib\//g)).toHaveLength(1);
	});

	it("keeps an import map prefix's copy under the folder it mirrors, though it redirected elsewhere", async () => {
		const html = `<script type="importmap">{"imports":{"lib/":"https://esm.sh/lib@1/"}}</script>
<script type="module">import { a } from "lib/a.js";</script>`;
		const { text, files } = await publish(html, {
			"https://esm.sh/lib@1/a.js": { status: 302, location: "/lib@1.2.3/a.js" },
			"https://esm.sh/lib@1.2.3/a.js": { type: "application/javascript", body: `export { b as a } from "./b.js";` },
			"https://esm.sh/lib@1.2.3/b.js": { type: "application/javascript", body: "export const b = 1;" },
		});
		expect(text).toContain(`"lib/":"./~lib/esm.sh/lib@1/"`);
		const a = files.find((file) => file.sourceUrl === "https://esm.sh/lib@1.2.3/a.js");
		expect(a?.path).toBe("~lib/esm.sh/lib@1/a.js");
		// What it loads relative to where it redirected still leads to that copy.
		expect(a?.text).toBe(`export { b as a } from "../lib@1.2.3/b.js";`);
		expect(files.map((file) => file.path)).toContain("~lib/esm.sh/lib@1.2.3/b.js");
	});

	const importsOf = (html: string) => JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "{}").imports as Record<string, string>;

	it("names in the import map each copy its folder does not hold where the import asks for it", async () => {
		const html = `<script type="importmap">{"imports":{"lib/":"https://esm.sh/x/"}}</script>
<script type="module" src="https://esm.sh/x/a.js"></script>
<script type="module">import "lib/plot.js?target=es2022"; import "lib/tool"; import "lib/a.js"; import "lib/b.js";</script>`;
		const { text, files } = await publish(html, {
			"https://esm.sh/x/plot.js?target=es2022": { type: "application/javascript", body: "1" },
			"https://esm.sh/x/tool": { type: "application/javascript", body: "2" },
			"https://esm.sh/x/a.js": { status: 302, location: "/x@1/a.js" },
			"https://esm.sh/x@1/a.js": { type: "application/javascript", body: "3" },
			"https://esm.sh/x/b.js": { type: "application/javascript", body: "4" },
		});
		const pathOf = (source: string) => `./${files.find((file) => file.sourceUrl === source)?.path}`;
		expect(importsOf(text)).toEqual({
			"lib/plot.js?target=es2022": pathOf("https://esm.sh/x/plot.js?target=es2022"),
			"lib/tool": pathOf("https://esm.sh/x/tool"),
			// Loaded by the tag first, its copy is where it redirected.
			"lib/a.js": "./~lib/esm.sh/x@1/a.js",
			"lib/": "./~lib/esm.sh/x/",
		});
		expect(pathOf("https://esm.sh/x/b.js")).toBe("./~lib/esm.sh/x/b.js");
		expect(text).toContain(`<script type="module" src="./~lib/esm.sh/x@1/a.js"></script>`);
	});

	it("leaves a copy an import map's folder would hold that redirected to another host", async () => {
		const html = `<script type="importmap">{"imports":{"lib/":"https://esm.sh/lib@1/"}}</script>
<script type="module">import "lib/a.js";</script>`;
		const { result, text } = await publish(html, {
			"https://esm.sh/lib@1/a.js": { status: 302, location: "https://cdn.jsdelivr.net/npm/lib@1/a.js" },
			"https://cdn.jsdelivr.net/npm/lib@1/a.js": { type: "application/javascript", body: "1" },
		});
		expect(result.files).toEqual([]);
		expect(text).toBe(html);
		expect(result.skipped).toEqual([{ reference: "lib/a.js", reason: "library_unreachable" }]);
	});

	it("resolves a copied module's bare imports through each page that loads it", async () => {
		const app = "https://esm.sh/app@1/app.js";
		const html = `<script type="importmap">{"imports":{"three":"https://esm.sh/three@1"}}</script><script type="module" src="${app}"></script>`;
		const page = await snapshotOf("page.html", html);
		const about = await snapshotOf("about.html", html);
		const map = [{ key: "three", value: "https://esm.sh/three@1" }];
		const { fetcher } = fetcherOf({
			[app]: { type: "application/javascript", body: `import * as T from "three";` },
			"https://esm.sh/three@1": { type: "application/javascript", body: "export const a = 1;" },
		});
		const result = await includePageLibraries({
			external: [
				{ written: app, url: app, in: "site/index.html", reference: app, document: "site/index.html" },
				{ written: app, url: app, in: "site/docs/about.html", reference: `docs/about.html → ${app}`, document: "site/docs/about.html" },
			],
			importMap: map,
			importMaps: new Map([["site/docs/about.html", map]]),
			page: { relativePath: "site/index.html", served: "", snapshot: page },
			files: [{ path: "docs/about.html", referencedPath: "site/docs/about.html", snapshot: about }],
			takesCopies: async () => true,
			snapshotDir: dir,
			fetcher,
		});
		const three = result.files.find((file) => file.sourceUrl === "https://esm.sh/three@1")?.path;
		expect(importsOf(await fs.readFile(result.page.path, "utf8"))).toEqual({ three: `./${three}` });
		const aboutFile = result.files.find((file) => file.path === "docs/about.html");
		const aboutText = await fs.readFile(aboutFile?.snapshot.path ?? "", "utf8");
		expect(importsOf(aboutText)).toEqual({ three: `../${three}` });
		expect(aboutText).toContain(`src="../~lib/esm.sh/app@1/app.js"`);
		expect(result.copied?.count).toBe(2);
	});

	it("counts each copy made toward maxCopies, though two came from one URL", async () => {
		const html = `<script type="importmap">{"imports":{"a/":"https://esm.sh/a@1/","b/":"https://esm.sh/b@1/"}}</script>
<script type="module">import "a/x.js"; import "b/x.js";</script>`;
		const { result } = await publish(html, {
			"https://esm.sh/a@1/x.js": { status: 302, location: "/x@1/x.js" },
			"https://esm.sh/b@1/x.js": { status: 302, location: "/x@1/x.js" },
			"https://esm.sh/x@1/x.js": { type: "application/javascript", body: `import "./y.js";` },
			"https://esm.sh/x@1/y.js": { type: "application/javascript", body: "1" },
		}, { maxCopies: 2 });
		expect(result.files.map((file) => file.path).sort()).toEqual(["~lib/esm.sh/a@1/x.js", "~lib/esm.sh/b@1/x.js"]);
		expect(result.skipped).toEqual([{ reference: "https://esm.sh/x@1/x.js → ./y.js", reason: "library_limit" }]);
	});

	it("takes no room for a copy only tags whose integrity it does not match load", async () => {
		room.asked.length = 0;
		const { result } = await publish(`<script src="https://unpkg.com/bad@1/b.js" integrity="sha384-AAAA"></script><script src="https://unpkg.com/good@1/a.js"></script>`, {
			"https://unpkg.com/bad@1/b.js": { type: "text/javascript", body: "tampered".repeat(100) },
			"https://unpkg.com/good@1/a.js": { type: "text/javascript", body: "good" },
		}, { maxCopies: 1 });
		expect(result.files.map((file) => file.sourceUrl)).toEqual(["https://unpkg.com/good@1/a.js"]);
		expect(result.skipped).toEqual([{ reference: "https://unpkg.com/bad@1/b.js", reason: "library_integrity" }]);
		// The disk is asked for what is written: the copy and the page rewritten.
		expect(room.asked).toEqual([result.snapshots.reduce((sum, snapshot) => sum + snapshot.size, 0)]);
	});

	// A page and the files it includes, found by the scanner as when publishing.
	const publishTree = async (html: string, tree: Record<string, string>, served: Record<string, Served>) => {
		const page = await snapshotOf("page.html", html);
		const resolve = async (relative: string) => {
			if (!(relative in tree)) throw new Error(`unexpected lookup ${relative}`);
			return { relativePath: relative, size: tree[relative].length };
		};
		const found = await findPageFiles("site/index.html", html, resolve, async (file) => ({ text: tree[file.relativePath] }));
		const files = await Promise.all(found.files.map(async (used, index) => ({ path: used.path, referencedPath: used.referencedPath, snapshot: await snapshotOf(`file-${index}`, tree[used.referencedPath]) })));
		const importMap = pageImportMap(html);
		const result = await includePageLibraries({
			external: found.external,
			...(importMap ? { importMap } : {}),
			importMaps: found.importMaps,
			page: { relativePath: "site/index.html", served: found.entryPath ?? "", snapshot: page },
			files,
			takesCopies: async () => true,
			snapshotDir: dir,
			fetcher: fetcherOf(served).fetcher,
		});
		const textOf = async (at: string) => fs.readFile(result.files.find((file) => file.path === at)?.snapshot.path ?? "", "utf8");
		return { result, textOf };
	};

	const atlas = "https://unpkg.com/world-atlas@2/countries.json";
	const d3 = "https://unpkg.com/d3@7/dist/d3.js";
	const atlasServed: Record<string, Served> = {
		[atlas]: { type: "application/json", body: "{}" },
		[d3]: { type: "text/javascript", body: "export default 1;" },
	};

	it("rewrites a script's fetch() relative to the page it runs in, and its imports relative to the script", async () => {
		const { result, textOf } = await publishTree(`<script type="module" src="js/main.js"></script>`, {
			"site/js/main.js": `import d3 from "${d3}"; fetch("${atlas}");`,
		}, atlasServed);
		expect(await textOf("js/main.js")).toBe(`import d3 from "../~lib/unpkg.com/d3@7/dist/d3.js"; fetch("./~lib/unpkg.com/world-atlas@2/countries.json");`);
		expect(result.skipped).toEqual([]);
	});

	it("leaves a script's fetch() as it is when it runs in pages at two depths, and says so", async () => {
		const { result, textOf } = await publishTree(`<script type="module" src="js/main.js"></script><iframe src="embed/chart.html"></iframe>`, {
			"site/js/main.js": `import d3 from "${d3}"; fetch("${atlas}");`,
			"site/embed/chart.html": `<script type="module" src="../js/main.js"></script>`,
		}, atlasServed);
		expect(await textOf("js/main.js")).toBe(`import d3 from "../~lib/unpkg.com/d3@7/dist/d3.js"; fetch("${atlas}");`);
		expect(result.skipped).toEqual([
			// As the scanner names a fetch(): from the page it runs in.
			{ reference: atlas, reason: "library_unreachable" },
			{ reference: `embed/chart.html → ${atlas}`, reason: "library_unreachable" },
		]);
		// Nothing loads the copy, so none is uploaded.
		expect(result.files.map((file) => file.sourceUrl).filter(Boolean)).toEqual([d3]);
	});

	it("rewrites a script's import and fetch() of one URL each from its own base", async () => {
		const { result, textOf } = await publishTree(`<script type="module" src="js/main.js"></script>`, {
			"site/js/main.js": `import d3 from "${d3}"; fetch("${d3}");`,
		}, atlasServed);
		expect(await textOf("js/main.js")).toBe(`import d3 from "../~lib/unpkg.com/d3@7/dist/d3.js"; fetch("./~lib/unpkg.com/d3@7/dist/d3.js");`);
		expect(result.skipped).toEqual([]);
	});

	it("still rewrites a script's import of a URL whose fetch() is left for running in pages at two depths", async () => {
		const { result, textOf } = await publishTree(`<script type="module" src="js/main.js"></script><iframe src="embed/chart.html"></iframe>`, {
			"site/js/main.js": `import d3 from "${d3}"; fetch("${d3}");`,
			"site/embed/chart.html": `<script type="module" src="../js/main.js"></script>`,
		}, atlasServed);
		expect(await textOf("js/main.js")).toBe(`import d3 from "../~lib/unpkg.com/d3@7/dist/d3.js"; fetch("${d3}");`);
		expect(result.skipped).toEqual([
			{ reference: d3, reason: "library_unreachable" },
			{ reference: `embed/chart.html → ${d3}`, reason: "library_unreachable" },
		]);
		expect(result.files.map((file) => file.sourceUrl).filter(Boolean)).toEqual([d3]);
	});

	it("keeps an import map prefix on the CDN when one of its imports was not copied, naming those that were", async () => {
		const html = `<script type="importmap">{"imports":{"lib/":"https://esm.sh/lib@1/"}}</script>
<script type="module">import "lib/a.js"; import "lib/b.js";</script>`;
		const { result, text } = await publish(html, {
			"https://esm.sh/lib@1/a.js": { type: "application/javascript", body: "1" },
		});
		expect(importsOf(text)).toEqual({ "lib/a.js": "./~lib/esm.sh/lib@1/a.js", "lib/": "https://esm.sh/lib@1/" });
		expect(result.skipped).toEqual([{ reference: "lib/b.js", reason: "library_unreachable" }]);
	});

	it("keeps an import map prefix on the CDN when a scope maps to the same folder, naming the copies in its imports", async () => {
		const html = `<script type="importmap">{"imports":{"lib/":"https://esm.sh/lib@1/"},"scopes":{"./js/":{"lib/":"https://esm.sh/lib@1/"}}}</script>
<script type="module" src="js/app.js"></script><script type="module">import "lib/a.js";</script>`;
		const { result } = await publishTree(html, { "site/js/app.js": `import "lib/b.js";` }, {
			"https://esm.sh/lib@1/a.js": { type: "application/javascript", body: "1" },
			"https://esm.sh/lib@1/b.js": { type: "application/javascript", body: "2" },
		});
		const map = JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(await fs.readFile(result.page.path, "utf8"))?.[1] ?? "{}");
		// js/app.js still loads lib/b.js, which was not copied, from the CDN.
		expect(map).toEqual({
			imports: { "lib/a.js": "./~lib/esm.sh/lib@1/a.js", "lib/": "https://esm.sh/lib@1/" },
			scopes: { "./js/": { "lib/": "https://esm.sh/lib@1/" } },
		});
		expect(result.files.map((file) => file.sourceUrl).filter(Boolean)).toEqual(["https://esm.sh/lib@1/a.js"]);
		expect(result.skipped).toEqual([]);
	});

	it("leaves a copied module's fetch() as it is where its import of the same path is rewritten", async () => {
		const { files } = await publish(`<script type="module" src="https://unpkg.com/x/main.js"></script>`, {
			"https://unpkg.com/x/main.js": { type: "text/javascript", body: `import "./dep.js"; fetch("./dep.js");` },
			"https://unpkg.com/x/dep.js": { status: 302, location: "/x@2/dep.js" },
			"https://unpkg.com/x@2/dep.js": { type: "text/javascript", body: "1" },
		});
		expect(files.find((file) => file.sourceUrl === "https://unpkg.com/x/main.js")?.text).toBe(`import "../x@2/dep.js"; fetch("./dep.js");`);
	});

	it("keeps no downloaded body a copy is refused for good", async () => {
		// The global gc, reached without --expose-gc on the command line.
		v8.setFlagsFromString("--expose-gc");
		const gc = vm.runInNewContext("gc") as () => void;
		const long = `/b@1/${"x".repeat(2100)}.js`;
		const css = `a { background: url(./a.png) }`;
		// Each body made, by its size: the copied stylesheet's and the refused script's.
		const refusedSize = (3 << 20) + 7;
		const bodies = new Map<number, WeakRef<Buffer>>();
		const concat = Buffer.concat;
		Buffer.concat = ((list: readonly Uint8Array[], length?: number) => {
			const out = concat(list, length);
			if (out.length === refusedSize || out.length === css.length) bodies.set(out.length, new WeakRef(out));
			return out;
		}) as typeof Buffer.concat;
		let alive: { copied: boolean; refused: boolean } | undefined;
		try {
			const { fetcher } = fetcherOf({
				"https://unpkg.com/a@1/a.css": { type: "text/css", body: css },
				"https://unpkg.com/b@1": { status: 302, location: long },
				[`https://unpkg.com${long}`]: { type: "text/javascript", body: Buffer.alloc(refusedSize) },
				"https://unpkg.com/a@1/a.png": { type: "image/png", body: "png" },
			});
			// Asked for in the second wave, once the first is done: the script, its URL too long, was refused by then.
			const watching: LibraryFetch = async (url, init) => {
				if (url.endsWith("/a.png")) {
					await new Promise((resolve) => setImmediate(resolve));
					gc();
					alive = { copied: bodies.get(css.length)?.deref() !== undefined, refused: bodies.get(refusedSize)?.deref() !== undefined };
				}
				return fetcher(url, init);
			};
			const html = `<link rel="stylesheet" href="https://unpkg.com/a@1/a.css"><script src="https://unpkg.com/b@1"></script>`;
			const result = await includePageLibraries({
				external: (await findPageFiles("site/index.html", html, async () => { throw new Error("unexpected lookup"); })).external,
				page: { relativePath: "site/index.html", served: "", snapshot: await snapshotOf("page.html", html) },
				files: [],
				takesCopies: async () => true,
				snapshotDir: dir,
				fetcher: watching,
			});
			expect(result.skipped).toEqual([{ reference: "https://unpkg.com/b@1", reason: "library_unreachable" }]);
		} finally {
			Buffer.concat = concat;
		}
		expect([...bodies.keys()].sort((a, b) => a - b)).toEqual([css.length, refusedSize]);
		// The copy's body is kept for upload; the refused one's is let go.
		expect(alive).toEqual({ copied: true, refused: false });
	});

	it("leaves no part of a snapshot whose write failed", async () => {
		const writeFile = fs.writeFile.bind(fs);
		const { result } = await publish(`<script src="https://unpkg.com/a@1/a.js"></script>`, {
			"https://unpkg.com/a@1/a.js": { type: "text/javascript", body: "a" },
		}, {
			prepare: () => {
				vi.spyOn(fs, "writeFile").mockImplementationOnce(async (target) => {
					await writeFile(target as string, "part");
					throw new Error("disk failed");
				});
			},
		}).then((value) => ({ result: value }), (error: Error) => ({ result: error }));
		vi.restoreAllMocks();
		expect(result).toEqual(new Error("disk failed"));
		expect(await fs.readdir(dir)).toEqual(["page.html"]);
	});
});
