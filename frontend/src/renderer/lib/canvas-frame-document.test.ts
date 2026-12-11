import { describe, expect, it } from "vitest";
import { buildFrameDocument, fontFacesOf, frameCss, frameElementAt, framePathOf, isFontStylesheet, pageFontFamily, safeUrl } from "./canvas-frame-document";

const BASE = "http://127.0.0.1:3501/api/v1/sessions/s/canvas/frames/f?v=1";

describe("buildFrameDocument", () => {
	it("drops what runs or embeds and keeps the design", () => {
		const { root } = buildFrameDocument(
			`<html><head><title>t</title><script>alert(1)</script><style>h1{color:red}</style></head>` +
				`<body onload="x()"><h1 onclick="y()" class="t">Hi</h1><a href="javascript:z()">a</a><a href="https://example.com">b</a>` +
				`<iframe src="https://example.com"></iframe><img src="javascript:alert(1)"><img src="pic.png"><noscript>n</noscript></body></html>`,
			BASE,
		);
		const out = root.outerHTML;
		for (const gone of ["<script", "alert(1)", "onload", "onclick", "javascript:", "<iframe", "<noscript", "<title"]) expect(out).not.toContain(gone);
		expect(root.querySelector("style")?.textContent).toBe("h1{color:red}");
		expect(root.querySelector("h1")?.className).toBe("t");
		expect(root.querySelector('a[href="https://example.com/"]')?.getAttribute("tabindex")).toBe("-1");
		expect(root.querySelectorAll("img")[1]?.getAttribute("src")).toBe("http://127.0.0.1:3501/api/v1/sessions/s/canvas/frames/pic.png");
	});

	it("cleans the html element itself", () => {
		const { root } = buildFrameDocument(`<html onanimationstart="x()" style="height:100vh"><body>b</body></html>`, BASE);
		expect(root.hasAttribute("onanimationstart")).toBe(false);
		expect(root.getAttribute("style")).toBe("height:100cqh");
	});

	it("collects font stylesheets and @font-face for the app's document", () => {
		const { root, fontLinks, fontFaces } = buildFrameDocument(
			`<html><head><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter"><link rel="preload" href="x.js">` +
				`<style>@font-face{font-family:A;src:url(https://example.com/a.woff2)} body{font-family:A}</style></head><body></body></html>`,
			BASE,
		);
		expect(fontLinks).toEqual(["https://fonts.googleapis.com/css2?family=Inter"]);
		expect(fontFaces).toHaveLength(1);
		expect(root.querySelector('link[rel="preload"]')).toBeNull();
	});

	it("names a frame's own font families after their files, so frames never swap fonts", () => {
		const page = (file: string) =>
			`<html><head><style>@font-face{font-family:"Heading";src:url(https://example.com/${file})} h1{font:700 20px Heading, serif}</style></head>` +
			`<body><p style="font-family: 'Heading'">x</p></body></html>`;
		const a = buildFrameDocument(page("a.woff2"), BASE);
		const b = buildFrameDocument(page("b.woff2"), BASE);
		const again = buildFrameDocument(page("a.woff2"), BASE);
		const family = (faces: string[]) => /font-family:"([^"]+)"/.exec(faces[0]!)?.[1];
		expect(family(a.fontFaces)).not.toBe(family(b.fontFaces));
		expect(again.fontFaces).toEqual(a.fontFaces);
		expect(pageFontFamily(family(a.fontFaces)!)).toBe("Heading");
		expect(a.root.querySelector("style")!.textContent).toContain(`h1{font:700 20px "${family(a.fontFaces)}", serif}`);
		expect(a.root.querySelector("p")!.getAttribute("style")).toBe(`font-family: "${family(a.fontFaces)}"`);
	});

	it("renames only whole families, on the root too", () => {
		const { root, fontFaces } = buildFrameDocument(
			`<html style="font-family:Inter"><head><style>@font-face{font-family:Inter;src:url(https://example.com/i.woff2)}` +
				` h1{font-family:Inter Display, 'Inter', sans-serif} h2{font:italic 700 20px/1.2 Inter,serif !important}</style></head><body></body></html>`,
			BASE,
		);
		const name = /font-family:"([^"]+)"/.exec(fontFaces[0]!)![1]!;
		const css = root.querySelector("style")!.textContent!;
		expect(css).toContain(`h1{font-family:Inter Display, "${name}", sans-serif}`);
		expect(css).toContain(`h2{font:italic 700 20px/1.2 "${name}",serif !important}`);
		expect(root.getAttribute("style")).toBe(`font-family:"${name}"`);
	});

	it("renames a family named with a $ literally, and after a keyword size", () => {
		const { root, fontFaces } = buildFrameDocument(
			`<html><head><style>@font-face{font-family:"Cash $&";src:url(https://example.com/c.woff2)} h1{font:bold large "Cash $&", serif}</style></head><body></body></html>`,
			BASE,
		);
		const name = /font-family:"([^"]+)"/.exec(fontFaces[0]!)![1]!;
		expect(pageFontFamily(name)).toBe("Cash $&");
		expect(root.querySelector("style")!.textContent).toContain(`h1{font:bold large "${name}", serif}`);
	});
});

describe("frameCss", () => {
	it("never lets a page style the frame's host", () => {
		const css = frameCss(":host{position:fixed!important} :HOST(.a){z-index:9} :host-context(body){inset:0} :ho\\73 t{top:0} a:hover{color:red}");
		expect(css).not.toMatch(/:host|ho\\73/i);
		expect(css).toContain("a:hover{color:red}");
	});

	it("rewrites viewport lengths only, not names, strings or urls", () => {
		expect(frameCss('.h-100vh{height:100vh;background:url(hero-50vw.png);content:"10vh"} #a50vw{margin:-5vh calc(100vw - 2px)}')).toBe(
			'.h-100vh{height:100cqh;background:url(hero-50vw.png);content:"10vh"} #a50vw{margin:-5cqh calc(100cqw - 2px)}',
		);
	});

	it("maps the viewport to the frame", () => {
		expect(frameCss(":root{--a:1} .h{height:100vh;width:50vw}")).toBe("html{--a:1} .h{height:100cqh;width:50cqw}");
		expect(frameCss("@media (max-width: 600px){a{b:c}}")).toContain("@container (max-width: 600px)");
		expect(frameCss("@media print{a{b:c}}")).toContain("@media print");
	});
});

describe("fontFacesOf", () => {
	it("finds each @font-face block", () => {
		expect(fontFacesOf("@font-face{font-family:A} p{} @font-face{font-family:B}")).toHaveLength(2);
	});
});

describe("isFontStylesheet", () => {
	it("allows only the font services' stylesheet endpoints", () => {
		expect(isFontStylesheet("https://fonts.googleapis.com/css2?family=Inter")).toBe(true);
		expect(isFontStylesheet("https://cdn.jsdelivr.net/npm/@fontsource/inter@5.0.0/index.css")).toBe(true);
		expect(isFontStylesheet("https://cdn.jsdelivr.net/gh/someone/repo/@fontsource/x.css")).toBe(false);
		expect(isFontStylesheet("https://fonts.cdnfonts.com/s/1/evil.css")).toBe(false);
		expect(isFontStylesheet("http://fonts.googleapis.com/css2?family=Inter")).toBe(false);
	});
});

describe("safeUrl", () => {
	it("allows web and data images, never script", () => {
		expect(safeUrl("javascript:alert(1)", BASE)).toBeNull();
		expect(safeUrl("data:text/html,<p>", BASE)).toBeNull();
		expect(safeUrl("data:image/png;base64,AAAA", BASE)).toBe("data:image/png;base64,AAAA");
		expect(safeUrl("#top", BASE)).toBe("#top");
	});
});

describe("frame paths", () => {
	it("round trip, skipping dropped tags without shifting places", () => {
		const { root } = buildFrameDocument(`<html><body><main><p>a</p><script></script><p>b</p></main></body></html>`, BASE);
		const body = root.querySelector("body")!;
		const second = body.querySelectorAll("p")[1]!;
		expect(framePathOf(second, body)).toBe("body>main:1>p:2");
		expect(frameElementAt(body, "body>main:1>p:2")).toBe(second);
		expect(frameElementAt(body, "body>main:1>p:3")).toBeNull();
	});
});
