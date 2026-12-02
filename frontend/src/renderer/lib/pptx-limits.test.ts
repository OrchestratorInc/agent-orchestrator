import { describe, expect, it } from "vitest";
import { OfficeTooLargeError } from "./office-zip";
import { checkSlides } from "./pptx-limits";

const deck = (slide: string, layout = "", master = "") => ({
	slides: new Map([["s", slide]]), slideLayouts: new Map([["l", layout]]), slideMasters: new Map([["m", master]]),
});
const shape = "<p:sp><p:spPr/></p:sp>";

describe("checkSlides", () => {
	it("accepts a busy slide, with a long drawn path", () => {
		expect(() => checkSlides(deck(shape.repeat(500) + "<a:lnTo/>".repeat(50_000) + "<a:p><a:r/></a:p>".repeat(5_000)))).not.toThrow();
	});

	it.each([
		["shapes", shape.repeat(501)],
		["shapes under another prefix", "<x-1:sp />".repeat(501)],
		["unprefixed shapes", "<sp>".repeat(501)],
		["text", "<a:p><a:r/></a:p>".repeat(6_001)],
	])("refuses a slide with too many %s", (_, xml) => {
		expect(() => checkSlides(deck(xml))).toThrow(OfficeTooLargeError);
		expect(() => checkSlides(deck("", xml))).toThrow(OfficeTooLargeError);
		expect(() => checkSlides(deck("", "", xml))).toThrow(OfficeTooLargeError);
	});
});
