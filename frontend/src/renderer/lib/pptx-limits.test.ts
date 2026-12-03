import { describe, expect, it } from "vitest";
import { OfficeTooLargeError } from "./office-zip";
import { checkSlides } from "./pptx-limits";

const deck = (slide: string, layout = "", master = "", drawing = "", chart = "") => ({
	charts: new Map([["c", chart]]), diagramDrawings: new Map([["d", drawing]]),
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
		expect(() => checkSlides(deck("", "", "", xml.replaceAll("p:", "dsp:")))).toThrow(OfficeTooLargeError);
	});

	it("refuses a slide with too much text, counting every text element", () => {
		expect(() => checkSlides(deck(`<a:p><a:r><a:t>${"x".repeat(1_000_000)}</a:t></a:r></a:p>`))).not.toThrow();
		expect(() => checkSlides(deck(`<a:p><a:r><a:t>${"x".repeat(600_000)}</a:t></a:r><a:r><a:t xml:space="preserve">${"y".repeat(400_001)}</a:t></a:r></a:p>`))).toThrow(OfficeTooLargeError);
		expect(() => checkSlides(deck("", "", "", `<dsp:txBody><a:p><a:r><a:t>${"x".repeat(1_000_001)}</a:t></a:r></a:p></dsp:txBody>`))).toThrow(OfficeTooLargeError);
	});

	it("accepts a chart with many points, and refuses one with too many", () => {
		const points = (count: number) => `<c:ser><c:val><c:numRef><c:numCache><c:ptCount val="${count}"/>${'<c:pt idx="0"><c:v>1</c:v></c:pt>'.repeat(count)}</c:numCache></c:numRef></c:val></c:ser>`;
		expect(() => checkSlides(deck("", "", "", "", points(200_000)))).not.toThrow();
		expect(() => checkSlides(deck("", "", "", "", points(200_001)))).toThrow(OfficeTooLargeError);
	});
});
