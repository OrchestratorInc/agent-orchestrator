import { init, setPlatformAPI, type EChartsType, use as registerChartParts } from "echarts/core";
import { ScatterChart } from "echarts/charts";
import { TooltipComponent } from "echarts/components";
import { SVGRenderer } from "echarts/renderers";
import { afterEach, describe, expect, it } from "vitest";
import { escapeChartTooltipText } from "./pptx-chart-text";

registerChartParts([ScatterChart, TooltipComponent, SVGRenderer]);
// jsdom has no canvas to measure text with.
setPlatformAPI({ measureText: (text = "") => ({ width: text.length * 6 }) });
escapeChartTooltipText();

const MARKUP = `<img src="https://example.invalid/x.png"><style>body{display:none}</style>`;

let chart: EChartsType | undefined;
afterEach(() => {
	chart?.dispose();
	document.body.replaceChildren();
});

/** Draws a chart with `option` and shows its tooltip at the first point, as a hover does. */
function hover(option: Record<string, unknown>): HTMLElement {
	const host = document.createElement("div");
	document.body.append(host);
	chart = init(host, null, { height: 300, renderer: "svg", width: 400 });
	chart.setOption(option);
	chart.dispatchAction({ dataIndex: 0, seriesIndex: 0, type: "showTip" });
	return host;
}

describe("escapeChartTooltipText", () => {
	it("shows a series name holding markup as text in the bubble chart's tooltip", () => {
		// The renderer's own bubble tooltip (@aiden0z/pptx-renderer 1.4.0), which writes the series name as HTML.
		const host = hover({
			series: [{ data: [[1, 2, 3]], name: MARKUP, type: "scatter" }],
			tooltip: {
				formatter: (S: unknown) => {
					const C = S as { seriesName: string; value: unknown[] };
					return `${C.seriesName}<br/>x: ${C.value[0]}, y: ${C.value[1]}, size: ${C.value[2]}`;
				},
				trigger: "item",
			},
			xAxis: {},
			yAxis: {},
		});
		expect(host.textContent).toContain("x: 1, y: 2, size: 3");
		expect(host.querySelector("img, style")).toBeNull();
		expect(host.textContent).toContain(MARKUP);
		// Its own markup still draws.
		expect(host.querySelector("br")).not.toBeNull();
	});

	it("escapes the text of a point, a category and a value, in a series' own tooltip too", () => {
		const host = hover({
			series: [{
				data: [{ name: MARKUP, value: [MARKUP, 2] }],
				tooltip: { formatter: (params: { name: string; value: unknown[] }) => `${params.name}|${params.value[0]}` },
				type: "scatter",
			}],
			tooltip: { trigger: "item" },
			xAxis: { data: [MARKUP], type: "category" },
			yAxis: {},
		});
		expect(host.querySelector("img, style")).toBeNull();
		expect(host.textContent).toContain(`${MARKUP}|${MARKUP}`);
	});

	it("wraps a formatter once, however often the chart is set", () => {
		const host = hover({ series: [{ data: [[1, 2]], name: "a&b", type: "scatter" }], tooltip: { formatter: (params: { seriesName: string }) => params.seriesName }, xAxis: {}, yAxis: {} });
		chart!.setOption(chart!.getOption());
		chart!.dispatchAction({ dataIndex: 0, seriesIndex: 0, type: "showTip" });
		expect(host.textContent).toContain("a&b");
		expect(host.textContent).not.toContain("&amp;");
	});
});
