import { describe, expect, it } from "vitest";
import type { PRCheck, SessionPRSummary } from "./api";
import { mergeReadiness } from "./prMerge";
import { prChecksView, prDetailsState, prFileRoute, prFilesRoute, prHeaderMeta, prMergeLine, prSectionLabel, prStateActions } from "./prPageView";

const NOW = Date.parse("2026-12-16T12:00:00Z");

function pr(overrides: Partial<SessionPRSummary> = {}): SessionPRSummary {
	return {
		url: "https://github.com/o/r/pull/7",
		number: 7,
		title: "Add a thing",
		state: "open",
		provider: "github",
		repo: "o/r",
		author: "ana",
		headSha: "abc",
		sourceBranch: "feat/x",
		targetBranch: "main",
		additions: 12,
		deletions: 3,
		changedFiles: 4,
		ci: { state: "passing", failingChecks: [] },
		review: { decision: "none", hasUnresolvedHumanComments: false, unresolvedBy: [] },
		mergeability: { state: "mergeable", reasons: [] },
		createdAt: "2026-12-13T12:00:00Z",
		commitCount: 4,
		detailsObservedAt: "2026-12-16T11:00:00Z",
		updatedAt: "2026-12-16T11:00:00Z",
		...overrides,
	};
}

const check = (name: string, status: PRCheck["status"]): PRCheck => ({ name, status, url: `https://ci/${name}` });

describe("PR state actions", () => {
	it("offers desktop's state changes per state", () => {
		expect(prStateActions("open")).toEqual(["draft", "close"]);
		expect(prStateActions("draft")).toEqual(["ready", "close"]);
		expect(prStateActions("closed")).toEqual(["reopen"]);
		expect(prStateActions("merged")).toEqual([]);
	});
});

describe("PR header meta", () => {
	it("joins author, age, branches and commits", () => {
		expect(prHeaderMeta(pr(), NOW)).toEqual(["ana", "3d", "4 commits"]);
		expect(prHeaderMeta(pr({ commitCount: 1 }), NOW)).toEqual(["ana", "3d", "1 commit"]);
	});

	it("drops what it does not know", () => {
		expect(prHeaderMeta(pr({ author: "", createdAt: undefined, commitCount: undefined }), NOW)).toEqual([]);
	});
});

describe("PR checks view", () => {
	it("draws a bar and names only the failures when the list is complete", () => {
		const checks = [
			check("a", "failed"), check("b", "failed"), check("c", "cancelled"),
			check("d", "passed"), check("e", "passed"), check("f", "passed"), check("g", "passed"), check("h", "passed"),
			check("i", "skipped"), check("j", "skipped"),
		];
		const view = prChecksView(pr({ ci: { state: "failing", checks, failingChecks: [] } }));
		expect(view.bar).toEqual({ passed: 5, failed: 2, running: 0, other: 1, total: 8 });
		expect(view.note).toBe("5/8 passed");
		expect(view.named.map((c) => c.name)).toEqual(["a", "b", "c"]);
		expect(view.more).toBeUndefined();
		expect(view.failingOnly).toBe(false);
	});

	it("names at most eight and links the rest", () => {
		const checks = Array.from({ length: 11 }, (_, i) => check(`c${String(i).padStart(2, "0")}`, "failed"));
		const view = prChecksView(pr({ ci: { state: "failing", checks, failingChecks: [] } }));
		expect(view.named).toHaveLength(8);
		expect(view.more).toEqual({ count: 3, url: "https://github.com/o/r/pull/7/checks" });
	});

	it("keeps a cancelled check's share of the bar out of the green", () => {
		const view = prChecksView(pr({ ci: { state: "unknown", failingChecks: [], checks: [check("a", "passed"), check("b", "passed"), check("c", "cancelled")] } }));
		expect(view.bar).toEqual({ passed: 2, failed: 0, running: 0, other: 1, total: 3 });
	});

	it("counts running checks in the bar", () => {
		const view = prChecksView(pr({ ci: { state: "pending", checks: [check("a", "in_progress"), check("b", "queued"), check("c", "passed")], failingChecks: [] } }));
		expect(view.bar).toEqual({ passed: 1, failed: 0, running: 2, other: 0, total: 3 });
	});

	it("says only failures are listed when Cloud sends no full list", () => {
		const view = prChecksView(pr({ ci: { state: "failing", failingChecks: [{ name: "build", status: "failed" }] } }));
		expect(view.bar).toBeUndefined();
		expect(view.note).toBeUndefined();
		expect(view.failingOnly).toBe(true);
		expect(view.named.map((c) => c.name)).toEqual(["build"]);
	});

	it("has nothing to say when no checks are known", () => {
		const view = prChecksView(pr({ ci: { state: "unknown", failingChecks: [] } }));
		expect(view.bar).toBeUndefined();
		expect(view).toMatchObject({ named: [], failingOnly: false });
	});
});

describe("PR merge line", () => {
	const line = (p: SessionPRSummary) => prMergeLine(p, mergeReadiness(p, NOW));

	it("hides for merged and closed PRs, and while an open PR's mergeability is unknown", () => {
		expect(line(pr({ state: "merged" }))).toBeUndefined();
		expect(line(pr({ state: "closed" }))).toBeUndefined();
		expect(line(pr({ mergeability: { state: "unknown", reasons: [] } }))).toBeUndefined();
	});

	it("says Draft for a draft, whatever GitHub has worked out about merging it", () => {
		expect(line(pr({ state: "draft" }))).toEqual({ label: "Draft", tone: "muted" });
		expect(line(pr({ state: "draft", mergeability: { state: "unknown", reasons: [] } }))).toEqual({ label: "Draft", tone: "muted" });
	});

	it("reads queued, ready and blocked like desktop", () => {
		expect(line(pr({ mergeQueue: { state: "queued", position: 2 } }))).toEqual({ label: "Queued · #2", tone: "muted" });
		expect(line(pr())).toEqual({ label: "Ready to merge", tone: "green" });
		expect(line(pr({ ci: { state: "failing", failingChecks: [] } }))).toEqual({ label: "Checks failing", tone: "red" });
	});
});

describe("PR details state", () => {
	it("follows desktop's details status", () => {
		expect(prDetailsState(pr(), { cloud: false })).toBe("loaded");
		expect(prDetailsState(pr({ detailsObservedAt: undefined }), { cloud: false })).toBe("pending");
		expect(prDetailsState(pr({ detailsObservedAt: undefined }), { cloud: false, failed: true })).toBe("unavailable");
		expect(prDetailsState(pr({ detailsObservedAt: undefined }), { cloud: true })).toBe("unsupported");
		expect(prDetailsState(pr({ detailsObservedAt: undefined, provider: "gitlab" }), { cloud: false })).toBe("unsupported");
	});
});

describe("PR sections", () => {
	it("counts comments in the segment", () => {
		expect(prSectionLabel("overview", 3)).toBe("Overview");
		expect(prSectionLabel("comments", 3)).toBe("Comments 3");
		expect(prSectionLabel("comments", 0)).toBe("Comments");
	});
});

describe("PR file routes", () => {
	it("opens the Files screen pinned to the PR", () => {
		expect(prFilesRoute("s1", pr(), "dev")).toEqual({
			pathname: "/files/[sessionId]",
			params: { sessionId: "s1", hostId: "dev", title: "PR #7", pr: "7", prUrl: "https://github.com/o/r/pull/7", prBranch: "feat/x", changes: "commits" },
		});
	});

	it("opens a file's diff against the PR's base", () => {
		expect(prFileRoute("s1", pr(), "src/a.ts", "dev")).toMatchObject({ pathname: "/files/[sessionId]/file", params: { path: "src/a.ts", mode: "diff", pr: "7", prUrl: "https://github.com/o/r/pull/7", prBranch: "feat/x" } });
		expect(prFileRoute("s1", pr(), "src/a.ts", "dev", 12)).toMatchObject({ params: { mode: "file", line: "12", pr: "7" } });
	});
});
