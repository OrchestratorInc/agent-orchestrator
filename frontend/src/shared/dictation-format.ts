/** Removes hesitation sounds from a finished transcript. Anything that would need guessing at the speaker's meaning is left as spoken. */
export function formatDictation(text: string, language?: string): string {
	const base = (language ?? "").toLowerCase().split(/[-_]/)[0]!;
	const written = removeFillers(text, base);
	if (base !== "en") return written.trim();
	return breakLines(written.replace(/\b(the|a|an|I|we|to|and|of)(?: \1\b)+(?!['’-])/gi, "$1")).trim();
}

/** Not words in any language the models write, so they can go even when the language is unknown. "mm" is not here: it is millimetres. */
const ANY_LANGUAGE = "[Uu]h+m*|[Uu]m{2,}|[Ee]hm+|[Hh]mm+|[Mm]mm+";
/** Real words elsewhere ("um" in German and Portuguese), so they need a known language. */
const BY_LANGUAGE: Record<string, string> = { en: "[Uu]m|[Ee]rm+", de: "[Ää]h+m*", fr: "[Ee]uh+" };

const COMMANDS = new Set(["npm", "npx", "pnpm", "yarn", "git", "gh", "docker", "kubectl", "curl", "cd", "ls", "ao"]);

function capitalize(text: string): string {
	const word = /^\p{Ll}+(?=$|[\s,.!?;:'’])/u.exec(text)?.[0];
	return word && !COMMANDS.has(word) ? text[0]!.toUpperCase() + text.slice(1) : text;
}

const startsSentence = (before: string) => /(?:^|[.!?…\n])\s*["“‘(]?$/.test(before);

// "replace um with uh" names the words, so they are content.
const NAMING = /\b(?:replace|swap|remove|delete|strip|filter|rename|says?|words?|words like|called|(?:replace|swap)\s[^.!?\n]{1,60}\swith)\s+$/i;

function removeFillers(text: string, base: string): string {
	const sounds = Object.hasOwn(BY_LANGUAGE, base) ? `${ANY_LANGUAGE}|${BY_LANGUAGE[base]}` : ANY_LANGUAGE;
	const sound = `(?:${sounds})(?![\\p{L}\\p{N}'’/_-]|\\.\\p{L})`;
	// One match is a whole run ("um, uh"), with the punctuation that belonged to it.
	const fillers = new RegExp(`(,?)(\\s*)(?<![\\p{L}\\p{N}'’./_-])${sound}(?:(?:,|\\.{3}|…)?[ \\t]+${sound})*(,|\\.{3}|…)?`, "u");
	let done = "";
	let rest = text;
	let named = false;
	for (let match = fillers.exec(rest); match; match = fillers.exec(rest)) {
		const [whole, comma, space, trailing] = match;
		const between = rest.slice(0, match.index) + space;
		done += rest.slice(0, match.index);
		rest = rest.slice(match.index + whole.length);
		named = !comma && (NAMING.test(done + space) || (named && /^\s+(?:and|or|with|to)\s+$/.test(between)));
		if (named) {
			done += whole;
			continue;
		}
		if (startsSentence(done + space)) {
			rest = capitalize(rest.replace(/^[.!?,…\s]+/, (gap) => gap.replace(/[^\n]/g, "")));
			done += rest.startsWith("\n") ? space.replace(/[ \t]/g, "") : space;
			continue;
		}
		const gap = /^[ \t]*/.exec(rest)![0];
		rest = rest.slice(gap.length);
		// Before punctuation or a line end, neither the comma nor the space is needed any more.
		if (/^(?:$|[\s.,!?;:])/.test(rest) || !(gap || trailing) || !(comma || space)) continue;
		// The comma before a spoken "new line" is what marks it as a command.
		done += comma && (!trailing || /^new (?:line|paragraph)\b/i.test(rest)) ? ", " : " ";
	}
	return done + rest;
}

function breakLines(text: string): string {
	return text
		.replace(/[,;]?\s*(?<=(?:^|[,.;:!?])\s*)(new line|new paragraph)(?:[,.;:!?]+\s*|\s*$)/gi, (_, cue: string) => (/paragraph/i.test(cue) ? "\n\n" : "\n"))
		.replace(/(?<=\n)[a-z].*/g, capitalize);
}
