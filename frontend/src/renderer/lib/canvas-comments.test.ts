import { describe, expect, it } from "vitest";
import { canvasCommentTile, describeElement, formatCanvasComments, readPickedElement, splitCanvasComments } from "./canvas-comments";

describe("readPickedElement", () => {
	it("keeps a well-formed reply and lowercases its tag", () => {
		expect(readPickedElement({ rect: { x: 1, y: 2, width: 30, height: 40 }, selector: "main > button", tag: "BUTTON", text: "Sign in" })).toEqual({
			rect: { x: 1, y: 2, width: 30, height: 40 },
			selector: "main > button",
			tag: "button",
			text: "Sign in",
		});
	});

	it("drops replies without an element or with a broken box", () => {
		expect(readPickedElement({ type: "ao-canvas:element", id: 1 })).toBeNull();
		expect(readPickedElement({ rect: { x: 0, y: 0, width: Number.NaN, height: 4 }, selector: "a", tag: "a" })).toBeNull();
		expect(readPickedElement({ rect: { x: 0, y: 0, width: 0, height: 4 }, selector: "a", tag: "a" })).toBeNull();
		expect(readPickedElement("nope")).toBeNull();
	});
});

describe("formatCanvasComments", () => {
	it("lists each comment with its frame, element and id", () => {
		const text = formatCanvasComments(
			[
				{ id: "c3", frameId: "home", text: "Bigger\nplease", element: { selector: "main > button", tag: "button", text: "Sign in" } },
				{ id: "c5", frameId: "gone", text: "Darker" },
				{ id: "c6", frameId: "home", x: 10, y: 20, width: 300, height: 120, text: "Too busy" },
			],
			[{ id: "home", title: "Home" }],
		);
		expect(text).toContain("1. [c3] “Home” › <button> “Sign in” (`main > button`): Bigger please");
		expect(text).toContain("2. [c5] “gone”: Darker");
		expect(text).toContain("3. [c6] “Home” › area 300×120 at (10, 20): Too busy");
		expect(text).toContain("canvas_resolve_comments");
	});

	it("shortens long element text", () => {
		expect(describeElement({ tag: "p", text: "x".repeat(60) })).toBe(`<p> “${"x".repeat(40)}…”`);
		expect(describeElement({ tag: "img" })).toBe("<img>");
	});
});

describe("splitCanvasComments", () => {
	const frames = [{ id: "home", title: "Home" }];
	const comments = [
		{ id: "c1", frameId: "home", x: 1, y: 2, text: "mono font: here", element: { selector: "h1 > em", tag: "em", text: "Friday." } },
		{ id: "c2", frameId: "home", x: 10, y: 20, width: 30, height: 40, text: "too tight" },
	];

	it("takes the comments a message carried back out as tiles", () => {
		const sent = `make these changes\n\n${formatCanvasComments(comments, frames)}`;
		expect(splitCanvasComments(sent)).toEqual({
			text: "make these changes",
			comments: [
				{ id: "c1", frame: "Home", target: "<em> “Friday.”", text: "mono font: here" },
				{ id: "c2", frame: "Home", target: "area 30×40", text: "too tight" },
			],
		});
		expect(splitCanvasComments(formatCanvasComments(comments, frames)).text).toBe("");
	});

	it("leaves other messages alone", () => {
		expect(splitCanvasComments("hello")).toEqual({ text: "hello", comments: [] });
	});

	it("names a tile the way the split does", () => {
		const tile = canvasCommentTile(comments[0], frames);
		expect(tile).toEqual({ id: "c1", frame: "Home", target: "<em> “Friday.”", text: "mono font: here" });
	});
});
