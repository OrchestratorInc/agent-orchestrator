export function formatDictation(text: string, language?: string): string {
	if (!isEnglish(text, language)) return text;
	return layOutList(breakLines(backtrack(removeFillers(text)))).trim();
}

const ENGLISH_WORDS = new Set(
	"the and were this that these those it its with from you your they has should would could then when what which there here because need want think know yeah first second third add fix run make change update remove check please i'm it's don't we're".split(
		" ",
	),
);
// Common in other languages' developer speech, so they need English function words beside them.
const LOANWORDS = new Set("first second third add fix run make change update remove check".split(" "));
const FOREIGN_WORDS = new Set("und der das ist nicht ein eine einen für auf wir ich las una por para que não isso les une dans avec che het een niet och att det".split(" "));
const FUNCTION_WORDS = new Set([...[...ENGLISH_WORDS].filter((word) => !LOANWORDS.has(word)), ..."our for to my but not have of".split(" ")]);
const SHARED_WORDS = new Set("a i is are was will we our of for to at my but not have can let me use just".split(" "));

function isEnglish(text: string, language?: string): boolean {
	if (language) return /^en(?:[-_]|$)/i.test(language);
	const words = text.toLowerCase().replaceAll("’", "'").match(/[\p{L}']+/gu) ?? [];
	const english = words.filter((word) => ENGLISH_WORDS.has(word));
	const shared = words.filter((word) => SHARED_WORDS.has(word));
	// Capitalized matches such as "Las Vegas" are usually names.
	const foreign = (text.match(/[\p{L}']+/gu) ?? []).filter((word) => FOREIGN_WORDS.has(word)).length;
	const evidence = words.filter((word) => FUNCTION_WORDS.has(word));
	if (evidence.length <= foreign) return false;
	// One keyword such as "for" beside loanwords is code, not English.
	if (new Set(evidence).size < 2 && !evidence.some((word) => ENGLISH_WORDS.has(word))) return false;
	return new Set(english).size > 1 && (english.length + shared.length) / words.length >= 0.15;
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
		if (startsSentence(done)) {
			rest = capitalize(rest.replace(/^[.!?,\s]+/, ""));
			if (done && !/\s$/.test(done)) done += " ";
		} else {
			if (comma && !trailing) done += ",";
			rest = rest.replace(/^\s+/, "");
			if (rest && !/^[.!?,;:]/.test(rest) && !/\s$/.test(done)) done += " ";
		}
	}
	return (done + rest).replace(/\b(the|a|an|I|we|to|and|of)(?: \1\b)+(?!['’-])/gi, "$1");
}

const NUMBER = String.raw`(?:\d+(?:[.,:/]\d+)*%?(?:\s?[ap]\.?m\b\.?)?|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b)`;
const DAY = "(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|today|tomorrow|tonight)\\b";
const MONTH = "(?:January|February|March|April|May|June|July|August|September|October|November|December)\\b";
const CORRECTION = String.raw`(?:actually|no,?\s+wait|wait,?\s+no|I\s+mean|or\s+rather|sorry|make\s+that)`;

const REPLACEMENTS = [
	// "Of 5, actually 3 failed" gives a total and a count, not a correction.
	[NUMBER, "gi", String.raw`(?<!\bof (?:\w+ )?)`],
	[DAY, "gi", ""],
	[MONTH, "g", ""],
	// Lowercase "may" and "march" are usually verbs.
	[MONTH.replace("March|", "").replace("May|", ""), "gi", ""],
].map(
	([value, flags, guard]) =>
		new RegExp(
			String.raw`${guard}(?<![\w.,:/$-])(?:\b(at|on|to|in|by|for)\s+)?(${value})(?:,|\.{3}|…)?\s+${CORRECTION}(?:,|\.{3}|…)?\s+(?:\1\s+)?(${value})(?![\w/-]|[.,:]\d)`,
			flags,
		),
);

const RETRACTION = /[,.!?;…]\s*(?:scratch that|strike that|never ?mind)(?=([,.!?;…]+)|\s|$)/gi;

function backtrack(text: string): string {
	for (const pattern of REPLACEMENTS) {
		const correct = (match: string, preposition: string | undefined, from: string, to: string) => {
			const UNIT = /(?:\s?[ap]\.?m\.?|%)$/i;
			const unit = UNIT.test(to) ? undefined : UNIT.exec(from)?.[0];
			if (unit && !/^\d/.test(to)) return match;
			const kept = unit ? to + unit : to;
			return preposition ? `${preposition} ${kept}` : kept;
		};
		// Each pass applies one step of "10, actually 20, actually 30".
		for (let before = ""; before !== text; ) {
			before = text;
			text = text.replace(pattern, correct);
		}
	}
	RETRACTION.lastIndex = 0;
	for (let match = RETRACTION.exec(text); match; match = RETRACTION.exec(text)) {
		const tail = match[1] ?? "";
		const atEnd = match.index + match[0].length === text.length;
		if (!tail && !atEnd) continue;
		const attempt = text.slice(0, match.index);
		if (!attempt.trim()) continue;
		const boundary = Math.max(...[...attempt.matchAll(/[.!?]\s+|\n/g)].map((end) => end.index + end[0].length), 0);
		let before = text.slice(0, boundary);
		let after = text.slice(match.index + match[0].length + tail.length).trimStart();
		const restated = /^(?:to|at|on|in|into|with|for|by|from)\b/i.exec(after)?.[0];
		if (restated) {
			const sentence = attempt.slice(boundary);
			const kept = [...sentence.matchAll(new RegExp(String.raw`\s${restated}\s`, "gi"))].at(-1);
			if (!kept) continue;
			before += sentence.slice(0, kept.index + 1);
			after = after[0]!.toLowerCase() + after.slice(1);
		} else after = capitalize(after);
		text = before + after;
		RETRACTION.lastIndex = before.length;
	}
	return text;
}

// Without punctuation, "new line" is a command only when a new sentence clearly follows and nothing before it makes it a noun.
const BEFORE_NOUN = String.raw`(?:an?|the|this|that|these|those|each|every|any|no|one|another|some|per|first|last|next|single|double|extra|literal|exact|plain|raw|actual|real|blank|empty|trailing|leading|missing|my|your|our|its|of|for|in|on|at|by|to|from|into|with|without|as|like|after|before|between|and|or|than|is|are|was|be|not|(?:add|insert|need|use|want|strip|remov|delet|replac|handl|support|print|output|emit|treat|match|escap|pars|expect|append|prepend|trim|ignor|skip|allow|render|keep|preserv|count|put|writ|send|typ|press|hit|mak|creat|start|begin|convert|detect|call|see|get|show|display|read)(?:e|s|es|ed|ing)?)`;
const STARTER = String.raw`(?:the|this|these|those|there|here|i|i'm|i'll|i've|i'd|we|we're|we'll|we've|you|you're|he|she|it|it's|they|they're|my|our|your|please|also|(?:can|could|should) (?:you|we|i)|do (?:not|the|this|that|you|we)|don't|let's|what|how|why|add|make|remove|ship|write|create|deploy|run|thanks|hi|hello)`;
const BARE_BREAK = new RegExp(String.raw`[,;]?(?<!\b${BEFORE_NOUN})\s+(new line|new paragraph)[,.;:]?\s+(?=${STARTER}(?![\w'’-]))`, "gi");

function breakLines(text: string): string {
	const toBreak = (_: string, cue: string) => (/paragraph/i.test(cue) ? "\n\n" : "\n");
	return text
		.replace(/[,;]?\s*(?<=(?:^|[,.;:!?])\s*)(new line|new paragraph)(?:[,.;:!?]+\s*|\s*$)/gi, toBreak)
		.replace(BARE_BREAK, toBreak)
		.replace(/(?<=\n)[a-z].*/g, capitalize);
}

type Marker = { start: number; end: number; value: number };

const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
const CARDINALS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const CLAUSE = String.raw`(?<=^|[.,:;!?\n]\s*|[.,:;!?\n]\s*(?:and|then|and then)\s+|\b(?:is|are)\s+)`;

const nextWord = (words: string[], count: number) => (words[count] ? new RegExp(String.raw`\b${words[count]}(?:ly)?[,.:]\s`, "i") : undefined);
const nextDigit = (count: number) => new RegExp(String.raw`(?:^|\s)${count + 1}[.)]\s`);

const FAMILIES: { pattern: RegExp; minimum: number; value(word: string): number; next?(count: number): RegExp | undefined }[] = [
	{
		pattern: new RegExp(String.raw`${CLAUSE}(${ORDINALS.join("|")})(?:ly)?\b(?:\s+of all)?(?!-)[,:]?\s+`, "gi"),
		minimum: 2,
		value: (word) => ORDINALS.indexOf(word) + 1,
		next: (count) => nextWord(ORDINALS, count),
	},
	{
		pattern: new RegExp(String.raw`(?<=^|\s)(${ORDINALS.map((word) => word[0]!.toUpperCase() + word.slice(1)).join("|")})(?:ly)?[,:]\s+`, "g"),
		minimum: 2,
		value: (word) => ORDINALS.indexOf(word) + 1,
		next: (count) => nextWord(ORDINALS, count),
	},
	{
		pattern: new RegExp(String.raw`${CLAUSE}(?:number\s+)?(${CARDINALS.join("|")})[,.:]\s+`, "gi"),
		minimum: 2,
		value: (word) => CARDINALS.indexOf(word) + 1,
		next: (count) => nextWord(CARDINALS, count),
	},
	{
		pattern: /(?<=^|[.,:;!?\n]\s*|[.,:;!?\n]\s*and\s+)(?<!\d[.,:])(\d{1,2})[.):,]\s+/g,
		minimum: 2,
		value: Number,
		next: nextDigit,
	},
	{
		pattern: /(?<=^|\s)(?<!\b(?:step|version|phase|part|page|section|chapter|issue|line|level|number|to|and|or|of|at|is)\s+)(\d{1,2})[.)]\s+/gi,
		minimum: 3,
		value: Number,
		next: nextDigit,
	},
	{
		pattern: /(?<!\b(?:a|the|each|every|this|that|one|first|last|another)\s+)\b(?:next\s+)?bullet(?:\s+point)?\b(?!\s+(?:points?|lists?)\b)[,.:]?\s+/gi,
		minimum: 2,
		value: () => 0,
	},
];

function findMarkers(text: string, { pattern, value }: (typeof FAMILIES)[number]): Marker[] {
	const markers: Marker[] = [];
	for (const match of text.matchAll(pattern)) {
		const found = value((match[1] ?? "").toLowerCase());
		if (found === 0 || found === markers.length + 1) markers.push({ start: match.index, end: match.index + match[0].length, value: found });
	}
	return markers;
}

function layOutList(text: string): string {
	for (const family of FAMILIES) {
		const markers = findMarkers(text, family);
		if (markers.length < family.minimum) continue;
		if (family.next?.(markers.length)?.test(text.slice(markers.at(-1)!.end))) continue;
		const bodies = markers.map((marker, index) => text.slice(marker.end, markers[index + 1]?.start));
		const openings = bodies.map((body) => /[\p{L}\p{N}]+/u.exec(body)?.[0].toLowerCase());
		const marked = markers.every((marker) => /[.):,]\s+$/.test(text.slice(marker.start, marker.end)));
		if (openings.some((word) => !word) || (!marked && new Set(openings).size === 1)) continue;
		if (family === FAMILIES[0] && markers.length === 2 && !markers.some((marker) => /[,:]\s+$/.test(text.slice(marker.start, marker.end)))) continue;

		const last = bodies.pop()!;
		const closing = markers[0]!.value > 0 ? /(?:[.,;]\s+(?:and\s+)?(?:[Ff]inally|[Ll]astly),?|\s(?:Finally|Lastly),)\s+/.exec(last) : null;
		if (closing) bodies.push(last.slice(0, closing.index + 1), last.slice(closing.index + closing[0].length));
		else bodies.push(last);

		let after = "";
		const isLong = (body: string) => /[.!?]\s+\S/.test(body.trim());
		if (!bodies.slice(0, -1).some(isLong)) {
			const final = bodies.pop()!;
			const end = /[.!?](?=\s+\S)|\n/.exec(final);
			bodies.push(end ? final.slice(0, end.index + 1) : final);
			after = end ? final.slice(end.index + 1).trim() : "";
		}

		const items = bodies.map((body) => {
			const item = body
				.trim()
				.replace(/[,;]?\s+(?:and then|and|then)$/i, "")
				.replace(/[,;]$/, "");
			return capitalize(isLong(item) ? item : item.replace(/(?<!\.)\.$/, ""));
		});
		const list = items
			.map((item, index) => {
				const gap = index === items.length - 1 ? "" : /\n\n\s*$/.test(bodies[index]!) ? "\n\n" : "\n";
				return (markers[0]!.value > 0 ? `${index + 1}. ${item}` : `- ${item}`) + gap;
			})
			.join("");
		const lead = text
			.slice(0, markers[0]!.start)
			.trim()
			.replace(/[,;]?\s+(?:and then|and|then)$/i, "")
			.replace(/[,;]$/, "");
		const intro = lead && !/[.!?:]$/.test(lead) ? `${lead}:` : lead;
		return [intro && `${intro}\n`, list, after && `\n${capitalize(after)}`].filter(Boolean).join("\n");
	}
	return text;
}
