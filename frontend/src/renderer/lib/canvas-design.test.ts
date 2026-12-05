import { describe, expect, it } from "vitest";
import { applyDesignEdit, colorToHex, elementAtPath, firstFontFamily, mergeDesignEdits, pxNumber } from "./canvas-design";

const page = `<!DOCTYPE html><html><head><style>h1{color:red}</style></head><body><main><h1>Roasted Tuesday.</h1><p>One</p><p>Two <em>three</em></p></main><script>window.x=1</script></body></html>`;

describe("elementAtPath", () => {
	it("finds an element by tag and place among same-tag siblings", () => {
		const doc = new DOMParser().parseFromString(page, "text/html");
		expect(elementAtPath(doc, "body>main:1>p:2")?.textContent).toBe("Two three");
		expect(elementAtPath(doc, "body>main:1>h1:1")?.localName).toBe("h1");
		expect(elementAtPath(doc, "body>main:1>p:3")).toBeNull();
		expect(elementAtPath(doc, "main:1")).toBeNull();
	});
});

describe("applyDesignEdit", () => {
	it("writes styles inline and replaces plain text, keeping the rest of the page", () => {
		const result = applyDesignEdit(page, { path: "body>main:1>h1:1", tag: "h1", text: "Fresh off the fire.", style: { color: "#e8590c", "font-size": "120px" } });
		if (!("html" in result)) throw new Error(result.error);
		expect(result.html.startsWith("<!DOCTYPE html>\n<html>")).toBe(true);
		expect(result.html).toContain(`<h1 style="color: rgb(232, 89, 12); font-size: 120px;">Fresh off the fire.</h1>`);
		expect(result.html).toContain("<style>h1{color:red}</style>");
		expect(result.html).toContain("<script>window.x=1</script>");
	});

	it("removes a style set to empty, and the attribute once empty", () => {
		const styled = `<html><body><h1 style="color: red">Hi</h1></body></html>`;
		const result = applyDesignEdit(styled, { path: "body>h1:1", tag: "h1", style: { color: "" } });
		expect("html" in result && result.html).toContain("<h1>Hi</h1>");
	});

	it("refuses an element the source does not have there, or text over inner markup", () => {
		expect(applyDesignEdit(page, { path: "body>main:1>h2:1", tag: "h2", style: { color: "red" } })).toEqual({ error: "missing" });
		expect(applyDesignEdit(page, { path: "body>main:1>p:1", tag: "h1", style: { color: "red" } })).toEqual({ error: "missing" });
		expect(applyDesignEdit(page, { path: "body>main:1>p:2", tag: "p", text: "x", style: {} })).toEqual({ error: "markup" });
	});
});

describe("mergeDesignEdits", () => {
	it("keeps the later values for the same element and starts over for another", () => {
		const a = { path: "body>h1:1", tag: "h1", style: { color: "red", "font-size": "10px" } };
		expect(mergeDesignEdits(a, { path: "body>h1:1", tag: "h1", style: { color: "blue" } })).toEqual({ path: "body>h1:1", tag: "h1", style: { color: "blue", "font-size": "10px" }, text: undefined });
		expect(mergeDesignEdits(a, { path: "body>p:1", tag: "p", style: {} }).path).toBe("body>p:1");
	});
});

describe("colour, font and size readers", () => {
	it("reads computed values for the bar", () => {
		expect(colorToHex("rgb(232, 89, 12)")).toBe("#e8590c");
		expect(colorToHex("rgba(0, 0, 0, 0)")).toBeNull();
		expect(colorToHex("rgb(255 255 255 / 50%)")).toBe("#ffffff");
		expect(colorToHex("#ABCDEF")).toBe("#abcdef");
		expect(firstFontFamily("\"Fraunces\", Georgia, serif")).toBe("Fraunces");
		expect(pxNumber("82.5px")).toBe(83);
		expect(pxNumber("normal")).toBeNull();
	});
});
