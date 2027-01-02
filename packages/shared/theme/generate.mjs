import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { oklchToHex, withAlpha } from "./color.ts";
import { base, colors, easing, interfaceV2, mac, macV2, tailwind } from "./foundations.ts";

function hex(value, mode) {
	if (/^#[\da-f]{6}$/i.test(value)) return value;
	const alias = value.match(/^var\(--([\w-]+)\)$/);
	if (alias) return hex(colors[alias[1]][mode], mode);
	const match = value.match(/^oklch\(([\d.]+) ([\d.]+) ([\d.]+)(?: \/ ([\d.]+)%)?\)$/);
	if (!match) throw new Error(`Unsupported color: ${value}`);
	const [, lightness, chroma, hue, alpha] = match.map(Number);
	const rgb = oklchToHex(lightness, chroma, hue);
	return Number.isNaN(alpha) ? rgb : withAlpha(rgb, alpha / 100);
}

function palette(mode) {
	return Object.fromEntries(Object.entries(colors).map(([name, color]) => {
		const value = color[mode];
		return [name, { value, hex: hex(value, mode), description: color.description }];
	}));
}

const dark = palette("dark");
const light = palette("light");
const foundations = { dark, light, base, mac, interfaceV2, macV2, tailwind, easing };

function block(selector, tokens, includeHex = false) {
	const lines = Object.entries(tokens).map(([name, { value, hex }]) => {
		const fallback = includeHex && hex ? `\n\t--${name}-hex: ${hex};` : "";
		return `\t--${name}: ${value};${fallback}`;
	});
	return `${selector} {\n${lines.join("\n")}\n}`;
}

function stylesheet(standalone) {
	const theme = standalone ? { ...tailwind, ...easing } : {};
	const blocks = [
		block(":root,\n:root.dark,\n.dark", { ...dark, ...base, ...theme }, standalone),
		block(':root[data-ao-platform="darwin"]', mac),
		block(':root[data-theme="light"]', light, standalone),
		block("html[data-new-desktop-ui]", interfaceV2),
		block('html[data-new-desktop-ui][data-ao-platform="darwin"]', macV2),
	];
	if (!standalone) blocks.push(block("@theme", tailwind), block("@theme inline", easing));
	return blocks.join("\n\n") + "\n";
}

const exports = { MOTION_MS: numbers("duration", parseFloat) };
for (const [name, { value }] of Object.entries(easing)) {
	exports[name.toUpperCase().replaceAll("-", "_")] = value.slice("cubic-bezier(".length, -1).split(",").map(Number);
}

function pixels(value) {
	const formula = value.replace(/var\(--([\w-]+)\)/g, (_, name) => `(${pixels(base[name].value)})`)
		.replaceAll("calc", "").replace(/([\d.]+)rem/g, "($1 * 16)").replaceAll("px", "");
	if (!/^[\d.()+\-*/ ]+$/.test(formula)) throw new Error(`Unsupported length: ${value}`);
	return Math.round(Function(`return ${formula}`)() * 100) / 100;
}

function numbers(prefix, convert) {
	return Object.fromEntries(Object.entries(base)
		.filter(([name]) => name.startsWith(`${prefix}-`))
		.map(([name, { value }]) => [name.slice(prefix.length + 1), convert(value)]));
}

exports.RADIUS_PX = numbers("radius", pixels);
exports.TRACKING_EM = numbers("tracking", parseFloat);

function output(path, content) {
	const file = new URL(path, import.meta.url);
	if (!process.argv.includes("--check")) {
		writeFileSync(file, content);
	} else if (!existsSync(file) || readFileSync(file, "utf8") !== content) {
		console.error(`Stale ${path}. Run node packages/shared/theme/generate.mjs`);
		process.exitCode = 1;
	}
}

const json = JSON.stringify(foundations, null, "\t");
output("../../../frontend/src/styles/foundations.generated.css", stylesheet(false));
output("foundations.css", stylesheet(true));
output("foundations.json", json + "\n");
output("foundations.generated.ts", [
	...Object.entries(exports).map(([name, value]) => `export const ${name} = ${JSON.stringify(value)} as const;\n`),
	`export const foundations = ${json} as const;\n`,
].join(""));
