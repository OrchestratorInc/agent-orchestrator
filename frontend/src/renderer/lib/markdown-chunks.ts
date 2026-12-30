const HEADING_CHARS = 4 * 1024;
const PARAGRAPH_CHARS = 32 * 1024;
const FORCED_CHARS = 64 * 1024;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING = /^#{1,6}(?:[ \t]|$)/;
const TABLE_RULE = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const DEFINITION = /^ {0,3}\[([^\]\n]+)\]:[ \t]*\S.*$/gm;
const FENCED = /^ {0,3}(`{3,}|~{3,}).*\n(?:[\s\S]*?\n)?? {0,3}\1[`~]*[ \t]*$/gm;

/**
 * Splits a long Markdown text into parts that render on their own: at a
 * heading, then at a paragraph, and inside a code block or table only when it
 * is very long, repeating its opening so that both halves stay one.
 */
export function splitMarkdown(source: string): string[] {
	const chunks: string[] = [];
	let lines: string[] = [];
	let size = 0;
	let fence: { mark: string; opening: string } | undefined;
	let table: string[] | undefined;
	let previous = "";
	const flush = (carried: string[]) => {
		chunks.push(lines.join("\n"));
		lines = [...carried];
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
			if (size >= HEADING_CHARS && HEADING.test(line) || size >= PARAGRAPH_CHARS && starts || size >= FORCED_CHARS && /^\S/.test(line)) flush(table ?? []);
			if (!table && previous.includes("|") && line.includes("-") && TABLE_RULE.test(line)) table = [previous, line];
		}
		const mark = FENCE.exec(line);
		if (mark && !fence) {
			if (mark[1]![0] === "~" || !mark[2]!.includes("`")) fence = { mark: mark[1]!, opening: line };
		} else if (mark && fence && mark[1]![0] === fence.mark[0] && mark[1]!.length >= fence.mark.length && !mark[2]!.trim()) fence = undefined;
		lines.push(line);
		size += line.length + 1;
		previous = line;
	}
	chunks.push(lines.join("\n"));
	return chunks;
}

/** Every link and footnote definition, which a chunk may use from anywhere in the file. */
export function markdownDefinitions(source: string): Map<string, string> {
	const definitions = new Map<string, string>();
	for (const [line, label] of source.replace(FENCED, "").matchAll(DEFINITION)) {
		const key = label!.toLowerCase();
		if (!definitions.has(key)) definitions.set(key, line.trim());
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

/** The chunk a heading's link leads to, and the id that heading has among that chunk's own. */
export function findHeading(chunks: readonly string[], id: string): { chunk: number; id: string } | undefined {
	const seen = new Map<string, number>();
	const numbered = (counts: Map<string, number>, slug: string) => {
		const count = counts.get(slug) ?? 0;
		counts.set(slug, count + 1);
		return count === 0 ? slug : `${slug}-${count}`;
	};
	for (const [chunk, source] of chunks.entries()) {
		const local = new Map<string, number>();
		for (const [, heading] of source.replace(FENCED, "").matchAll(/^#{1,6}[ \t]+(.+)$/gm)) {
			const slug = slugOf(heading!);
			const localId = numbered(local, slug);
			if (numbered(seen, slug) === id) return { chunk, id: localId };
		}
	}
	return undefined;
}

const LINE_CHARS = 95;
const LINE_PX = 26;

/** Stands in for a chunk's height until it is drawn. */
export function estimatedChunkHeight(chunk: string): number {
	return chunk.split("\n").reduce((lines, line) => lines + Math.ceil(line.length / LINE_CHARS), 0) * LINE_PX;
}
