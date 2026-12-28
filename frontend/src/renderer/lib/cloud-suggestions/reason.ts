/** The longest agent reason a card shows, in characters. The daemon applies the same limit. */
export const AGENT_REASON_MAX_CHARS = 140;

// Controls, zero-width and bidi-override characters: they can hide or reorder
// text, so none of them reach the card.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
const URL = /\b(?:https?|ftp|file|javascript|data):\S*/gi;
const WWW = /\bwww\.\S+/gi;
// Markup the card would show literally; dropped so the line reads as prose.
const MARKUP = /[<>`*_#[\]|{}\\]/g;

/**
 * An agent's reason, made safe to show as one line of plain text: no
 * invisible or control characters, no links, no markup, whitespace collapsed,
 * and at most AGENT_REASON_MAX_CHARS characters (cut at a word, with an
 * ellipsis). Empty when nothing readable is left.
 */
export function sanitizeAgentReason(raw: unknown): string {
	if (typeof raw !== "string") return "";
	const text = raw
		.replace(INVISIBLE, " ")
		.replace(URL, " ")
		.replace(WWW, " ")
		.replace(MARKUP, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!/[\p{L}\p{N}]/u.test(text)) return "";
	const chars = Array.from(text);
	if (chars.length <= AGENT_REASON_MAX_CHARS) return text;
	const cut = chars.slice(0, AGENT_REASON_MAX_CHARS - 1).join("");
	const atWord = cut.replace(/\s+\S*$/, "");
	return `${(atWord.length >= AGENT_REASON_MAX_CHARS / 2 ? atWord : cut).trimEnd()}…`;
}
