import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import type { SessionBranchState } from "../types/workspace";
import { branchPushNote, branchRemoteAhead, gitActionMessage, gitActionPlan } from "./SessionBranchSummary";

const branch = (state: Partial<SessionBranchState>): SessionBranchState => ({ commits: 2, unpushed: 0, behind: 0, ...state });
const facts = (state: Partial<SessionBranchState>, uncommitted = 0) => ({
	loaded: true,
	uncommitted: Array.from({ length: uncommitted }, (_, i) => ({ path: `f${i}.ts` }) as never),
	committed: [],
	branch: branch(state),
});
const t = ((key: string, values?: Record<string, unknown>) => `${key}${values ? JSON.stringify(values) : ""}`) as unknown as TFunction;

describe("gitActionPlan when the remote branch has commits the local one lacks", () => {
	it("offers syncing with the remote instead of a push that would be refused", () => {
		expect(gitActionPlan(facts({ remoteBranch: "origin/feat/x", unpushed: 1, remoteAhead: 1 }), 12)).toEqual({ primary: "syncRemote", menu: [] });
	});

	it("still offers committing alone, never commit-and-push", () => {
		expect(gitActionPlan(facts({ remoteBranch: "origin/feat/x", remoteAhead: 2 }, 1), 12)).toEqual({ primary: "syncRemote", menu: ["commit"] });
	});

	it("syncs before offering a PR, which would push", () => {
		expect(gitActionPlan(facts({ remoteBranch: "upstream/feat/x", remoteAhead: 1 }), undefined)).toEqual({ primary: "syncRemote", menu: [] });
	});

	it("holds updating from or resolving conflicts with the base, which push, until synced", () => {
		expect(gitActionPlan(facts({ remoteBranch: "origin/feat/x", remoteAhead: 1, base: "main", behind: 3 }), 12)).toEqual({ primary: "syncRemote", menu: [] });
		expect(gitActionPlan(facts({ remoteBranch: "origin/feat/x", remoteAhead: 1, base: "main", behind: 3, conflicts: true }, 2), 12, [], true)).toEqual({ primary: "syncRemote", menu: ["commit"] });
		expect(gitActionPlan(facts({ remoteBranch: "origin/feat/x", base: "main", behind: 3, conflicts: true }), 12)).toEqual({ primary: "resolveConflicts", menu: [] });
	});

	it("ignores a remote count without a remote branch", () => {
		expect(gitActionPlan(facts({ unpushed: 2, remoteAhead: 4 }), 12)).toEqual({ primary: "push", menu: [] });
	});
});

describe("gitActionPlan without remote commits", () => {
	it("still offers a push for unpushed commits", () => {
		expect(gitActionPlan(facts({ remoteBranch: "upstream/feat/x", unpushed: 1, remoteAhead: 0 }), 12)).toEqual({ primary: "push", menu: [] });
	});

	it("treats a daemon that predates the remote count as nothing on the remote", () => {
		expect(gitActionPlan(facts({ remoteBranch: "origin/feat/x", unpushed: 1 }), 12)).toEqual({ primary: "push", menu: [] });
	});

	it("offers nothing when the branch is pushed on a non-origin remote", () => {
		expect(gitActionPlan(facts({ remoteBranch: "upstream/feat/x" }), 12)).toBeNull();
	});
});

describe("branchPushNote", () => {
	it("says the branch diverged when both sides have commits", () => {
		expect(branchPushNote(branch({ remoteBranch: "origin/feat/x", unpushed: 1, remoteAhead: 2 }), t)).toEqual({ note: 'inspector.git.diverged{"ahead":1,"behind":2}', noteTone: "warn" });
	});

	it("says what is new on the remote when only it moved", () => {
		expect(branchPushNote(branch({ remoteBranch: "origin/feat/x", remoteAhead: 1 }), t)).toEqual({ note: 'inspector.git.remoteAhead{"count":1}', noteTone: "warn" });
	});

	it("keeps the existing notes otherwise", () => {
		expect(branchPushNote(branch({ unpushed: 2 }), t)).toEqual({ note: "inspector.git.notPushed", noteTone: "warn" });
		expect(branchPushNote(branch({ remoteBranch: "upstream/feat/x", unpushed: 1 }), t)).toEqual({ note: 'inspector.git.someNotPushed{"count":1}', noteTone: "warn" });
		expect(branchPushNote(branch({ remoteBranch: "upstream/feat/x" }), t)).toEqual({ note: "inspector.git.pushed", noteTone: "muted" });
	});
});

describe("branchRemoteAhead", () => {
	it("is zero without a remote branch or a count", () => {
		expect(branchRemoteAhead(undefined)).toBe(0);
		expect(branchRemoteAhead(branch({ remoteAhead: 3 }))).toBe(0);
		expect(branchRemoteAhead(branch({ remoteBranch: "origin/x" }))).toBe(0);
		expect(branchRemoteAhead(branch({ remoteBranch: "origin/x", remoteAhead: 3 }))).toBe(3);
	});
});

describe("syncRemote instructions", () => {
	it("names the remote branch and forbids force-pushing over its commits", () => {
		const message = gitActionMessage("syncRemote", "main", 9, [], "upstream/feat/x");
		expect(message).toMatch(/^`upstream\/feat\/x` has commits this branch does not/);
		expect(message).toContain("do not force-push over them");
		expect(message).toContain("then push this branch to update PR #9.");
	});
});
