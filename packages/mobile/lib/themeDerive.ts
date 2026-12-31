// Turns a theme's colours into the phone's palette. Pure, with no React Native
// imports, so the contrast rules are unit-testable.
//
// Two sources give the same roles: `orchestrateRoles` reads desktop's foundations
// (packages/shared/theme/foundations.ts) and `paletteRoles` reads a named theme
// from the shared catalog (palettes.ts). `deriveMobileTheme` fills the slots in
// theme.ts from either:
//
//  - States keep desktop's meanings, and a named theme gets its hues the way
//    desktop's theme-tokens.ts does.
//  - Interactive emphasis stays hue-less. A filled button in a named theme takes
//    its text colour, never its accent: several themes (Catppuccin, Dracula) use
//    their purple as the accent, which is exactly the "merged" hue, and a button
//    must never read as a worker state. The accent goes to `highlight` instead:
//    links, text selection and the cursor, unless it matches a state that asks
//    for attention (see chooseHighlight).
//  - A named theme's light surfaces follow the iOS grouped-list convention, a
//    slightly darker base under lighter cards. Several light palettes (Vercel,
//    GitHub) put the panel and the canvas within a shade of each other, which on
//    a phone leaves cards invisible.
//  - Text and state colours are pushed until they clear contrast on the base
//    they render on, and stay exactly as they are where they already do.
import { colorDistance, contrastRatio, ensureContrast, mixColor, overlay, withAlpha } from "../../shared/theme/color";
import { foundations } from "../../shared/theme/foundations.generated";
import type { ThemePalette } from "../../shared/theme/palettes";
import type { ColorScheme, TerminalTheme, Theme } from "./theme";

/** Body text and state labels. */
export const TEXT_CONTRAST = 4.5;
/** The decorative step (`textFaint`). */
export const FAINT_CONTRAST = 3;
/**
 * How far (OKLab) the highlight must sit from every attention state. Themes
 * whose accent *is* one of those hues (Ayu's orange, Everforest's green,
 * Flexoki's orange) land at or near 0, well inside this; distinct hues sit
 * further apart.
 */
export const HIGHLIGHT_STATE_DISTANCE = 0.08;

/**
 * The theme's accent, unless it could pass for a state that asks for attention:
 * needs you (orange), in review (amber), failing (red) or ready (green). A link
 * or cursor in one of those reads as a status, so such themes fall back to
 * the hue-less text colour. Blue (working) and purple (merged) ask for nothing
 * and are the accents of most themes, so they stay allowed.
 *
 * Compared as rendered, after the contrast push: darkening for a light plate can
 * pull two distinct hues together (Rosé Pine Dawn's iris and love).
 */
export function chooseHighlight(accent: string, attentionStates: string[], text: string): string {
	return attentionStates.some((state) => colorDistance(accent, state) < HIGHLIGHT_STATE_DISTANCE) ? text : accent;
}

/** What a theme says before the phone's contrast rules, whichever source it comes from. */
export type ThemeRoles = {
	bgBase: string;
	bgColumn: string;
	bgSurface: string;
	bgElevated: string;
	bgElevatedHover: string;
	bgSubtle: string;
	text: string;
	muted: string;
	passive: string;
	faint: string;
	/** Hairlines, weakest first. */
	borders: [string, string, string];
	primary: string;
	onPrimary: string;
	link: string;
	working: string;
	needsYou: string;
	inReview: string;
	failed: string;
	ready: string;
	merged: string;
	validating: string;
	scrim: string;
};

/**
 * Orchestrate, from desktop's foundations. Surfaces take the next desktop step up:
 * the page is `background`, a sheet is `card`, and a card or field is `secondary` in
 * dark. In light `secondary` barely leaves the page, so a card takes the step under
 * it, desktop's selected sidebar row.
 */
export function orchestrateRoles(scheme: ColorScheme): ThemeRoles {
	const f = foundations[scheme];
	const hairline = Number.parseInt(f.border.hex.slice(7), 16) / 255;
	const dark = scheme === "dark";
	const card = dark ? f.secondary.hex : f["sidebar-accent"].hex;
	return {
		bgBase: f.background.hex,
		bgColumn: f.background.hex,
		bgSurface: f.card.hex,
		bgElevated: card,
		bgElevatedHover: mixColor(card, f.foreground.hex, 0.06),
		bgSubtle: f.input.hex,
		text: f.foreground.hex,
		muted: f["muted-foreground"].hex,
		passive: f["color-text-passive"].hex,
		faint: mixColor(f["color-text-passive"].hex, f.background.hex, 0.2),
		// Desktop has one hairline, drawn a whole pixel wide. A phone's is a third of a
		// point and also outlines controls, so it steps up from the same value.
		borders: [withAlpha(f.border.hex, hairline * 1.5), withAlpha(f.border.hex, hairline * 2), withAlpha(f.border.hex, hairline * 2.5)],
		primary: f.primary.hex,
		onPrimary: f["primary-foreground"].hex,
		link: f["color-brand-logo-text"].hex,
		working: f["color-status-working"].hex,
		needsYou: f["color-status-needs-you"].hex,
		inReview: f["color-status-in-review"].hex,
		failed: f["color-status-exited"].hex,
		ready: f["color-status-ready"].hex,
		merged: f["color-status-merged"].hex,
		validating: f["color-status-validating"].hex,
		scrim: dark ? "rgba(0,0,0,0.56)" : "rgba(0,0,0,0.32)",
	};
}

/** A named theme from the shared catalog. */
export function paletteRoles(p: ThemePalette, scheme: ColorScheme): ThemeRoles {
	const dark = scheme === "dark";
	const bgElevated = dark ? p.panel : mixColor(p.panel, "#ffffff", 0.6);
	const bgBase = dark ? p.bg : mixColor(p.sidebar, p.text, 0.04);
	return {
		bgBase,
		bgColumn: dark ? mixColor(p.bg, p.panel, 0.4) : mixColor(bgBase, bgElevated, 0.5),
		bgSurface: dark ? mixColor(p.bg, p.panel, 0.6) : bgElevated,
		bgElevated,
		bgElevatedHover: dark ? mixColor(p.panel, p.element, 0.5) : p.element,
		bgSubtle: withAlpha(p.text, 0.04),
		text: p.text,
		muted: p.muted,
		passive: mixColor(p.muted, p.bg, 0.15),
		faint: mixColor(p.muted, p.bg, 0.35),
		borders: dark
			? [withAlpha(p.text, 0.06), withAlpha(p.text, 0.1), withAlpha(p.text, 0.16)]
			: [withAlpha(p.text, 0.06), withAlpha(p.text, 0.12), withAlpha(p.text, 0.2)],
		primary: p.text,
		onPrimary: p.bg,
		link: p.accent,
		working: p.blue,
		needsYou: p.orange,
		inReview: mixColor(p.orange, p.yellow, 0.5),
		failed: p.red,
		ready: p.green,
		merged: p.purple,
		validating: mixColor(p.red, p.purple, 0.5),
		scrim: dark ? "rgba(0,0,0,0.6)" : "rgba(0,0,0,0.45)",
	};
}

export function deriveMobileTheme(r: ThemeRoles, scheme: ColorScheme, fontMono: string): Theme {
	const dark = scheme === "dark";
	const { bgBase, bgElevated } = r;
	// The extreme a colour moves toward when it needs more contrast: lighter on
	// a dark plate, darker on a light one. Pure white/black rather than the
	// theme's text colour, so a yellow on Tokyo Night Day doesn't drift blue.
	const extreme = dark ? "#ffffff" : "#000000";
	const readable = (color: string) => ensureContrast(color, bgBase, TEXT_CONTRAST, extreme);
	const tint = (color: string) => withAlpha(color, dark ? 0.14 : 0.12);

	const orange = readable(r.needsYou);
	const blue = readable(r.working);
	const amber = readable(r.inReview);
	const red = readable(r.failed);
	const green = readable(r.ready);
	// Merged is a word in a tinted pill and on a card, not only on the base.
	const purple = ensureContrast(r.merged, (color) => [bgBase, bgElevated, overlay(tint(color), bgBase)], TEXT_CONTRAST, extreme);
	const highlight = chooseHighlight(readable(r.link), [orange, amber, red, green], r.text);

	return {
		bgBase,
		bgColumn: r.bgColumn,
		bgSurface: r.bgSurface,
		bgElevated,
		bgElevatedHover: r.bgElevatedHover,
		bgSubtle: r.bgSubtle,

		textPrimary: r.text,
		textSecondary: readable(r.muted),
		// Metadata sits on cards as often as on the page.
		textTertiary: ensureContrast(r.passive, () => [bgBase, bgElevated], TEXT_CONTRAST, extreme),
		textFaint: ensureContrast(r.faint, bgBase, FAINT_CONTRAST, extreme),

		borderSubtle: r.borders[0],
		borderDefault: r.borders[1],
		borderStrong: r.borders[2],

		accent: r.primary,
		accentTint: withAlpha(r.primary, dark ? 0.14 : 0.08),
		accentBorder: withAlpha(r.primary, dark ? 0.28 : 0.24),
		accentPressed: withAlpha(r.primary, dark ? 0.22 : 0.16),
		highlight,
		selection: withAlpha(highlight, dark ? 0.28 : 0.24),

		orange,
		blue,
		amber,
		red,
		green,
		purple,
		validating: readable(r.validating),

		tintOrange: tint(orange),
		tintBlue: tint(blue),
		tintAmber: tint(amber),
		tintRed: tint(red),
		tintGreen: tint(green),
		tintPurple: tint(purple),

		onAccent: r.onPrimary,
		// White, unless a theme's red is too pale to carry it; then it darkens
		// until the glyph clears the non-text floor.
		onDestructive: ensureContrast("#ffffff", red, FAINT_CONTRAST, "#000000"),
		// White where it reads as text on both fills, as it does on every light
		// palette; otherwise the base, which each state hue clears by construction.
		onStatus: [green, purple].every((fill) => contrastRatio("#ffffff", fill) >= TEXT_CONTRAST) ? "#ffffff" : bgBase,
		scrim: r.scrim,

		fontMono,
	};
}

/**
 * The terminal's ANSI ramp for a named theme, built the way desktop's
 * theme-tokens.ts builds it so the same agent output looks the same on both.
 * Black collapses into the background, as in Orchestrate's ramp.
 */
export function deriveTerminalTheme(p: ThemePalette, scheme: ColorScheme): TerminalTheme {
	const bright = (color: string) => mixColor(color, scheme === "dark" ? "#ffffff" : p.text, 0.22);
	return {
		background: p.bg,
		foreground: p.text,
		// Desktop's named-theme cursor (terminal-themes.ts): the primary fill on a
		// dark plate, the foreground on a light one, where an orange block blinks
		// as a low-contrast wash.
		cursor: scheme === "dark" ? (p.primary ?? p.accent) : p.text,
		black: p.bg,
		red: p.red,
		green: p.green,
		yellow: p.yellow,
		blue: p.blue,
		magenta: p.purple,
		cyan: p.cyan,
		white: p.muted,
		brightBlack: mixColor(p.muted, p.bg, 0.25),
		brightRed: bright(p.red),
		brightGreen: bright(p.green),
		brightYellow: bright(p.yellow),
		brightBlue: bright(p.blue),
		brightMagenta: bright(p.purple),
		brightCyan: bright(p.cyan),
		brightWhite: p.text,
	};
}
