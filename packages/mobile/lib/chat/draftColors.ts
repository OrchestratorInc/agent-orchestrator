import { ensureContrast, lightness, overlay, withAlpha } from "../../../shared/theme/color";
import { TEXT_CONTRAST } from "../themeDerive";

/** How much of the orchestrator's colour shows through the recommended reply. */
const WASH = 0.16;

/** An unsent reply's words and outline on `page`, readable with or without its light tint of `tint`. */
export function draftColors(tint: string, page: string): { ink: string; wash: string } {
	const wash = withAlpha(tint, WASH);
	return { ink: ensureContrast(tint, () => [page, overlay(wash, page)], TEXT_CONTRAST, lightness(page) < 0.5 ? "#ffffff" : "#000000"), wash };
}
