import type { PRLifecycle } from "../prView";
import linkGlyphs from "../../assets/fonts/AoLinkGlyphs.ttf";

export const LINK_GLYPH_FONT = "AoLinkGlyphs";
/** State icons as a font: a drawn icon inside a line of text breaks the line on iOS and Android. */
export const linkGlyphFont = { [LINK_GLYPH_FONT]: linkGlyphs };
export const LINK_GLYPHS: Record<PRLifecycle | "github", string> = { open: "○", draft: "◍", merged: "●", closed: "⊗", github: "◇" };
