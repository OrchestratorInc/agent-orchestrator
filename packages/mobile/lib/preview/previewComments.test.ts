import { describe, expect, it } from "vitest";
import { parseBrowserAnnotationMessage, type BrowserAnnotationContext } from "../../../shared/browser/browser-annotations";
import { addPreviewComment, previewCommentLabel, previewCommentMessages, previewComments, removePreviewComments } from "./previewComments";

function context(url: string, overrides: Partial<BrowserAnnotationContext> = {}): BrowserAnnotationContext {
	return {
		url,
		title: "Checkout",
		tag: "button",
		classes: [],
		selector: "button#save",
		size: { width: 120, height: 40 },
		rect: { x: 0, y: 0, width: 120, height: 40 },
		visibleText: "Save",
		computedStyle: {},
		...overrides,
	};
}

describe("previewCommentMessages", () => {
	it("sends the desktop's browser annotation format, numbered per page", () => {
		const key = "host|format";
		const first = addPreviewComment(key, context("http://app/checkout"), "Make this green");
		const second = addPreviewComment(key, context("http://app/checkout", { tag: "img", selector: "img.logo", visibleText: undefined }), "Logo is blurry");
		const messages = previewCommentMessages(previewComments(key));

		expect(messages).toHaveLength(1);
		expect(messages[0].ids).toEqual([first.id, second.id]);
		expect(messages[0].message).toContain("Selector: button#save");
		expect(messages[0].message).toContain("Comment: Make this green");
		expect(parseBrowserAnnotationMessage(messages[0].message)).toMatchObject({
			pageTitle: "Checkout",
			pageUrl: "http://app/checkout",
			items: [
				{ number: 1, kind: "comment", target: "Button", text: "Save", comment: "Make this green" },
				{ number: 2, kind: "comment", target: "Image", comment: "Logo is blurry" },
			],
		});
	});

	it("sends one message per page, in the order pages were first commented on", () => {
		const key = "host|pages";
		const a = addPreviewComment(key, context("http://app/a"), "one");
		const b = addPreviewComment(key, context("http://app/b"), "two");
		const a2 = addPreviewComment(key, context("http://app/a"), "three");
		const messages = previewCommentMessages(previewComments(key));
		expect(messages.map((message) => message.ids)).toEqual([[a.id, a2.id], [b.id]]);
		expect(parseBrowserAnnotationMessage(messages[1].message)?.pageUrl).toBe("http://app/b");
	});
});

describe("preview comment queue", () => {
	it("keeps each session's comments apart and drops sent ones", () => {
		const one = addPreviewComment("host|s1", context("http://app/"), "a");
		addPreviewComment("host|s2", context("http://app/"), "b");
		expect(previewComments("host|s1")).toHaveLength(1);
		removePreviewComments("host|s1", [one.id]);
		expect(previewComments("host|s1")).toEqual([]);
		expect(previewComments("host|s2")).toHaveLength(1);
	});
});

describe("previewCommentLabel", () => {
	it("names the element and its text", () => {
		expect(previewCommentLabel(context("http://app/", { ariaLabel: "Save changes" }))).toBe("Button · “Save changes”");
		expect(previewCommentLabel(context("http://app/", { tag: "div", visibleText: undefined }))).toBe("Box");
	});
});
