import { classRule } from "../classes.mjs";

/** DESIGN.md §4 and §13: no ALL CAPS labels. Labels are sentence case in the copy itself. */
export function uppercaseMessage({ token, utility }) {
	if (utility !== "uppercase") return null;
	return `"${token}" sets ALL CAPS. Labels are sentence case, written that way in the copy, and drop the wide tracking that came with the caps (DESIGN.md §13). A single-letter mark, such as an avatar initial, may disable this with a reason.`;
}

export default classRule("Disallow ALL CAPS labels.", uppercaseMessage);
