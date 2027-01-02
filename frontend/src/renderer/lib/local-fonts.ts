/** A font family, and whether it is one most computers have, so a file that names it looks the same elsewhere. */
export type FontFamily = { family: string; common: boolean; generic: "serif" | "sans-serif" | "monospace" };

/** Families on most Macs, Windows and Linux machines, or with a close stand-in under the same name. */
const COMMON = new Set([
	"arial", "arial black", "comic sans ms", "courier", "courier new", "georgia", "helvetica", "helvetica neue", "impact",
	"inter", "menlo", "monaco", "palatino", "tahoma", "times", "times new roman", "trebuchet ms", "verdana", "system-ui",
]);
const SERIF = /serif|georgia|times|garamond|baskerville|palatino|caslon|didot|bodoni|cambria|charter|hoefler|iowan|minion|book|roman|songti|mincho|batang/i;
const MONO = /mono|courier|menlo|monaco|consol|code|terminal|fixed/i;
const FALLBACK = ["Inter", "Helvetica Neue", "Arial", "Georgia", "Times New Roman", "Palatino", "Courier New", "Menlo", "Verdana", "Trebuchet MS"];

function describe(family: string): FontFamily {
	const generic = MONO.test(family) ? "monospace" : SERIF.test(family) && !/sans/i.test(family) ? "serif" : "sans-serif";
	return { family, common: COMMON.has(family.toLowerCase()), generic };
}

type FontData = { family: string };
let read: Promise<FontFamily[]> | undefined;

/**
 * This computer's font families by name, read once. Without the Local Font
 * Access API, or when it is refused, a short list of families most computers have.
 */
export function localFonts(): Promise<FontFamily[]> {
	read ??= (async () => {
		const query = (window as unknown as { queryLocalFonts?: () => Promise<FontData[]> }).queryLocalFonts;
		const families = new Set<string>();
		try {
			for (const font of (await query?.()) ?? []) if (font.family && !font.family.startsWith(".")) families.add(font.family);
		} catch {
			// Refused or not allowed here: the short list below stands in.
		}
		const names = families.size > 0 ? [...families] : FALLBACK;
		return names.sort((a, b) => a.localeCompare(b)).map(describe);
	})();
	return read;
}

/** A family's CSS with a fallback of its kind, so a computer without it shows something close. */
export function fontStack(font: FontFamily): string {
	return `${/^[\w-]+$/.test(font.family) ? font.family : `'${font.family.replace(/[\\']/g, "\\$&")}'`}, ${font.generic}`;
}

/** The families a CSS font-family names, unquoted, generics left out. */
export function familiesOf(css: string | undefined): string[] {
	return (css ?? "").split(",").map((part) => part.trim().replace(/^["']|["']$/g, "")).filter((part) => part && !/^(serif|sans-serif|monospace|cursive|fantasy|system-ui|ui-[a-z-]+|-apple-system|inherit|initial)$/i.test(part));
}

/** A family as it is offered, whether or not this computer has it. */
export function fontFamily(family: string): FontFamily {
	return describe(family);
}

/** The families a page's source names in its styles, in order of first use. */
export function documentFonts(page: string): string[] {
	const source = page.replace(/&quot;|&#34;/g, '"').replace(/&#39;|&apos;/g, "'");
	const found = new Set<string>();
	// In a style attribute the value ends at its closing quote, ahead of the next attribute or the tag's end.
	const add = (value: string | undefined) => familiesOf((value ?? "").replace(/"\s*(?:[\w:-]+\s*=.*|\/)?$/s, "")).forEach((family) => found.add(family));
	for (const match of source.matchAll(/font-family\s*:\s*([^;}<>]+)/gi)) add(match[1]);
	// The `font` shorthand: the families follow the size (and line height).
	for (const match of source.matchAll(/[{;\s"]font\s*:\s*[^;}"<>]*?\d[\w.%]*(?:\/[\d.]+[\w%]*)?\s+([^;}<>]+)/gi)) add(match[1]);
	return [...found];
}
