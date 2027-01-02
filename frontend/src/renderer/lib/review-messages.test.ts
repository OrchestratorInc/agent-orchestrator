// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ReviewComment } from "../../../../packages/shared/review/review-comments";
import {
	formatInlineReviewCommentMessage,
	formatReviewSummaryMessage,
	reviewCommentsWorkerMessage,
	reviewCommentWorkerMessage,
	SEND_MESSAGE_MAX_BYTES,
	utf8Length,
} from "../../../../packages/shared/review/review-messages";

const PR_URL = "https://github.com/acme/repo/pull/3";
const block = { number: 3, webUrl: PR_URL };

const comment = (overrides: Partial<ReviewComment> = {}): ReviewComment => ({
	key: "comment:1",
	sentKey: "comment:1",
	kind: "comment",
	source: "provider",
	author: "coderabbitai[bot]",
	isBot: true,
	body: "Short note.",
	url: `${PR_URL}#issuecomment-1`,
	resolved: false,
	earlier: false,
	replies: [],
	delivered: false,
	...overrides,
});

/** A review bot's walkthrough: about 12 KB, as CodeRabbit's run on this repository's PRs. */
const walkthrough = ["## Walkthrough", "", ...Array.from({ length: 240 }, (_, index) => `- Row ${index}: the change moves the review list into shared code.`)].join("\n");

const hasLoneSurrogate = (text: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);

describe("utf8Length", () => {
	it("counts bytes as the daemon does", () => {
		expect(utf8Length("abc")).toBe(3);
		expect(utf8Length("é")).toBe(2);
		expect(utf8Length("…")).toBe(3);
		expect(utf8Length("🐇")).toBe(4);
	});
});

describe("worker messages without a limit, for chat and Cloud delivery", () => {
	it("sends a long walkthrough whole, as before the limit existed", () => {
		expect(reviewCommentWorkerMessage(comment({ body: walkthrough }), block)).toBe([
			"An external PR review from coderabbitai[bot] has feedback for your pull request. Address the actionable items, run relevant tests, commit the fixes, and push the branch.",
			"",
			"Review summary:",
			walkthrough,
			"",
			`Review URL: ${PR_URL}#issuecomment-1`,
		].join("\n"));
	});

	it("keeps every comment of a large batch, whole, and includes them all", () => {
		const many = Array.from({ length: 80 }, (_, index) => comment({ key: `c${index}`, sentKey: `c${index}`, author: `reviewer-${index}`, body: walkthrough, url: `${PR_URL}#issuecomment-${index}` }));
		const { text, included } = reviewCommentsWorkerMessage(block, many);

		expect(included).toEqual(many);
		expect(text.match(/^\d+\. @reviewer-\d+ · /gm)).toHaveLength(80);
		expect(text).not.toContain("Shortened");
		expect(text).not.toContain("more open comments");
	});

	it("leaves a long location as written", () => {
		const file = `${"d/".repeat(1950)}a.ts`;
		expect(formatInlineReviewCommentMessage({ body: "Rename this.", file, line: 3, reviewerId: "maya" })).toContain(`Location: ${file}:3\n`);
	});
});

describe("worker messages under the daemon's limit", () => {
	it.each([
		["fenced", "<!-->\n\n", "Keep this example:\n```html\n<!-- sample -->\n```"],
		["indented", "", "    <!-- sample -->\n    return 1"],
	])("keeps %s code after leading metadata for single sends and Send all", (_, prefix, visible) => {
		const body = `<!-- bot -->\n\n<!--\n${"x".repeat(4500)}\n-->\n\n${prefix}${visible}`;
		const summary = comment({ kind: "summary", body });
		const inline = comment({ kind: "inline", body, file: "a.html", url: `${PR_URL}#discussion_r1` });
		const batch = reviewCommentsWorkerMessage(block, [summary, inline], SEND_MESSAGE_MAX_BYTES);

		expect(batch.included).toEqual([summary, inline]);
		for (const entry of batch.included) {
			const single = reviewCommentWorkerMessage(entry, block, SEND_MESSAGE_MAX_BYTES);
			expect(single).toContain(visible);
			expect(single).not.toContain("<!-- bot -->");
			expect(batch.text).toContain(`${visible}\nURL: ${entry.url}`);
		}
		expect(reviewCommentWorkerMessage(summary, block)).toContain(body);
	});

	it("sends a comment that fits whole, with no note", () => {
		const message = reviewCommentWorkerMessage(comment(), block, SEND_MESSAGE_MAX_BYTES);

		expect(message).toContain("Review summary:\nShort note.\n\nReview URL: ");
		expect(message).not.toContain("Shortened");
	});

	it("cuts a bot's walkthrough to fit and points at its URL for the rest", () => {
		expect(utf8Length(walkthrough)).toBeGreaterThan(3 * SEND_MESSAGE_MAX_BYTES - 1000);

		const message = reviewCommentWorkerMessage(comment({ body: walkthrough }), block, SEND_MESSAGE_MAX_BYTES);

		expect(utf8Length(message)).toBeLessThanOrEqual(SEND_MESSAGE_MAX_BYTES);
		expect(utf8Length(message)).toBeGreaterThan(SEND_MESSAGE_MAX_BYTES - 200);
		expect(message).toContain("Review summary:\n## Walkthrough\n\n- Row 0:");
		expect(message).toContain("…\n[Shortened to fit the message limit. The URL below has the full comment.]");
		expect(message.endsWith(`Review URL: ${PR_URL}#issuecomment-1`)).toBe(true);
	});

	it("keeps an inline comment's location, link and closing line when its body is cut", () => {
		const message = formatInlineReviewCommentMessage({ body: walkthrough, file: "src/a.ts", line: 3, reviewerId: "maya", url: `${PR_URL}#discussion_r1` }, SEND_MESSAGE_MAX_BYTES);

		expect(utf8Length(message)).toBeLessThanOrEqual(SEND_MESSAGE_MAX_BYTES);
		expect(message).toContain("Location: src/a.ts:3");
		expect(message).toContain(`Comment URL: ${PR_URL}#discussion_r1`);
		expect(message).toContain("You should not need to re-fetch review data");
	});

	it("cuts between characters, counting multibyte text in bytes", () => {
		const body = "評価🐇".repeat(2000);
		const message = formatReviewSummaryMessage({ body, reviewerId: "coderabbitai", source: "external", url: `${PR_URL}#pullrequestreview-1` }, SEND_MESSAGE_MAX_BYTES);

		expect(utf8Length(message)).toBeLessThanOrEqual(SEND_MESSAGE_MAX_BYTES);
		expect(hasLoneSurrogate(message)).toBe(false);
		expect(message).toContain("Shortened");
	});

	it("says the comment was shortened without promising a link when there is none", () => {
		const message = formatReviewSummaryMessage({ body: walkthrough, reviewerId: "codex", source: "agent" }, SEND_MESSAGE_MAX_BYTES);

		expect(utf8Length(message)).toBeLessThanOrEqual(SEND_MESSAGE_MAX_BYTES);
		expect(message.endsWith("…\n[Shortened to fit the message limit.]")).toBe(true);
	});

	it("bounds an absurdly long location, reviewer or URL so the message still fits", () => {
		const file = `${"d/".repeat(1950)}a.ts`;
		const inline = formatInlineReviewCommentMessage({ body: "Rename this.", file, line: 3, reviewerId: "r".repeat(5000), url: `${PR_URL}#${"x".repeat(5000)}` }, SEND_MESSAGE_MAX_BYTES);
		const summary = formatReviewSummaryMessage({ body: walkthrough, reviewerId: "r".repeat(5000), source: "external", url: `${PR_URL}#${"x".repeat(5000)}` }, SEND_MESSAGE_MAX_BYTES);

		expect(utf8Length(inline)).toBeLessThanOrEqual(SEND_MESSAGE_MAX_BYTES);
		expect(inline).toContain("Comment:\nRename this.");
		expect(inline).toMatch(/Location: (d\/)+d?…\n/);
		expect(utf8Length(summary)).toBeLessThanOrEqual(SEND_MESSAGE_MAX_BYTES);
		expect(summary).toContain("Review summary:\n## Walkthrough");
	});

	it("keeps a batch with long locations and a long PR URL under the limit", () => {
		const longPR = { number: 3, webUrl: `${PR_URL}?${"q".repeat(6000)}` };
		const many = Array.from({ length: 12 }, (_, index) => comment({ key: `c${index}`, sentKey: `c${index}`, kind: "inline", file: `${"d/".repeat(1950)}${index}.ts`, url: `${PR_URL}#${"x".repeat(3000)}` }));

		expect(utf8Length(reviewCommentsWorkerMessage(longPR, many, SEND_MESSAGE_MAX_BYTES).text)).toBeLessThanOrEqual(SEND_MESSAGE_MAX_BYTES);
		expect(utf8Length(reviewCommentsWorkerMessage(longPR, [], SEND_MESSAGE_MAX_BYTES).text)).toBeLessThanOrEqual(SEND_MESSAGE_MAX_BYTES);
	});

	it("sends a batch that fits unchanged", () => {
		const batch = [comment(), comment({ key: "comment:2", author: "maya", body: "Update the docs." })];
		const { text: message, included } = reviewCommentsWorkerMessage(block, batch, SEND_MESSAGE_MAX_BYTES);

		expect(included).toEqual(batch);
		expect(message).toBe([
			"Pull request #3 has 2 open review comments. Address the actionable ones, run the relevant tests, commit the fixes, and push the branch.",
			"",
			"1. @coderabbitai[bot] · general PR comment",
			"Short note.",
			`URL: ${PR_URL}#issuecomment-1`,
			"",
			"2. @maya · general PR comment",
			"Update the docs.",
			`URL: ${PR_URL}#issuecomment-1`,
		].join("\n"));
	});

	it("keeps a batch's short comments whole and cuts only the long one", () => {
		const inline = comment({ key: "thread:t1", kind: "inline", author: "maya", isBot: false, body: "Rename this helper.", file: "src/a.ts", line: 3, url: `${PR_URL}#discussion_r1` });
		const { text: message, included } = reviewCommentsWorkerMessage(block, [comment({ body: walkthrough }), inline], SEND_MESSAGE_MAX_BYTES);

		expect(included).toHaveLength(2);
		expect(utf8Length(message)).toBeLessThanOrEqual(SEND_MESSAGE_MAX_BYTES);
		expect(message).toContain("2. @maya · src/a.ts:3\nRename this helper.\nURL: ");
		expect(message).toContain("…\n[Shortened to fit the message limit. The URL below has the full comment.]\nURL: ");
		expect(message).not.toContain("more open");
	});

	it("never includes a comment without a link as a bare note; it leaves it for the next Send all", () => {
		const unlinked = Array.from({ length: 7 }, (_, index) => comment({
			key: `t${index}`, sentKey: `t${index}`, kind: "inline", author: "maya", isBot: false, url: undefined,
			file: `${"f".repeat(509)}-${index}`, body: `Entry ${index} asks for this exact change. ${walkthrough}`,
		}));
		const { text, included } = reviewCommentsWorkerMessage(block, unlinked, SEND_MESSAGE_MAX_BYTES);

		expect(utf8Length(text)).toBeLessThanOrEqual(SEND_MESSAGE_MAX_BYTES);
		expect(included.length).toBeGreaterThan(0);
		expect(included.length).toBeLessThan(7);
		for (const [index] of included.entries()) expect(text).toContain(`Entry ${index} asks for this exact change.`);
		expect(text).toContain(`…and ${7 - included.length} more open comment`);
		expect(text).not.toMatch(/· f+-\d\n\[Shortened/);
	});

	it("leaves the last comments of a very large batch to the PR link, and out of what it includes", () => {
		const many = Array.from({ length: 80 }, (_, index) => comment({ key: `c${index}`, sentKey: `c${index}`, author: `reviewer-${index}`, body: walkthrough, url: `${PR_URL}#issuecomment-${index}` }));
		const { text: message, included } = reviewCommentsWorkerMessage(block, many, SEND_MESSAGE_MAX_BYTES);
		const listed = [...message.matchAll(/^\d+\. @(reviewer-\d+) · /gm)].map((match) => match[1]);

		// Only the comments the message lists are included, in order; the rest stay unsent.
		expect(included.length).toBeGreaterThan(0);
		expect(included.length).toBeLessThan(80);
		expect(included).toEqual(many.slice(0, included.length));
		expect(listed).toEqual(included.map((item) => item.author));
		expect(message).toContain(`…and ${80 - included.length} more open comments`);

		expect(utf8Length(message)).toBeLessThanOrEqual(SEND_MESSAGE_MAX_BYTES);
		expect(message.startsWith("Pull request #3 has 80 open review comments.")).toBe(true);
		expect(message).toContain("1. @reviewer-0 · general PR comment");
		expect(message).toMatch(new RegExp(`…and \\d+ more open comments, left out to fit the message limit\\. Read them on the pull request: ${PR_URL.replace(/[.]/g, "\\.")}$`));
	});
});
