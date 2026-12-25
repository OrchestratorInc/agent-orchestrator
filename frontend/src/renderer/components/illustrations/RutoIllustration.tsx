import { useId } from "react";
import { cn } from "../../lib/utils";
import { RUTO_SCENES, type RutoScene } from "./ruto-scenes";

/** Drawing units to pixels: one scale per place, so Ruto is the same size in every scene there. */
const SCALE = { page: 0.75, panel: 0.58 } as const;

/**
 * Ruto, drawn above an empty state's heading (DESIGN.md "Empty-state drawings").
 * Decorative: hidden from assistive tech, since the heading beside it says the same thing.
 * `page` is for a full page or dialog, `panel` for the right sidebar.
 */
export function RutoIllustration({ scene, size = "page", className }: { scene: RutoScene; size?: keyof typeof SCALE; className?: string }) {
	// useId gives ":r1:"-style ids; keep only characters that are safe inside url(#…) and href="#…".
	const prefix = `ruto-${useId().replace(/[^\w-]/g, "")}-`;
	const { viewBox, markup } = RUTO_SCENES[scene];
	const [, , width, height] = viewBox.split(" ").map(Number);
	const scale = SCALE[size];
	return (
		<svg
			aria-hidden="true"
			className={cn("ruto-illustration", className)}
			data-ruto-scene={scene}
			focusable="false"
			height={Math.round(height * scale)}
			viewBox={viewBox}
			width={Math.round(width * scale)}
			xmlns="http://www.w3.org/2000/svg"
			// Static markup from ruto-scenes.ts, never user content; only the id prefix is substituted.
			dangerouslySetInnerHTML={{ __html: markup.replaceAll("__ID__", prefix) }}
		/>
	);
}
