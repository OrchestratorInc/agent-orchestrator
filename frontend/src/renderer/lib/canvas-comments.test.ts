// @vitest-environment node
import { describe, expect, it } from "vitest";
import { formatArtifactCommentsWithMessage, parseArtifactCommentMessage } from "../../shared/artifact-comment-batch";
import { CANVAS_COMMENTS_PATH, canvasCommentTile, describeElement, formatCanvasCommentsWithMessage, readPickedElement, splitCanvasComments } from "./canvas-comments";

describe("readPickedElement", () => {
	it("keeps a well-formed bootstrap reply, with its style and text flag", () => {
		expect(
			readPickedElement({
				path: "body>main:1>button:2",
				tag: "BUTTON",
				text: "  Sign   in ",
				name: "",
				rect: { x: 1, y: 2, w: 30, h: 40 },
				style: { color: "rgb(0, 0, 0)", "font-size": "16px", "z-index": "9" },
				plainText: true,
			}),
		).toEqual({
			rect: { x: 1, y: 2, width: 30, height: 40 },
			selector: "body>main:1>button:2",
			tag: "button",
			text: "Sign in",
			style: { color: "rgb(0, 0, 0)", "font-size": "16px" },
			plainText: true,
		});
	});

	it("names an element without text by its alt or label", () => {
		expect(readPickedElement({ path: "body>img:1", tag: "img", text: "", name: "Coffee bag", rect: { x: 0, y: 0, w: 4, h: 4 } })?.text).toBe("Coffee bag");
	});

	it("drops empty replies, broken boxes and paths that are not paths", () => {
		expect(readPickedElement({})).toBeNull();
		expect(readPickedElement({ path: "body>a:1", tag: "a", rect: { x: 0, y: 0, w: Number.NaN, h: 4 } })).toBeNull();
		expect(readPickedElement({ path: "body>a:1", tag: "a", rect: { x: 0, y: 0, w: 0, h: 4 } })).toBeNull();
		expect(readPickedElement({ path: "main > a", tag: "a", rect: { x: 0, y: 0, w: 4, h: 4 } })).toBeNull();
		expect(readPickedElement("nope")).toBeNull();
	});
});

describe("describeElement", () => {
	it("shortens long element text", () => {
		expect(describeElement({ tag: "p", text: "x".repeat(60) })).toBe(`<p> “${"x".repeat(40)}…”`);
		expect(describeElement({ tag: "img" })).toBe("<img>");
	});
});

describe("canvas comments as an artifact comment batch", () => {
	const frames = [{ id: "home", title: "Home" }];
	const comments = [
		{ id: "c1", frameId: "home", x: 1, y: 2, text: "mono font: here", element: { selector: "body>h1:1>em:1", tag: "em", text: "Friday." } },
		{ id: "c2", frameId: "home", x: 10, y: 20, width: 30, height: 40, text: "too\ntight" },
		{ id: "c3", frameId: "gone", x: 5, y: 6, text: "nudge" },
	];

	it("sends the comments first and what was typed after, as the artifact batch", () => {
		const sent = formatCanvasCommentsWithMessage(comments, frames, "make these changes", 64_000);
		expect(sent?.ids).toEqual(["c1", "c2", "c3"]);
		const read = parseArtifactCommentMessage(sent!.message);
		expect(read?.batch.path).toBe(CANVAS_COMMENTS_PATH);
		expect(read?.message).toBe("make these changes");
		expect(sent!.message).toContain("Where: [c1] frame “Home” › <em> “Friday.” at body>h1:1>em:1");
		expect(sent!.message).toContain("Where: [c2] frame “Home” › area 30×40 at (10, 20)");
		expect(sent!.message).toContain("Where: [c3] frame “gone” › point (5, 6)");
	});

	it("carries only the comments that fit", () => {
		const all = formatCanvasCommentsWithMessage(comments, frames, "go", 64_000)!.message;
		const sent = formatCanvasCommentsWithMessage(comments, frames, "go", new TextEncoder().encode(all).length - 1);
		expect(sent?.ids).toEqual(["c1", "c2"]);
		expect(formatCanvasCommentsWithMessage(comments, frames, "go", 10)).toBeNull();
	});

	it("takes the comments a message carried back out as tiles", () => {
		const sent = formatCanvasCommentsWithMessage(comments, frames, "make these changes", 64_000)!.message;
		expect(splitCanvasComments(sent)).toEqual({
			text: "make these changes",
			comments: [
				{ id: "c1", frame: "Home", target: "<em> “Friday.”", text: "mono font: here" },
				{ id: "c2", frame: "Home", target: "area 30×40", text: "too tight" },
				{ id: "c3", frame: "gone", target: undefined, text: "nudge" },
			],
		});
		expect(splitCanvasComments(formatCanvasCommentsWithMessage(comments, frames, "", 64_000)!.message).text).toBe("");
	});

	it("leaves other messages, and other artifacts' batches, alone", () => {
		expect(splitCanvasComments("hello")).toEqual({ text: "hello", comments: [] });
		const page = formatArtifactCommentsWithMessage({ path: "site.html", name: "Site", comments: [{ place: { kind: "file" }, feedback: "warmer" }] }, "hi", 64_000)!.message;
		expect(splitCanvasComments(page)).toEqual({ text: page, comments: [] });
	});

	it("names a tile the way the split does", () => {
		expect(canvasCommentTile(comments[0], frames)).toEqual({ id: "c1", frame: "Home", target: "<em> “Friday.”", text: "mono font: here" });
	});
});
