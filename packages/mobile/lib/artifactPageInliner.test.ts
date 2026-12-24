import { describe, expect, it, vi } from "vitest";
import { CARD_PAGE_LIMITS, inlineArtifactPage as inline, LOCAL_PAGE_LIMITS, resolveArtifactReference, type ArtifactAssetLoader, type InlineLimits } from "./artifactPageInliner";

/** `ao render`'s limits, as the viewer used before its pages kept their files on the phone. */
const FULL_PAGE_LIMITS: InlineLimits = { name: "full", imageBytes: 10 << 20, pageBytes: 25 << 20 };

const inlineArtifactPage = (html: string, pagePath: string, load: ArtifactAssetLoader) => inline(html, pagePath, load, "ao-1", FULL_PAGE_LIMITS);

function loader(files: Record<string, string>, images: Record<string, number> = {}): ArtifactAssetLoader & { asset: ReturnType<typeof vi.fn> } {
	return {
		text: async (path) => files[path],
		asset: vi.fn(async (path: string) => path in images ? { uri: `data:image/png;base64,${path}`, bytes: images[path]! } : undefined),
	};
}

describe("inlineArtifactPage", () => {
	it("writes the page's images into it, once per file", async () => {
		const load = loader({}, { "deck/thumbs/a.png": 10 });
		const page = await inlineArtifactPage('<img src="thumbs/a.png" srcset="thumbs/a@2x.png 2x"><img src=\'./thumbs/a.png\'>', "deck/index.html", load);
		expect(page.html).toBe('<img src="data:image/png;base64,deck/thumbs/a.png"><img src=\'data:image/png;base64,deck/thumbs/a.png\'>');
		expect(load.asset).toHaveBeenCalledTimes(1);
		expect(page.skipped).toEqual([]);
	});

	it("inlines a stylesheet, resolving its url(...) against the stylesheet's own folder", async () => {
		const load = loader({ "css/site.css": "body{background:url('../img/bg.png')}" }, { "img/bg.png": 10 });
		const page = await inlineArtifactPage('<link rel="stylesheet" href="css/site.css"><p style="background:url(img/bg.png)">x</p>', "index.html", load);
		expect(page.html).toBe('<style>body{background:url(data:image/png;base64,img/bg.png)}</style><p style="background:url(data:image/png;base64,img/bg.png)">x</p>');
	});

	it("inlines a script, keeping its other attributes and its text from closing the tag", async () => {
		const load = loader({ "app.js": 'document.write("</script>")' });
		const page = await inlineArtifactPage('<script type="module" src="app.js"></script>', "index.html", load);
		expect(page.html).toBe('<script type="module" >document.write("<\\/script>")</script>');
	});

	it("leaves web URLs, data URIs and missing files as written, and reports the missing", async () => {
		const load = loader({});
		const html = '<img src="https://example.com/a.png"><img src="data:image/gif;base64,R0"><img src="gone.png"><img src="../outside.png">';
		const page = await inlineArtifactPage(html, "index.html", load);
		expect(page.html).toBe(html);
		expect(page.skipped).toEqual(["gone.png"]);
	});

	it("keeps an image over the render size limit as a reference", async () => {
		const load = loader({}, { "huge.png": FULL_PAGE_LIMITS.imageBytes + 1 });
		const page = await inlineArtifactPage('<img src="huge.png">', "index.html", load);
		expect(page.html).toBe('<img src="huge.png">');
		expect(page.skipped).toEqual(["huge.png"]);
	});

	it("holds a card's page to the card budget, asking the loader not to read a larger image", async () => {
		const load = loader({}, { "logo.png": 20 << 10, "screenshot.png": 2 << 20 });
		const page = await inline('<img src="logo.png"><img src="screenshot.png">', "index.html", load, "ao-1", CARD_PAGE_LIMITS);
		expect(page.html).toBe('<img src="data:image/png;base64,logo.png"><img src="screenshot.png">');
		expect(page.skipped).toEqual(["screenshot.png"]);
		expect(load.asset).toHaveBeenCalledWith("screenshot.png", CARD_PAGE_LIMITS.imageBytes);
	});

	it("never rewrites code: inline and linked scripts keep their src and srcset text", async () => {
		const inlineScript = '<script>const srcset = "a.png 1x"; el.innerHTML = `<img src="${url}">`;</script>';
		const load = loader({ "app.js": 'document.body.innerHTML = \'<img src="logo.png" srcset="logo@2x.png 2x">\';' }, { "logo.png": 10 });
		const page = await inlineArtifactPage(`${inlineScript}<script src="app.js"></script><img src="logo.png">`, "index.html", load);
		expect(page.html).toBe(`${inlineScript}<script >document.body.innerHTML = '<img src="logo.png" srcset="logo@2x.png 2x">';</script><img src="data:image/png;base64,logo.png">`);
		expect(load.asset).toHaveBeenCalledTimes(1);
	});

	it("loads linked files side by side, and one file once while it loads", async () => {
		const started: string[] = [];
		const finish: Array<() => void> = [];
		const load: ArtifactAssetLoader = {
			text: async () => undefined,
			asset: (path) => new Promise((resolve) => {
				started.push(path);
				finish.push(() => resolve({ uri: `data:${path}`, bytes: 1 }));
			}),
		};
		const pending = inline('<img src="a.png"><img src="b.png"><img src="a.png"><img src="c.png">', "index.html", load, "ao-1", FULL_PAGE_LIMITS);
		await new Promise((resolve) => setTimeout(resolve, 0));
		// All three files started before any finished.
		expect(started).toEqual(["a.png", "b.png", "c.png"]);
		finish.forEach((done) => done());
		expect((await pending).html).toBe('<img src="data:a.png"><img src="data:b.png"><img src="data:a.png"><img src="data:c.png">');
	});

	it("leaves an image the loader declined to read as written", async () => {
		const load: ArtifactAssetLoader = { text: async () => undefined, asset: async () => ({ uri: "", bytes: 5 << 20 }) };
		const page = await inline('<img src="big.png">', "index.html", load, "ao-1", CARD_PAGE_LIMITS);
		expect(page.html).toBe('<img src="big.png">');
	});

	it("counts a data: URI at every place it is written, so repeats can't take a page past its budget", async () => {
		// One file, linked three times: each place holds the whole URI.
		const uri = `data:image/png;base64,${"A".repeat(400)}`;
		const load: ArtifactAssetLoader = { text: async () => undefined, asset: vi.fn(async () => ({ uri, bytes: 300 })) };
		const limits: InlineLimits = { name: "t", imageBytes: 1000, pageBytes: 1000 };
		const html = '<img src="logo.png"><img src="logo.png"><img src="logo.png">';
		const page = await inline(html, "index.html", load, "ao-1", limits);
		expect(page.html).toBe(`<img src="${uri}"><img src="${uri}"><img src="logo.png">`);
		expect(page.html.length).toBeLessThanOrEqual(limits.pageBytes);
		expect(page.skipped).toEqual(["logo.png"]);
		expect(load.asset).toHaveBeenCalledTimes(1);
	});

	it("links a local copy by name wherever the page links the file, counting its size once", async () => {
		const asset = vi.fn(async (path: string) => ({ uri: `f-${path}`, bytes: 60, local: true }));
		const load: ArtifactAssetLoader = { text: async () => undefined, asset };
		const html = '<img src="logo.png"><p style="background:url(logo.png)"></p><img src="logo.png"><video src="demo.mp4"></video><img src="extra.png">';
		const limits: InlineLimits = { name: "t", imageBytes: 100, pageBytes: html.length + 150 };
		const page = await inline(html, "index.html", load, "ao-1", limits);
		// logo.png counts once (60), demo.mp4 60 more; extra.png would pass the budget.
		expect(page.html).toBe('<img src="f-logo.png"><p style="background:url(f-logo.png)"></p><img src="f-logo.png"><video src="f-demo.mp4"></video><img src="extra.png">');
		expect(page.skipped).toEqual(["extra.png"]);
		expect(asset).toHaveBeenCalledWith("logo.png", 100);
	});

	it("keeps no local copy that finished past the page's budget", async () => {
		// Both start side by side, each asked for up to what was left then.
		const asset = vi.fn(async (path: string) => ({ uri: `f-${path}`, bytes: 90, local: true }));
		const html = '<img src="a.png"><video src="big.mp4"></video>';
		const limits: InlineLimits = { name: "t", imageBytes: 100, pageBytes: html.length + 150 };
		const page = await inline(html, "index.html", { text: async () => undefined, asset }, "ao-1", limits);
		expect(page.html).toBe('<img src="f-a.png"><video src="big.mp4"></video>');
		expect(page.skipped).toEqual(["big.mp4"]);
	});

	describe("reads attributes as the browser does", () => {
		const files = { "a.css": "p{background:url(bg.png)}", "a.js": "run()" };
		const images = { "a.png": 1, "b.png": 1, "bg.png": 1, "p.png": 1, "v.mp4": 1 };
		const uri = (path: string) => `data:image/png;base64,${path}`;
		const A = uri("a.png");

		it.each([
			["an image", "<img src=a.png>", `<img src="${A}">`],
			["an image before other attributes", "<IMG SRC = a.png alt=x>", `<IMG SRC = "${A}" alt=x>`],
			["a self-closed image", "<img src=a.png/>", `<img src="${A}">`],
			["a self-closed image after a space", "<img src=a.png />", `<img src="${A}" />`],
			["a query string", "<img src=a.png?v=1&w=2>", `<img src="${A}">`],
			["a video's poster and source", "<video poster=p.png src=v.mp4><source src=v.mp4></video>", `<video poster="${uri("p.png")}" src="${uri("v.mp4")}"><source src="${uri("v.mp4")}"></video>`],
			["a srcset", "<img src=a.png srcset=b.png>", `<img src="${A}">`],
			["a srcset mixing remote and local files", `<img src="a.png" srcset="https://x.test/a.png 1x, b.png 2x"><img src="a.png" srcset="data:image/gif;base64,R0 1x,b.png 2x"><img src="a.png" srcset="https://x.test/a.png, b.png 2x">`, `<img src="${A}">`.repeat(3)],
			["a stylesheet", "<link rel=stylesheet href=a.css>", `<style>p{background:url(${uri("bg.png")})}</style>`],
			["a script", "<script src=a.js defer></script>", "<script  defer>run()</script>"],
			["a style", "<p style=background:url(bg.png)>", `<p style="background:url(${uri("bg.png")})">`],
			["a style holding quotes", `<p style=background:url("bg.png"),url("https://x.test/a.png")>`, `<p style="background:url(${uri("bg.png")}),url(&quot;https://x.test/a.png&quot;)">`],
		])("inlines %s named without quotes", async (_name, html, expected) => {
			const page = await inlineArtifactPage(html, "index.html", loader(files, images));
			expect(page.html).toBe(expected);
			expect(page.skipped).toEqual([]);
		});

		it.each([
			["an apostrophe in an unquoted value", `<img alt=O'Reilly src=a.png><img alt='x' src="b.png">`, `<img alt=O'Reilly src="${A}"><img alt='x' src="${uri("b.png")}">`],
			["a > inside a quoted value", `<img alt="it's a > b" src="a.png">`, `<img alt="it's a > b" src="${A}">`],
			["a poster and a source, both quoted", `<video poster="p.png" src="v.mp4">`, `<video poster="${uri("p.png")}" src="${uri("v.mp4")}">`],
			["data-src before src", `<img data-src="b.png" src="a.png">`, `<img data-src="${uri("b.png")}" src="${A}">`],
			["an apostrophe in a comment", "<!-- don't --><img src=a.png>", `<!-- don't --><img src="${A}">`],
		])("finds the image after %s", async (_name, html, expected) => {
			expect((await inlineArtifactPage(html, "index.html", loader(files, images))).html).toBe(expected);
		});

		it.each([
			"<img src=https://x.test/a.png><img src=//x.test/a.png><img src=data:image/gif;base64,R0==>",
			`<img srcset="data:image/gif;base64,R0 1x, https://x.test/w_1,h_2/a.png 2x">`,
			`<img srcset=https://x.test/a.png><img srcset="//x.test/a.png 1x, //x.test/b.png 2x">`,
			`<img alt="src=a.png" title='<img src=a.png>'><p title="x srcset=a.png style=background:url(a.png)">src=a.png</p>`,
			"<!-- <img src=a.png> --><textarea><img src=a.png></textarea><title><img src=a.png></title>",
			"<script>const src=a.png; el.innerHTML = '<img src=a.png srcset=b.png>';</script>",
			"<style>/* <img src=a.png> */</style>",
			`<script data-src="a.js"></script><link rel=stylesheet data-href=a.css>`,
			"<img src=><img src><img src=",
			`<img src src="a.png"><img src='' src="a.png">`,
			`<img alt="unterminated src=a.png><img src=a.png>`,
		])("leaves %s as written", async (html) => {
			const load = loader(files, images);
			expect((await inlineArtifactPage(html, "index.html", load)).html).toBe(html);
			expect(load.asset).not.toHaveBeenCalled();
		});

		it.each([
			["an unclosed quote on every tag", `<img alt="`],
			["unclosed tags", "<img "],
			["unclosed comments", "<!-- "],
			["unclosed style blocks", "<style>"],
			["whitespace", " "],
			["bare names", "<img a "],
		])("stays linear on megabytes of %s", async (_name, piece) => {
			const html = `<img ${piece.repeat(Math.ceil((2 << 20) / piece.length))}`;
			const started = performance.now();
			expect((await inlineArtifactPage(html, "index.html", loader({}))).html).toBe(html);
			expect(performance.now() - started).toBeLessThan(3000);
		});

		it.each(["script", "style", "textarea", "title"])("stays linear on closing %s tags that never end", async (tag) => {
			const html = `<${tag}>${`</${tag} `.repeat(32_000)}`;
			const started = performance.now();
			expect((await inlineArtifactPage(html, "index.html", loader({}))).html).toBe(html);
			expect(performance.now() - started).toBeLessThan(1000);
		});
	});

	it("lets the viewer's page take in a page of screenshots and a video, which the old limits cut", () => {
		const screenshots = 4 * 8.2 * (1 << 20);
		const video = 9 * (1 << 20);
		expect(screenshots + video).toBeLessThan(LOCAL_PAGE_LIMITS.pageBytes);
		expect(screenshots + video).toBeGreaterThan(FULL_PAGE_LIMITS.pageBytes);
	});
});

describe("resolveArtifactReference", () => {
	it("maps an absolute path into this session's artifact folder back into the folder", () => {
		expect(resolveArtifactReference("index.html", "/Users/me/.ao/data/artifacts/ao-1/shots/a.jpg", "ao-1")).toBe("shots/a.jpg");
		expect(resolveArtifactReference("index.html", "C:\\Users\\me\\.ao\\data\\artifacts\\ao-1\\a.png", "ao-1")).toBe("a.png");
	});

	it("refuses another session's folder, other absolute paths, and escapes", () => {
		expect(resolveArtifactReference("index.html", "/Users/me/.ao/data/artifacts/ao-2/a.jpg", "ao-1")).toBeUndefined();
		expect(resolveArtifactReference("index.html", "/etc/passwd", "ao-1")).toBeUndefined();
		expect(resolveArtifactReference("index.html", "/x/artifacts/ao-1/../../etc/a.png", "ao-1")).toBeUndefined();
		expect(resolveArtifactReference("index.html", "//cdn.example.com/a.png", "ao-1")).toBeUndefined();
	});
});
