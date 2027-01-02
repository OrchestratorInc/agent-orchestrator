/** A colour as 0–255 channels and a 0–1 alpha. */
export type Rgba = { r: number; g: number; b: number; a: number };
/** Hue 0–360, saturation and value 0–1, alpha 0–1. */
export type Hsva = { h: number; s: number; v: number; a: number };

const HEX = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const RGB = /^rgba?\(\s*([\d.]+%?)[,\s]+([\d.]+%?)[,\s]+([\d.]+%?)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i;

const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n));
const channel = (raw: string) => clamp(raw.endsWith("%") ? Number.parseFloat(raw) * 2.55 : Number(raw), 0, 255);
const unit = (raw: string) => clamp(raw.endsWith("%") ? Number.parseFloat(raw) / 100 : Number(raw), 0, 1);

let probe: CanvasRenderingContext2D | null | undefined;

/** Any CSS colour the browser can paint (oklch(), hsl(), names), read back off a 1px canvas. */
function paintedColor(css: string): Rgba | null {
	if (typeof document === "undefined" || !CSS.supports("color", css)) return null;
	probe ??= document.createElement("canvas").getContext("2d", { willReadFrequently: true });
	if (!probe) return null;
	probe.clearRect(0, 0, 1, 1);
	probe.fillStyle = css;
	probe.fillRect(0, 0, 1, 1);
	const [r = 0, g = 0, b = 0, a = 0] = probe.getImageData(0, 0, 1, 1).data;
	return { r, g, b, a: Math.round((a / 255) * 100) / 100 };
}

/** A CSS colour as channels, or null for `var()`, `currentcolor` and what is not a colour. */
export function parseColor(css: string | null | undefined): Rgba | null {
	const value = css?.trim() ?? "";
	if (!value || /^(var\(|currentcolor|inherit|initial|unset|revert)/i.test(value)) return null;
	if (/^transparent$/i.test(value)) return { r: 0, g: 0, b: 0, a: 0 };
	const hex = HEX.exec(value)?.[1];
	if (hex) {
		const full = hex.length <= 4 ? [...hex].map((c) => c + c).join("") : hex;
		const [r, g, b, a] = [0, 2, 4, 6].map((at) => Number.parseInt(full.slice(at, at + 2) || "ff", 16));
		return { r: r!, g: g!, b: b!, a: Math.round((a! / 255) * 100) / 100 };
	}
	const rgb = RGB.exec(value);
	if (rgb) return { r: channel(rgb[1]!), g: channel(rgb[2]!), b: channel(rgb[3]!), a: rgb[4] === undefined ? 1 : unit(rgb[4]) };
	return paintedColor(value);
}

const pair = (n: number) => Math.round(n).toString(16).padStart(2, "0");

/** #rrggbb, without alpha. */
export function hexOf({ r, g, b }: Rgba): string {
	return `#${pair(r)}${pair(g)}${pair(b)}`;
}

/** The colour as CSS: #rrggbb when opaque, rgb(… / a) when not. */
export function cssOf(color: Rgba): string {
	if (color.a >= 1) return hexOf(color);
	return `rgb(${Math.round(color.r)} ${Math.round(color.g)} ${Math.round(color.b)} / ${Math.round(color.a * 100) / 100})`;
}

/**
 * The opaque colour seen through an element: its background and its ancestors', laid over one another on white; full screen, its own on its
 * backdrop. A frame shows a page whose colour scheme is not this one's on a backdrop of its own, so it is told this colour to paint instead.
 */
export function colorBehind(element: Element): string {
	const view = element.ownerDocument.defaultView;
	if (!view) return "";
	const full = element.ownerDocument.fullscreenElement === element;
	const layers: Rgba[] = [];
	const lay = (css: string) => {
		const color = parseColor(css);
		if (color && color.a > 0) layers.push(color);
	};
	for (let each: Element | null = element; each && (layers.at(-1)?.a ?? 0) < 1; each = full ? null : each.parentElement) lay(view.getComputedStyle(each).backgroundColor);
	if (full && (layers.at(-1)?.a ?? 0) < 1) lay(view.getComputedStyle(element, "::backdrop").backgroundColor);
	const seen = layers.reduceRight((under, over) => ({
		r: over.r * over.a + under.r * (1 - over.a),
		g: over.g * over.a + under.g * (1 - over.a),
		b: over.b * over.a + under.b * (1 - over.a),
		a: 1,
	}), { r: 255, g: 255, b: 255, a: 1 });
	return hexOf(seen);
}

/** Two colours are the same swatch: equal to the nearest whole channel and percent of alpha. */
export function sameColor(a: Rgba | null, b: Rgba | null): boolean {
	if (!a || !b) return false;
	return hexOf(a) === hexOf(b) && Math.round(a.a * 100) === Math.round(b.a * 100);
}

export function toHsva({ r, g, b, a }: Rgba): Hsva {
	const [rr, gg, bb] = [r / 255, g / 255, b / 255];
	const max = Math.max(rr, gg, bb);
	const delta = max - Math.min(rr, gg, bb);
	let h = 0;
	if (delta) {
		if (max === rr) h = ((gg - bb) / delta) % 6;
		else if (max === gg) h = (bb - rr) / delta + 2;
		else h = (rr - gg) / delta + 4;
	}
	return { h: (h * 60 + 360) % 360, s: max ? delta / max : 0, v: max, a };
}

export function toRgba({ h, s, v, a }: Hsva): Rgba {
	const f = (n: number) => {
		const k = (n + h / 60) % 6;
		return (v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255;
	};
	return { r: f(5), g: f(3), b: f(1), a };
}

export const COLOR_NAMES = [
	"black", "darkGray", "gray", "lightGray", "offWhite", "white", "brown", "beige",
	"darkRed", "red", "lightRed", "darkOrange", "orange", "lightOrange", "darkYellow", "yellow", "lightYellow",
	"darkGreen", "green", "lightGreen", "darkTeal", "teal", "lightTeal", "darkBlue", "blue", "lightBlue",
	"darkPurple", "purple", "lightPurple", "darkPink", "pink", "lightPink",
] as const;
export type ColorName = (typeof COLOR_NAMES)[number];

const HUES: readonly [number, "red" | "orange" | "yellow" | "green" | "teal" | "blue" | "purple" | "pink"][] = [
	[15, "red"], [40, "orange"], [68, "yellow"], [160, "green"], [195, "teal"], [255, "blue"], [290, "purple"], [345, "pink"], [360, "red"],
];

/** A plain name for a colour, as a key under `editControls.color.names`: Dark blue, Off-white, Beige. */
export function colorName({ r, g, b }: Rgba): ColorName {
	const max = Math.max(r, g, b) / 255;
	const min = Math.min(r, g, b) / 255;
	const light = (max + min) / 2;
	const saturation = max === min ? 0 : (max - min) / (1 - Math.abs(2 * light - 1));
	const { h } = toHsva({ r, g, b, a: 1 });
	if (light > 0.9 && saturation < 0.6) return light > 0.97 && saturation < 0.3 ? "white" : "offWhite";
	if (saturation < 0.14 || max - min < 0.06) {
		if (light < 0.12) return "black";
		return light < 0.38 ? "darkGray" : light < 0.7 ? "gray" : "lightGray";
	}
	if (light < 0.1) return "black";
	const hue = HUES.find(([end]) => h < end)![1];
	if (hue === "orange" || hue === "yellow") {
		if (light < 0.42 && (hue === "orange" || saturation < 0.6)) return "brown";
		if (light > 0.62 && saturation < 0.55) return "beige";
	}
	if (light < 0.3) return `dark${hue[0]!.toUpperCase()}${hue.slice(1)}` as ColorName;
	if (light > 0.72) return `light${hue[0]!.toUpperCase()}${hue.slice(1)}` as ColorName;
	return hue;
}

const SOURCE_COLOR = /#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b|rgba?\([^()]*\)/gi;
const SOURCE_TOKEN = /--([a-z0-9_-]+)\s*:\s*(#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b|rgba?\([^()]*\))/gi;

const TOKEN_VALUE = /--([a-z0-9_-]+)\s*:\s*([^;}"'<]+)/gi;
const PAGE_SELECTOR = /(?:^|[\s>;/])(?::root|html|body)\s*$/i;

/** The page's variables that mean one value everywhere: set on the page itself, and nowhere to another value. */
function pageTokens(source: string): Set<string> {
	const values = new Map<string, Set<string>>();
	for (const [, name, value] of source.matchAll(TOKEN_VALUE)) values.set(name!, (values.get(name!) ?? new Set<string>()).add(value!.trim().toLowerCase()));
	const tokens = new Set<string>();
	for (const rule of source.split("}")) {
		const open = rule.lastIndexOf("{");
		const selector = rule.slice(rule.lastIndexOf("{", open - 1) + 1, Math.max(0, open));
		if (!selector.split(",").some((each) => PAGE_SELECTOR.test(each))) continue;
		for (const [, name] of rule.slice(open).matchAll(TOKEN_VALUE)) if (values.get(name!)?.size === 1) tokens.add(name!);
	}
	return tokens;
}

export type DocumentColor = { value: string; color: Rgba; token?: string };

/**
 * The colours a page's source uses, most used first: its CSS variables that
 * hold one colour on the whole page as tokens, then each other colour once.
 */
export function documentColors(source: string, limit = 12): DocumentColor[] {
	const found = new Map<string, DocumentColor & { uses: number }>();
	const keyOf = (color: Rgba) => `${hexOf(color)}/${Math.round(color.a * 100)}`;
	const tokens = pageTokens(source);
	for (const match of source.matchAll(SOURCE_TOKEN)) {
		if (!tokens.has(match[1]!)) continue;
		const color = parseColor(match[2]);
		if (!color || color.a === 0) continue;
		const key = keyOf(color);
		if (!found.has(key)) found.set(key, { value: `var(--${match[1]})`, color, token: match[1], uses: 1_000_000 });
	}
	for (const match of source.matchAll(SOURCE_COLOR)) {
		const color = parseColor(match[0]);
		if (!color || color.a === 0) continue;
		const key = keyOf(color);
		const known = found.get(key);
		if (known) known.uses += 1;
		else found.set(key, { value: cssOf(color), color, uses: 1 });
	}
	return [...found.values()].sort((a, b) => b.uses - a.uses).slice(0, limit).map(({ uses: _uses, ...rest }) => rest);
}
