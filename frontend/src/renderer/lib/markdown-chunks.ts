const HEADING_CHARS = 4 * 1024;
const PARAGRAPH_CHARS = 32 * 1024;
const FORCED_CHARS = 64 * 1024;
const MID_ITEM_CHARS = 128 * 1024;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING = /^#{1,6}(?:[ \t]|$)/;
const ORDERED_ITEM = /^(\d{1,9})([.)])(?:[ \t]|$)/;
const ENDS_LIST = /^(?:#{1,6}(?:[ \t]|$)|[-*+][ \t]|>|`{3}|~{3}|(?:[-*_][ \t]*){3,}$)/;
const TABLE_RULE = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
// A link's address, and its title, may each be on the next line.
const LINK_DEFINITION = /^ {0,3}\[([^\]\n^][^\]\n]*)\]:[ \t]*(?:\n(?! {0,3}\[[^\]\n]+\]:)[ \t]*)?(?:<[^<>\n]*>|\S+)(?:(?:[ \t]+|[ \t]*\n[ \t]*)(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?[ \t]*$/gm;
// A footnote goes on through its paragraph, and through indented lines after a blank one.
const FOOTNOTE = /^ {0,3}\[(\^[^\]\s]+)\]:.*(?:\n(?:[ \t]*\n)*(?: {4}|\t)[ \t]*\S.*|\n(?![ \t]*$| {0,3}(?:\[[^\]\n]+\]:|#{1,6}[ \t]|`{3}|~{3}|>|[-*+][ \t]|\d+[.)][ \t])).+)*/gm;
const FENCED = /^ {0,3}(`{3,}|~{3,}).*\n(?:[\s\S]*?\n)?? {0,3}\1[`~]*[ \t]*$/gm;

/** One part of a long Markdown text: `text` renders on its own, `source` is only what the file holds. `start` numbers its first list, when that goes on from an earlier part. */
export type MarkdownPart = { text: string; source: string; start?: number };

/**
 * Splits a long Markdown text into parts that render on their own: at a
 * heading, then at a paragraph, and inside a code block or table only when it
 * is very long, repeating its opening so that both halves stay one.
 */
export function splitMarkdown(source: string): MarkdownPart[] {
	const chunks: MarkdownPart[] = [];
	let lines: string[] = [];
	let own: string[] = [];
	let size = 0;
	let fence: { mark: string; opening: string } | undefined;
	let table: string[] | undefined;
	let list: { mark: string; ordinal: number } | undefined;
	let listed = false;
	let midItem = false;
	let start: number | undefined;
	let previous = "";
	const flush = (carried: string[]) => {
		chunks.push({ text: lines.join("\n"), source: own.join("\n"), start });
		lines = [...carried];
		own = [];
		listed = false;
		midItem = false;
		start = undefined;
		size = 0;
	};
	for (const line of source.split(/\r?\n/)) {
		const blankBefore = previous.trim() === "";
		if (fence) {
			if (size >= FORCED_CHARS) {
				lines.push(fence.mark);
				flush([fence.opening]);
			}
		} else {
			if (table && !line.includes("|")) table = undefined;
			const starts = blankBefore && /^\S/.test(line);
			const marker = ORDERED_ITEM.exec(line);
			const item = marker && (list || blankBefore || marker[1] === "1") ? marker : null;
			const goesOn = item !== null && list?.mark === item[2];
			if (item) list = { mark: item[2]!, ordinal: goesOn ? list!.ordinal + 1 : Number(item[1]) };
			else if (starts || ENDS_LIST.test(line)) list = undefined;
			if (size >= HEADING_CHARS && HEADING.test(line) || size >= PARAGRAPH_CHARS && starts || size >= FORCED_CHARS && /^\S/.test(line) && (item || !list || size >= MID_ITEM_CHARS)) {
				flush(table ?? []);
				midItem = Boolean(list && !item);
			}
			if (item && !listed) {
				listed = true;
				// After the rest of a split item, a list starts only below a blank line.
				if (midItem) lines.push("");
				if (goesOn) start = list!.ordinal;
			}
			if (!table && previous.includes("|") && line.includes("-") && TABLE_RULE.test(line)) table = [previous, line];
		}
		const mark = FENCE.exec(line);
		if (mark && !fence) {
			if (mark[1]![0] === "~" || !mark[2]!.includes("`")) fence = { mark: mark[1]!, opening: line };
		} else if (mark && fence && mark[1]![0] === fence.mark[0] && mark[1]!.length >= fence.mark.length && !mark[2]!.trim()) fence = undefined;
		lines.push(line);
		own.push(line);
		size += line.length + 1;
		previous = line;
	}
	chunks.push({ text: lines.join("\n"), source: own.join("\n"), start });
	return chunks;
}

/** Every link and footnote definition, which a chunk may use from anywhere in the file. */
export function markdownDefinitions(source: string): Map<string, string> {
	const definitions = new Map<string, string>();
	const text = source.replace(/\r\n?/g, "\n").replace(FENCED, "");
	for (const pattern of [LINK_DEFINITION, FOOTNOTE]) {
		for (const [definition, label] of text.matchAll(pattern)) {
			const key = label!.toLowerCase();
			if (!definitions.has(key)) definitions.set(key, definition.trim());
		}
	}
	return definitions;
}

/** A chunk with the definitions it uses from elsewhere in the file. */
export function withDefinitions(chunk: string, definitions: ReadonlyMap<string, string>): string {
	if (definitions.size === 0) return chunk;
	const used = new Set(Array.from(chunk.matchAll(/\[([^\][\n]+)\]/g), ([, label]) => label!.toLowerCase()));
	const missing = Array.from(used, (label) => definitions.get(label)).filter((line) => line !== undefined && !chunk.includes(line));
	return missing.length > 0 ? `${chunk}\n\n${missing.join("\n\n")}` : chunk;
}

function slugOf(heading: string): string {
	const text = heading.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[ \t]+#+[ \t]*$/, "").trim();
	return text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "").replace(/ /g, "-");
}

const ATX_HEADING = /^ {0,3}#{1,6}[ \t]+(.+)$/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const NOT_PARAGRAPH = /^(?: {4}|\t| {0,3}(?:>|[-*+][ \t]|\d+[.)][ \t]|<|\[[^\]]+\]:))/;

function headingsOf(chunk: string): string[] {
	const headings: string[] = [];
	let paragraph: string[] = [];
	let other = false;
	for (const line of chunk.replace(FENCED, "").split("\n")) {
		const heading = ATX_HEADING.exec(line)?.[1];
		if (heading) headings.push(heading);
		else if (paragraph.length > 0 && SETEXT_UNDERLINE.test(line)) headings.push(paragraph.join("\n"));
		else if (line.trim()) {
			other ||= paragraph.length === 0 && NOT_PARAGRAPH.test(line);
			if (!other) paragraph.push(line.trim());
			continue;
		}
		paragraph = [];
		other = false;
	}
	return headings;
}

// As rehype-slug numbers repeated headings.
function uniqueSlug(seen: Map<string, number>, slug: string): string {
	let id = slug;
	while (seen.has(id)) {
		const count = seen.get(slug)! + 1;
		seen.set(slug, count);
		id = `${slug}-${count}`;
	}
	seen.set(id, 0);
	return id;
}

export type HeadingIndex = {
	/** The chunk that holds each heading, by its id in the whole file. */
	chunkOf: ReadonlyMap<string, number>;
	/** For each chunk, a heading's id in the whole file by the one it gets when the chunk renders alone. */
	ids: readonly ReadonlyMap<string, string>[];
};

export function headingIndex(chunks: readonly MarkdownPart[]): HeadingIndex {
	const chunkOf = new Map<string, number>();
	const seen = new Map<string, number>();
	const ids = chunks.map(({ text }, chunk) => {
		const local = new Map<string, number>();
		return new Map(headingsOf(text).map((heading) => {
			const slug = slugOf(heading);
			const id = uniqueSlug(seen, slug);
			chunkOf.set(id, chunk);
			return [uniqueSlug(local, slug), id] as const;
		}));
	});
	return { chunkOf, ids };
}

type HtmlNode = { type: string; tagName?: string; properties?: Record<string, unknown>; children?: HtmlNode[] };

/** Gives a chunk's headings, once rehype-slug has named them, their ids in the whole file, and its first list the number it goes on from. */
export function rehypeWholeFile(ids: ReadonlyMap<string, string>, start?: number) {
	const visit = (node: HtmlNode) => {
		const id = node.properties?.id;
		if (typeof id === "string" && /^h[1-6]$/.test(node.tagName ?? "")) node.properties!.id = ids.get(id) ?? id;
		else node.children?.forEach(visit);
	};
	return (tree: HtmlNode) => {
		visit(tree);
		const list = start === undefined ? undefined : tree.children?.find(({ tagName }) => tagName === "ol");
		if (list) list.properties = { ...list.properties, start };
	};
}

const LINE_CHARS = 95;
const LINE_PX = 26;

/** Stands in for a chunk's height until it is drawn. */
export function estimatedChunkHeight(chunk: string): number {
	return chunk.split("\n").reduce((lines, line) => lines + Math.ceil(line.length / LINE_CHARS), 0) * LINE_PX;
}
