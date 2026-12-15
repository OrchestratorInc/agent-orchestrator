import type { AccountColor } from "../../lib/account-identity";

/**
 * A menu row's glyph in one of the account palette's hues, for the top level of a menu
 * whose rows are different kinds of thing: the composer's `/` and `@` menus
 * and the sidebar's + menu (see DESIGN.md). Rows inside a level stay muted.
 * The class gives the hue; styles.css ("Menu icon tones") draws the glyph at a
 * lightness relative to the menu's own surface, so it holds 4.5:1 in every
 * theme and on the highlighted row.
 *
 * Put it on the element that wraps the icon. Full class names, so Tailwind
 * sees each one.
 */
export const ICON_TONE_CLASS: Record<AccountColor, string> = {
	red: "icon-tone [--icon-tone-hue:25]",
	orange: "icon-tone [--icon-tone-hue:55]",
	amber: "icon-tone [--icon-tone-hue:85]",
	green: "icon-tone [--icon-tone-hue:145]",
	teal: "icon-tone [--icon-tone-hue:185]",
	blue: "icon-tone [--icon-tone-hue:250]",
	violet: "icon-tone [--icon-tone-hue:295]",
	pink: "icon-tone [--icon-tone-hue:350]",
};
