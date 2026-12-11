import type { AccountColor } from "../../lib/account-identity";

/**
 * A menu row's glyph in an account palette color, for the top level of a menu
 * whose rows are different kinds of thing: the composer's `/` and `@` menus
 * and the sidebar's + menu (see DESIGN.md). Rows inside a level stay muted.
 *
 * Put it on the element that wraps the icon. Important, because a menu row's
 * own `[&_svg]` color outranks a plain utility. Full class names, so Tailwind
 * sees each one.
 */
export const ICON_TONE_CLASS: Record<AccountColor, string> = {
	red: "[&_svg]:text-(--account-color-red)!",
	orange: "[&_svg]:text-(--account-color-orange)!",
	amber: "[&_svg]:text-(--account-color-amber)!",
	green: "[&_svg]:text-(--account-color-green)!",
	teal: "[&_svg]:text-(--account-color-teal)!",
	blue: "[&_svg]:text-(--account-color-blue)!",
	violet: "[&_svg]:text-(--account-color-violet)!",
	pink: "[&_svg]:text-(--account-color-pink)!",
};
