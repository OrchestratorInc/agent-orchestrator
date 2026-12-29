import { describe, expect, it } from "vitest";
import { MAX_BROWSER_ANNOTATION_MESSAGE_LENGTH, parseBrowserAnnotationMessage, utf8Length, type BrowserAnnotationContext } from "../../../shared/browser/browser-annotations";
import { addPreviewComment, agentPageURL, previewCommentLabel, previewCommentMarks, previewCommentMessages, previewCommentRows, previewComments, removePreviewComments, removeSentPreviewComments, updatePreviewComment } from "./previewComments";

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
		const messages = previewCommentMessages(previewComments(key)).messages;

		expect(messages).toHaveLength(1);
		expect(messages[0].comments).toEqual([first, second]);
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
		const messages = previewCommentMessages(previewComments(key)).messages;
		expect(messages.map((message) => message.comments)).toEqual([[a, a2], [b]]);
		expect(parseBrowserAnnotationMessage(messages[1].message)?.pageUrl).toBe("http://app/b");
	});

	it("splits a page the length limit would cut, so every comment reaches the agent", () => {
		const key = "host|long";
		const long = (n: number) => addPreviewComment(key, context("http://app/", { selector: `div.card-${n}`, visibleText: "t".repeat(700) }), `${n} ${"c".repeat(1_390)}`);
		const comments = [1, 2, 3, 4].map(long);
		const { messages } = previewCommentMessages(comments);
		expect(messages.length).toBeGreaterThan(1);
		expect(messages.flatMap((message) => message.comments)).toEqual(comments);
		const items = messages.flatMap((message) => {
			expect(utf8Length(message.message)).toBeLessThanOrEqual(MAX_BROWSER_ANNOTATION_MESSAGE_LENGTH);
			expect(message.message).not.toContain("[truncated]");
			return parseBrowserAnnotationMessage(message.message)!.items;
		});
		expect(items.map((item) => item.number)).toEqual([1, 2, 3, 4]);
	});

	it("keeps every message within the daemon's byte limit for non-Latin text", () => {
		const key = "host|bytes";
		const comments = [1, 2, 3].map((n) => addPreviewComment(key, context("http://app/", { selector: `p.n${n}`, visibleText: "文".repeat(700) }), "评".repeat(450)));
		const { messages } = previewCommentMessages(comments);
		expect(messages.flatMap((message) => message.comments)).toEqual(comments);
		for (const { message } of messages) {
			expect(utf8Length(message)).toBeLessThanOrEqual(MAX_BROWSER_ANNOTATION_MESSAGE_LENGTH);
			expect(parseBrowserAnnotationMessage(message)!.items[0].comment).toBe("评".repeat(450));
		}
	});

	it("keeps hash routes apart but groups a page's anchors", () => {
		const key = "host|hash";
		const settings = addPreviewComment(key, context("http://app/#/settings"), "a");
		const profile = addPreviewComment(key, context("http://app/#/profile"), "b");
		const anchor = addPreviewComment(key, context("http://app/#/settings"), "c");
		const top = addPreviewComment(key, context("http://app/#top"), "d");
		const plain = addPreviewComment(key, context("http://app/"), "e");
		const messages = previewCommentMessages(previewComments(key)).messages;
		expect(messages.map((message) => message.comments)).toEqual([[settings, anchor], [profile], [top, plain]]);
		expect(parseBrowserAnnotationMessage(messages[1].message)?.pageUrl).toBe("http://app/#/profile");
	});

	it("names the page by the app's own address, as it was when the comment was made", () => {
		const key = "host|mapped";
		const proxied = { url: "http://10.0.0.5:3000/", source: "url" as const, sourceUrl: "http://localhost:3000/" };
		addPreviewComment(key, context("http://10.0.0.5:3000/checkout?step=2#pay"), "x", (page) => agentPageURL(page, proxied));
		const [{ message }] = previewCommentMessages(previewComments(key)).messages;
		expect(parseBrowserAnnotationMessage(message)?.pageUrl).toBe("http://localhost:3000/checkout?step=2");
	});

	it("numbers comments as their markers are when the page's source moved between them", () => {
		const key = "host|moved";
		const preview = (sourceUrl: string) => (page: string) => agentPageURL(page, { url: "http://10.0.0.5:3000/", source: "url", sourceUrl });
		const first = addPreviewComment(key, context("http://10.0.0.5:3000/checkout"), "one", preview("http://localhost:3000/"));
		const second = addPreviewComment(key, context("http://10.0.0.5:3000/checkout"), "two", preview("http://127.0.0.1:3000/"));
		const comments = previewComments(key);
		expect(previewCommentMarks(comments, "http://10.0.0.5:3000/checkout").map((mark) => [mark.id, mark.number])).toEqual([[first.id, 1], [second.id, 2]]);
		const { messages } = previewCommentMessages(comments);
		expect(messages.map(({ message, comments: sent }) => [sent, parseBrowserAnnotationMessage(message)!.items.map((item) => item.number)])).toEqual([[[first], [1]], [[second], [2]]]);
		expect(previewCommentRows(comments).map((row) => row.label)).toEqual(["1 · Button · “Save”", "2 · Button · “Save”"]);
	});

	it("keeps a comment that cannot fit whole instead of cutting it", () => {
		const key = "host|toolong";
		const page = `http://app/?q=${"界".repeat(600)}`;
		const fits = addPreviewComment(key, context(page), "short");
		const big = addPreviewComment(key, context(page, { selector: `div.${"界".repeat(150)}`, visibleText: "t".repeat(700) }), "评".repeat(470));
		const { messages, tooLong } = previewCommentMessages(previewComments(key));
		expect(tooLong).toEqual([big]);
		expect(messages.map((message) => message.comments)).toEqual([[fits]]);
	});
});

describe("previewCommentMarks", () => {
	it("hands the page on screen only its own marks", () => {
		const key = "host|marks";
		const one = addPreviewComment(key, context("http://app/a"), "one");
		addPreviewComment(key, context("http://app/b"), "two");
		const three = addPreviewComment(key, context("http://app/a#top"), "three");
		const marks = previewCommentMarks(previewComments(key), "http://app/a");
		expect(marks.map((mark) => [mark.id, mark.number])).toEqual([[one.id, 1], [three.id, 2]]);
		expect(JSON.stringify(marks)).not.toContain("three");
		expect(previewCommentMarks(previewComments(key), "https://elsewhere.example/")).toEqual([]);
		expect(previewCommentMarks(previewComments(key), undefined)).toEqual([]);
	});
});

describe("agentPageURL", () => {
	const files = { url: "http://192.168.1.4:3011/api/v1/sessions/s%201/preview/files/site/index.html", source: "file" as const };
	it("turns a preview-files route into the workspace path", () => {
		expect(agentPageURL("http://192.168.1.4:3011/api/v1/sessions/s%201/preview/files/site/about%20us.html#team", files)).toBe("site/about us.html#team");
		expect(agentPageURL("http://192.168.1.4:3011/api/v1/sessions/s%201/preview/artifacts/r.html", { ...files, url: "http://192.168.1.4:3011/api/v1/sessions/s%201/preview/artifacts/index.html", source: "artifact" })).toBe("r.html (session artifact)");
	});
	it("puts a proxied page back on its source's origin", () => {
		const proxied = { url: "http://192.168.1.4:47100/", source: "url" as const, sourceUrl: "http://localhost:3000/app" };
		expect(agentPageURL("http://192.168.1.4:47100/checkout?step=2#/pay", proxied)).toBe("http://localhost:3000/checkout?step=2#/pay");
		expect(agentPageURL("http://192.168.1.4:47100//assets/docs", proxied)).toBe("http://localhost:3000//assets/docs");
	});
	it("leaves pages elsewhere as they are", () => {
		expect(agentPageURL("https://example.com/", files)).toBe("https://example.com/");
		expect(agentPageURL("http://192.168.1.4:3011/other", files)).toBe("http://192.168.1.4:3011/other");
		expect(agentPageURL("http://10.0.0.5:3000/", null)).toBe("http://10.0.0.5:3000/");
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

	it("keeps a comment edited while it was being sent", () => {
		const sent = addPreviewComment("host|edit", context("http://app/"), "old");
		const other = addPreviewComment("host|edit", context("http://app/"), "other");
		updatePreviewComment("host|edit", sent.id, "new");
		removeSentPreviewComments("host|edit", [sent, other]);
		expect(previewComments("host|edit").map((comment) => comment.body)).toEqual(["new"]);
	});
});

describe("previewCommentLabel", () => {
	it("names the element and its text", () => {
		expect(previewCommentLabel(context("http://app/", { ariaLabel: "Save changes" }))).toBe("Button · “Save changes”");
		expect(previewCommentLabel(context("http://app/", { tag: "div", visibleText: undefined }))).toBe("Box");
	});

	it("ends a long name with an ellipsis", () => {
		expect(previewCommentLabel(context("http://app/", { visibleText: `Add   ${"x".repeat(60)}` }))).toBe(`Button · “Add ${"x".repeat(35)}…”`);
	});
});

describe("previewCommentRows", () => {
	const comment = (url: string, body: string, title = "Checkout") => ({ id: body, context: context(url, { title }), body, pageURL: url.replace(/#(?!!?\/).*$/, ""), createdAt: "" });
	const labels = (comments: ReturnType<typeof comment>[]) => previewCommentRows(comments).map((row) => `${row.label}: ${row.feedback}`);

	it("numbers comments as their markers are, naming pages only when there are several", () => {
		expect(labels([comment("http://app/", "Green"), comment("http://app/#top", "Bigger")])).toEqual(["1 · Button · “Save”: Green", "2 · Button · “Save”: Bigger"]);
		expect(labels([comment("http://app/", "Green"), comment("http://app/about", "Bigger", "About"), comment("http://app/", "Round")]))
			.toEqual(["Checkout · 1 · Button · “Save”: Green", "About · 1 · Button · “Save”: Bigger", "Checkout · 2 · Button · “Save”: Round"]);
	});

	it("names pages that share a title by their address", () => {
		expect(labels([comment("http://app/a", "Green"), comment("http://app/b", "Bigger")]))
			.toEqual(["http://app/a · 1 · Button · “Save”: Green", "http://app/b · 1 · Button · “Save”: Bigger"]);
	});
});
