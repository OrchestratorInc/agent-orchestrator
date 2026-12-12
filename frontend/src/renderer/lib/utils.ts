import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// The renderer's own font-size steps (styles.css @theme --text-*). Without
// them tailwind-merge reads `text-caption` as a text colour and drops it, or
// the colour, whenever both reach the same cn() call.
const twMerge = extendTailwindMerge({
	extend: {
		theme: {
			text: ["label", "body", "glyph-xs", "nano", "glyph", "dialog-title", "caption", "control", "brand", "subtitle", "heading-sm", "heading", "heading-lg"],
		},
		// The icon scale (tokens.css --size-icon-*). Without it a caller's size
		// does not replace a default one: both classes stay and stylesheet order
		// picks the winner.
		classGroups: {
			size: [{ size: ["icon-xs", "icon-sm", "icon-md", "icon-lg", "icon-glyph", "icon-display"] }],
		},
	},
});

export function cn(...inputs: ClassValue[]) {
	return twMerge(clsx(inputs));
}

export function truncateEnd(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const prefix = text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "");
	return `${prefix.trimEnd()}…`;
}

/**
 * Shortens a long identifier in the middle, keeping its start and end, so
 * "v0.0.1792022479-ge66e24" reads "v0.0.179…6e24". Text that already fits is
 * returned unchanged. MiddleTruncatedText renders it with the full value kept
 * for hover and screen readers.
 */
export function truncateMiddle(text: string, head = 8, tail = 4): string {
	if (text.length <= head + tail + 1) return text;
	// slice(-0) is the whole string, so a zero tail keeps nothing.
	return `${text.slice(0, head)}…${tail > 0 ? text.slice(-tail) : ""}`;
}
