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
		addEventListener: (name: string, callback: (event: unknown) => void) => windowEvents.set(name, callback),
		requestAnimationFrame: (callback: () => void) => callback(),
		setTimeout: vi.fn(),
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
});
