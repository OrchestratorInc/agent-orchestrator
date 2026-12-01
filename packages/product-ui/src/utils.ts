import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// The renderer's own font-size steps (frontend styles.css @theme --text-*),
// mirroring frontend/src/renderer/lib/utils.ts. Without them tailwind-merge
// reads `text-label` as a text colour and drops it, or the colour, whenever
// both reach the same cn() call.
const twMerge = extendTailwindMerge({
	extend: {
		theme: {
			text: ["label", "body", "glyph-xs", "nano", "glyph", "dialog-title", "micro", "2xs", "caption", "sm-md", "md-sm", "control", "brand", "subtitle", "heading-sm", "heading", "heading-lg"],
		},
	},
});

export function cn(...inputs: ClassValue[]): string {
	return twMerge(clsx(inputs));
}
