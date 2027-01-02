export const NON_ASCII = /[^\x00-\x7f]/;
const LOOKALIKES: Record<string, string> = { "‘": "'", "’": "'", "“": "\"", "”": "\"", "‐": "-", "‑": "-", "–": "-", "—": "-", "ß": "ss", "ẞ": "ss" };

function foldCharacter(char: string): string {
	return LOOKALIKES[char] ?? char.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace("ς", "σ");
}

/** Text as searches compare it: case, accents, width and curly punctuation set aside, as the daemon's index does. */
export function foldSearchText(text: string): string {
	return text.replace(/[^\x00-\x7f]/gu, foldCharacter).toLowerCase();
}

/** Folded text, with where each of its UTF-16 units starts and ends in the original. */
export function foldWithOffsets(text: string): { folded: string; starts: number[]; ends: number[] } {
	let folded = "";
	const starts: number[] = [];
	const ends: number[] = [];
	let at = 0;
	for (const char of text) {
		const part = foldCharacter(char);
		at += char.length;
		// A dropped accent belongs to the letter before it.
		if (!part && ends.length > 0) ends[ends.length - 1] = at;
		for (let unit = 0; unit < part.length; unit += 1) {
			starts.push(at - char.length);
			ends.push(at);
		}
		folded += part;
	}
	return { folded, starts, ends };
}
