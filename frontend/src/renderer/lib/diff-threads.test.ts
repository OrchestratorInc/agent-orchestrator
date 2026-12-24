// @vitest-environment node
import type { FileDiffMetadata } from "@pierre/diffs";
import { describe, expect, it } from "vitest";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import type { ReviewTarget } from "../hooks/useSessionWorkspaceFiles";
import { openThreads, shownCommit, threadExcerpt, threadLineShown, threadsForCommit, type PRThread } from "./diff-threads";

const thread = (over: Partial<PRThread> = {}): PRThread => ({
	id: "T1",
	path: "main.go",
	line: 12,
	resolved: false,
	comments: [{ id: "C1", author: "sample-reviewer-a", isBot: false, body: "why?", url: "https://github.com/o/r/pull/1#discussion_r1", createdAt: "2026-11-25T10:00:00Z" }],
	...over,
});
const pr = (over: Partial<SessionPRSummary> = {}) => ({ url: "https://github.com/o/r/pull/1", provider: "github", state: "open", headSha: "head", threads: [thread()], ...over }) as SessionPRSummary;
const target = (over: Partial<ReviewTarget>) => ({ branch: { kind: "checked_out" }, changes: { kind: "commits", shas: [] }, ...over }) as ReviewTarget;

describe("shownCommit", () => {
	it("is the checked-out head for all commits, and the commit itself for one", () => {
		expect(shownCommit(target({}), "head")).toBe("head");
		expect(shownCommit(target({ changes: { kind: "commits", shas: ["one"] } }), "head")).toBe("one");
	});

	it("has none for uncommitted text or a hand-picked set of commits", () => {
		for (const kind of ["uncommitted", "staged", "unstaged", "combined"] as const) expect(shownCommit(target({ changes: { kind } }), "head")).toBeUndefined();
		expect(shownCommit(target({ changes: { kind: "commits", shas: ["two", "one"] } }), "head")).toBeUndefined();
	});

	it("is the tip of another branch or PR, never this worktree's head", () => {
		expect(shownCommit(target({ branch: { kind: "pull_request", number: 2, url: "u", branch: "b", tipSha: "listed" }, view: { expectedTipSha: "tip" } }), "head")).toBe("tip");
		expect(shownCommit(target({ branch: { kind: "branch", name: "b", tipSha: "listed" } }), "head")).toBe("listed");
		expect(shownCommit(target({ branch: { kind: "branch", name: "b" } }), "head")).toBeUndefined();
	});
});

describe("threadsForCommit", () => {
	it("takes threads only from a PR whose head is the commit on screen", () => {
		expect(threadsForCommit([pr()], "head").map((entry) => entry.key)).toEqual(["https://github.com/o/r/pull/1#T1"]);
		expect(threadsForCommit([pr({ headSha: "older" })], "head")).toEqual([]);
		expect(threadsForCommit([pr()], undefined)).toEqual([]);
	});

	it("leaves out GitLab notes, whose line may be from an older push, and threads with no file or no comments", () => {
		expect(threadsForCommit([pr({ provider: "gitlab" })], "head")).toEqual([]);
		expect(threadsForCommit([pr({ threads: [thread({ path: undefined }), thread({ comments: [] })] })], "head")).toEqual([]);
	});
});

describe("openThreads", () => {
	it("lists unresolved threads of open and draft PRs, whatever their head", () => {
		const prs = [
			pr({ headSha: "older" }),
			pr({ url: "https://github.com/o/r/pull/2", state: "draft", threads: [thread({ id: "T2" }), thread({ id: "T3", resolved: true })] }),
			pr({ url: "https://github.com/o/r/pull/3", state: "merged", threads: [thread({ id: "T4" })] }),
		];
		expect(openThreads(prs).map((entry) => entry.thread.id)).toEqual(["T1", "T2"]);
	});
});

describe("threadLineShown", () => {
	// Old 10–14, new 10–15: two unchanged, one deleted, two added, two unchanged.
	const diff = { hunks: [{ additionStart: 10, additionCount: 6, deletionStart: 10, deletionCount: 5, hunkContent: [{ type: "context", lines: 2 }, { type: "change", deletions: 1, additions: 2 }, { type: "context", lines: 2 }] }] } as unknown as FileDiffMetadata;

	it("places a new-file comment anywhere in a shown hunk", () => {
		expect([9, 10, 13, 15, 16].map((line) => threadLineShown(thread({ line }), diff))).toEqual([false, true, true, true, false]);
	});

	it("places an old-file comment only on a line this diff deletes", () => {
		expect([11, 12, 13].map((line) => threadLineShown(thread({ line, side: "LEFT" }), diff))).toEqual([false, true, false]);
	});

	it("places nothing for an outdated thread, which has no line", () => {
		expect(threadLineShown(thread({ line: undefined }), diff)).toBe(false);
		expect(threadLineShown(thread({ line: 0 }), diff)).toBe(false);
	});
});

describe("threadExcerpt", () => {
	it("drops a bot's HTML comments, tags and images, keeping its words", () => {
		const body = "<!-- This is an auto-generated comment by CodeRabbit -->\n**<img src=\"x.svg\"> Minor** · _Quick win_\n\n![badge](b.png) Use `exec` from [internal/process](https://x.test).";
		expect(threadExcerpt(body)).toBe("Minor · Quick win Use exec from internal/process.");
	});

	it("drops an unclosed HTML comment and code block", () => {
		expect(threadExcerpt("Looks good <!-- fingerprint")).toBe("Looks good");
		expect(threadExcerpt("See ```go\nfmt.Println()")).toBe("See");
	});
});
