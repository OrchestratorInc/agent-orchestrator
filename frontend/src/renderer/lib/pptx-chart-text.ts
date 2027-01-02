/**
 * A presentation's charts are drawn by echarts, in the app's own page, and a
 * tooltip formatter's result is set as HTML. echarts escapes the text in its
 * own tooltips, but not in a formatter's: the slide renderer's bubble chart
 * writes the series name, which is the file's, straight into its markup. So
 * every formatter is given the file's text escaped, and may still add markup of
 * its own (a line break).
 */

import { registerPreprocessor } from "echarts/core";

type Formatter = (params: unknown, ...rest: unknown[]) => unknown;

const ESCAPES: Record<string, string> = { "\"": "&quot;", "&": "&amp;", "'": "&#39;", "<": "&lt;", ">": "&gt;" };

const escapeHtml = (text: string) => text.replace(/["&'<>]/g, (character) => ESCAPES[character]);

/** Text, alone or in a list (a point's value), escaped. */
function escapedText(value: unknown): unknown {
	if (typeof value === "string") return escapeHtml(value);
	return Array.isArray(value) ? value.map(escapedText) : value;
}

/** Fields echarts writes itself, which hold its own markup. */
const OWN_MARKUP = new Set(["marker"]);

/** One point's parameters, with every text of the file in them escaped: names, categories, values. */
function escapedPoint(params: unknown): unknown {
	if (!params || typeof params !== "object") return params;
	const copy: Record<string, unknown> = { ...params };
	for (const [key, value] of Object.entries(copy)) {
		if (OWN_MARKUP.has(key)) continue;
		if (key === "data" && value && typeof value === "object" && !Array.isArray(value)) copy.data = escapedPoint(value);
		else copy[key] = escapedText(value);
	}
	return copy;
}

const wrapped = new WeakSet<Formatter>();

function escaping(formatter: Formatter): Formatter {
	if (wrapped.has(formatter)) return formatter;
	const escaped: Formatter = (params, ...rest) => formatter(Array.isArray(params) ? params.map(escapedPoint) : escapedPoint(params), ...rest);
	wrapped.add(escaped);
	return escaped;
}

/** Wraps the formatter of a tooltip set on `holder`. */
function escapeTooltipOf(holder: unknown): void {
	if (!holder || typeof holder !== "object") return;
	const tooltips = (holder as { tooltip?: unknown }).tooltip;
	for (const tooltip of Array.isArray(tooltips) ? tooltips : [tooltips]) {
		if (tooltip && typeof tooltip === "object" && typeof (tooltip as { formatter?: unknown }).formatter === "function") {
			const options = tooltip as { formatter: Formatter };
			options.formatter = escaping(options.formatter);
		}
	}
}

/** Every tooltip in an option: the chart's own, and each series' or component's. */
function escapeTooltips(option: unknown): void {
	if (!option || typeof option !== "object") return;
	escapeTooltipOf(option);
	for (const value of Object.values(option)) {
		for (const component of Array.isArray(value) ? value : [value]) escapeTooltipOf(component);
	}
}

/**
 * Makes every chart's tooltip formatter take the file's text escaped. Applies
 * to every chart echarts draws from here on; only presentations draw with it.
 */
export function escapeChartTooltipText(): void {
	registerPreprocessor(escapeTooltips);
}
