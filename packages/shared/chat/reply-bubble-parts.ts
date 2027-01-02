/**
 * A long reply in a bubbles chat (a bot's) reads as several small bubbles, not
 * one tall one. This cuts a reply's markdown into the parts to draw, without
 * changing a character of it: each part is a slice of the reply, and only blank
 * lines and message breaks fall between two parts.
 *
 * - A table is a part of its own, drawn as its own box.
 * - A code block is a part of its own, drawn as its own bubble: a short shell block
 *   as a row per command, a few lines of anything else as plain rows.
 * - A heading, or a line that is only bold ("**Top issues:**"), opens a new part
 *   and keeps what follows it.
 * - A part that has grown long ends at the next plain paragraph.
 * - A `---` line after a blank line ends the part and is not drawn: the bot's prompt splits its messages with it.
 *
 * Only top-level blocks are cut: a list keeps its items and what is indented
 * under them, and a code block is never cut inside. A reply whose links are defined
 * apart from their text (`[1]: https://…`) stays whole, since a part would lose them.
 */
/** `start` is where the part begins in the reply, so a position inside the part can be read as one in the reply. */
export type ReplyBubblePart = { kind: "text" | "table" | "command" | "code"; text: string; start: number };

/** A text part past this many characters ends at the next plain paragraph. */
const LONG_PART = 700;

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** A fence at the left edge: it opens a block of its own, even straight under a paragraph. An indented one belongs to the list above it. */
const TOP_FENCE = /^(`{3,}|~{3,})/;
const TABLE_DELIMITER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const LEAD = /^(#{1,6}\s+\S.*|\*\*[^*\n]+\*\*:?)$/;
/** A list item, a quote, or anything indented: it belongs to the block above it. */
const CONTINUES = /^(\s|[-*+]\s|\d+[.)]\s|>)/;
const SHELL_FENCE = /^ {0,3}(`{3,}|~{3,})\s*(sh|bash|zsh|shell)\s*$/;
const PROMPT = /^\s*\$\s+/;
/** A terminal's prompt for a continued line. Run as it is, it would write to a file. */
const CONTINUATION_PROMPT = /^\s*>(\s|$)/;
const PLAIN_EXPANSION = /\$\{[^}"'`$\\]*\}/y;
/** More lines than this is a script to read, not commands to run one by one. */
const MOST_COMMANDS = 4;
const LINK_DEFINITION = /^ {0,3}\[[^\]\n]+\]:\s/m;
/** A thematic break at the left edge, alone on its line: a message break, not a line to draw. */
const MESSAGE_BREAK = /^([-*_])(?:[ \t]*\1){2,}\s*$/;
/** The start of a message break still streaming in, held back so it never shows in the bubble above. */
const PARTIAL_BREAK = /^([-*_])(?:[ \t]*\1)?\s*$/;

export function replyBubbleParts(markdown: string, streaming = false): ReplyBubblePart[] {
	const whole: ReplyBubblePart[] = [{ kind: "text", text: markdown, start: 0 }];
	if (LINK_DEFINITION.test(markdown)) return whole;
	const parts: ReplyBubblePart[] = [];
	// The text part being gathered, as a span of the reply.
	let open: { start: number; end: number } | undefined;
	const close = () => {
		if (open) parts.push({ kind: "text", text: markdown.slice(open.start, open.end), start: open.start });
		open = undefined;
	};
	const gather = (start: number, end: number) => {
		open = { start: open?.start ?? start, end };
	};
	const blocks = topLevelBlocks(markdown);
	for (const [index, { start, end }] of blocks.entries()) {
		const block = markdown.slice(start, end);
		const lines = block.split("\n");
		if (MESSAGE_BREAK.test(block)) {
			close();
			continue;
		}
		if (streaming && index === blocks.length - 1 && PARTIAL_BREAK.test(block)) continue;
		if (TOP_FENCE.test(lines[0]!)) {
			close();
			parts.push({ kind: commandLines(block).length > 0 ? "command" : "code", text: block, start });
			continue;
		}
		const tableAt = lines.findIndex((line, index) => !/^\s/.test(line) && line.includes("|") && TABLE_DELIMITER.test(lines[index + 1] ?? "") && (lines[index + 1] ?? "").includes("-"));
		if (tableAt >= 0) {
			const tableStart = start + lines.slice(0, tableAt).join("\n").length + (tableAt > 0 ? 1 : 0);
			// A table can start right under a paragraph's last line; that paragraph stays text.
			if (tableAt > 0) gather(start, tableStart - 1);
			close();
			parts.push({ kind: "table", text: markdown.slice(tableStart, end), start: tableStart });
			continue;
		}
		const plain = !CONTINUES.test(block);
		const long = open !== undefined && open.end - open.start > LONG_PART;
		if (LEAD.test(block.trim()) || (plain && long)) close();
		gather(start, end);
	}
	close();
	return parts.length > 0 ? parts : whole;
}

/**
 * The commands in a shell block that holds nothing else: a few whole lines, one
 * command each. Empty for any other block, such as a script with comments,
 * continued lines or blank lines.
 */
export function commandLines(block: string): string[] {
	const lines = block.split("\n");
	if (!SHELL_FENCE.test(lines[0] ?? "") || !closesFence(lines)) return [];
	const commands = lines.slice(1, -1).map((line) => line.trim().replace(/^\$\s+/, ""));
	const whole = commands.every((line) => line !== "" && !line.startsWith("#") && !line.endsWith("\\") && !line.includes("<<"));
	return whole && commands.length <= MOST_COMMANDS ? commands : [];
}

/** What Run sends for a shell block: its text without `$` prompts, or "" when it may also hold output. */
export function commandToRun(body: string): string {
	const lines = body.split("\n");
	const aside = (line: string) => line.trim() === "" || line.trimStart().startsWith("#");
	const commands: string[] = [];
	const open: string[] = [];
	let last: LineEnd = "done";
	if (!PROMPT.test(lines.find((line) => !aside(line)) ?? "")) {
		for (const line of lines) {
			if (PROMPT.test(line) && (last === "unsure" || open.length === 0)) return "";
			if (last !== "unsure") last = lineEnd(line, open);
		}
		return body;
	}
	for (const line of lines) {
		const prompted = PROMPT.test(line);
		if (last === "done" ? !prompted && !aside(line) : last === "unsure" ? !aside(line) : CONTINUATION_PROMPT.test(line) || (prompted && open.length === 0)) return "";
		const command = last === "done" ? line.replace(PROMPT, "") : line;
		commands.push(command);
		if (last !== "unsure") last = lineEnd(command, open);
	}
	return commands.join("\n");
}

type LineEnd = "done" | "goes on" | "unsure";

/** Whether a command goes on after this line of it. `open` holds the quotes and parentheses open so far, and is updated. */
function lineEnd(line: string, open: string[]): LineEnd {
	for (let at = 0; at < line.length; at++) {
		const char = line[at]!;
		const inside = open.at(-1);
		if (inside === "'") {
			if (char === "'") open.pop();
		} else if (char === "\\") {
			if (at === line.length - 1) return "goes on";
			if (inside !== '"' && line[at + 2] === "#") return "unsure";
			at++;
		} else if (char === "`" || (inside !== '"' && (line.startsWith("<<", at) || line.startsWith("$'", at)))) {
			return "unsure";
		} else if (line.startsWith("${", at)) {
			PLAIN_EXPANSION.lastIndex = at;
			if (!PLAIN_EXPANSION.test(line)) return "unsure";
			at = PLAIN_EXPANSION.lastIndex - 1;
		} else if (line.startsWith("$(", at)) {
			open.push("(");
			at++;
		} else if (char === '"') {
			if (inside === '"') open.pop();
			else open.push(char);
		} else if (inside === '"') {
			continue;
		} else if (char === "'" || char === "(") {
			open.push(char);
		} else if (char === ")" && inside === "(") {
			open.pop();
		} else if (char === "#" && line[at - 1] === ")") {
			return "unsure";
		} else if (char === "#" && (at === 0 || /[\s;&|(<>]/.test(line[at - 1]!))) {
			break;
		}
	}
	return open.length > 0 ? "goes on" : "done";
}

/**
 * A code block's lines when they are few and whole, so each can be a card of its
 * own, as a file path is. Each keeps its indentation, which is part of the code
 * (YAML, Python). Empty for longer code, and for a block that never closes: both keep the code box.
 */
export function shortCodeLines(block: string): string[] {
	const lines = block.split("\n");
	if (!closesFence(lines)) return [];
	const code = lines.slice(1, -1);
	return code.length > 0 && code.length <= MOST_COMMANDS && code.every((line) => line.trim() !== "") ? code.map((line) => line.trimEnd()) : [];
}

/** Whether a fence line closes the fence that `open` began. */
function closes(line: string, open: string): boolean {
	const mark = FENCE.exec(line)?.[1];
	return mark !== undefined && mark[0] === open[0] && mark.length >= open.length && line.trim() === mark;
}

/** Whether a code block's last line closes the fence its first line opens. */
function closesFence(lines: string[]): boolean {
	const open = FENCE.exec(lines[0] ?? "")?.[1];
	return open !== undefined && lines.length >= 3 && closes(lines.at(-1)!, open);
}

/**
 * The reply's blocks, as spans of it: cut at blank lines outside code fences, and
 * before and after a code block at the left edge, so text straight under a
 * closing fence is a block of its own. A message break that starts a block is a
 * block of its own, even with text straight under it.
 */
function topLevelBlocks(markdown: string): Array<{ start: number; end: number }> {
	const blocks: Array<{ start: number; end: number }> = [];
	let current: { start: number; end: number } | undefined;
	const flush = () => {
		if (current) blocks.push(current);
		current = undefined;
	};
	let fence: { mark: string; top: boolean } | undefined;
	let at = 0;
	for (const line of markdown.split("\n")) {
		const start = at;
		const end = at + line.length;
		at = end + 1;
		if (fence) {
			current = { start: current?.start ?? start, end };
			if (closes(line, fence.mark)) {
				if (fence.top) flush();
				fence = undefined;
			}
			continue;
		}
		const mark = FENCE.exec(line)?.[1];
		if (mark) {
			const top = TOP_FENCE.test(line);
			if (top) flush();
			fence = { mark, top };
		} else if (line.trim() === "") {
			flush();
			continue;
		} else if (!current && MESSAGE_BREAK.test(line)) {
			// Under text, the same line is that text's heading underline.
			blocks.push({ start, end });
			continue;
		}
		current = { start: current?.start ?? start, end };
	}
	flush();
	return blocks;
}
