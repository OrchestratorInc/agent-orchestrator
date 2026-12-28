import { SHARED_FEEDBACK_HEADING } from "../../shared/artifact-comment-batch";
import { sanitizeWorkerMessagePart } from "../../../../packages/shared/review/review-messages";

// Shared with the phone, which sends review comments to the worker in the same words.
export { sanitizeWorkerMessagePart };

/** Quotes a comment as markdown for the chat: who, where, and what they wrote. quotesComment finds it by its first line. */
export function quoteForChat(author: string, body: string, where: string, url?: string): string {
	const head = `**@${sanitizeWorkerMessagePart(author)}** ${sanitizeWorkerMessagePart(where)}${url ? ` (${sanitizeWorkerMessagePart(url)})` : ""}:`;
	return [head, ...sanitizeWorkerMessagePart(body.trim()).split("\n")].map((line) => `> ${line}`).join("\n");
}

/** Whether a message holds what others wrote: the first line of a quoteForChat quote, or comments from a file's published link. */
export function quotesComment(text: string): boolean {
	return /^[ \t]*>[ \t]*\*\*@.*?\*\*/m.test(text) || text.includes(SHARED_FEEDBACK_HEADING);
}
