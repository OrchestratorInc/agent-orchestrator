// Hermes may not know Unicode property escapes; the common combining ranges stand in.
const MARK = (() => {
	try {
		return new RegExp("^\\p{M}$", "u");
	} catch {
		return /^[̀-ͯ҃-҉֑-ֽؐ-ًؚ-ٟऀ-ःऺ-ॏัิ-ฺ็-๎᪰-᫿᷀-᷿⃐-⃿︠-︯]$/;
	}
})();

export function extendsCluster(codePoint: number): boolean {
	return codePoint === 0x200d || codePoint === 0x20e3 ||
		(codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
		(codePoint >= 0x1f3fb && codePoint <= 0x1f3ff) ||
		(codePoint >= 0xe0020 && codePoint <= 0xe007f) ||
		MARK.test(String.fromCodePoint(codePoint));
}

function isRegionalIndicator(codePoint: number | undefined): boolean {
	return codePoint !== undefined && codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff;
}

/**
 * The first boundary at or after `index` that splits no grapheme: not inside a
 * surrogate pair, a combining sequence, an emoji joined by ZWJ or carrying a
 * modifier, or a flag's pair of regional indicators.
 */
export function graphemeEnd(text: string, index: number): number {
	let at = Math.min(Math.max(0, index), text.length);
	while (at > 0 && at < text.length) {
		const code = text.charCodeAt(at);
		if (code >= 0xdc00 && code <= 0xdfff) {
			at++;
			continue;
		}
		const codePoint = text.codePointAt(at) ?? code;
		const width = codePoint > 0xffff ? 2 : 1;
		if (text.charCodeAt(at - 1) === 0x200d || extendsCluster(codePoint)) {
			at += width;
			continue;
		}
		if (isRegionalIndicator(codePoint)) {
			let run = 0;
			for (let back = at; back >= 2 && isRegionalIndicator(text.codePointAt(back - 2)); back -= 2) run++;
			if (run % 2 === 1) {
				at += width;
				continue;
			}
		}
		break;
	}
	return at;
}
