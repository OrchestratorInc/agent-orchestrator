import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clampRenderHeight,
	cloudRenderTarget,
	measuredRenderHeight,
	mediaFileName,
	readArtifactRef,
	readMediaRef,
	readRenderClipboardWriteRequest,
	readRenderContentHeight,
	readRenderImageRequest,
	readRenderLinkRequest,
	readRenderRef,
	readRenderSelection,
	readRenderTheme,
	renderFileName,
	renderThemeFragment,
	renderThemeMessage,
} from "./render-frame";

describe("render-frame helpers", () => {
	afterEach(() => {
		document.documentElement.removeAttribute("data-theme");
		document.documentElement.style.cssText = "";
	});

	it("accepts only a well-formed render reference with a render route path", () => {
		const ok = { event: "render" as const, render: { id: "r1", title: "Chart", height: 5000, path: "/api/v1/sessions/p-1/renders/r1" } };
		expect(readRenderRef(ok)).toEqual({ id: "r1", title: "Chart", height: 2000, path: "/api/v1/sessions/p-1/renders/r1" });
		expect(readRenderRef({ event: "render" as const, render: { ...ok.render, path: "https://evil.example/x" } })).toBeUndefined();
		expect(readRenderRef({ event: "steer" as const })).toBeUndefined();
		expect(clampRenderHeight(3)).toBe(80);
	});

	it("accepts only a well-formed media reference with a media route path", () => {
		const ok = {
			event: "media" as const,
			media: {
				id: "m1.mp4",
				kind: "video" as const,
				mimeType: "video/mp4",
				title: "Login demo",
				caption: "After fix",
				filename: "demo.mp4",
				bytes: 4096,
				path: "/api/v1/sessions/p-1/media/m1.mp4",
			},
		};
		expect(readMediaRef(ok)).toEqual(ok.media);
		expect(readMediaRef({ event: "media" as const, media: { ...ok.media, path: "https://evil.example/x.mp4" } })).toBeUndefined();
		expect(readMediaRef({ event: "media" as const, media: { ...ok.media, kind: "audio" as never } })).toBeUndefined();
		expect(readMediaRef({ event: "render" as const })).toBeUndefined();
		// A photo's pixel size is kept only as a pair of positive whole numbers.
		expect(readMediaRef({ event: "media" as const, media: { ...ok.media, width: 600, height: 640 } })).toMatchObject({ width: 600, height: 640 });
		for (const size of [{ width: 600 }, { width: 0, height: 640 }, { width: 600, height: -1 }, { width: 1.5, height: 2 }, { width: "600", height: 640 }]) {
			const ref = readMediaRef({ event: "media" as const, media: { ...ok.media, ...size } as never });
			expect(ref).toBeDefined();
			expect(ref).not.toHaveProperty("width");
			expect(ref).not.toHaveProperty("height");
		}
		expect(mediaFileName({ id: "m1.mp4", title: "Login demo.mp4", filename: "demo.mp4" })).toBe("Login demo.mp4");
		expect(mediaFileName({ id: "m2.png", title: "Before / After", filename: "shot.png" })).toBe("Before After.png");
	});

	it("reads a cloud session's render route, only for a cloud chat, and nothing that only resembles it", () => {
		const path = "/api/cloud/v1/orgs/org-1/sessions/s-1/renders/r1";
		expect(readRenderRef({ event: "render" as const, render: { id: "r1", title: "Chart", height: 400, path } }, "cloud")).toMatchObject({ path });
		// A daemon or remote host's chat never frames a cloud page, nor a cloud chat a daemon one.
		expect(readRenderRef({ event: "render" as const, render: { id: "r1", title: "Chart", height: 400, path } })).toBeUndefined();
		expect(readRenderRef({ event: "render" as const, render: { id: "r1", title: "Chart", height: 400, path: "/api/v1/sessions/s-1/renders/r1" } }, "cloud")).toBeUndefined();
		expect(cloudRenderTarget(path)).toEqual({ orgId: "org-1", sessionId: "s-1", renderId: "r1" });
		expect(cloudRenderTarget("/api/v1/sessions/s-1/renders/r1")).toBeUndefined();
		for (const bad of [
			"/api/cloud/v1/orgs/org-1/sessions/s-1/renders/r1/access",
			"/api/cloud/v1/render-pages/token",
			"https://evil.example/api/cloud/v1/orgs/o/sessions/s/renders/r",
		]) {
			expect(readRenderRef({ event: "render" as const, render: { id: "r1", title: "Chart", height: 400, path: bad } }, "cloud"), bad).toBeUndefined();
		}
	});

	it("accepts only a relative artifact path and a name, and keeps only those", () => {
		const artifact = { path: "q3/Q3 (final).html", name: "Q3 (final).html", url: "/api/v1/sessions/p-1/artifact-files/q3/Q3%20%28final%29.html" };
		const read = (fields: Record<string, unknown>) => readArtifactRef({ event: "artifact" as const, artifact: { ...artifact, ...fields } as never });
		expect(read({})).toEqual({ path: "q3/Q3 (final).html", name: "Q3 (final).html" });
		for (const bad of [
			{ path: "" },
			{ path: "/etc/report.html" },
			{ path: "\\share\\report.html" },
			{ path: "C:/report.html" },
			{ path: "../report.html" },
			{ path: "q3/../../report.html" },
			{ path: "q3\\..\\report.html" },
			{ path: 7 },
			{ name: undefined },
		]) {
			expect(read(bad), JSON.stringify(bad)).toBeUndefined();
		}
		expect(readArtifactRef({ event: "render" as const, artifact } as never)).toBeUndefined();
		expect(readArtifactRef(undefined)).toBeUndefined();
	});

	it("keeps measured heights only when they are 1-16 positive integer pairs in increasing width", () => {
		const render = { id: "r1", title: "Chart", height: 400, path: "/api/v1/sessions/p-1/renders/r1" };
		const read = (heights: unknown) => readRenderRef({ event: "render" as const, render: { ...render, heights } as never });
		const heights: Array<[number, number]> = [
			[320, 600],
			[640, 300],
		];
		expect(read(heights)).toEqual({ ...render, heights });
		expect(read(undefined)).toEqual(render);
		for (const bad of [
			"320x600",
			[],
			Array.from({ length: 17 }, (_, index) => [320 + index, 100]),
			[[320, 600], [320, 300]],
			[[640, 300], [320, 600]],
			[[320, 0]],
			[[320, 412.5]],
			[[320, Number.POSITIVE_INFINITY]],
			[[320, "600"]],
			[[320, 600, 1]],
			[null],
		]) {
			// The page still shows, at the agent's height.
			expect(read(bad)).toEqual(render);
		}
	});

	it("sizes a frame from the heights measured nearest its width", () => {
		const heights: Array<[number, number]> = [
			[360, 1400],
			[600, 700],
			[1024, 820],
		];
		expect(measuredRenderHeight(heights, 600)).toBe(700);
		expect(measuredRenderHeight(heights, 480)).toBe(1400);
		expect(measuredRenderHeight(heights, 800)).toBe(820);
		expect(measuredRenderHeight(heights, 300)).toBe(1400);
		expect(measuredRenderHeight(heights, 1600)).toBe(820);
		expect(measuredRenderHeight([[500, 250]], 90)).toBe(250);
	});

	it("names a saved page with the words of its title", () => {
		expect(renderFileName("Weekly spend")).toBe("Weekly spend.html");
		expect(renderFileName('CI <main>: p95 / p99 | "flaky"?')).toBe("CI main p95 p99 flaky.html");
		expect(renderFileName("line one\r\nline two\u0000\u007f")).toBe("line one line two.html");
		expect(renderFileName("")).toBe("Page.html");
		expect(renderFileName("  ***  ")).toBe("Page.html");
		expect(renderFileName("\ufeffBOM\ufefftitle\ufeff")).toBe("BOM title.html");
		expect(renderFileName("ab ".repeat(50))).toBe(`${"ab ".repeat(40).trim()}.html`);
		expect(renderFileName("ж".repeat(125))).toBe(`${"ж".repeat(120)}.html`);
		expect(renderFileName("😀".repeat(121))).toBe(`${"😀".repeat(120)}.html`);
	});

	it("reads only the bootstrap's own protocol messages", () => {
		expect(readRenderContentHeight({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 412.4 } })).toBe(412.4);
		expect(readRenderContentHeight({ method: "ui/notifications/size-changed", params: { height: 412 } })).toBeUndefined();
		expect(readRenderLinkRequest({ jsonrpc: "2.0", id: 1, method: "ui/open-link", params: { url: "https://x.dev/a" } })).toBe("https://x.dev/a");
		expect(readRenderLinkRequest({ jsonrpc: "2.0", id: 1, method: "ui/open-link", params: { url: "javascript:alert(1)" } })).toBeUndefined();
		const link = (url: unknown) => readRenderLinkRequest({ jsonrpc: "2.0", method: "ui/open-link", params: { url } });
		expect(link("HTTPS://Example.com/a b")).toBe("https://example.com/a%20b");
		for (const url of [
			" JavaScript:alert(1)",
			"data:text/html,<script>alert(1)</script>",
			"file:///etc/passwd",
			"blob:https://example.com/0b6e7a3c",
			"ao-app://shared-artifact?url=x",
			"vscode://file/etc/passwd",
			"ms-msdt:/id PCWDiagnostic",
			"https://user:pass@evil.example/",
			"https://github.com@evil.example/",
			"/relative",
			"//evil.example/",
			"",
			`https://example.com/${"a".repeat(9000)}`,
			// Short as sent, over the limit once percent-encoded.
			`https://example.com/${"é".repeat(3000)}`,
			{ href: "https://example.com/" },
		]) expect(link(url), String(url)).toBeUndefined();
		const selection = (params: unknown) => readRenderSelection({ jsonrpc: "2.0", method: "ao/selection", params });
		const box = { left: 1, top: 2, width: 3, height: 4 };
		expect(selection({ text: "" })).toEqual({ text: "" });
		expect(selection({ text: "Picked", first: box, extent: box })).toEqual({ text: "Picked", first: box, extent: box });
		expect(selection({ first: box, extent: box })).toEqual({ first: box, extent: box });
		expect(selection({ text: "Picked", first: box })).toBeUndefined();
		expect(selection({ text: 7, first: box, extent: box })).toBeUndefined();
		expect(selection({ text: "Picked", first: { ...box, left: Number.NaN }, extent: box })).toBeUndefined();
		const image = (params: unknown) => readRenderImageRequest({ jsonrpc: "2.0", method: "ao/open-image", params });
		expect(image({ src: "data:image/png;base64,AA==", alt: "Before" })).toEqual({ src: "data:image/png;base64,AA==", alt: "Before" });
		expect(image({ src: "DATA:IMAGE/svg+xml,<svg/>" })).toEqual({ src: "DATA:IMAGE/svg+xml,<svg/>", alt: "" });
		for (const src of [
			"https://evil.example/?d=secret",
			"https://192.168.1.1/x.png",
			"http://127.0.0.1:3001/api/v1/sessions",
			"//evil.example/x.png",
			"blob:null/1",
			"data:text/html,<b>x</b>",
			"javascript:alert(1)",
			7,
		]) {
			expect(image({ src })).toBeUndefined();
		}
	});

	it("maps AO tokens to the agent-facing variables and follows data-theme", () => {
		document.documentElement.style.setProperty("--color-bg-primary", "rgb(1, 2, 3)");
		document.documentElement.setAttribute("data-theme", "light");
		const theme = readRenderTheme();
		expect(theme.appearance).toBe("light");
		expect(theme.variables["--background"]).toBe("rgb(1, 2, 3)");
		expect(theme.variables["--chart-6"]).toBeDefined();
	});

	it("hands the page its display mode in the fragment and in every context message", () => {
		const theme = { appearance: "light" as const, variables: { "--background": "#fff" } };
		const fragment = renderThemeFragment(theme, "fullscreen");
		expect(fragment.startsWith("#ao-theme=")).toBe(true);
		expect(JSON.parse(decodeURIComponent(fragment.slice("#ao-theme=".length)))).toEqual({
			appearance: "light",
			variables: { "--background": "#fff" },
			displayMode: "fullscreen",
			wrapContent: false,
			openImages: true,
		});
		expect(renderThemeMessage(theme, "inline")).toEqual({
			jsonrpc: "2.0",
			method: "ui/notifications/host-context-changed",
			params: { theme: "light", styles: { variables: { "--background": "#fff" } }, displayMode: "inline", wrapContent: false, openImages: true },
		});
	});

	it("carries the wrapping choice in initial and live context", () => {
		const theme = { appearance: "dark" as const, variables: {} };
		const fragment = renderThemeFragment(theme, "inline", true);
		expect(JSON.parse(decodeURIComponent(fragment.slice("#ao-theme=".length)))).toMatchObject({ wrapContent: true });
		expect(renderThemeMessage(theme, "fullscreen", true).params.wrapContent).toBe(true);
		expect(renderThemeMessage(theme, "inline", false).params.wrapContent).toBe(false);
	});
});

// The bootstrap runs after comment mode (pagecomments.Core), as renderpage embeds them.
const bootstrapSource = `${readFileSync("../backend/pkg/pagecomments/comment_mode.js", "utf8")}\n${readFileSync("../backend/internal/renderpage/text_edit.js", "utf8")}\n${readFileSync("../backend/internal/renderpage/deck_mode.js", "utf8")}\n${readFileSync("../backend/internal/renderpage/render_bootstrap.js", "utf8")}`;

function bootPage(fragment = "", globals: object = {}) {
	const location = new URL(`https://reports.example/review.html?view=chart${fragment}`);
	const frame = document.createElement("iframe");
	document.body.append(frame);
	const page = frame.contentDocument!;
	page.head.innerHTML = `<base href="${location.href}"><style id="ao-theme">:root{--background:black}@media(prefers-color-scheme:light){:root{--background:white}}</style><style id="page-style">:root{--background:tan}</style>`;
	Object.defineProperty(page, "readyState", { configurable: true, value: "loading" });
	const documentEvents = vi.spyOn(page, "addEventListener");
	const windowEvents = new Map<string, (event: unknown) => void>();
	const frames: Array<() => void> = [];
	const timeouts: Array<() => void> = [];
	const postMessage = vi.fn();
	const host = { postMessage };
	const observed: Element[] = [];
	let onResize = () => {};
	const view = {
		parent: host,
		innerWidth: 720,
		innerHeight: 480,
		scrollX: 0,
		scrollY: 0,
		scrollTo: vi.fn(),
		// Every listener for an event runs, in the order added, as in a browser: deck mode adds its own after the page's.
		addEventListener: (name: string, callback: (event: unknown) => void) => {
			const before = windowEvents.get(name);
			windowEvents.set(name, before ? (event) => { before(event); callback(event); } : callback);
		},
		requestAnimationFrame: (callback: () => void) => frames.push(callback),
		setTimeout: (callback: () => void) => timeouts.push(callback),
		clearTimeout: vi.fn(),
		ResizeObserver: class {
			constructor(callback: () => void) { onResize = callback; }
			observe(element: Element) { observed.push(element); }
		},
		...globals,
	};
	const history = { state: { retained: true }, replaceState: vi.fn() };
	runInNewContext(bootstrapSource, { window: view, document: page, location, history, URL, URLSearchParams });
	const emitDocument = (name: string, event: object = {}) => {
		for (const [type, callback] of documentEvents.mock.calls) {
			if (type === name && typeof callback === "function") Reflect.apply(callback, page, [event]);
		}
	};
	const context = (params: object, source: unknown = host, jsonrpc = "2.0") =>
		windowEvents.get("message")?.({ source, data: { jsonrpc, method: "ui/notifications/host-context-changed", params } });
	const theme = () => ((page.getElementById("ao-theme") as HTMLStyleElement).sheet!.cssRules[0] as CSSStyleRule).style;
	const click = (href: string, trusted = true) => {
		const link = page.createElement("a");
		link.href = href;
		const child = page.createElement("span");
		link.append(child);
		const event = { isTrusted: trusted, composedPath: () => [child, link, page], preventDefault: vi.fn() };
		emitDocument("click", event);
		return event;
	};
	return { page, view, history, observed, frames, timeouts, postMessage, theme, context, click, emitDocument, windowEvents, resize: () => onResize() };
}

describe("render page bootstrap", () => {
	it("in the artifact viewer's comment mode, reports the clicked element instead of opening its link", () => {
		const page = bootPage();
		const heading = page.page.createElement("h2");
		heading.textContent = "What  happened";
		const link = page.page.createElement("a");
		link.href = "https://example.com/elsewhere";
		link.append(heading);
		page.page.body.append(link);
		heading.getBoundingClientRect = () => new DOMRect(10, 20, 200, 24);
		page.context({ comments: { on: true, picking: true, marks: [] } });
		const event = { isTrusted: true, target: heading, composedPath: () => [heading, link, page.page], preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() };
		page.emitDocument("click", event);
		expect(event.preventDefault).toHaveBeenCalled();
		const methods = page.postMessage.mock.calls.map(([message]) => (message as { method: string }).method);
		expect(methods).not.toContain("ui/open-link");
		expect(page.postMessage).toHaveBeenCalledWith(expect.objectContaining({
			method: "ao/commentPick",
			params: { text: "What happened", name: "", tag: "h2", rect: { x: 10, y: 20, w: 200, h: 24 } },
		}), "*");
	});

	it("in comment mode, quotes an element's text as the page holds it, and names one with no text", () => {
		const page = bootPage();
		const heading = page.page.createElement("h2");
		heading.style.textTransform = "uppercase";
		heading.innerHTML = "Summary <span hidden>draft</span>";
		const image = page.page.createElement("img");
		image.alt = "Revenue  chart";
		page.page.body.append(heading, image);
		heading.getBoundingClientRect = () => new DOMRect(10, 20, 200, 24);
		image.getBoundingClientRect = () => new DOMRect(10, 60, 200, 120);
		page.context({ comments: { on: true, picking: true, marks: [] } });
		const pick = (target: Element) => page.emitDocument("click", { isTrusted: true, target, composedPath: () => [target, page.page], preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
		pick(heading);
		pick(image);
		const picks = page.postMessage.mock.calls.map(([message]) => message as { method: string; params: object }).filter((message) => message.method === "ao/commentPick");
		// Not "SUMMARY": the pin finds the raw text again.
		expect(picks[0]?.params).toMatchObject({ text: "Summary draft", name: "" });
		expect(picks[1]?.params).toMatchObject({ text: "", name: "Revenue chart", tag: "img" });
	});

	it("in comment mode, stops presses, form submits and clicks on nothing pickable from reaching the page", () => {
		const page = bootPage();
		page.context({ comments: { on: true, picking: true, marks: [] } });
		const event = () => ({ isTrusted: true, target: page.page.body, composedPath: () => [page.page.body, page.page], preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
		for (const type of ["pointerdown", "mousedown", "submit", "click", "dragstart"]) {
			const pressed = event();
			page.emitDocument(type, pressed);
			expect(pressed.stopImmediatePropagation, type).toHaveBeenCalled();
			// A press on text keeps its default, so a drag can select.
			if (type === "pointerdown" || type === "mousedown") expect(pressed.preventDefault, type).not.toHaveBeenCalled();
			else expect(pressed.preventDefault, type).toHaveBeenCalled();
		}
		// A drag on text passes under the pins until it ends, a touch scroll's cancel included.
		const pins = page.page.querySelector("[data-ao-comment-ui]") as HTMLElement;
		page.emitDocument("pointerdown", event());
		expect(pins.style.pointerEvents).toBe("none");
		page.emitDocument("pointercancel", event());
		expect(pins.style.pointerEvents).toBe("");
		// A press on a control neither focuses nor opens it.
		const select = page.page.createElement("select");
		page.page.body.append(select);
		const onControl = { ...event(), target: select };
		page.emitDocument("mousedown", onControl);
		expect(onControl.preventDefault).toHaveBeenCalled();
		expect(page.postMessage.mock.calls.map(([message]) => (message as { method: string }).method)).not.toContain("ao/commentPick");
		// Out of comment mode the page has its presses.
		page.context({ comments: { on: true, picking: false, marks: [] } });
		const press = event();
		page.emitDocument("mousedown", press);
		expect(press.preventDefault).not.toHaveBeenCalled();
	});

	it("in comment mode, a released selection opens a comment on its text, not on the element", () => {
		const page = bootPage();
		const paragraph = page.page.createElement("p");
		paragraph.innerHTML = "Revenue grew <span hidden>quietly</span> by 12% <b>this</b> quarter";
		page.page.body.append(paragraph);
		const view = page.page.defaultView as unknown as { Range: typeof Range };
		view.Range.prototype.getBoundingClientRect = () => new DOMRect(30, 40, 120, 18);
		page.context({ comments: { on: true, picking: true, pending: null, marks: [] } });
		const range = page.page.createRange();
		range.setStart(paragraph.firstChild!, 8);
		range.setEnd(paragraph.querySelector("b")!.firstChild!, 4);
		page.page.getSelection()!.removeAllRanges();
		page.page.getSelection()!.addRange(range);
		const release = () => ({ isTrusted: true, target: paragraph, composedPath: () => [paragraph, page.page], preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
		page.emitDocument("mouseup", release());
		// The click that ends the drag picks nothing.
		page.emitDocument("click", release());
		page.frames.splice(0).forEach((frame) => frame());
		const picks = page.postMessage.mock.calls.map(([message]) => message as { method: string; params: object }).filter((message) => message.method === "ao/commentPick");
		// The hidden text counts, as it does when an element is picked, so the pin finds it again.
		expect(picks.map((pick) => pick.params)).toEqual([{ text: "grew quietly by 12% this", name: "", tag: "p", rect: { x: 30, y: 40, w: 120, h: 18 } }]);
		expect(page.page.getSelection()!.isCollapsed).toBe(true);

		// A whitespace-only selection opens nothing; out of comment mode a selection opens nothing either.
		const blank = page.page.createElement("p");
		blank.textContent = "   ";
		page.page.body.append(blank);
		page.page.getSelection()!.selectAllChildren(blank);
		page.emitDocument("mouseup", release());
		page.frames.splice(0).forEach((frame) => frame());
		page.context({ comments: { on: true, picking: false, marks: [] } });
		page.page.getSelection()!.selectAllChildren(paragraph);
		page.emitDocument("mouseup", release());
		page.frames.splice(0).forEach((frame) => frame());
		expect(page.postMessage.mock.calls.filter(([message]) => (message as { method: string }).method === "ao/commentPick")).toHaveLength(1);
		delete (view.Range.prototype as Partial<Range>).getBoundingClientRect;
	});

	it("in comment mode, cuts a long selection's quote and tint at the 1200 characters a comment sends", () => {
		const cutOf = (text: string, between = "") => {
			const page = bootPage();
			const first = page.page.createElement("p");
			first.textContent = text;
			const second = page.page.createElement("p");
			second.textContent = "after the cut";
			page.page.body.append(first, second);
			first.insertAdjacentHTML("afterend", between);
			const view = page.page.defaultView as unknown as { Range: typeof Range };
			const measured: string[] = [];
			let endsIn: Node | null = null;
			view.Range.prototype.getBoundingClientRect = function (this: Range) {
				measured.push(this.toString());
				endsIn = this.endContainer;
				return new DOMRect(0, 0, 10, 10);
			};
			page.context({ comments: { on: true, picking: true, marks: [] } });
			page.page.getSelection()!.selectAllChildren(page.page.body);
			page.emitDocument("mouseup", { isTrusted: true, button: 0, target: first, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
			page.frames.splice(0).forEach((frame) => frame());
			const pick = page.postMessage.mock.calls.map(([message]) => message as { method: string; params: { text: string } }).find((message) => message.method === "ao/commentPick");
			delete (view.Range.prototype as Partial<Range>).getBoundingClientRect;
			return { quote: pick?.params.text, tinted: measured.at(-1), endsInFirst: endsIn === first.firstChild };
		};
		// A node ending right at the cap: neither the quote nor the box it reports reach the next one.
		expect(cutOf("x".repeat(1200))).toEqual({ quote: "x".repeat(1200), tinted: "x".repeat(1200), endsInFirst: true });
		// The next word not fitting: the tint ends at the last character kept, not past an image after it.
		expect(cutOf("x".repeat(1199), "<img alt=\"\"><p>Beyond</p>")).toEqual({ quote: "x".repeat(1199), tinted: "x".repeat(1199), endsInFirst: true });
		// An emoji at the cap is kept or cut whole.
		expect(cutOf(`${"x".repeat(1199)}\u{1F600}`).quote).toBe("x".repeat(1199));
		expect(cutOf(`${"x".repeat(1198)}\u{1F600}`).quote).toBe(`${"x".repeat(1198)}\u{1F600}`);
		// Spaces count once each, as the quote is sent; the tint ends where the quote does.
		const { quote, tinted } = cutOf("a ".repeat(700));
		expect(quote).toBe("a ".repeat(600).trim());
		expect(tinted?.trim()).toBe(quote);
	});

	it("in comment mode, a click that slips a few pixels, or selects only space, picks its element", () => {
		const page = bootPage();
		const paragraph = page.page.createElement("p");
		paragraph.textContent = "Quarterly revenue grew";
		page.page.body.append(paragraph);
		const view = page.page.defaultView as unknown as { Range: typeof Range; HTMLElement: typeof HTMLElement };
		view.Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 10, 10);
		view.Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
		view.HTMLElement.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 100, 20);
		page.context({ comments: { on: true, picking: true, marks: [] } });
		const press = (type: string, x: number, extra: object = {}) => page.emitDocument(type, { isTrusted: true, button: 0, detail: 1, clientX: x, clientY: 10, target: paragraph, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn(), ...extra });
		const picks = () => page.postMessage.mock.calls.map(([message]) => message as { method: string; params: { text: string } }).filter((message) => message.method === "ao/commentPick").map((message) => message.params.text);
		const clickOn = (target: Element) => page.emitDocument("click", { isTrusted: true, target, composedPath: () => [target, page.page], preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
		const selectLetters = () => page.page.getSelection()!.setBaseAndExtent(paragraph.firstChild!, 0, paragraph.firstChild!, 2);
		const clickAfter = (moved: number, extra: object = {}) => {
			press("mousedown", 10);
			selectLetters();
			press("mouseup", 10 + moved, extra);
			clickOn(paragraph);
			page.frames.splice(0).forEach((frame) => frame());
		};
		clickAfter(2);
		expect(picks()).toEqual(["Quarterly revenue grew"]);
		// A real drag, a double-click and a Shift+click keep their selection.
		clickAfter(30);
		clickAfter(1, { detail: 2 });
		clickAfter(1, { shiftKey: true });
		expect(picks()).toEqual(["Quarterly revenue grew", "Qu", "Qu", "Qu"]);
		// Shift let go mid-drag waits for the release, which picks once.
		press("mousedown", 10);
		selectLetters();
		page.emitDocument("keyup", { isTrusted: true, key: "Shift" });
		page.frames.splice(0).forEach((frame) => frame());
		expect(picks()).toHaveLength(4);
		press("mouseup", 60);
		page.frames.splice(0).forEach((frame) => frame());
		expect(picks()).toHaveLength(5);
		// Comment mode turned off mid-press and back on: Shift picks again.
		press("mousedown", 10);
		page.context({ comments: { on: true, picking: false, marks: [] } });
		page.context({ comments: { on: true, picking: true, marks: [] } });
		selectLetters();
		page.emitDocument("keyup", { isTrusted: true, key: "Shift" });
		page.frames.splice(0).forEach((frame) => frame());
		expect(picks()).toHaveLength(6);
		// A selection that starts with an emoji is text: its click picks no element.
		const emoji = page.page.createElement("p");
		emoji.textContent = "\u{1F600} up";
		page.page.body.append(emoji);
		page.page.getSelection()!.selectAllChildren(emoji);
		clickOn(emoji);
		expect(picks()).toHaveLength(6);
		// A drag that selects nothing (one image to another) ends in a click on their container: it picks nothing.
		page.page.getSelection()!.removeAllRanges();
		press("mousedown", 10);
		press("mouseup", 60);
		clickOn(paragraph);
		page.frames.splice(0).forEach((frame) => frame());
		expect(picks()).toHaveLength(6);
		// Only space selected: the click still picks its element.
		const spaced = page.page.createElement("p");
		spaced.innerHTML = "Costs <b> </b>fell";
		page.page.body.append(spaced);
		page.page.getSelection()!.selectAllChildren(spaced.querySelector("b")!);
		clickOn(spaced);
		expect(picks().at(-1)).toBe("Costs fell");
		delete (view.Range.prototype as Partial<Range>).getBoundingClientRect;
		delete (view.Range.prototype as Partial<Range>).getClientRects;
		delete (view.HTMLElement.prototype as Partial<HTMLElement>).getBoundingClientRect;
	});

	it("in comment mode, comments on no selection made before it, and keeps focus moves from the page", () => {
		const page = bootPage();
		const paragraph = page.page.createElement("p");
		paragraph.textContent = "Old selection";
		const button = page.page.createElement("button");
		button.textContent = "Save";
		const link = page.page.createElement("a");
		link.href = "#top";
		link.textContent = "Top";
		page.page.body.append(paragraph, button, link);
		button.getBoundingClientRect = () => new DOMRect(0, 0, 40, 20);
		page.page.getSelection()!.selectAllChildren(paragraph);
		page.context({ comments: { on: true, picking: true, marks: [] } });
		expect(page.page.getSelection()!.isCollapsed).toBe(true);
		const press = (target: Element) => ({ isTrusted: true, button: 0, target, composedPath: () => [target, page.page], preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
		page.emitDocument("mouseup", press(button));
		page.emitDocument("click", press(button));
		page.frames.splice(0).forEach((frame) => frame());
		const picks = page.postMessage.mock.calls.map(([message]) => message as { method: string; params: { tag: string } }).filter((message) => message.method === "ao/commentPick");
		expect(picks.map((pick) => pick.params.tag)).toEqual(["button"]);
		// A secondary press keeps no default, so it selects nothing.
		const secondary = { ...press(paragraph), button: 2 };
		page.emitDocument("mousedown", secondary);
		expect(secondary.preventDefault).toHaveBeenCalled();

		link.blur = vi.fn();
		Object.defineProperty(page.page, "activeElement", { configurable: true, get: () => link });
		const focusin = { isTrusted: true, target: link, stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() };
		page.emitDocument("focusin", focusin);
		expect(focusin.stopImmediatePropagation).toHaveBeenCalled();
		// Blurred once the press has had its default, which a blur inside it would cancel.
		expect(link.blur).not.toHaveBeenCalled();
		page.frames.splice(0).forEach((frame) => frame());
		expect(link.blur).toHaveBeenCalled();
	});

	it("puts the pins on the root, so a positioned body does not move them off their text", () => {
		const page = bootPage();
		page.context({ comments: { on: true, picking: false, marks: [] } });
		const layers = [...page.page.querySelectorAll("[data-ao-comment-ui]")];
		expect(layers.length).toBeGreaterThan(0);
		for (const layer of layers) expect(layer.parentElement).toBe(page.page.documentElement);
	});

	it("in comment mode, keeps the picked element's box current and redraws pins as anything scrolls", () => {
		const page = bootPage();
		const heading = page.page.createElement("h2");
		heading.textContent = "What happened";
		page.page.body.append(heading);
		let top = 20;
		heading.getBoundingClientRect = () => new DOMRect(10, top, 200, 24);
		page.context({ comments: { on: true, picking: true, marks: [] } });
		page.emitDocument("click", { isTrusted: true, target: heading, composedPath: () => [heading, page.page], preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
		top = -80;
		page.emitDocument("scroll", {});
		page.frames.splice(0).forEach((frame) => frame());
		expect(page.postMessage).toHaveBeenCalledWith(expect.objectContaining({
			method: "ao/commentPickRect",
			params: { rect: { x: 10, y: -80, w: 200, h: 24 } },
		}), "*");

		// With pins and nothing revealed, a scroll (of the page or a box inside it) still redraws them.
		const view = page.page.defaultView as unknown as { Range: typeof Range };
		view.Range.prototype.getBoundingClientRect = () => new DOMRect(10, top, 200, 24);
		page.context({ comments: { on: true, picking: false, marks: [{ id: "c1", n: 1, quote: "What happened" }] } });
		page.frames.length = 0;
		page.emitDocument("scroll", {});
		expect(page.frames.length).toBeGreaterThan(0);
		delete (view.Range.prototype as Partial<Range>).getBoundingClientRect;
	});

	afterEach(() => document.body.replaceChildren());

	it("reads the initial context before page styles and removes its fragment", () => {
		const initial = { appearance: "light", variables: { "--background": "#edf4ee", "--label": '"A+B"' }, displayMode: "fullscreen", wrapContent: true, openImages: true };
		const page = bootPage(`#extra=kept&ao-theme=${encodeURIComponent(JSON.stringify(initial))}`);
		expect(page.theme().getPropertyValue("--background")).toBe("#edf4ee");
		expect(page.theme().getPropertyValue("--label")).toBe('"A+B"');
		expect(page.theme().getPropertyValue("color-scheme")).toBe("light");
		expect(page.history.replaceState).toHaveBeenCalledWith(page.history.state, "", "/review.html?view=chart");
		expect(page.page.getElementById("ao-display")?.textContent).toContain("margin-inline:auto");
		expect(page.page.getElementById("ao-wrap")?.textContent).toContain("overflow-wrap:anywhere");
		expect([...page.page.querySelectorAll("style")].slice(0, 2).map((style) => style.id)).toEqual(["ao-theme", "page-style"]);
		expect(page.page.getElementById("page-style")?.textContent).toBe(":root{--background:tan}");
	});

	it("keeps the OS fallback without valid host context and accepts only parent updates", () => {
		const page = bootPage("#ao-theme=%7Bbroken");
		const fallback = page.page.getElementById("ao-theme")!.textContent;
		expect(fallback).toContain("prefers-color-scheme:light");
		expect(page.history.replaceState).not.toHaveBeenCalled();
		const update = { theme: "dark", styles: { variables: { "--foreground": "#abc123" } }, scrollable: true };
		page.context(update, {});
		page.context(update, page.view.parent, "1.0");
		expect(page.page.getElementById("ao-theme")!.textContent).toBe(fallback);
		page.context(update);
		expect(page.theme().getPropertyValue("--foreground")).toBe("#abc123");
		expect(page.theme().getPropertyValue("--background")).toBe("");
		page.context({ wrapContent: true });
		expect(page.theme().getPropertyValue("--foreground")).toBe("#abc123");
		expect(page.page.getElementById("ao-display")?.textContent).toContain("scrollbar-width:auto");
		expect(page.page.getElementById("ao-wrap")?.textContent).toContain("overflow-wrap:anywhere");
		page.context({ theme: "light", styles: { variables: { color: "red", "--escape": "blue;}body{color:red}", "--bad;name": "red" } } });
		const themeStyle = page.page.getElementById("ao-theme") as HTMLStyleElement;
		expect(themeStyle.sheet!.cssRules).toHaveLength(1);
		expect(page.theme().getPropertyValue("color")).toBe("");
		expect(page.theme().getPropertyValue("--bad;name")).toBe("");
	});

	it("forwards only trusted external HTTP links and leaves same-page anchors alone", () => {
		const page = bootPage();
		for (const [href, trusted] of [["https://outside.example/", false], ["#section-2", true], ["mailto:reader@example.org", true]] as const) {
			expect(page.click(href, trusted).preventDefault).not.toHaveBeenCalled();
		}
		expect(page.postMessage).not.toHaveBeenCalled();
		expect(page.click("/details?q=4#next").preventDefault).toHaveBeenCalledOnce();
		expect(page.postMessage).toHaveBeenCalledWith({ jsonrpc: "2.0", method: "ui/open-link", id: "ao-link-1", params: { url: "https://reports.example/details?q=4#next" } }, "*");
	});

	it("coalesces layout changes and reports overflow or fractional box height once", () => {
		const page = bootPage();
		const root = page.page.documentElement;
		Object.defineProperties(root, { scrollHeight: { configurable: true, value: 915 }, clientHeight: { configurable: true, value: 480 } });
		vi.spyOn(root, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 720, 480.2));
		page.emitDocument("DOMContentLoaded");
		page.resize();
		page.resize();
		expect(page.observed).toEqual([root, page.page.body]);
		expect(page.frames).toHaveLength(1);
		page.frames.shift()!();
		expect(page.postMessage).toHaveBeenLastCalledWith({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 915 } }, "*");
		page.resize();
		page.frames.shift()!();
		expect(page.postMessage).toHaveBeenCalledOnce();
		Object.defineProperty(root, "scrollHeight", { value: 480 });
		page.resize();
		page.frames.shift()!();
		expect(page.postMessage).toHaveBeenLastCalledWith({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 481 } }, "*");
	});

	it("keeps trusted image opening and host-owned zoom controls working", () => {
		const page = bootPage();
		page.context({ openImages: true, zoomable: true, zoom: 1.5 });
		expect(page.page.documentElement.style.transform).toBe("translateX(0%) scale(1.5)");
		const image = page.page.createElement("img");
		image.src = "data:image/png;base64,AA==";
		image.alt = "Chart detail";
		page.windowEvents.get("click")?.({ target: image, isTrusted: false });
		expect(page.postMessage).not.toHaveBeenCalled();
		page.windowEvents.get("click")?.({ target: image, isTrusted: true });
		expect(page.postMessage).toHaveBeenLastCalledWith({ jsonrpc: "2.0", method: "ao/open-image", params: { src: image.src, alt: image.alt } }, "*");
		const pinch = { ctrlKey: true, deltaY: -35, deltaMode: 0, clientX: 120, clientY: 95, preventDefault: vi.fn() };
		page.windowEvents.get("wheel")?.(pinch);
		expect(pinch.preventDefault).toHaveBeenCalledOnce();
		expect(page.postMessage).toHaveBeenLastCalledWith({ jsonrpc: "2.0", method: "ao/zoom", params: { deltaY: -35, deltaMode: 0, x: 120, y: 95 } }, "*");
		const reset = { metaKey: true, key: "0", preventDefault: vi.fn() };
		page.emitDocument("keydown", reset);
		expect(page.postMessage).toHaveBeenLastCalledWith({ jsonrpc: "2.0", method: "ao/zoom", params: { action: "reset" } }, "*");
		page.context({ zoom: 1 });
		expect(page.page.documentElement.style.transform).toBe("");
	});

	it("reports a released selection's words and place, follows it as the page scrolls, and clears it", () => {
		const page = bootPage();
		let selected = "Are fewer than 20 calls waiting?";
		const range = {
			getBoundingClientRect: () => new DOMRect(12, 40, 300, 44),
			getClientRects: () => [new DOMRect(0, 0, 0, 0), new DOMRect(12, 40, 180, 22)],
		};
		page.page.getSelection = () => ({ rangeCount: selected ? 1 : 0, isCollapsed: !selected, getRangeAt: () => range, toString: () => selected }) as unknown as Selection;
		const first = { left: 12, top: 40, width: 180, height: 22 };
		const extent = { left: 12, top: 40, width: 300, height: 44 };
		page.emitDocument("keyup", { key: "c" });
		expect(page.frames).toHaveLength(0);
		page.emitDocument("keyup", { key: "Meta" });
		expect(page.frames).toHaveLength(1);
		page.emitDocument("pointerup");
		page.frames.shift()!();
		expect(page.frames).toHaveLength(0);
		expect(page.postMessage).toHaveBeenCalledExactlyOnceWith({ jsonrpc: "2.0", method: "ao/selection", params: { text: selected, first, extent } }, "*");
		page.emitDocument("scroll");
		page.frames.shift()!();
		expect(page.postMessage).toHaveBeenLastCalledWith({ jsonrpc: "2.0", method: "ao/selection", params: { first, extent } }, "*");
		selected = "";
		page.emitDocument("selectionchange");
		page.frames.shift()!();
		expect(page.postMessage).toHaveBeenLastCalledWith({ jsonrpc: "2.0", method: "ao/selection", params: { text: "" } }, "*");
		page.emitDocument("scroll");
		page.emitDocument("selectionchange");
		page.emitDocument("pointerup");
		page.frames.shift()!();
		expect(page.postMessage).toHaveBeenCalledTimes(3);
	});

	it("reports its scroll to a host that asks, and goes back to a scroll the host restores", () => {
		const page = bootPage();
		// The restore scrolls with options (instant); the zoom with coordinates.
		const scrollable = (height: number) => page.view.scrollTo.mockImplementation((to: number | { left: number; top: number }, y?: number) => {
			page.view.scrollX = typeof to === "number" ? to : to.left;
			page.view.scrollY = Math.min(typeof to === "number" ? y ?? 0 : to.top, height);
		});
		scrollable(10_000);
		const scroll = () => page.windowEvents.get("scroll")?.({});
		scroll();
		expect(page.frames).toHaveLength(0);

		// Asked, it reports where it is at once, even at its top.
		page.context({ scrollReport: true });
		expect(page.frames).toHaveLength(1);
		page.frames.shift()!();
		expect(page.postMessage).toHaveBeenLastCalledWith({ jsonrpc: "2.0", method: "ao/scroll", params: { x: 0, y: 0 } }, "*");
		page.view.scrollY = 320;
		scroll();
		scroll();
		expect(page.frames).toHaveLength(1);
		page.frames.shift()!();
		expect(page.postMessage).toHaveBeenLastCalledWith({ jsonrpc: "2.0", method: "ao/scroll", params: { x: 0, y: 320 } }, "*");

		// Too short for the position yet: it waits for the page to lay out, and reports nothing on the way.
		scrollable(400);
		page.postMessage.mockClear();
		page.context({ scrollTo: { x: 0, y: 900 } });
		expect(page.view.scrollTo).toHaveBeenLastCalledWith({ left: 0, top: 900, behavior: "instant" });
		expect(page.view.scrollY).toBe(400);
		scroll();
		expect(page.frames).toHaveLength(0);
		scrollable(10_000);
		page.resize();
		page.frames.shift()!();
		expect(page.view.scrollY).toBe(900);
		page.frames.shift()!();
		expect(page.postMessage).toHaveBeenLastCalledWith({ jsonrpc: "2.0", method: "ao/scroll", params: { x: 0, y: 900 } }, "*");

		// The reader scrolling or pressing first ends a restore.
		scrollable(400);
		page.context({ scrollTo: { x: 0, y: 1200 } });
		page.windowEvents.get("pointerdown")?.({});
		page.view.scrollTo.mockClear();
		page.resize();
		for (const frame of page.frames.splice(0)) frame();
		expect(page.view.scrollTo).not.toHaveBeenCalled();

		// A page that never grows tall enough, or resizes, gives up on its own
		// deadline: it reports again, and a later resize does not scroll it.
		page.timeouts.length = 0;
		page.context({ scrollTo: { x: 0, y: 1500 } });
		expect(page.timeouts).toHaveLength(1);
		page.postMessage.mockClear();
		page.timeouts.shift()!();
		page.frames.shift()!();
		expect(page.postMessage).toHaveBeenLastCalledWith({ jsonrpc: "2.0", method: "ao/scroll", params: { x: 0, y: 400 } }, "*");
		page.view.scrollTo.mockClear();
		page.resize();
		for (const frame of page.frames.splice(0)) frame();
		expect(page.view.scrollTo).not.toHaveBeenCalled();
	});

	it("validates ao/clipboard-write requests", () => {
		expect(readRenderClipboardWriteRequest({ jsonrpc: "2.0", id: "ao-copy-1", method: "ao/clipboard-write", params: { text: "hello" } })).toEqual({ id: "ao-copy-1", text: "hello" });
		expect(readRenderClipboardWriteRequest({ jsonrpc: "2.0", method: "ao/clipboard-write", params: { text: "no id" } })).toBeUndefined();
		expect(readRenderClipboardWriteRequest({ jsonrpc: "2.0", id: "ao-copy-1", method: "ao/clipboard-write", params: { text: 42 } })).toBeUndefined();
		expect(readRenderClipboardWriteRequest({ jsonrpc: "2.0", id: "ao-copy-1", method: "ao/clipboard-write", params: { text: "x".repeat(1_048_577) } })).toBeUndefined();
	});

	it("falls back to host clipboard RPC when native navigator.clipboard.writeText rejects", async () => {
		const location = new URL("https://reports.example/studio.html");
		const frame = document.createElement("iframe");
		document.body.append(frame);
		const page = frame.contentDocument!;
		page.head.innerHTML = `<style id="ao-theme">:root{}</style>`;
		const windowEvents = new Map<string, (event: unknown) => void>();
		const postMessage = vi.fn();
		const host = { postMessage };
		const nativeWriteText = vi.fn().mockRejectedValue(new Error("Permissions policy blocked"));
		const view = {
			parent: host,
			navigator: { clipboard: { writeText: nativeWriteText } },
			innerWidth: 720,
			innerHeight: 480,
			scrollX: 0,
			scrollY: 0,
			scrollTo: vi.fn(),
			addEventListener: (name: string, callback: (event: unknown) => void) => windowEvents.set(name, callback),
			requestAnimationFrame: vi.fn(),
			setTimeout: vi.fn(() => 1),
			clearTimeout: vi.fn(),
		};
		runInNewContext(bootstrapSource, { window: view, document: page, location, history: { state: null, replaceState: vi.fn() }, URL, URLSearchParams });

		const copyPromise = view.navigator.clipboard.writeText("settings=ok");
		await vi.waitFor(() => {
			expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ method: "ao/clipboard-write" }), "*");
		});
		const call = postMessage.mock.calls.find(([message]) => (message as { method?: string }).method === "ao/clipboard-write");
		const request = call![0] as { id: string; params: { text: string } };
		expect(request.params.text).toBe("settings=ok");

		// Echoed request (carries method, no result) must not resolve the copy promise.
		windowEvents.get("message")?.({ source: host, data: { jsonrpc: "2.0", id: request.id, method: "ao/clipboard-write", params: { text: "settings=ok" } } });
		let settled = false;
		void copyPromise.then(() => { settled = true; });
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(settled).toBe(false);

		windowEvents.get("message")?.({ source: host, data: { jsonrpc: "2.0", id: request.id, result: {} } });
		await expect(copyPromise).resolves.toBeUndefined();
		frame.remove();
	});

	it("pauses playing and late-starting media elements while the frame is parked", () => {
		const page = bootPage();
		const audio = page.page.createElement("audio");
		Object.defineProperty(audio, "paused", { configurable: true, value: false });
		const pause = vi.spyOn(audio, "pause").mockImplementation(() => {});
		page.page.body.append(audio);

		page.context({ parked: true });
		expect(pause).toHaveBeenCalledTimes(1);

		audio.dispatchEvent(new Event("play"));
		expect(pause).toHaveBeenCalledTimes(2);

		page.context({ parked: false });
		audio.dispatchEvent(new Event("play"));
		expect(pause).toHaveBeenCalledTimes(2);
	});

	it("pauses and holds media that never joins the document while the frame is parked", async () => {
		// Stands in for `new Audio(src)`: play()/pause() fire their events on the element only.
		class FakeMedia extends EventTarget {
			paused = true;
			play() {
				this.paused = false;
				this.dispatchEvent(new Event("play"));
				return Promise.resolve();
			}
			pause() {
				if (this.paused) return;
				this.paused = true;
				this.dispatchEvent(new Event("pause"));
			}
		}
		const nativePlay = vi.spyOn(FakeMedia.prototype, "play");
		const page = bootPage("", { HTMLMediaElement: FakeMedia });

		const music = new FakeMedia();
		await music.play();
		expect(music.paused).toBe(false);

		page.context({ parked: true });
		expect(music.paused).toBe(true);

		// A sound started while parked is held, not played.
		const effect = new FakeMedia();
		await expect(effect.play()).resolves.toBeUndefined();
		expect(effect.paused).toBe(true);
		expect(nativePlay).toHaveBeenCalledTimes(1);

		// A watched element that restarts without play() (controls, autoplay) is paused again.
		music.paused = false;
		music.dispatchEvent(new Event("play"));
		expect(music.paused).toBe(true);

		page.context({ parked: false });
		await effect.play();
		expect(effect.paused).toBe(false);
		expect(nativePlay).toHaveBeenCalledTimes(2);
	});

	it("keeps AudioContext suspended across a quick unpark-park race without touching page-suspended contexts", async () => {
		const location = new URL("https://reports.example/studio.html");
		const frame = document.createElement("iframe");
		document.body.append(frame);
		const page = frame.contentDocument!;
		page.head.innerHTML = `<style id="ao-theme">:root{}</style>`;
		const windowEvents = new Map<string, (event: unknown) => void>();
		const host = { postMessage: vi.fn() };
		let resolveResume: (() => void) | undefined;
		class FakeAudioContext {
			state: "running" | "suspended";
			suspendCalls = 0;
			resumeCalls = 0;
			constructor(initial: "running" | "suspended" = "running") {
				this.state = initial;
			}
			suspend() {
				this.suspendCalls += 1;
				this.state = "suspended";
				return Promise.resolve();
			}
			resume() {
				this.resumeCalls += 1;
				return new Promise<void>((resolve) => {
					resolveResume = () => {
						this.state = "running";
						resolve();
					};
				});
			}
		}
		const view: Record<string, unknown> = {
			parent: host,
			WeakRef,
			AudioContext: FakeAudioContext,
			innerWidth: 720,
			innerHeight: 480,
			scrollX: 0,
			scrollY: 0,
			scrollTo: vi.fn(),
			addEventListener: (name: string, callback: (event: unknown) => void) => windowEvents.set(name, callback),
			requestAnimationFrame: vi.fn(),
			setTimeout: vi.fn(() => 1),
			clearTimeout: vi.fn(),
		};
		runInNewContext(bootstrapSource, { window: view, document: page, location, history: { state: null, replaceState: vi.fn() }, URL, URLSearchParams });

		const WrappedAudioContext = view.AudioContext as typeof FakeAudioContext;
		const running = new WrappedAudioContext("running");
		const pageSuspended = new WrappedAudioContext("suspended");
		const sendParked = (parked: boolean) => {
			windowEvents.get("message")?.({
				source: host,
				data: { jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { parked } },
			});
		};

		sendParked(true);
		expect(running.suspendCalls).toBe(1);
		expect(pageSuspended.suspendCalls).toBe(0);

		sendParked(false);
		expect(running.resumeCalls).toBe(1);
		expect(pageSuspended.resumeCalls).toBe(0);

		// Park arrives before resume() settles.
		sendParked(true);
		expect(running.suspendCalls).toBe(2);
		resolveResume?.();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(running.state).toBe("suspended");
		expect(pageSuspended.resumeCalls).toBe(0);
		frame.remove();
	});
});
