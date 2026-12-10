import { describe, expect, it } from "vitest";
import { OfficeTooLargeError } from "./office-zip";
import { cappedChart, checkSlides, MAX_CHART_POINTS } from "./pptx-limits";

const deck = (slide: string, layout = "", master = "", drawing = "", chart = "") => ({
	charts: new Map([["c", chart]]), diagramDrawings: new Map([["d", drawing]]),
	slides: new Map([["s", slide]]), slideLayouts: new Map([["l", layout]]), slideMasters: new Map([["m", master]]),
});
const shape = "<p:sp><p:spPr/></p:sp>";

describe("checkSlides", () => {
	it("accepts a busy slide, with a long drawn path", () => {
		expect(() => checkSlides(deck(shape.repeat(750) + "<a:lnTo/>".repeat(50_000) + "<a:p><a:r/></a:p>".repeat(11_000)))).not.toThrow();
	});

	it.each([
		["shapes", shape.repeat(751)],
		["shapes under another prefix", "<x-1:sp />".repeat(751)],
		["unprefixed shapes", "<sp>".repeat(751)],
		["text", "<a:p><a:r/></a:p>".repeat(12_001)],
	])("refuses a slide with too many %s", (_, xml) => {
		expect(() => checkSlides(deck(xml))).toThrow(OfficeTooLargeError);
		expect(() => checkSlides(deck("", xml))).toThrow(OfficeTooLargeError);
		expect(() => checkSlides(deck("", "", xml))).toThrow(OfficeTooLargeError);
		expect(() => checkSlides(deck("", "", "", xml.replaceAll("p:", "dsp:")))).toThrow(OfficeTooLargeError);
	});

	it("refuses a slide with too much text, counting every text element", () => {
		expect(() => checkSlides(deck(`<a:p><a:r><a:t>${"x".repeat(5_000_000)}</a:t></a:r></a:p>`))).not.toThrow();
		expect(() => checkSlides(deck(`<a:p><a:r><a:t>${"x".repeat(3_000_000)}</a:t></a:r><a:r><a:t xml:space="preserve">${"y".repeat(2_000_001)}</a:t></a:r></a:p>`))).toThrow(OfficeTooLargeError);
		expect(() => checkSlides(deck("", "", "", `<dsp:txBody><a:p><a:r><a:t>${"x".repeat(5_000_001)}</a:t></a:r></a:p></dsp:txBody>`))).toThrow(OfficeTooLargeError);
	});

	it("leaves charts to cappedChart", () => {
		expect(() => checkSlides(deck("", "", "", "", '<c:pt idx="0"/>'.repeat(300_000)))).not.toThrow();
	});
});

describe("cappedChart", () => {
	const series = (count: number | undefined, points: string, prefix = "c:") =>
		`<${prefix}ser><${prefix}val><${prefix}numRef><${prefix}numCache>${count === undefined ? "" : `<${prefix}ptCount val="${count}"/>`}${points}</${prefix}numCache></${prefix}numRef></${prefix}val></${prefix}ser>`;
	const point = (index: number, prefix = "c:") => `<${prefix}pt idx="${index}"><${prefix}v>1</${prefix}v></${prefix}pt>`;
	/** The values the renderer would make room for: each series' count, or its highest point, up to 10,000. */
	const values = (xml: string) => [...xml.matchAll(/<(?:\w+:)?numCache>([\s\S]*?)<\/(?:\w+:)?numCache>/g)].reduce((total, [, content]) => {
		const declared = Number(/val="(\d+)"/.exec(content)?.[1] ?? -1);
		const highest = Math.max(-1, ...[...content.matchAll(/idx="(\d+)"/g)].map(([, index]) => Number(index)));
		return total + Math.min(Math.max(declared > 10_000 ? -1 : declared, highest + 1), 10_000);
	}, 0);

	it("leaves a chart within its budget as it is", () => {
		const chart = `<c:chart>${series(3, point(0) + point(1) + point(2))}${series(undefined, point(4), "")}</c:chart>`;
		expect(cappedChart(chart)).toBe(chart);
	});

	it("draws many sparse series only up to the budget, in order, leaving the rest out", () => {
		const chart = `<c:chart>${Array.from({ length: 1_000 }, () => series(10_000, point(9_999))).join("")}</c:chart>`;
		const capped = cappedChart(chart);
		expect(values(chart)).toBe(10_000_000);
		expect(values(capped)).toBe(MAX_CHART_POINTS);
		expect(capped.match(/<c:pt /g)).toHaveLength(MAX_CHART_POINTS / 10_000);
		expect(capped.match(/<c:ser>/g)).toHaveLength(MAX_CHART_POINTS / 10_000);
	});

	it("cuts the series that reaches the budget short", () => {
		const long = series(10_000, Array.from({ length: 10_000 }, (_, index) => point(index)).join(""));
		const capped = cappedChart(long.repeat(10) + series(10_000, Array.from({ length: 10_000 }, (_, index) => point(index, ""), "").join(""), "") + long);
		expect(values(capped)).toBe(MAX_CHART_POINTS);
		expect(capped.match(/<c:pt /g)).toHaveLength(MAX_CHART_POINTS);
	});

	it("cuts each list of the series that reaches the budget to an equal length", () => {
		const both = (count: number) => `<c:ser><c:cat><c:strRef><c:strCache><c:ptCount val="${count}"/>${point(count - 1)}</c:strCache></c:strRef></c:cat><c:val><c:numRef><c:numCache><c:ptCount val="${count}"/>${point(count - 1)}</c:numCache></c:numRef></c:val></c:ser>`;
		// Four series of two lists take 80,000 values, the next 10,000, leaving 10,000.
		const capped = cappedChart(`<c:chart>${both(10_000).repeat(4)}${both(5_000)}${both(10_000)}${both(10)}</c:chart>`);
		const counts = [...capped.matchAll(/ptCount val="(\d+)"/g)].map(([, count]) => Number(count));
		expect(counts).toEqual([...new Array(8).fill(10_000), 5_000, 5_000, 5_000, 5_000]);
		expect(capped.match(/<c:ser>/g)).toHaveLength(6);
	});

	it("keeps no more points than a series has room for", () => {
		const capped = cappedChart(`<c:chart>${series(1, point(0).repeat(300_000))}</c:chart>`);
		expect(capped.match(/<c:pt /g)).toHaveLength(1);
	});
});
