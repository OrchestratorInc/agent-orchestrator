/**
 * A long reply in a bubbles chat (a bot's) reads as several small bubbles, not
 * one tall one. This cuts a reply's markdown into the parts to draw, without
 * changing a character of it: joined back with blank lines, the parts are the reply.
 *
 * - A table is a part of its own, drawn as its own box.
 * - A code block is a part of its own, drawn as its own box: a short shell block
 *   as a card per command, a few lines of anything else as plain cards.
 * - A heading, or a line that is only bold ("**Top issues:**"), opens a new part
 *   and keeps what follows it.
 * - A part that has grown long ends at the next plain paragraph.
 *
 * Only top-level blocks are cut: a list keeps its items and what is indented
 * under them, and a code block is never cut inside. A reply whose links are defined
 * apart from their text (`[1]: https://…`) stays whole, since a part would lose them.
 */
export type ReplyBubblePart = { kind: "text" | "table" | "command" | "code"; text: string };

/** A text part past this many characters ends at the next plain paragraph. */
const LONG_PART = 700;

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const TABLE_DELIMITER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const LEAD = /^(#{1,6}\s+\S.*|\*\*[^*\n]+\*\*:?)$/;
/** A list item, a quote, or anything indented: it belongs to the block above it. */
const CONTINUES = /^(\s|[-*+]\s|\d+[.)]\s|>)/;
const SHELL_FENCE = /^ {0,3}(`{3,}|~{3,})\s*(sh|bash|zsh|shell)\s*$/;
/** More lines than this is a script to read, not commands to run one by one. */
const MOST_COMMANDS = 4;
const LINK_DEFINITION = /^ {0,3}\[[^\]\n]+\]:\s/m;

export function replyBubbleParts(markdown: string): ReplyBubblePart[] {
	if (LINK_DEFINITION.test(markdown)) return [{ kind: "text", text: markdown }];
	const parts: ReplyBubblePart[] = [];
	let open: string[] = [];
	const close = () => {
		if (open.length > 0) parts.push({ kind: "text", text: open.join("\n\n") });
		open = [];
	};
	for (const block of topLevelBlocks(markdown)) {
		const lines = block.split("\n");
		if (FENCE.test(lines[0]!)) {
			close();
			parts.push({ kind: commandLines(block).length > 0 ? "command" : "code", text: block });
			continue;
		}
		const tableAt = lines.findIndex((line, index) => !/^\s/.test(line) && line.includes("|") && TABLE_DELIMITER.test(lines[index + 1] ?? "") && (lines[index + 1] ?? "").includes("-"));
		if (tableAt >= 0) {
			// A table can start right under a paragraph's last line; that paragraph stays text.
			if (tableAt > 0) open.push(lines.slice(0, tableAt).join("\n"));
			close();
			parts.push({ kind: "table", text: lines.slice(tableAt).join("\n") });
			continue;
		}
		const plain = !CONTINUES.test(block);
		const long = open.join("\n\n").length > LONG_PART;
		if (LEAD.test(block.trim()) || (plain && long)) close();
		open.push(block);
	}
	close();
	return parts.length > 0 ? parts : [{ kind: "text", text: markdown }];
}

/**
 * The commands in a shell block that holds nothing else: a few whole lines, one
 * command each. Empty for any other block, such as a script with comments,
 * continued lines or blank lines.
 */
export function commandLines(block: string): string[] {
	const lines = block.split("\n");
	const open = SHELL_FENCE.exec(lines[0] ?? "");
	if (!open || lines.length < 3 || lines.at(-1)!.trim() !== open[1]) return [];
	const commands = lines.slice(1, -1).map((line) => line.trim().replace(/^\$\s+/, ""));
	const whole = commands.every((line) => line !== "" && !line.startsWith("#") && !line.endsWith("\\") && !line.includes("<<"));
	return whole && commands.length <= MOST_COMMANDS ? commands : [];
}

/**
 * A code block's lines when they are few and whole, so each can be a card of its
 * own, as a file path is. Empty for longer code, which keeps its code box.
 */
export function shortCodeLines(block: string): string[] {
	const lines = block.split("\n").slice(1, -1);
	return lines.length <= MOST_COMMANDS && lines.every((line) => line.trim() !== "") ? lines.map((line) => line.trim()) : [];
}

/** The reply's blocks, cut at blank lines outside code fences. */
function topLevelBlocks(markdown: string): string[] {
	const blocks: string[] = [];
	let current: string[] = [];
	let fence: string | undefined;
	for (const line of markdown.split("\n")) {
		const mark = FENCE.exec(line)?.[1];
		if (fence) {
			if (mark && mark[0] === fence[0] && mark.length >= fence.length && line.trim() === mark) fence = undefined;
		} else if (mark) {
			fence = mark;
		}
		if (!fence && line.trim() === "" && !mark) {
			if (current.length > 0) blocks.push(current.join("\n"));
			current = [];
		} else {
			current.push(line);
		}
	}
	if (current.length > 0) blocks.push(current.join("\n"));
	return blocks;
}
