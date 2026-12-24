const SYMBOL_BULLETS: Record<string, string> = {
	"\uF06C": "●",
	"\uF06E": "■",
	"\uF075": "◆",
	"\uF0A7": "▪",
	"\uF0B7": "•",
	"\uF0D8": "➢",
	"\uF0FC": "✓",
};

const SYMBOL_FONT_PATTERN = /(^|,)\s*['"]?symbol['"]?\s*(,|$)/i;

type NumberingLevel = {
	format?: string;
	levelText?: string;
	rStyle?: Record<string, string>;
};

type NumberingSource = {
	numberingPart?: {
		domNumberings?: NumberingLevel[];
	};
};

export function normalizeBulletGlyphs(parsed: unknown): void {
	const levels = (parsed as NumberingSource | null | undefined)?.numberingPart?.domNumberings;
	if (!Array.isArray(levels)) return;
	for (const level of levels) {
		if (level.format !== "bullet" || typeof level.levelText !== "string") continue;
		const fontFamily = level.rStyle?.["font-family"];
		if (!fontFamily || !SYMBOL_FONT_PATTERN.test(fontFamily)) continue;
		let replaced = false;
		const nextText = Array.from(level.levelText, (char) => {
			const mapped = SYMBOL_BULLETS[char];
			if (!mapped) return char;
			replaced = true;
			return mapped;
		}).join("");
		if (!replaced) continue;
		level.levelText = nextText;
		const remainingFonts = fontFamily
			.split(",")
			.map((part) => part.trim())
			.filter((part) => part && part.replaceAll(/^['"]|['"]$/g, "").toLowerCase() !== "symbol");
		if (remainingFonts.length > 0) level.rStyle!["font-family"] = remainingFonts.join(", ");
		else delete level.rStyle!["font-family"];
	}
}
