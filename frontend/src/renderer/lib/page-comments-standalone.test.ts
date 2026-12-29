import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

// pagecomments.Script as the control plane serves it in a cloud session's HTML file.
const script = `(function () {\n${readFileSync("../backend/pkg/pagecomments/comment_mode.js", "utf8")}\n${readFileSync("../backend/pkg/pagecomments/standalone.js", "utf8")}\n})();`;

function bootCloudPage({ framed = true } = {}) {
	const frame = document.createElement("iframe");
	document.body.append(frame);
	const page = frame.contentDocument!;
	const documentEvents = vi.spyOn(page, "addEventListener");
	const windowEvents = new Map<string, (event: unknown) => void>();
	const postMessage = vi.fn();
	const host = { postMessage };
	const view: Record<string, unknown> = {
		addEventListener: (name: string, callback: (event: unknown) => void) => {
			const before = windowEvents.get(name);
			windowEvents.set(name, before ? (event) => { before(event); callback(event); } : callback);
		},
		requestAnimationFrame: (callback: () => void) => callback(),
		setTimeout: vi.fn(),
		getComputedStyle: (element: Element) => page.defaultView!.getComputedStyle(element),
		MutationObserver: (page.defaultView as unknown as { MutationObserver: typeof MutationObserver }).MutationObserver,
		innerHeight: 400,
	};
	view.parent = framed ? host : view;
	runInNewContext(script, { window: view, document: page });
	const emitDocument = (name: string, event: object) => {
		for (const [type, callback] of documentEvents.mock.calls) {
			if (type === name && typeof callback === "function") Reflect.apply(callback, page, [event]);
		}
	};
	const context = (params: object, source: unknown = host) =>
		windowEvents.get("message")?.({ source, data: { jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params } });
	const click = (target: Element) => {
		const event = { isTrusted: true, target, composedPath: () => [target, page], preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() };
		emitDocument("click", event);
		return event;
	};
	const rangeBox = (rect: DOMRect) => {
		(frame.contentWindow as unknown as { Range: typeof Range }).Range.prototype.getBoundingClientRect = () => rect;
	};
	return { page, view, postMessage, windowEvents, context, click, rangeBox, emitDocument };
}

afterEach(() => document.body.replaceChildren());

describe("comment mode on a cloud page (pagecomments.Script)", () => {
	it("reports a picked element to the frame's host, through the same messages as the local bootstrap", () => {
		const cloud = bootCloudPage();
		const heading = cloud.page.createElement("h2");
		heading.textContent = "Root  cause";
		const link = cloud.page.createElement("a");
		link.href = "other.html";
		link.append(heading);
		cloud.page.body.append(link);
		heading.getBoundingClientRect = () => new DOMRect(10, 20, 200, 24);
		cloud.context({ comments: { on: true, picking: true, marks: [] } });
		const event = cloud.click(heading);
		// In comment mode the link does not navigate the frame.
		expect(event.preventDefault).toHaveBeenCalled();
		expect(cloud.postMessage).toHaveBeenCalledWith({
			jsonrpc: "2.0",
			method: "ao/commentPick",
			params: { text: "Root cause", name: "", tag: "h2", rect: { x: 10, y: 20, w: 200, h: 24 } },
		}, "*");
	});

	it("leaves the page's links and presses alone outside comment mode", () => {
		const cloud = bootCloudPage();
		const link = cloud.page.createElement("a");
		link.href = "other.html";
		link.textContent = "Next file";
		cloud.page.body.append(link);
		const before = cloud.click(link);
		expect(before.preventDefault).not.toHaveBeenCalled();
		cloud.context({ comments: { on: true, picking: false, marks: [] } });
		const after = cloud.click(link);
		expect(after.preventDefault).not.toHaveBeenCalled();
		expect(cloud.postMessage).not.toHaveBeenCalled();
	});

	it("follows only its parent's comment state", () => {
		const cloud = bootCloudPage();
		const heading = cloud.page.createElement("h2");
		heading.textContent = "Root cause";
		cloud.page.body.append(heading);
		heading.getBoundingClientRect = () => new DOMRect(10, 20, 200, 24);
		cloud.context({ comments: { on: true, picking: true, marks: [] } }, {});
		cloud.click(heading);
		expect(cloud.postMessage).not.toHaveBeenCalled();
	});

	it("does nothing when the page is opened on its own", () => {
		const cloud = bootCloudPage({ framed: false });
		expect(cloud.windowEvents.has("message")).toBe(false);
	});

	it("quotes a picked element's text by the rule its pin is found by, without a script's text", () => {
		const cloud = bootCloudPage();
		const section = cloud.page.createElement("section");
		section.innerHTML = `<p>Revenue</p><script type="application/json">{"q3": 12}</script>`;
		cloud.page.body.append(section);
		section.getBoundingClientRect = () => new DOMRect(0, 0, 400, 200);
		cloud.context({ comments: { on: true, picking: true, marks: [] } });
		cloud.click(section);
		expect(cloud.postMessage).toHaveBeenCalledWith(expect.objectContaining({
			method: "ao/commentPick",
			params: expect.objectContaining({ text: "Revenue", tag: "section" }),
		}), "*");
	});

	it("reports released selected text as the local bootstrap does, without a script's text", () => {
		const cloud = bootCloudPage();
		const section = cloud.page.createElement("section");
		section.innerHTML = `<p>Revenue up</p><script>var q = 1;</script><p>Costs down</p>`;
		cloud.page.body.append(section);
		cloud.rangeBox(new DOMRect(5, 6, 70, 40));
		cloud.context({ comments: { on: true, picking: true, marks: [] } });
		cloud.page.getSelection()!.selectAllChildren(section);
		cloud.emitDocument("mouseup", { isTrusted: true, target: section, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
		expect(cloud.postMessage).toHaveBeenCalledWith({
			jsonrpc: "2.0",
			method: "ao/commentPick",
			params: { text: "Revenue up Costs down", name: "", tag: "section", rect: { x: 5, y: 6, w: 70, h: 40 } },
		}, "*");
		// The tint follows the box the host has open: a new pick's text, an earlier pick's again once that box is back, none without a box.
		const highlights = new Map<string, { ranges: Range[] }>();
		Object.assign(cloud.view, { CSS: { highlights }, Highlight: class { ranges: Range[]; constructor(...ranges: Range[]) { this.ranges = ranges; } } });
		const tinted = () => highlights.get("ao-comment-pending")?.ranges.map((range) => range.toString());
		const release = () => cloud.emitDocument("mouseup", { isTrusted: true, button: 0, target: section, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
		cloud.page.getSelection()!.selectAllChildren(section.firstElementChild!);
		release();
		cloud.context({ comments: { on: true, picking: true, pending: "Revenue up", marks: [] } });
		cloud.page.getSelection()!.selectAllChildren(section.lastElementChild!);
		release();
		expect(tinted()).toEqual(["Costs down"]);
		cloud.context({ comments: { on: true, picking: false, pending: "Costs down", marks: [] } });
		expect(tinted()).toEqual(["Costs down"]);
		cloud.postMessage.mockClear();
		cloud.context({ comments: { on: true, picking: false, pending: "Revenue up", marks: [] } });
		expect(tinted()).toEqual(["Revenue up"]);
		// A box back in view tells the host where its text is now, and one the page has no pick for is found by its text.
		expect(cloud.postMessage).toHaveBeenCalledWith(expect.objectContaining({ method: "ao/commentPickRect" }), "*");
		cloud.context({ comments: { on: true, picking: false, pending: "Revenue", marks: [] } });
		expect(tinted()).toEqual(["Revenue"]);
		// The page redraws the text under a pick: its range collapses, and the same text is found again.
		cloud.context({ comments: { on: true, picking: false, pending: "Costs down", marks: [] } });
		section.lastElementChild!.textContent = "Costs down";
		cloud.context({ comments: { on: true, picking: false, pending: "Costs down", marks: [] } });
		expect(tinted()).toEqual(["Costs down"]);
		cloud.context({ comments: { on: true, picking: false, pending: null, marks: [] } });
		expect(highlights.has("ao-comment-pending")).toBe(false);
	});

	describe("pins", () => {
		type Sent = { method: string; params: { id?: string; path?: string; signature?: string; rect?: object | null; scrolledAway?: boolean } };
		const sent = (cloud: ReturnType<typeof bootCloudPage>, method: string) => cloud.postMessage.mock.calls.map(([message]) => message as Sent).filter((message) => message.method === method);
		const pins = (cloud: ReturnType<typeof bootCloudPage>) => [...cloud.page.querySelectorAll<HTMLElement>("button[data-ao-comment-ui]")];
		const redraw = (cloud: ReturnType<typeof bootCloudPage>) => cloud.windowEvents.get("resize")?.({});
		const boxed = (cloud: ReturnType<typeof bootCloudPage>, tag: string, text: string, top: number) => {
			const element = cloud.page.createElement(tag);
			element.textContent = text;
			element.getBoundingClientRect = () => new DOMRect(10, top, 200, 20);
			element.scrollIntoView = vi.fn();
			return element;
		};
		/** A range is where its element is. */
		const rangesFollowElements = (cloud: ReturnType<typeof bootCloudPage>) => {
			(cloud.page.defaultView as unknown as { Range: typeof Range }).Range.prototype.getBoundingClientRect = function (this: Range) {
				return (this.startContainer.nodeType === 1 ? this.startContainer as Element : this.startContainer.parentElement!).getBoundingClientRect();
			};
		};

		it("pins a picked element with no text by the path the pick reports, a canvas's fallback text included", () => {
			const cloud = bootCloudPage();
			cloud.page.body.innerHTML = "<main><canvas></canvas><p>Orders</p><canvas>Your browser has no canvas</canvas></main>";
			const chart = cloud.page.querySelectorAll("canvas")[1]!;
			chart.getBoundingClientRect = () => new DOMRect(10, 340, 300, 150);
			chart.scrollIntoView = vi.fn();
			cloud.context({ comments: { on: true, picking: true, marks: [] } });
			cloud.click(chart);
			const path = "body>main:1>canvas:2";
			expect(sent(cloud, "ao/commentPick")[0]?.params).toMatchObject({ text: "", tag: "canvas", path });
			cloud.context({ comments: { on: true, picking: false, marks: [{ id: "c1", n: 1, path, signature: sent(cloud, "ao/commentPick")[0]?.params.signature }], reveal: "c1" } });
			expect(pins(cloud).map((pin) => [pin.textContent, pin.style.top])).toEqual([["1", "340px"]]);
			expect(sent(cloud, "ao/commentRect").at(-1)?.params).toEqual({ id: "c1", rect: { x: 10, y: 340, w: 300, h: 150 } });
			cloud.context({ comments: { on: true, picking: false, marks: [{ id: "c2", n: 1, path: "body>main:1>canvas:3" }], reveal: "c2" } });
			expect(pins(cloud)).toHaveLength(0);
			expect(sent(cloud, "ao/commentRect").at(-1)?.params).toEqual({ id: "c2", rect: null });
		});

		/** The page's canvases, each at its own height, by their data-top. */
		const loaded = (html: string) => {
			const cloud = bootCloudPage();
			cloud.page.body.innerHTML = html;
			for (const canvas of cloud.page.querySelectorAll("canvas")) {
				canvas.getBoundingClientRect = () => new DOMRect(10, Number(canvas.dataset.top), 300, 150);
				canvas.scrollIntoView = vi.fn();
			}
			return cloud;
		};
		const pickOf = (html: string, top: number) => {
			const cloud = loaded(html);
			cloud.context({ comments: { on: true, picking: true, marks: [] } });
			cloud.click(cloud.page.querySelector(`[data-top="${top}"]`)!);
			const { path, signature } = sent(cloud, "ao/commentPick")[0]!.params;
			return { path, signature };
		};
		const placedAt = (html: string, mark: { path?: string; signature?: string; where?: string }) => {
			const cloud = loaded(html);
			cloud.context({ comments: { on: true, picking: false, marks: [{ id: "c1", n: 1, ...mark }], reveal: "c1" } });
			const rect = sent(cloud, "ao/commentRect").at(-1)!.params.rect as { y: number } | null;
			expect(pins(cloud).map((pin) => pin.style.top)).toEqual(rect ? [`${rect.y}px`] : []);
			return rect && rect.y;
		};

		it.each([
			["its own id", (name: string, top: number) => `<canvas id="${name}" data-top="${top}"></canvas>`],
			["the id of the box around it alone", (name: string, top: number) => `<div id="${name}"><canvas data-top="${top}"></canvas></div>`],
			["the text of its card", (name: string, top: number) => `<section><h2>${name}</h2><canvas data-top="${top}"></canvas></section>`],
		])("finds a commented canvas again by %s after a reload with another inserted before it", (_, chart) => {
			const mark = pickOf(`<main>${chart("Orders", 40)}${chart("Costs", 240)}</main>`, 240);
			expect(placedAt(`<main>${chart("Orders", 40)}${chart("Refunds", 240)}${chart("Costs", 440)}</main>`, mark)).toBe(440);
			expect(placedAt(`<main>${chart("Orders", 40)}${chart("Refunds", 240)}</main>`, mark)).toBeNull();
		});

		it("leaves a comment unplaced after a reload when nothing tells its canvas from another", () => {
			const twins = '<main><h2>Trends</h2><canvas data-top="40"></canvas><canvas data-top="240"></canvas></main>';
			const twin = pickOf(twins, 240);
			expect(twin.signature).toBeUndefined();
			expect(placedAt(twins, twin)).toBeNull();
			const alone = pickOf('<main><h2>Trends</h2><canvas data-top="40"></canvas></main>', 40);
			expect(placedAt('<main><h2>Trends</h2><canvas data-top="40"></canvas></main>', alone)).toBe(40);
			expect(placedAt(twins, alone)).toBeNull();
			// Saved before a pick told more than its path.
			expect(placedAt(twins, { path: alone.path })).toBeNull();
		});

		it("finds a published comment's element by its path after a reload of the page it was picked on, which its host vouches for", () => {
			const charts = '<main><img alt="Orders"><canvas data-top="40"></canvas><section><canvas data-top="240" aria-label="Costs"></canvas></section></main>';
			const { path } = pickOf(charts, 240);
			expect(placedAt(charts, { path, where: 'the picked canvas "Costs"' })).toBe(240);
			// Picked on the web, which names no element.
			expect(placedAt(charts, { path, where: "the picked canvas" })).toBe(240);
			expect(placedAt(charts, { path, where: 'the picked canvas "Refunds"' })).toBeNull();
			expect(placedAt(charts, { path })).toBeNull();
		});

		it("finds a published comment's chart on an edited page by its signature, and none for a twin or a removed one", () => {
			const chart = (name: string, top: number) => `<section><h2>${name}</h2><canvas data-top="${top}"></canvas></section>`;
			const mark = pickOf(chart("Orders", 40), 40);
			expect(placedAt(chart("Refunds", 40) + chart("Orders", 240), mark)).toBe(240);
			expect(placedAt(chart("Orders", 40) + chart("Orders", 240), mark)).toBeNull();
			expect(placedAt(chart("Refunds", 40), mark)).toBeNull();
		});

		it("keeps a published comment's pin while the page redraws its chart, and never moves it to one that was beside it", () => {
			const cloud = loaded('<main><canvas data-top="40"></canvas><canvas data-top="240"></canvas></main>');
			const main = cloud.page.querySelector("main")!;
			cloud.context({ comments: { on: true, picking: false, marks: [{ id: "c1", n: 1, path: "body>main:1>canvas:1", where: "the picked canvas" }], reveal: "c1" } });
			const top = () => {
				redraw(cloud);
				return pins(cloud).map((pin) => pin.style.top);
			};
			const drawn = (at: number) => {
				const canvas = cloud.page.createElement("canvas");
				canvas.getBoundingClientRect = () => new DOMRect(10, at, 300, 150);
				return canvas;
			};
			expect(top()).toEqual(["40px"]);
			// Taken out and drawn again a moment later, as a charting library does.
			main.firstElementChild!.remove();
			expect(top()).toEqual(["40px"]);
			main.prepend(drawn(60));
			expect(top()).toEqual(["60px"]);
			// The whole page is drawn again.
			main.replaceChildren(drawn(80), drawn(280));
			expect(top()).toEqual(["80px"]);
			// Removed for good, and another chart added after the one that was beside it: the pin stays where its chart was.
			main.firstElementChild!.remove();
			expect(top()).toEqual(["80px"]);
			main.append(drawn(480));
			expect(top()).toEqual(["80px"]);
		});

		it("tells what a published link's page takes for a graphic's text", () => {
			const cloud = bootCloudPage();
			cloud.page.body.innerHTML = "<svg><style>.a { fill: red }</style><rect></rect></svg>";
			const svg = cloud.page.querySelector("svg")!;
			svg.getBoundingClientRect = () => new DOMRect(10, 40, 300, 150);
			cloud.context({ comments: { on: true, picking: true, marks: [] } });
			cloud.click(svg as unknown as HTMLElement);
			expect(sent(cloud, "ao/commentPick")[0]?.params).toMatchObject({ text: "", path: "body>svg:1", linkText: ".a { fill: red }" });
			// Cut one past what the link's page hashes, or a space there would be trimmed and the hash another.
			svg.querySelector("style")!.textContent = `${"x".repeat(199)} .a{}`;
			cloud.click(svg as unknown as HTMLElement);
			expect(sent(cloud, "ao/commentPick").at(-1)?.params).toMatchObject({ linkText: `${"x".repeat(199)} .` });
		});

		it("does not pin a saved comment to another element later picked at the same place", () => {
			const cloud = loaded('<main><canvas id="orders" data-top="40"></canvas></main>');
			cloud.context({ comments: { on: true, picking: true, marks: [] } });
			cloud.click(cloud.page.querySelector("canvas")!);
			const orders = sent(cloud, "ao/commentPick")[0]!.params;
			const costs = cloud.page.createElement("canvas");
			costs.id = "costs";
			costs.getBoundingClientRect = () => new DOMRect(10, 40, 300, 150);
			cloud.page.querySelector("canvas")!.replaceWith(costs);
			cloud.click(costs);
			expect(sent(cloud, "ao/commentPick")[1]!.params.path).toBe(orders.path);
			cloud.context({ comments: { on: true, picking: false, marks: [{ id: "c1", n: 1, path: orders.path, signature: orders.signature }], reveal: "c1" } });
			expect(pins(cloud)).toHaveLength(0);
			expect(sent(cloud, "ao/commentRect").at(-1)?.params.rect).toBeNull();
		});

		it("keeps a picked element's place apart from text that reads like its path", () => {
			const cloud = loaded('<main><canvas id="orders" data-top="300"></canvas></main><p>body>main:1>canvas:1</p>');
			rangesFollowElements(cloud);
			const words = cloud.page.querySelector("p")!;
			words.getBoundingClientRect = () => new DOMRect(10, 40, 200, 20);
			cloud.context({ comments: { on: true, picking: true, marks: [] } });
			cloud.click(cloud.page.querySelector("canvas")!);
			const { path } = sent(cloud, "ao/commentPick")[0]!.params;
			expect(path).toBe(words.textContent);
			cloud.page.getSelection()!.selectAllChildren(words);
			cloud.emitDocument("mouseup", { isTrusted: true, button: 0, target: words, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
			expect(sent(cloud, "ao/commentPick")[1]?.params).toMatchObject({ text: path });
			cloud.context({ comments: { on: true, picking: false, marks: [{ id: "c1", n: 1, path: path!, signature: sent(cloud, "ao/commentPick")[0]?.params.signature }] } });
			expect(pins(cloud).map((pin) => pin.style.top)).toEqual(["300px"]);
		});

		it("finds a very long id again after a reload", () => {
			const id = "chart-" + "x".repeat(3000);
			const mark = pickOf(`<main><canvas id="${id}" data-top="40"></canvas></main>`, 40);
			expect(mark.signature!.length).toBeLessThanOrEqual(2000);
			expect(placedAt(`<main><canvas data-top="10"></canvas><canvas id="${id}" data-top="240"></canvas></main>`, mark)).toBe(240);
		});

		it("gives text cut off by a box that hides its overflow no place, until it is shown", () => {
			const cloud = bootCloudPage();
			rangesFollowElements(cloud);
			const slider = boxed(cloud, "div", "", 0);
			slider.style.overflow = "hidden";
			slider.getBoundingClientRect = () => new DOMRect(0, 100, 600, 100);
			let left = 1200;
			const slide = boxed(cloud, "p", "Churn rose", 0);
			slide.getBoundingClientRect = () => new DOMRect(left, 120, 200, 20);
			slider.append(slide);
			cloud.page.body.append(slider);
			cloud.context({ comments: { on: true, picking: false, marks: [{ id: "c1", n: 1, quote: "Churn rose" }], reveal: "c1" } });
			const place = () => {
				redraw(cloud);
				return sent(cloud, "ao/commentRect").at(-1)?.params;
			};
			expect(place()?.rect).toBeNull();
			expect(pins(cloud)).toHaveLength(1);
			left = 20;
			expect(place()).toEqual({ id: "c1", rect: { x: 20, y: 120, w: 200, h: 20 } });
		});

		it("stacks the pins of canvases side by side, so none covers another", () => {
			const cloud = loaded('<main><canvas id="a" data-top="40"></canvas><canvas id="b" data-top="40"></canvas><canvas id="c" data-top="50"></canvas><canvas id="d" data-top="300"></canvas></main>');
			cloud.context({ comments: { on: true, picking: true, marks: [] } });
			for (const canvas of cloud.page.querySelectorAll("canvas")) cloud.click(canvas);
			const marks = sent(cloud, "ao/commentPick").map(({ params }, index) => ({ id: `c${index}`, n: index + 1, path: params.path, signature: params.signature }));
			cloud.context({ comments: { on: true, picking: false, marks, reveal: "c1" } });
			expect(pins(cloud).map((pin) => [pin.textContent, pin.style.top])).toEqual([["1", "40px"], ["2", "66px"], ["3", "92px"], ["4", "300px"]]);
			expect(sent(cloud, "ao/commentRect").at(-1)?.params.rect).toMatchObject({ y: 40 });
		});

		it("keeps a pin where its text was while the text is changed, not on the same words elsewhere", () => {
			const cloud = bootCloudPage();
			rangesFollowElements(cloud);
			const heading = boxed(cloud, "h1", "Six out right now", 40);
			const log = boxed(cloud, "p", "Quiet", 600);
			cloud.page.body.append(heading, log);
			cloud.context({ comments: { on: true, picking: false, marks: [{ id: "c1", n: 1, quote: "Six out right now" }], reveal: "c1" } });
			const tops = () => pins(cloud).map((pin) => pin.style.top);
			expect(tops()).toEqual(["40px"]);
			heading.textContent = "Five out right now";
			log.textContent = "Six out right now";
			redraw(cloud);
			expect(tops()).toEqual(["40px"]);
			expect(sent(cloud, "ao/commentRect").at(-1)?.params.rect).toEqual({ x: 10, y: 40, w: 200, h: 20 });
			heading.remove();
			log.textContent = "Quiet";
			redraw(cloud);
			expect(tops()).toEqual(["40px"]);
			cloud.page.body.prepend(boxed(cloud, "h1", "Six out right now", 90));
			redraw(cloud);
			expect(tops()).toEqual(["90px"]);
		});

		it("pins a comment on the element it was picked on, though its text changed before it was saved", () => {
			const cloud = bootCloudPage();
			rangesFollowElements(cloud);
			const heading = boxed(cloud, "h1", "Six out right now", 40);
			cloud.page.body.append(heading);
			cloud.context({ comments: { on: true, picking: true, marks: [] } });
			cloud.click(heading);
			heading.textContent = "Five out right now";
			cloud.context({ comments: { on: true, picking: false, marks: [{ id: "c1", n: 1, quote: "Six out right now" }] } });
			expect(pins(cloud).map((pin) => pin.style.top)).toEqual(["40px"]);
		});

		it("pins the copy of a repeated quote that was picked, not the first one in its block", () => {
			const cloud = bootCloudPage();
			const paragraph = cloud.page.createElement("p");
			paragraph.textContent = "Revenue up. Revenue up.";
			cloud.page.body.append(paragraph);
			cloud.rangeBox(new DOMRect(10, 40, 200, 20));
			const highlights = new Map<string, { ranges: Range[] }>();
			Object.assign(cloud.view, { CSS: { highlights }, Highlight: class { ranges: Range[]; constructor(...ranges: Range[]) { this.ranges = ranges; } } });
			cloud.context({ comments: { on: true, picking: true, marks: [] } });
			cloud.page.getSelection()!.setBaseAndExtent(paragraph.firstChild!, 12, paragraph.firstChild!, 23);
			cloud.emitDocument("mouseup", { isTrusted: true, button: 0, target: paragraph, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
			cloud.context({ comments: { on: true, picking: false, marks: [{ id: "c1", n: 1, quote: "Revenue up." }] } });
			redraw(cloud);
			expect(highlights.get("ao-comment")?.ranges.map((range) => range.startOffset)).toEqual([12]);
		});

		it("pins a selection to its own text when the drag began at the end of the block before it", () => {
			const cloud = bootCloudPage();
			rangesFollowElements(cloud);
			const heading = boxed(cloud, "h1", "Title", 40);
			const paragraph = boxed(cloud, "p", "Some text", 90);
			cloud.page.body.append(heading, paragraph);
			const highlights = new Map<string, { ranges: Range[] }>();
			Object.assign(cloud.view, { CSS: { highlights }, Highlight: class { ranges: Range[]; constructor(...ranges: Range[]) { this.ranges = ranges; } } });
			cloud.context({ comments: { on: true, picking: true, marks: [] } });
			cloud.page.getSelection()!.setBaseAndExtent(heading.firstChild!, 5, paragraph.firstChild!, 9);
			cloud.emitDocument("mouseup", { isTrusted: true, button: 0, target: paragraph, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
			expect(sent(cloud, "ao/commentPick")[0]?.params).toMatchObject({ text: "Some text" });
			cloud.context({ comments: { on: true, picking: false, marks: [{ id: "c1", n: 1, quote: "Some text" }] } });
			expect(pins(cloud).map((pin) => pin.style.top)).toEqual(["90px"]);
			expect(highlights.get("ao-comment")?.ranges.map(String)).toEqual(["Some text"]);
		});

		it("gives an opened comment no place while its text is not displayed, unless its last one is in view", () => {
			const cloud = bootCloudPage();
			rangesFollowElements(cloud);
			// A page without a doctype gives its whole height as the root's.
			Object.defineProperties(cloud.page.documentElement, { clientWidth: { value: 600 }, clientHeight: { value: 2000 } });
			const tab = boxed(cloud, "p", "Quarter three", 0);
			let shownAt: number | null = null;
			tab.getBoundingClientRect = () => (shownAt === null ? new DOMRect() : new DOMRect(10, shownAt, 200, 20));
			cloud.page.body.append(tab);
			const open = (reveal: string | null) => cloud.context({ comments: { on: true, picking: false, marks: [{ id: "c1", n: 1, quote: "Quarter three" }], reveal } });
			const place = () => sent(cloud, "ao/commentRect").at(-1)?.params.rect;
			open("c1");
			expect(place()).toBeNull();
			expect(pins(cloud)).toHaveLength(0);
			shownAt = 900;
			redraw(cloud);
			expect(place()).toEqual({ x: 10, y: 900, w: 200, h: 20 });
			expect(tab.scrollIntoView).toHaveBeenCalledOnce();
			shownAt = null;
			redraw(cloud);
			expect(place()).toEqual({ x: 10, y: 900, w: 200, h: 20 });
			open(null);
			open("c1");
			expect(place()).toBeNull();
			shownAt = 100;
			redraw(cloud);
			open(null);
			shownAt = null;
			open("c1");
			expect(place()).toEqual({ x: 10, y: 100, w: 200, h: 20 });
		});

		it("tells the host when a scroller inside the page has scrolled the open comment's text away", () => {
			const cloud = bootCloudPage();
			rangesFollowElements(cloud);
			let top = 200;
			const row = boxed(cloud, "p", "Quarter three", 0);
			row.getBoundingClientRect = () => new DOMRect(10, top, 200, 20);
			const main = boxed(cloud, "main", "", 0);
			main.getBoundingClientRect = () => new DOMRect(0, 100, 600, 300);
			main.style.overflow = "auto";
			main.append(row);
			cloud.page.body.append(main);
			cloud.context({ comments: { on: true, picking: false, marks: [{ id: "c1", n: 1, quote: "Quarter three" }], reveal: "c1" } });
			const away = () => {
				redraw(cloud);
				return sent(cloud, "ao/commentRect").at(-1)?.params.scrolledAway;
			};
			expect(away()).toBeUndefined();
			top = 60;
			expect(away()).toBe(true);
			// Placed by the page, not by the scroller, so it does not scroll with it.
			row.style.position = "fixed";
			expect(away()).toBeUndefined();
		});

		it("moves the pins when a class or style change moves their text", async () => {
			const cloud = bootCloudPage();
			rangesFollowElements(cloud);
			const row = boxed(cloud, "p", "Orders", 40);
			cloud.page.body.append(row);
			cloud.context({ comments: { on: true, picking: false, marks: [{ id: "c1", n: 1, quote: "Orders" }] } });
			await Promise.resolve();
			const timer = cloud.view.setTimeout as ReturnType<typeof vi.fn>;
			timer.mock.calls.at(-1)?.[0]();
			timer.mockClear();
			row.getBoundingClientRect = () => new DOMRect(10, 300, 200, 20);
			cloud.page.body.className = "menu-open";
			await Promise.resolve();
			timer.mock.calls.at(-1)?.[0]();
			expect(pins(cloud).map((pin) => pin.style.top)).toEqual(["300px"]);
		});

		it("draws the open comment's pin apart from the rest", () => {
			const cloud = bootCloudPage();
			cloud.page.body.innerHTML = "<p>Orders</p><p>Refunds</p>";
			const marks = [{ id: "c1", n: 1, quote: "Orders" }, { id: "c2", n: 2, quote: "Refunds" }];
			const colors = { rest: { background: "rgb(1, 1, 1)", color: "rgb(2, 2, 2)" }, open: { background: "rgb(3, 3, 3)", color: "rgb(4, 4, 4)" } };
			const drawn = () => pins(cloud).map((pin) => [pin.getAttribute("aria-expanded"), pin.style.background]);
			cloud.rangeBox(new DOMRect(10, 20, 200, 20));
			for (const paragraph of cloud.page.querySelectorAll("p")) paragraph.scrollIntoView = vi.fn();
			cloud.context({ comments: { on: true, picking: false, pins: colors, marks, reveal: "c2" } });
			expect(drawn()).toEqual([["false", "rgb(1, 1, 1)"], ["true", "rgb(3, 3, 3)"]]);
			cloud.context({ comments: { on: true, picking: false, pins: colors, marks, reveal: null } });
			expect(drawn()).toEqual([["false", "rgb(1, 1, 1)"], ["false", "rgb(1, 1, 1)"]]);
		});

		it("keeps each pin across redraws, so a press that spans one still opens its comment", async () => {
			const cloud = bootCloudPage();
			rangesFollowElements(cloud);
			const row = boxed(cloud, "p", "Orders", 40);
			cloud.page.body.append(row, boxed(cloud, "p", "Refunds", 80));
			cloud.context({ comments: { on: true, picking: false, marks: [{ id: "c1", n: 1, quote: "Orders" }, { id: "c2", n: 2, quote: "Refunds" }] } });
			const [pressed] = pins(cloud);
			row.getBoundingClientRect = () => new DOMRect(10, 300, 200, 20);
			cloud.page.body.style.paddingTop = "1px";
			await Promise.resolve();
			(cloud.view.setTimeout as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0]();
			expect(pins(cloud)[0]).toBe(pressed);
			expect(pressed!.style.top).toBe("300px");
			pressed!.click();
			expect(sent(cloud, "ao/commentMark").map((message) => message.params)).toEqual([{ id: "c1" }]);
			cloud.context({ comments: { on: true, picking: false, marks: [{ id: "c2", n: 1, quote: "Refunds" }] } });
			expect(pins(cloud).map((pin) => pin.textContent)).toEqual(["1"]);
		});

		it("redraws at most once a timer while styles keep changing and transitions keep ending, reading the text again only when it changes", async () => {
			const cloud = bootCloudPage();
			rangesFollowElements(cloud);
			const bar = boxed(cloud, "p", "Orders", 40);
			cloud.page.body.append(bar);
			cloud.context({ comments: { on: true, picking: false, marks: [{ id: "c1", n: 1, quote: "Orders" }, { id: "c2", n: 2, quote: "Refunds" }] } });
			await Promise.resolve();
			const timer = cloud.view.setTimeout as ReturnType<typeof vi.fn>;
			timer.mock.calls.at(-1)?.[0]();
			timer.mockClear();
			const walks = vi.spyOn(cloud.page, "createTreeWalker");
			bar.getBoundingClientRect = () => new DOMRect(10, 300, 200, 20);
			for (let width = 1; width <= 5; width++) {
				bar.style.width = `${width}px`;
				cloud.emitDocument("transitionend", { target: bar });
			}
			await Promise.resolve();
			expect(timer).toHaveBeenCalledTimes(1);
			expect(pins(cloud).map((pin) => pin.style.top)).toEqual(["40px"]);
			timer.mock.calls[0]![0]();
			expect(pins(cloud).map((pin) => pin.style.top)).toEqual(["300px"]);
			expect(walks).not.toHaveBeenCalled();
			// Text added just before a redraw is read, though the page has not yet said it changed.
			cloud.page.body.append(boxed(cloud, "p", "Refunds", 200));
			redraw(cloud);
			expect(pins(cloud).map((pin) => pin.style.top)).toEqual(["300px", "200px"]);
		});

		it("tells an element picked again by what tells it now, and pins the comment saved with that", () => {
			const cloud = loaded('<main><p>12:00</p><canvas data-top="240"></canvas></main>');
			cloud.context({ comments: { on: true, picking: true, marks: [] } });
			const chart = cloud.page.querySelector("canvas")!;
			cloud.click(chart);
			const first = sent(cloud, "ao/commentPick")[0]!.params;
			expect(first.signature).toBeDefined();
			cloud.page.querySelector("p")!.textContent = "12:01";
			cloud.click(chart);
			// The host gives the open box this one (LocalArtifactPageComments.test.tsx).
			const again = sent(cloud, "ao/commentPick")[1]!.params;
			expect(again.path).toBe(first.path);
			expect(again.signature).toBeDefined();
			expect(again.signature).not.toBe(first.signature);
			cloud.context({ comments: { on: true, picking: false, marks: [{ id: "c1", n: 1, path: again.path, signature: again.signature }] } });
			expect(pins(cloud).map((pin) => pin.style.top)).toEqual(["240px"]);
		});

		it("finds an element by its id on a page with many others of its kind", () => {
			const many = '<canvas></canvas>'.repeat(120);
			const mark = pickOf(`<main>${many}<canvas id="orders" data-top="240"></canvas></main>`, 240);
			expect(mark.signature).toBe("canvas#orders");
			expect(placedAt(`<main><canvas data-top="10"></canvas>${many}<canvas id="orders" data-top="440"></canvas></main>`, mark)).toBe(440);
		});
	});

	it("scrolls a reveal into view once its text appears, and not again for the same reveal", () => {
		const cloud = bootCloudPage();
		cloud.rangeBox(new DOMRect(10, 900, 200, 20));
		const marks = [{ id: "c1", n: 1, quote: "Late section" }];
		cloud.context({ comments: { on: true, picking: false, marks, reveal: "c1" } });
		expect(cloud.postMessage).toHaveBeenCalledWith(expect.objectContaining({ method: "ao/commentRect", params: { id: "c1", rect: null } }), "*");
		const heading = cloud.page.createElement("h2");
		heading.textContent = "Late section";
		const scrollIntoView = vi.fn();
		heading.scrollIntoView = scrollIntoView;
		cloud.page.body.append(heading);
		cloud.windowEvents.get("resize")?.({});
		expect(scrollIntoView).toHaveBeenCalledTimes(1);
		cloud.context({ comments: { on: true, picking: false, marks, reveal: "c1" } });
		cloud.windowEvents.get("resize")?.({});
		expect(scrollIntoView).toHaveBeenCalledTimes(1);
	});

	it("sends the picked element's new place when a resize moves it", () => {
		const cloud = bootCloudPage();
		const heading = cloud.page.createElement("h2");
		heading.textContent = "Root cause";
		cloud.page.body.append(heading);
		let top = 20;
		heading.getBoundingClientRect = () => new DOMRect(10, top, 200, 24);
		cloud.context({ comments: { on: true, picking: true, marks: [] } });
		cloud.click(heading);
		top = 140;
		cloud.windowEvents.get("resize")?.({});
		expect(cloud.postMessage).toHaveBeenCalledWith({ jsonrpc: "2.0", method: "ao/commentPickRect", params: { rect: { x: 10, y: 140, w: 200, h: 24 } } }, "*");
	});

	it("reports which match of the text its reader selected, and nothing before the host asks", () => {
		const cloud = bootCloudPage();
		cloud.page.body.innerHTML = "<p>Total 40</p><p>Order <b>total</b></p><p>Total 40</p>";
		(cloud.view as { setTimeout: unknown }).setTimeout = (callback: () => void) => { callback(); return 1; };
		const second = cloud.page.body.children[2]!.firstChild!;
		const select = () => {
			cloud.page.getSelection()!.setBaseAndExtent(second, 0, second, 8);
			cloud.emitDocument("selectionchange", { target: cloud.page });
		};
		select();
		expect(cloud.postMessage).not.toHaveBeenCalled();
		cloud.context({ selections: { on: true, own: "rgb(1, 2, 3)", others: [] } });
		expect(cloud.postMessage).toHaveBeenLastCalledWith({ jsonrpc: "2.0", method: "ao/selection", params: { quote: "Total 40", occurrence: 1 } }, "*");
		cloud.context({ selections: { on: false } });
		cloud.postMessage.mockClear();
		cloud.context({ selections: { on: true, own: "rgb(1, 2, 3)", others: [] } });
		expect(cloud.postMessage).toHaveBeenCalledWith({ jsonrpc: "2.0", method: "ao/selection", params: { quote: "Total 40", occurrence: 1 } }, "*");
	});

	it("says where the text someone else selected is, by the host's own id for them", () => {
		const cloud = bootCloudPage();
		cloud.page.body.innerHTML = "<p>Total 40</p>";
		cloud.rangeBox(new DOMRect(4, 8, 60, 12));
		cloud.context({ selections: { on: true, own: "rgb(1, 2, 3)", others: [
			{ id: "0", color: "rgb(4, 5, 6)", quote: "Total 40", occurrence: 0 },
			{ id: "1", color: "rgb(4, 5, 6)", quote: "Gone since", occurrence: 0 },
		] } });
		expect(cloud.postMessage).toHaveBeenLastCalledWith({ jsonrpc: "2.0", method: "ao/selectionRects", params: { rects: [{ id: "0", rect: { x: 4, y: 8, w: 60, h: 12 } }] } }, "*");
	});

	it("reports a finished text selection outside comment mode only when select is enabled and not from a control", () => {
		const cloud = bootCloudPage();
		const sent = (method: string) => cloud.postMessage.mock.calls.map(([message]) => message as { method: string; params: Record<string, unknown> }).filter((message) => message.method === method);
		cloud.page.body.innerHTML = "<p>Release notes</p><button type=\"button\">Save</button>";
		const textNode = cloud.page.body.children[0]!.firstChild!;
		const button = cloud.page.body.children[1]!;
		const buttonText = button.firstChild!;
		cloud.rangeBox(new DOMRect(10, 20, 120, 20));
		const drag = (target: Node, start: Node, endOffset: number) => {
			cloud.emitDocument("mousedown", { target, button: 0, isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
			cloud.page.getSelection()!.setBaseAndExtent(start, 0, start, endOffset);
			cloud.emitDocument("mouseup", { target, button: 0, isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
		};

		cloud.context({ comments: { on: true, picking: false, select: false, marks: [] } });
		drag(textNode, textNode, 7);
		expect(sent("ao/commentPick")).toHaveLength(0);

		cloud.context({ comments: { on: true, picking: false, select: true, marks: [] } });
		const clickEvent = { target: button, button: 0, isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() };
		cloud.emitDocument("click", clickEvent);
		expect(clickEvent.preventDefault).not.toHaveBeenCalled();

		drag(button, buttonText, 4);
		expect(sent("ao/commentPick")).toHaveLength(0);

		drag(textNode, textNode, 7);
		expect(sent("ao/commentPick")).toEqual([
			expect.objectContaining({ params: expect.objectContaining({ text: "Release" }) }),
		]);
		expect(cloud.page.getSelection()?.isCollapsed).toBe(false);

		cloud.emitDocument("mousedown", { target: textNode, button: 0, isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
		expect(sent("ao/commentDismiss")).toHaveLength(1);
		cloud.emitDocument("mouseup", { target: textNode, button: 0, isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });

		// Dismissing the selection must not re-report it on a later modifier release until selection changes.
		cloud.context({ comments: { on: true, picking: false, select: true, pending: "Release", marks: [] } });
		cloud.context({ comments: { on: true, picking: false, select: true, pending: null, marks: [] } });
		const picksBeforeDismissedKeyup = sent("ao/commentPick").length;
		cloud.emitDocument("keyup", { target: textNode, key: "Shift", isTrusted: true });
		expect(sent("ao/commentPick")).toHaveLength(picksBeforeDismissedKeyup);
		cloud.emitDocument("selectionchange", { target: cloud.page });
		cloud.page.getSelection()!.removeAllRanges();

		// Range crossing from page text into a button is rejected.
		cloud.page.getSelection()!.setBaseAndExtent(textNode, 0, buttonText, 4);
		cloud.emitDocument("mousedown", { target: textNode, button: 0, isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
		cloud.emitDocument("mouseup", { target: buttonText, button: 0, isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
		expect(sent("ao/commentPick")).toHaveLength(picksBeforeDismissedKeyup);

		// A button press/release must not block a subsequent keyboard selection.
		drag(button, buttonText, 4);
		cloud.page.getSelection()!.setBaseAndExtent(textNode, 0, textNode, 7);
		cloud.emitDocument("keyup", { target: textNode, key: "Control", isTrusted: true });
		expect(sent("ao/commentPick")).toHaveLength(picksBeforeDismissedKeyup + 1);

		// Releasing Shift mid-drag must not report before mouseup, even across a pending context update.
		cloud.emitDocument("mousedown", { target: textNode, button: 0, isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
		cloud.context({ comments: { on: true, picking: false, select: true, pending: null, marks: [] } });
		cloud.page.getSelection()!.setBaseAndExtent(textNode, 0, textNode, 7);
		cloud.emitDocument("keyup", { target: textNode, key: "Shift", isTrusted: true });
		expect(sent("ao/commentPick")).toHaveLength(picksBeforeDismissedKeyup + 1);
		cloud.emitDocument("mouseup", { target: textNode, button: 0, isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
		// A delayed dismissal of one occurrence must not suppress a newer equal-text occurrence.
		expect(sent("ao/commentPick")).toHaveLength(picksBeforeDismissedKeyup + 2);
		cloud.page.body.append(Object.assign(cloud.page.createElement("p"), { textContent: "Release notes" }));
		const secondTextNode = cloud.page.body.children[2]!.firstChild!;
		cloud.context({ comments: { on: true, picking: false, select: true, pending: "Release", marks: [] } });
		cloud.page.getSelection()!.setBaseAndExtent(secondTextNode, 0, secondTextNode, 7);
		cloud.emitDocument("selectionchange", { target: cloud.page });
		cloud.context({ comments: { on: true, picking: false, select: true, pending: null, marks: [] } });
		cloud.emitDocument("keyup", { target: secondTextNode, key: "Shift", isTrusted: true });
		expect(sent("ao/commentPick")).toHaveLength(picksBeforeDismissedKeyup + 3);

		// A control-origin press that receives pending: null before mouseup must still suppress reopening on modifier release.
		cloud.context({ comments: { on: true, picking: false, select: true, pending: "Release", marks: [] } });
		cloud.emitDocument("mousedown", { target: button, button: 0, isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
		cloud.context({ comments: { on: true, picking: false, select: true, pending: null, marks: [] } });
		cloud.emitDocument("mouseup", { target: button, button: 0, isTrusted: true, preventDefault: vi.fn(), stopPropagation: vi.fn(), stopImmediatePropagation: vi.fn() });
		cloud.emitDocument("keyup", { target: secondTextNode, key: "Shift", isTrusted: true });
		expect(sent("ao/commentPick")).toHaveLength(picksBeforeDismissedKeyup + 3);
	});
});
