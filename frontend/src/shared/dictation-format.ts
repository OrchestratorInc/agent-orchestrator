export function formatDictation(text: string, language?: string): string {
	if (!isEnglish(text, language)) return text;
	return layOutList(breakLines(backtrack(removeFillers(text)))).trim();
}

const ENGLISH_WORDS = new Set(
	"the and is are was were this that these those it its with for from of to you your we our they have has should would could can will not then when what which there first second third add fix run make use let please i i'm it's don't".split(
		" ",
	),
);

function isEnglish(text: string, language?: string): boolean {
	if (language) return /^en(?:[-_]|$)/i.test(language);
	const words = text.toLowerCase().replaceAll("’", "'").match(/[\p{L}']+/gu) ?? [];
	const known = words.filter((word) => ENGLISH_WORDS.has(word)).length;
	return known > 0 && known / words.length >= 0.15;
}

const COMMANDS = new Set(["npm", "npx", "pnpm", "yarn", "git", "gh", "docker", "kubectl", "curl", "cd", "ls", "ao"]);

function capitalize(text: string): string {
	const word = /^[a-z]+(?=$|[\s,.!?;:'’])/.exec(text)?.[0];
	return word && !COMMANDS.has(word) ? text[0]!.toUpperCase() + text.slice(1) : text;
}

const startsSentence = (before: string) => /(?:^|[.!?\n])\s*$/.test(before);

function removeFillers(text: string): string {
	const filler = /(,?)(\s*)(?<![\p{L}\p{N}'’./_-])(?:[Uu]+m+|[Uu]+h+m*|[Ee]rm+|[Hh]mm+)(?![\p{L}\p{N}'’/_-]|\.\p{L})(,|\.{3}|…)?/u;
	let done = "";
	let rest = text;
	for (let match = filler.exec(rest); match; match = filler.exec(rest)) {
		const [whole, comma, , trailing] = match;
		done += rest.slice(0, match.index);
		rest = rest.slice(match.index + whole.length);
		if (startsSentence(done)) {
			rest = capitalize(rest.replace(/^[.!?,\s]+/, ""));
			if (done && !/\s$/.test(done)) done += " ";
		} else {
			if (comma && !trailing) done += ",";
			rest = rest.replace(/^\s+/, "");
			if (rest && !/^[.!?,;:]/.test(rest)) done += " ";
		}
	}
	return (done + rest).replace(/\b(the|a|an|I|we|to|and|of)(?: \1\b)+(?!['’-])/gi, "$1");
}

const NUMBER = String.raw`(?:\d+(?:[.:]\d+)*%?(?:\s?[ap]\.?m\b\.?)?|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b)`;
const DAY = "(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day|today|tomorrow|tonight)\\b";
const MONTH = "(?:January|February|March|April|May|June|July|August|September|October|November|December)\\b";
const CORRECTION = String.raw`(?:actually|no,?\s+wait|wait,?\s+no|I\s+mean|or\s+rather|sorry|make\s+that)`;

const REPLACEMENTS = [
	[NUMBER, "gi"],
	[DAY, "gi"],
	[MONTH, "g"],
].map(
	([value, flags]) =>
		new RegExp(
			String.raw`(?<!\bof (?:the|those|these) )(?<![\w.:$-])(?:\b(at|on|to|in|by|for)\s+)?(${value})(?:,|\.{3}|…)?\s+${CORRECTION}(?:,|\.{3}|…)?\s+(?:\1\s+)?(${value})(?![\w-])`,
			flags,
		),
);

const RETRACTION = /(^|[,.!?;…]\s*|\s)(?:scratch that|strike that|never ?mind)(?=([,.!?;…]+)|\s|$)/gi;

function backtrack(text: string): string {
	for (const pattern of REPLACEMENTS) {
		text = text.replace(pattern, (_, preposition: string | undefined, from: string, to: string) => {
			const meridiem = /\s?[ap]\.?m\.?$/i.exec(from)?.[0];
			const kept = meridiem && /^\d+(?::\d+)?$/.test(to) ? to + meridiem : to;
			return preposition ? `${preposition} ${kept}` : kept;
		});
	}
	RETRACTION.lastIndex = 0;
	for (let match = RETRACTION.exec(text); match; match = RETRACTION.exec(text)) {
		const lead = match[1]!.trim();
		const tail = match[2] ?? "";
		const atEnd = match.index + match[0].length === text.length;
		if (!tail && !atEnd) continue;
		const attempt = text.slice(0, match.index);
		if (!attempt.trim() || (!lead && !tail)) continue;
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

function breakLines(text: string): string {
	const NOT_CONTENT = String.raw`(?<!\b(?:a|an|the|each|every|per|this|that|one|any|no|with|insert|add)\s)`;
	return text
		.replace(
			new RegExp(String.raw`([,;]?)\s*${NOT_CONTENT}\b(new line|new paragraph)\b(?!\s+(?:characters?|at|to|in|after|before|between|of|for)\b)[,.;:]?\s*`, "gi"),
			(_, _comma: string, cue: string) => (/paragraph/i.test(cue) ? "\n\n" : "\n"),
		)
		.replace(/\n([a-z])/g, (line) => `\n${capitalize(line.slice(1))}`);
}

type Marker = { start: number; end: number; value: number };

const ORDINALS = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
const CARDINALS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const CLAUSE = String.raw`(?<=^|[.,:;!?\n]\s*|[.,:;!?\n]\s*(?:and|then|and then)\s+|\b(?:is|are)\s+)`;

const FAMILIES: { pattern: RegExp; minimum: number; value(word: string): number }[] = [
	{
		pattern: new RegExp(String.raw`${CLAUSE}(${ORDINALS.join("|")})(?:ly)?\b(?:\s+of all)?(?!-)[,:]?\s+`, "gi"),
		minimum: 2,
		value: (word) => ORDINALS.indexOf(word) + 1,
	},
	{
		pattern: new RegExp(String.raw`(?<=^|\s)(${ORDINALS.map((word) => word[0]!.toUpperCase() + word.slice(1)).join("|")})(?:ly)?[,:]\s+`, "g"),
		minimum: 2,
		value: (word) => ORDINALS.indexOf(word) + 1,
	},
	{
		pattern: new RegExp(String.raw`${CLAUSE}(?:number\s+)?(${CARDINALS.join("|")})[,.:]\s+`, "gi"),
		minimum: 2,
		value: (word) => CARDINALS.indexOf(word) + 1,
	},
	{
		pattern: /(?<=^|[.,:;!?\n]\s*|[.,:;!?\n]\s*and\s+)(\d{1,2})[.):,]\s+/g,
		minimum: 2,
		value: Number,
	},
	{
		pattern: /(?<=^|\s)(?<!\b(?:step|version|phase|part|page|section|chapter|issue|line|level|number|to|and|or|of|at|is)\s+)(\d{1,2})[.)]\s+/gi,
		minimum: 3,
		value: Number,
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
		const bodies = markers.map((marker, index) => text.slice(marker.end, markers[index + 1]?.start));
		const openings = bodies.map((body) => /[\p{L}\p{N}]+/u.exec(body)?.[0].toLowerCase());
		if (openings.some((word) => !word) || new Set(openings).size === 1) continue;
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
		const list = items.map((item, index) => (markers[0]!.value > 0 ? `${index + 1}. ${item}` : `- ${item}`)).join("\n");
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
