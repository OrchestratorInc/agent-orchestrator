/** Tidies a finished English transcript. Anything that would need guessing at the speaker's meaning is left as spoken. */
export function formatDictation(text: string, language?: string): string {
	if (!/^en(?:[-_]|$)/i.test(language ?? "")) return text;
	return breakLines(removeFillers(text)).trim();
}

const COMMANDS = new Set(["npm", "npx", "pnpm", "yarn", "git", "gh", "docker", "kubectl", "curl", "cd", "ls", "ao"]);

function capitalize(text: string): string {
	const word = /^[a-z]+(?=$|[\s,.!?;:'’])/.exec(text)?.[0];
	return word && !COMMANDS.has(word) ? text[0]!.toUpperCase() + text.slice(1) : text;
}

const startsSentence = (before: string) => /(?:^|[.!?\n])\s*$/.test(before);

// "replace um with uh" names the words, so they are content.
const NAMING = /\b(?:replace|swap|remove|delete|strip|filter|rename|says?|words?|words like|called|(?:replace|swap)\s[^.!?\n]{1,60}\swith)\s+$/i;

function removeFillers(text: string): string {
	const filler = /(,?)(\s*)(?<![\p{L}\p{N}'’./_-])(?:[Uu]+m+|[Uu]+h+m*|[Ee]rm+|[Hh]mm+)(?![\p{L}\p{N}'’/_-]|\.\p{L})(,|\.{3}|…)?/u;
	let done = "";
	let rest = text;
	let named = false;
	for (let match = filler.exec(rest); match; match = filler.exec(rest)) {
		const [whole, comma, space, trailing] = match;
		const between = rest.slice(0, match.index) + space;
		done += rest.slice(0, match.index);
		rest = rest.slice(match.index + whole.length);
		named = !comma && (NAMING.test(done + space) || (named && /^\s+(?:and|or|with|to)\s+$/.test(between)));
		if (named) {
			done += whole;
			continue;
		}
		// Keep a line break that surrounded the filler instead of folding it into a space.
		const breaks = (space + (/^[.!?,\s]*/.exec(rest)?.[0] ?? "")).replace(/[^\n]/g, "");
		if (startsSentence(done)) {
			rest = capitalize(rest.replace(/^[.!?,\s]+/, ""));
			if (breaks) done = done.replace(/[ \t]+$/, "") + breaks;
			else if (done && !/\s$/.test(done)) done += " ";
		} else {
			rest = rest.replace(/^\s+/, "");
			const ends = !rest || /^[.!?,;:]/.test(rest);
			// Nothing follows the filler but punctuation, so drop the comma and space left before it.
			if (ends) done = done.replace(/[ \t]+$/, "");
			else if (comma && (!trailing || /^new (?:line|paragraph)\b/i.test(rest))) done += ",";
			if (!ends && !/\s$/.test(done)) done += breaks || " ";
		}
	}
	return (done + rest).replace(/\b(the|a|an|I|we|to|and|of)(?: \1\b)+(?!['’-])/gi, "$1");
}

function breakLines(text: string): string {
	return text
		.replace(/[,;]?\s*(?<=(?:^|[,.;:!?])\s*)(new line|new paragraph)(?:[,.;:!?]+\s*|\s*$)/gi, (_, cue: string) => (/paragraph/i.test(cue) ? "\n\n" : "\n"))
		.replace(/(?<=\n)[a-z].*/g, capitalize);
}
