/**
 * The daemon's PR watch messages, and the pieces every reader of its PR
 * messages shares. A watch reports through the same events as AO's own PR
 * updates, so desktop and phone draw both as one line.
 */
import type { PullRequestAutomation, PullRequestRef, PullRequestState } from "./pull-request-automation";

// `PR #12 "title" (source → target)`, as lifecycle's prIdentity writes it.
const PR_IDENTITY = /PR #(\d+)(?: ("(?:[^"\\\n]|\\.)*"))?(?: \([^\n]*? → [^\n]*?\))?/;
// A GitHub or GitLab login, or the daemon's stand-in. Never markup: the desktop interpolates it into a translation.
export const LOGIN = String.raw`[\w.-]+(?:\[bot\])?|unknown reviewer`;
// The forge time lifecycle ends a nudge's first line with, in providerEventTime's
// UTC RFC 3339. AO writes it after the PR identity, whose title is quoted and
// whose branch names hold no spaces, so a title cannot end the line with one.
const EVENT_TIME = String.raw`(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\.$`;

export function firstLineTime(text: string, lead: string): string | undefined {
	return new RegExp(String.raw` ${lead} ${EVENT_TIME}`).exec(text.split("\n", 1)[0]!)?.[1];
}

/** The pull request a message's first line names, or the one `url` links when that line says only "your PR". */
export function pullRequestRef(text: string, url?: string): PullRequestRef | undefined {
	const line = text.split("\n", 1)[0]!;
	const match = PR_IDENTITY.exec(line);
	if (!match) {
		if (!/\byour PR\b/.test(line)) return undefined;
		const number = /\/(?:pull|merge_requests)\/(\d+)(?:[/?#]|$)/.exec(url ?? "")?.[1];
		return number ? { number: Number(number), url } : undefined;
	}
	let title: string | undefined;
	if (match[2]) {
		try {
			title = JSON.parse(match[2]) as string;
		} catch {
			title = match[2].slice(1, -1);
		}
	}
	return { number: Number(match[1]), title, url };
}

const WATCH = /^PR watch fired \([a-z_]+\): ([^\n]+)/;
const NOTE = "\nYour note: ";
// A watch that joined a normal update, on its own line at the end of it.
const JOINED_WATCH = /\nPR watch sub_\w+ \([a-z_]+\)(?: — )?/g;
const LEADS = [
	"Resolve the merge conflict first and push the fix, then address the items below.\n\n",
	"Follow-up: the CI failure sent during your previous turn was not pushed and CI is still failing.\n\n",
];

const STATES: readonly (readonly [RegExp, PullRequestState])[] = [
	[/^(?:All \d+ CI checks|CI|CI checks) passed on PR\.$/, "ciPassed"],
	[/^No CI checks ran on PR\b/, "noChecks"],
	[/^PR was approved(?: by .+)?\.$/, "approved"],
	[/^PR is ready to merge\b/, "readyToMerge"],
	[/^New commits were pushed to PR\b/, "newCommits"],
	[/^PR was merged\b/, "merged"],
	[/^PR was closed without merging\b/, "closed"],
	[/^PR now points to\b/, "superseded"],
];

function logins(list: string | undefined): string[] {
	return (list ?? "").split(", ").filter((name) => new RegExp(`^(?:${LOGIN})$`).test(name));
}

function readWatch(text: string): PullRequestAutomation | null {
	const summary = WATCH.exec(text)?.[1];
	if (!summary) return null;
	const pr = pullRequestRef(text, /\nPR: (\S+)/.exec(text)?.[1]);
	if (!pr) return null;
	const noteAt = text.indexOf(NOTE);
	const note = noteAt < 0 ? "" : text.slice(noteAt + NOTE.length).trim();
	const own = { watch: true as const, ...(note ? { notes: [note] } : {}) };
	// The title is the author's, so it leaves the sentence before the sentence is read.
	const said = summary.replace(PR_IDENTITY, "PR").replace("your PR", "PR").trim();
	const failed = /^CI failed on PR: (.+?)(?: \(\+(\d+) more\))?\.$/.exec(said);
	if (failed) {
		const checks = failed[1]!.split(/, (?![^()]*\))/).map((name) => ({ name }));
		return { kind: "ciFailing", pr, checks, ...(failed[2] ? { unlisted: Number(failed[2]) } : {}), ...own };
	}
	const unnamed = /^(?:(\d+) CI check\(s\)|CI checks) failed on PR\.$/.exec(said);
	if (unnamed) return { kind: "ciFailing", pr, checks: [], ...(unnamed[1] ? { unlisted: Number(unnamed[1]) } : {}), ...own };
	const review = /^Changes (?:were )?requested on PR(?: by (.+))?\.$/.exec(said);
	if (review) return { kind: "changesRequested", pr, authors: logins(review[1]), body: "", ...own };
	const comments = /^(\d+) new comment\(s\) on PR(?: from (.+))?\.$/.exec(said);
	if (comments) return { kind: "reviewComments", pr, comments: [], unread: { count: Number(comments[1]), authors: logins(comments[2]) }, ...own };
	if (said === "PR has merge conflicts.") return { kind: "mergeConflict", pr, ...own };
	const state = STATES.find(([pattern]) => pattern.test(said))?.[1];
	if (!state) return null;
	const authors = state === "approved" ? logins(/ by (.+)\.$/.exec(said)?.[1]) : [];
	return { kind: "pullRequestUpdate", pr, state, ...(authors.length > 0 ? { authors } : {}), ...own };
}

const DISCUSSION = new RegExp(String.raw`^A (review )?comment from @(${LOGIN}) is on `);
const DISCUSSION_CLOSING = "\n\nIf this asks for a code change, make it; otherwise reply on the PR.";

// A comment on the PR itself, or a review that only comments: both name one author and carry one body.
function readDiscussion(text: string): PullRequestAutomation | null {
	const match = DISCUSSION.exec(text);
	const closing = text.lastIndexOf(DISCUSSION_CLOSING);
	const heading = match?.[1] ? "\n\nReview body:\n" : "\n\nComment:\n";
	const bodyAt = text.indexOf(heading);
	if (!match || bodyAt < 0 || closing < bodyAt) return null;
	let body = text.slice(bodyAt + heading.length, closing).replace(/\nReview ID: [^\n]*$/, "");
	const url = /\n\n(?:Comment|Review) URL: (\S+)$/.exec(body);
	if (url) body = body.slice(0, url.index);
	const pr = pullRequestRef(text, /\nPR: (\S+)\s*$/.exec(text)?.[1] ?? url?.[1]?.replace(/#.*$/, ""));
	if (!pr) return null;
	const at = firstLineTime(text, match[1] ? "Submitted at" : "Posted at");
	return { kind: "reviewComments", pr, comments: [{ author: match[2]!, body: body.trim() }], ...(at ? { at } : {}) };
}

/**
 * Any PR message the daemon writes, read with `readUpdate` for the updates each
 * app reads itself: a watch's own message, or an update with the notes of the
 * watches that joined it.
 */
export function readPullRequestMessage(raw: string, readUpdate: (text: string) => PullRequestAutomation | null): PullRequestAutomation | null {
	const watch = readWatch(raw);
	if (watch) return watch;
	const text = LEADS.reduce((rest, lead) => (rest.startsWith(lead) ? rest.slice(lead.length) : rest), raw);
	const read = (part: string) => readUpdate(part) ?? readDiscussion(part);
	// Text a reviewer wrote can hold a line like a joined watch's; the update before it is then incomplete and does not read.
	for (const joined of text.matchAll(JOINED_WATCH)) {
		const update = text.slice(0, joined.index);
		if (!/(?:\nPR: \S+|\.)$/.test(update.slice(-2048))) continue;
		const automation = read(update);
		if (!automation) continue;
		const notes = text.slice(joined.index).split(new RegExp(JOINED_WATCH.source)).map((note) => note.trim()).filter(Boolean);
		return notes.length > 0 ? { ...automation, notes } : automation;
	}
	return read(text);
}

/**
 * Which line a PR message belongs on: messages of one PR that came back to back
 * share a line when their keys match. A conflict, a state, and a CI failure or
 * comment that names nothing each keep their own line.
 */
export function pullRequestLineKey(automation: PullRequestAutomation): string {
	if (automation.kind === "pullRequestUpdate") return automation.state;
	if (automation.kind === "mergeConflict") return automation.kind;
	if (automation.kind === "ciFailing" && automation.checks.length === 0 && !automation.unlisted) return automation.kind;
	if (automation.kind === "reviewComments" && automation.unread?.authors.length === 0) return automation.kind;
	return "feedback";
}

/** What a line of PR messages adds up to beside its comments and checks. */
export function pullRequestLineFacts(line: readonly PullRequestAutomation[]) {
	const commented = line.some((entry) => entry.kind === "reviewComments" && entry.comments.length > 0);
	// A watch only counts the comments the updates beside it carry.
	const unread = commented ? undefined : line.findLast((entry) => entry.kind === "reviewComments" && entry.unread);
	const report = line.findLast((entry) => entry.kind === "ciFailing");
	return {
		unread: unread?.kind === "reviewComments" ? unread.unread : undefined,
		unlistedChecks: report?.kind === "ciFailing" ? report.unlisted ?? 0 : 0,
		reviewers: [...new Set(line.flatMap((entry) => (entry.kind === "changesRequested" ? entry.authors ?? (entry.author ? [entry.author] : []) : [])))],
		approvers: [...new Set(line.flatMap((entry) => (entry.kind === "pullRequestUpdate" ? entry.authors ?? [] : [])))],
		notes: [...new Set(line.flatMap((entry) => entry.notes ?? []))],
	};
}
