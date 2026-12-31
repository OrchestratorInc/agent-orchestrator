const HIDDEN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u2028-\u202E\u2060-\u206F\u2800\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB\u{1BCA0}-\u{1BCA3}\u{1D173}-\u{1D17A}\u{E0000}-\u{E0FFF}]+/gu;
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Modifier}]$/u;
const FLAG_REGIONS = new Set(["gbeng", "gbsct", "gbwls"]);

const tagged = (run: string) => Array.from(run, (char) => {
	const code = char.codePointAt(0) ?? 0;
	return code >= 0xe0020 && code <= 0xe007e ? String.fromCharCode(code - 0xe0000) : "";
}).join("");

/** Joiners and selectors that ordinary emoji and scripts need, alone and in their place. */
function ordinary(run: string, before: string, after: string): boolean {
	const emojiAfter = /^\p{Extended_Pictographic}/u.test(after);
	if (run === "\u200D") return (EMOJI.test(before) && emojiAfter) || (/[^\u0000-\u024F]$/u.test(before) && /[\p{L}\p{M}]$/u.test(before) && /^[^\u0000-\u024F]/u.test(after) && /^\p{L}/u.test(after));
	if (run === "\u200C") return /[^\u0000-\u024F]$/u.test(before) && /[\p{L}\p{M}]$/u.test(before) && /^[^\u0000-\u024F]/u.test(after) && /^\p{L}/u.test(after);
	if (run === "\uFE0F\u200D") return EMOJI.test(before) && emojiAfter;
	if (run === "\uFE0F" || run === "\uFE0E") return /[\p{Extended_Pictographic}0-9#*]$/u.test(before);
	if (/^[\u{E0100}-\u{E01EF}]$/u.test(run)) return /\p{Script=Han}$/u.test(before);
	return /\u{1F3F4}$/u.test(before) && run.endsWith("\u{E007F}") && FLAG_REGIONS.has(tagged(run));
}

/**
 * Text a person is asked to approve, with every character they couldn't see,
 * or that reorders what they read, written out in ⟦ ⟧: an agent receives them.
 */
export function visibleText(text: string): string {
	return text.replace(HIDDEN, (run: string, at: number) => {
		if (ordinary(run, text.slice(Math.max(0, at - 2), at), text.slice(at + run.length, at + run.length + 2))) return run;
		const parts = Array.from(run, (char) => tagged(char) || ` U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")} `);
		return `⟦${parts.join("").replace(/ {2}/g, " ").trim()}⟧`;
	});
}
