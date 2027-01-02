import { hexOf, parseColor, type Rgba } from "./color";

const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 };
const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };
const READABLE = 4.5;
/** A colour the file sets may be quiet, down to this. */
const QUIET = 4;

export type SheetColors = Record<"accent" | "header" | "ink" | "line" | "muted" | "paper" | "picked" | "pickedInk", Rgba>;

/** `over` laid on `under`, taken at `part` of its strength. */
function blend(over: Rgba, under: Rgba, part = 1): Rgba {
	const a = over.a * part;
	const mix = (x: number, y: number) => x * a + y * (1 - a);
	return { r: mix(over.r, under.r), g: mix(over.g, under.g), b: mix(over.b, under.b), a: 1 };
}

function luminance({ r, g, b }: Rgba): number {
	const [red, green, blue] = [r, g, b].map((value) => {
		const channel = value / 255;
		return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
	});
	return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
}

function contrast(a: Rgba, b: Rgba): number {
	const [one, two] = [luminance(a), luminance(b)];
	return (Math.max(one, two) + 0.05) / (Math.min(one, two) + 0.05);
}

/** A sheet's colours in the theme the user has set, as `element` has them. */
export function sheetColors(element: Element): SheetColors {
	const css = getComputedStyle(element);
	const color = (...names: string[]) => names.map((name) => parseColor(css.getPropertyValue(name))).find((found) => found && found.a > 0);
	const light = document.documentElement.dataset.theme === "light";
	const paper = blend(color("--solid-bg-primary", "--color-bg-primary") ?? (light ? WHITE : BLACK), light ? WHITE : BLACK);
	const ink = blend(color("--color-text-primary") ?? (light ? BLACK : WHITE), paper);
	const accent = blend(color("--color-logo-accent") ?? ink, paper);
	const header = blend(ink, paper, 0.04);
	const picked = blend(accent, paper, 0.22);
	return {
		accent, header, ink, paper, picked,
		line: blend(ink, paper, 0.12),
		muted: blend(color("--color-text-muted") ?? ink, header),
		pickedInk: readable(null, picked, { ink, paper }),
	};
}

/** The text colour nearest the one asked for that can be read on `back`; none asked for is the theme's own. */
export function readable(color: Rgba | null, back: Rgba, { ink, paper }: Pick<SheetColors, "ink" | "paper">): Rgba {
	const strongest = contrast(BLACK, back) > contrast(WHITE, back) ? BLACK : WHITE;
	if (!color) return [ink, paper].find((own) => contrast(own, back) >= READABLE) ?? strongest;
	const asked = blend(color, back);
	if (contrast(asked, back) >= QUIET) return asked;
	for (let part = 0.1; part < 1; part += 0.1) {
		const nearer = blend(strongest, asked, part);
		if (contrast(nearer, back) >= READABLE) return nearer;
	}
	return strongest;
}

/** A cell's fill as it looks on this theme's paper, and the colour of the text on it. */
export function cellColors(fill: string | undefined, color: string | undefined, colors: SheetColors): { fill: string | null; text: string } {
	const own = parseColor(fill);
	const back = own && own.a > 0 ? blend(own, colors.paper) : null;
	return { fill: back && hexOf(back), text: hexOf(readable(parseColor(color), back ?? colors.paper, colors)) };
}
