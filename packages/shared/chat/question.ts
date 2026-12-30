const CONTEXT_META_KEY = "_askUserQuestionContext";
const LONG_QUESTION = 160;
const SHORTEST_TITLE = 12;
/** A reference link reads only beside its definition, so a text with one stays whole. */
const LINK_DEFINITION = /^ {0,3}\[[^\]\n]+\]:\s*\S/m;
const ABBREVIATION = /(?:^|[\s("'])(?:[a-z](?:\.[a-z])*|etc|vs|cf|ca|approx|incl|no|nr|fig|ver|mr|mrs|ms|dr|st|jr|sr|inc|ltd|co)\.\s*$/i;

/** A question as its card shows it: the question itself, and any background under it. */
export type AskedQuestion = { title: string; context?: string };

/**
 * Splits what an agent asked into the question and its background. The daemon marks
 * the background it added; an unmarked long text is split only around a question it
 * already holds, and every word of it is kept.
 */
export function askedQuestion(text: string, meta?: unknown): AskedQuestion {
	const marked = typeof meta === "object" && meta !== null ? (meta as Record<string, unknown>)[CONTEXT_META_KEY] : undefined;
	if (typeof marked === "string" && marked.trim() && text.trimEnd().endsWith(marked.trim())) {
		const title = text.trimEnd().slice(0, -marked.trim().length).trim();
		if (title) return { title, context: marked.trim() };
	}
	const whole = text.trim();
	if (whole.length <= LONG_QUESTION || LINK_DEFINITION.test(whole)) return { title: text };
	const paragraph = whole.indexOf("\n\n");
	const first = paragraph < 0 ? "" : whole.slice(0, paragraph).trim();
	if (standsAsTitle(first)) return { title: first, context: whole.slice(paragraph).trim() };
	if (whole.includes("\n")) return { title: text };
	const parts = sentences(whole);
	const at = asks(parts[0]) ? 0 : parts.map(asks).lastIndexOf(true);
	if (at < 0 || !standsAsTitle(parts[at].trim())) return { title: text };
	const context = [parts.slice(0, at).join("").trim(), parts.slice(at + 1).join("").trim()].filter(Boolean).join(" ");
	return context ? { title: parts[at].trim(), context } : { title: text };
}

function asks(sentence: string): boolean {
	return /[?？]["'”’)\]*_]*\s*$/.test(sentence);
}

function standsAsTitle(sentence: string): boolean {
	const count = (mark: string) => sentence.split(mark).length - 1;
	return asks(sentence) && !sentence.includes("\n") && sentence.length >= SHORTEST_TITLE && sentence.length <= LONG_QUESTION
		&& count("`") % 2 === 0 && count("**") % 2 === 0 && count("(") === count(")") && count("[") === count("]");
}

function sentences(text: string): string[] {
	const found: string[] = [];
	let start = 0;
	for (const mark of text.matchAll(/[.!?]["'”’)\]*_]*\s+|[。！？]/g)) {
		const end = (mark.index ?? 0) + mark[0].length;
		const next = text[end];
		if (next === undefined || next !== next.toUpperCase() || ABBREVIATION.test(text.slice(start, end))) continue;
		found.push(text.slice(start, end));
		start = end;
	}
	return start < text.length ? [...found, text.slice(start)] : found;
}
