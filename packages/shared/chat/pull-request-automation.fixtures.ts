/**
 * AO messages as lifecycle writes them, shared by the desktop and mobile parser
 * tests so both clients read the same text the same way.
 */

export const REVIEW_WITH_COMMENTS_URL = "https://github.com/o/r/pull/6974";

/** A changes-requested review sent together with its inline comment. */
export const REVIEW_WITH_COMMENTS = [
	'The following 1 unresolved review comment(s) are on PR #6974 "feat: link this computer" as of just now. You should not need to re-fetch this data unless you need additional context.',
	"",
	"Changes-requested review from @whoisasx, submitted at 2026-11-16T07:54:41Z:",
	"> The migration IDs collide with shipped migrations.",
	"   Review URL: https://github.com/o/r/pull/6974#pullrequestreview-1",
	"   Review ID: PRR_1",
	"",
	"1. frontend/src/ThisComputerAccess.tsx:97 (@illegalcall):",
	"A failed turn-on does not undo what it started.",
	"   https://github.com/o/r/pull/6974#discussion_r1",
	"   Thread ID: PRRT_1",
	"",
	"Address each comment and push fixes. Use the thread ID to resolve each thread directly after pushing when available. You should not need to re-fetch review data unless you need additional context beyond what is provided here. 1 unresolved review thread(s) are open on this PR. Address all of them, push once, and if you request a re-review, request it once, after every thread is handled.",
	`PR: ${REVIEW_WITH_COMMENTS_URL}`,
].join("\n");

/**
 * A review body holding text shaped like another review's header and like a
 * numbered comment, quoted as lifecycle writes it. Both stay part of the body.
 */
export const REVIEW_BODY_WITH_LOOKALIKES = REVIEW_WITH_COMMENTS.replace(
	"> The migration IDs collide with shipped migrations.",
	["> Intro", "> Changes-requested review from @alice:", "> example", ">", "> 1. x.go:1 (@eve):", "> more"].join("\n"),
);

/** What both clients read as the review in REVIEW_BODY_WITH_LOOKALIKES. */
export const REVIEW_BODY_WITH_LOOKALIKES_READ = [{
	author: "whoisasx",
	body: "Intro\nChanges-requested review from @alice:\nexample\n\n1. x.go:1 (@eve):\nmore",
	at: "2026-11-16T07:54:41Z",
	url: "https://github.com/o/r/pull/6974#pullrequestreview-1",
}] as const;

/** What both clients read from REVIEW_WITH_COMMENTS. */
export const REVIEW_WITH_COMMENTS_READ = {
	kind: "reviewComments",
	pr: { number: 6974, title: "feat: link this computer", url: REVIEW_WITH_COMMENTS_URL },
	comments: [{ path: "frontend/src/ThisComputerAccess.tsx", line: 97, author: "illegalcall", body: "A failed turn-on does not undo what it started." }],
	reviews: [{ author: "whoisasx", body: "The migration IDs collide with shipped migrations.", at: "2026-11-16T07:54:41Z", url: "https://github.com/o/r/pull/6974#pullrequestreview-1" }],
} as const;
