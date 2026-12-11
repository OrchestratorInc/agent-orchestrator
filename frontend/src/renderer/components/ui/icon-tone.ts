import type { AccountColor } from "../../lib/account-identity";

/**
 * A menu row's glyph in one of the account palette's hues, for the top level of a menu
 * whose rows are different kinds of thing: the composer's `/` and `@` menus
 * and the sidebar's + menu (see DESIGN.md). Rows inside a level stay muted.
 * The `--icon-tone-*` tokens take each hue to a lightness that holds 4.5:1 on
 * the menu surface in both modes; the badge colors are too light on white.
 *
 * Put it on the element that wraps the icon. Important, because a menu row's
 * own `[&_svg]` color outranks a plain utility. Full class names, so Tailwind
 * sees each one.
 */
export const ICON_TONE_CLASS: Record<AccountColor, string> = {
	red: "[&_svg]:text-(--icon-tone-red)!",
	orange: "[&_svg]:text-(--icon-tone-orange)!",
	amber: "[&_svg]:text-(--icon-tone-amber)!",
	green: "[&_svg]:text-(--icon-tone-green)!",
	teal: "[&_svg]:text-(--icon-tone-teal)!",
	blue: "[&_svg]:text-(--icon-tone-blue)!",
	violet: "[&_svg]:text-(--icon-tone-violet)!",
	pink: "[&_svg]:text-(--icon-tone-pink)!",
};
