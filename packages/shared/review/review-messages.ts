import type { ReviewComment, ReviewPRBlock } from "./review-comments";

/**
 * What the worker receives when a review comment is sent to it, by hand or
 * all of a PR's open ones at once. The desktop's Reviews tab and the phone's
 * PR page send these same words.
 */

/**
 * The longest message the daemon's POST /sessions/{id}/send takes, in UTF-8
 * bytes (maxMessageLen in backend/internal/httpd/controllers/sessions.go). A
 * review bot's walkthrough alone is often two or three times this. Callers
 * that deliver through /send pass it as `maxBytes`, and a longer comment is
 * cut with a pointer to its URL; chat and Cloud delivery take no limit and
 * pass nothing, so their messages are sent whole.
 */
export const SEND_MESSAGE_MAX_BYTES = 4096;

/**
 * Under a limit, the most one name, file location or URL may take, so the
 * fixed lines of a message always leave room for its comment and its
 * shortening note. Real values are far shorter and pass unchanged.
 */
const NAME_MAX_BYTES = 200;
const LOCATION_MAX_BYTES = 600;
const URL_MAX_BYTES = 1000;

/**
 * In a cut Send all batch, the least of its text a comment without a URL must
 * keep (or all of it, when shorter): with no link to the rest, a heading and
 * a shortening note alone tell the worker nothing, so such a comment is left
 * out for the next Send all instead.
 */
const UNLINKED_BODY_MIN_BYTES = 64;

/** Control characters would garble the agent's terminal; provider text is otherwise sent as written. */
export function sanitizeWorkerMessagePart(value: string): string {
	return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

function workerReviewBody(body: string, maxBytes: number | undefined): string {
	if (maxBytes === undefined) return sanitizeWorkerMessagePart(body.trim());
	let text = sanitizeWorkerMessagePart(body.trimEnd());
	while (true) {
		text = text.replace(/^(?:[ \t]*(?:\r\n?|\n))+/, "");
		if (!/^ {0,3}<!--/.test(text)) break;
		const end = text.indexOf("-->");
		if (end === -1) break;
		text = text.slice(end + 3);
	}
	return text;
}

/** A name, location or URL capped under a limit; as written without one. */
const capPart = (text: string, cap: number, maxBytes: number | undefined) => maxBytes === undefined ? text : boundPart(text, cap);

/** One comment as the worker reads it: who, where, what, and a link back. Cut to `maxBytes` when given. */
export function reviewCommentWorkerMessage(comment: ReviewComment, block: Pick<ReviewPRBlock, "number" | "webUrl">, maxBytes?: number): string {
	const reviewerId = comment.source === "orchestrator" ? comment.harness || "reviewer" : comment.author;
	if (comment.kind === "inline") {
		return formatInlineReviewCommentMessage({ body: comment.body, file: comment.file, line: comment.line, reviewerId, url: comment.url }, maxBytes);
	}
	return formatReviewSummaryMessage({
		body: comment.body,
		pullRequestUrl: block.webUrl,
		reviewerId,
		source: comment.source === "orchestrator" ? "agent" : "external",
		url: comment.url,
	}, maxBytes);
}

/** A Send all message and the comments it carries, the ones to mark sent once it is delivered. */
export type ReviewCommentsWorkerMessage = { text: string; included: readonly ReviewComment[] };

/**
 * A PR's open comments in one message, so the worker takes them as one round.
 * Without `maxBytes` every comment goes whole. Over a limit, the room left
 * beside the fixed lines is shared out: short comments stay whole and the long
 * ones are cut to an equal share. When there are too many comments for even
 * that, the last ones are left out (the message says how many, with the PR
 * link) and are not in `included`, so they stay unsent for the next Send all.
 */
export function reviewCommentsWorkerMessage(block: Pick<ReviewPRBlock, "number" | "webUrl">, comments: readonly ReviewComment[], maxBytes?: number): ReviewCommentsWorkerMessage {
	const header = `Pull request #${block.number} has ${comments.length} open review ${comments.length === 1 ? "comment" : "comments"}. Address the actionable ones, run the relevant tests, commit the fixes, and push the branch.`;
	const entries = comments.map((comment, index) => {
		const reviewer = capPart(sanitizeWorkerMessagePart(comment.source === "orchestrator" ? `Orchestrator review (${comment.harness || "reviewer"})` : `@${comment.author}`), NAME_MAX_BYTES, maxBytes);
		const location = comment.file ? capPart(sanitizeWorkerMessagePart(`${comment.file}${comment.line ? `:${comment.line}` : ""}`), LOCATION_MAX_BYTES, maxBytes) : comment.kind === "summary" ? "review summary" : "general PR comment";
		return {
			head: `${index + 1}. ${reviewer} · ${location}`,
			body: workerReviewBody(comment.body, maxBytes) || "No comment body provided.",
			url: comment.url ? `URL: ${capPart(sanitizeWorkerMessagePart(comment.url), URL_MAX_BYTES, maxBytes)}` : "",
		};
	});
	const prUrl = capPart(sanitizeWorkerMessagePart(block.webUrl.trim()), URL_MAX_BYTES, maxBytes);
	const render = (shown: typeof entries, bodies: readonly string[]) => {
		const lines = [header];
		shown.forEach((entry, index) => {
			lines.push("", entry.head, bodies[index] ?? "");
			if (entry.url) lines.push(entry.url);
		});
		const more = entries.length - shown.length;
		if (more > 0) lines.push("", `…and ${more} more open ${more === 1 ? "comment" : "comments"}, left out to fit the message limit. Read ${more === 1 ? "it" : "them"} on the pull request${prUrl ? `: ${prUrl}` : "."}`);
		return lines.join("\n");
	};
	if (maxBytes === undefined) return { text: render(entries, entries.map((entry) => entry.body)), included: comments };
	// Every comment first; one fewer each time the cut bodies do not fit, or
	// leave a comment with no link too little of its text to act on.
	for (let count = entries.length; count >= 0; count--) {
		const shown = entries.slice(0, count);
		const room = maxBytes - utf8Length(render(shown, shown.map(() => "")));
		const shares = shareRoom(shown.map((entry) => utf8Length(entry.body)), room);
		const fitted = shown.map((entry, index) => fitBody(entry.body, shares[index]!, Boolean(entry.url)));
		const readable = shown.every((entry, index) => entry.url || fitted[index]!.keptBytes >= Math.min(utf8Length(entry.body), UNLINKED_BODY_MIN_BYTES));
		const message = render(shown, fitted.map((body) => body.text));
		if (readable && utf8Length(message) <= maxBytes) return { text: message, included: comments.slice(0, count) };
	}
	return { text: render([], []), included: [] };
}

/** An inline comment for the worker; its body cut to fit `maxBytes` when given. */
export function formatInlineReviewCommentMessage(comment: { body?: string; file?: string; line?: number; reviewerId?: string; url?: string }, maxBytes?: number): string {
	const reviewer = capPart(sanitizeWorkerMessagePart(comment.reviewerId?.trim() || "unknown reviewer"), NAME_MAX_BYTES, maxBytes);
	const file = sanitizeWorkerMessagePart(comment.file?.trim() || "");
	const location = file ? capPart(`${file}${comment.line ? `:${comment.line}` : ""}`, LOCATION_MAX_BYTES, maxBytes) : "general PR comment";
	const body = workerReviewBody(comment.body ?? "", maxBytes) || "No comment body provided.";
	const url = capPart(sanitizeWorkerMessagePart(comment.url?.trim() || ""), URL_MAX_BYTES, maxBytes);
	const build = (text: string) => {
		const lines = [
			`A reviewer left an unresolved inline comment on your PR. Address it, commit the fix, and push the branch to GitHub.`,
			"",
			`Reviewer: @${reviewer}`,
			`Location: ${location}`,
			"",
			"Comment:",
			text,
		];
		if (url) {
			lines.push("", `Comment URL: ${url}`);
		}
		lines.push("", "You should not need to re-fetch review data unless you need additional context beyond what Orchestrator has provided here.");
		return lines.join("\n");
	};
	if (maxBytes === undefined) return build(body);
	return build(fitText(body, maxBytes - utf8Length(build("")), Boolean(url)));
}

/** A review summary for the worker; its body cut to fit `maxBytes` when given. */
export function formatReviewSummaryMessage(summary: { body: string; pullRequestUrl?: string; reviewerId: string; source: "agent" | "external"; url?: string | null }, maxBytes?: number): string {
	const reviewer = capPart(sanitizeWorkerMessagePart(summary.reviewerId.trim() || "reviewer"), NAME_MAX_BYTES, maxBytes);
	const body = workerReviewBody(summary.body, maxBytes);
	const url = capPart(sanitizeWorkerMessagePart((summary.url || summary.pullRequestUrl || "").trim()), URL_MAX_BYTES, maxBytes);
	const source = summary.source === "agent" ? "Orchestrator review" : "external PR review";
	const build = (text: string) => {
		const lines = [
			`An ${source} from ${reviewer} has feedback for your pull request. Address the actionable items, run relevant tests, commit the fixes, and push the branch.`,
			"",
			"Review summary:",
			text,
		];
		if (url) lines.push("", `Review URL: ${url}`);
		return lines.join("\n");
	};
	if (maxBytes === undefined) return build(body);
	return build(fitText(body, maxBytes - utf8Length(build("")), Boolean(url)));
}

/** Bytes as the daemon counts them: the text's UTF-8 length. */
export function utf8Length(text: string): number {
	let bytes = 0;
	for (const char of text) {
		const code = char.codePointAt(0)!;
		bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
	}
	return bytes;
}

const ellipsis = "…\n";
const shortenedNote = (hasUrl: boolean) => hasUrl
	? "[Shortened to fit the message limit. The URL below has the full comment.]"
	: "[Shortened to fit the message limit.]";

/**
 * The text whole when it fits in maxBytes, otherwise its start (cut at a word
 * when one ends near the cut) and a note saying it was shortened. Only the
 * note when no text fits beside it, so the result can run over a share too
 * small for the note; the caller checks the whole message.
 */
function fitText(text: string, maxBytes: number, hasUrl: boolean): string {
	return fitBody(text, maxBytes, hasUrl).text;
}

/** fitText, and how many bytes of the original text it kept. */
function fitBody(text: string, maxBytes: number, hasUrl: boolean): { text: string; keptBytes: number } {
	const bytes = utf8Length(text);
	if (bytes <= maxBytes) return { text, keptBytes: bytes };
	const note = shortenedNote(hasUrl);
	const start = cutToBytes(text, maxBytes - utf8Length(note) - utf8Length(ellipsis));
	return start ? { text: `${start}${ellipsis}${note}`, keptBytes: utf8Length(start) } : { text: note, keptBytes: 0 };
}

/** A name, location or URL as written, or its start and "…" when it is longer than maxBytes. */
function boundPart(text: string, maxBytes: number): string {
	if (utf8Length(text) <= maxBytes) return text;
	let bytes = 0;
	let end = 0;
	for (const char of text) {
		const size = utf8Length(char);
		if (bytes + size > maxBytes - utf8Length("…")) break;
		bytes += size;
		end += char.length;
	}
	return `${text.slice(0, end)}…`;
}

/** The longest start of the text within maxBytes, ending between characters, and at a word when one ends in its last fifth. */
function cutToBytes(text: string, maxBytes: number): string {
	let bytes = 0;
	let end = 0;
	for (const char of text) {
		const size = utf8Length(char);
		if (bytes + size > maxBytes) break;
		bytes += size;
		end += char.length;
	}
	const cut = text.slice(0, end);
	const lastSpace = cut.search(/\s\S*$/);
	return (lastSpace > cut.length * 0.8 ? cut.slice(0, lastSpace) : cut).trimEnd();
}

/**
 * Room split between texts of the given sizes: smallest first, each takes what
 * it needs up to an equal share of what is left, so only the long ones are cut.
 */
function shareRoom(sizes: readonly number[], room: number): number[] {
	const shares = sizes.map(() => 0);
	let left = Math.max(0, room);
	const order = sizes.map((_, index) => index).sort((a, b) => sizes[a]! - sizes[b]!);
	order.forEach((index, rank) => {
		const share = Math.min(sizes[index]!, Math.floor(left / (order.length - rank)));
		shares[index] = share;
		left -= share;
	});
	return shares;
}

/**
 * What a reply to a review or top-level comment opens with: its first
 * paragraph quoted (cut at a word past 240 characters) and an @mention, as the
 * PR tab's Reply writes it, so the reply nests under it on the provider.
 */
export function replyQuote(author: string, body: string): string {
	let excerpt = body.trim().split(/\n\s*\n/)[0] ?? "";
	if (excerpt.length > 240) {
		const space = excerpt.lastIndexOf(" ", 240);
		excerpt = excerpt.slice(0, space > 0 ? space : 240);
	}
	const quoted = excerpt.split("\n").map((line) => `> ${line}`.trimEnd()).join("\n");
	return `${quoted}\n\n@${author} `;
}
