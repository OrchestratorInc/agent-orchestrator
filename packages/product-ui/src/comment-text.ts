/**
 * A review comment's preview text, shared by the desktop's Reviews tab and the
 * phone's PR page (which imports this file directly, so it stays free of React
 * and the DOM).
 */

/**
 * A comment's words line by line, as plain text: HTML comments and tags,
 * heading, list and quote markers, and emphasis go; rules and code fences are
 * not lines of words.
 */
export function commentTextLines(body: string): string[] {
	return withoutDefinedFootnotes(body.replace(/<!--[\s\S]*?-->/g, ""))
		// Only tag-shaped spans outside inline code are HTML: `Map<string, number>`
		// and `a < b && c > d` are words to keep.
		.split(/(`[^`\n]*`)/)
		.map((part, index) => index % 2 === 1 ? part : part.replace(/<\/?[A-Za-z][\w-]*(?:\s[^<>]*)?\/?>/g, ""))
		.join("")
		.split("\n")
		.map((line) => {
			const raw = line.trim();
			// Fences and rules go before any marker is stripped, while they still look like
			// themselves: a suggestion block previews as its code, not as "suggestion".
			if (/^(?:```|~~~)/.test(raw) || /^(?:[-*_=]\s*){3,}$/.test(raw)) return "";
			// A GitHub alert's "> [!NOTE]" marker is its type, not its text.
			if (/^(?:>\s*)?\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/i.test(raw)) return "";
			return raw
				// A quoted line can carry its own heading or list marker ("> ## Reviews paused").
				.replace(/^(?:>\s*)+/, "")
				.replace(/^(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?)/, "")
				// Emphasis is stripped outside inline code only; `_` must sit at a word edge, so snake_case stays.
				.split(/(`[^`\n]*`)/)
				.map((part, index) => index % 2 === 1 ? part.slice(1, -1) : part
					.replace(/\*\*|__/g, "")
					.replace(/(^|[^\w])_([^_\n]+?)_(?!\w)/g, "$1$2")
					.replace(/`/g, ""))
				.join("")
				.replace(/\s+/g, " ")
				.trim();
		})
		.filter(Boolean);
}

const fenceOpening = /^ {0,3}(`{3,}|~{3,})/;
const fenceClosing = /^ {0,3}(`{3,}|~{3,})\s*$/;
const footnoteDefinition = /^ {0,3}\[\^([^[\]\s]+)\]:/;

/** Which lines are code: a fence closes only on its own character, at least as long, with nothing after it. */
function fencedLines(lines: string[]): boolean[] {
	let open = "";
	return lines.map((line) => {
		if (!open) {
			open = fenceOpening.exec(line)?.[1] ?? "";
			return Boolean(open);
		}
		const close = fenceClosing.exec(line)?.[1];
		if (close && close[0] === open[0] && close.length >= open.length) open = "";
		return true;
	});
}

/**
 * A footnote the comment defines is not part of its words: its "[^1]" marks and
 * "[^1]: …" definitions go, outside code. A reference with no definition is text.
 */
function withoutDefinedFootnotes(body: string): string {
	const lines = body.split("\n");
	const code = fencedLines(lines);
	const defined = new Set<string>();
	lines.forEach((line, index) => {
		const label = code[index] ? undefined : footnoteDefinition.exec(line)?.[1];
		if (label) defined.add(label.toLowerCase());
	});
	if (!defined.size) return body;
	let inDefinition = false;
	return lines.flatMap((line, index) => {
		if (code[index]) {
			inDefinition = false;
			return [line];
		}
		if (footnoteDefinition.test(line)) {
			inDefinition = true;
			return [];
		}
		// A definition runs on over blank lines and lines indented under it.
		if (inDefinition && (!line.trim() || /^(?: {4}|\t)/.test(line))) return [];
		inDefinition = false;
		return [outsideCodeSpans(line, (text) => text
			.split(/(\\?\[\^[^[\]\s]+\])/)
			.reduce((kept, part, at) => at % 2 === 1 && part[0] !== "\\" && defined.has(part.slice(2, -1).toLowerCase()) ? kept.trimEnd() : kept + part, ""))];
	}).join("\n");
}

/** Edits a line's text outside code spans, which close on a backtick run as long as the one that opened them. */
function outsideCodeSpans(line: string, edit: (text: string) => string): string {
	const parts = line.split(/(`+)/);
	let result = "";
	for (let index = 0; index < parts.length; index += 2) {
		result += edit(parts[index]!);
		const run = parts[index + 1];
		if (run === undefined) break;
		const close = parts.findIndex((part, at) => at > index + 1 && at % 2 === 1 && part === run);
		if (close < 0) {
			result += run;
			continue;
		}
		result += parts.slice(index + 1, close + 1).join("");
		index = close - 1;
	}
	return result;
}

/**
 * A review summary's one-line preview. The verdict already shows beside it, so a
 * body that opens by restating it ("## Changes requested", "Approved. The fix…")
 * previews from what comes after.
 */
export function summaryPreview(lines: string[], verdictLabels: string[]): string {
	const [first = "", ...rest] = lines;
	const labels = [...new Set(verdictLabels.map((label) => label.trim()).filter(Boolean))];
	for (const label of labels) {
		const lead = new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\s*[:.!—–-]\\s*|\\s*$)`, "i");
		if (!lead.test(first)) continue;
		const remainder = first.replace(lead, "").trim();
		if (remainder) return remainder.charAt(0).toUpperCase() + remainder.slice(1);
		return rest[0] ?? first;
	}
	return first;
}
