import { describe, expect, it, vi } from "vitest";
import { isSharedLeavePending, setSharedLeavePending, sharedLeaveKey, sharedLeavePlan, subscribeSharedLeaves } from "./shared-leave";

describe("sharedLeavePlan", () => {
	it("leaves every grant of the person's own: the whole project's and each session's", () => {
		expect(sharedLeavePlan({
			byName: "Priya",
			wholeProject: { byName: "Priya", grantId: "g-project", source: "link" },
			sessions: { s1: { grantId: "g-s1", source: "direct" }, s2: { grantId: "g-project", source: "link" } },
		})).toEqual({ kind: "leave", grantIds: ["g-project", "g-s1"] });
	});

	it("leaves a project shared only a session at a time", () => {
		expect(sharedLeavePlan({ sessions: { s1: { grantId: "g-s1", source: "direct" } } }))
			.toEqual({ kind: "leave", grantIds: ["g-s1"] });
	});

	it("treats a share from before teams (no source) as the person's own link", () => {
		expect(sharedLeavePlan({ wholeProject: { grantId: "g-old" } })).toEqual({ kind: "leave", grantIds: ["g-old"] });
	});

	it("blocks leaving while any part comes through a team, naming the team", () => {
		expect(sharedLeavePlan({
			wholeProject: { grantId: "g-project", source: "link" },
			sessions: { s1: { grantId: "g-team", source: "team", viaTeamName: "Platform" } },
		})).toEqual({ kind: "team", teamName: "Platform" });
		expect(sharedLeavePlan({ viaTeamName: "Design", wholeProject: { grantId: "g-team", source: "team" } }))
			.toEqual({ kind: "team", teamName: "Design" });
	});

	it("offers nothing without a share or without grant ids to give up", () => {
		expect(sharedLeavePlan(undefined)).toEqual({ kind: "none" });
		expect(sharedLeavePlan({ sessions: {} })).toEqual({ kind: "none" });
		expect(sharedLeavePlan({ wholeProject: { byName: "Priya" } })).toEqual({ kind: "none" });
		expect(sharedLeavePlan({
			wholeProject: { grantId: "g-project", source: "link" },
			sessions: { s1: { source: "direct" } },
		})).toEqual({ kind: "none" });
	});
});

describe("pending shared leaves", () => {
	it("tracks a leave by organization and project and tells subscribers when it changes", () => {
		const key = sharedLeaveKey("org-1", "proj-1");
		expect(key).not.toBe(sharedLeaveKey("org-2", "proj-1"));
		const listener = vi.fn();
		const unsubscribe = subscribeSharedLeaves(listener);
		expect(isSharedLeavePending(key)).toBe(false);
		setSharedLeavePending(key, true);
		setSharedLeavePending(key, true);
		expect(isSharedLeavePending(key)).toBe(true);
		expect(listener).toHaveBeenCalledTimes(1);
		setSharedLeavePending(key, false);
		expect(isSharedLeavePending(key)).toBe(false);
		expect(listener).toHaveBeenCalledTimes(2);
		unsubscribe();
		setSharedLeavePending(key, true);
		expect(listener).toHaveBeenCalledTimes(2);
		setSharedLeavePending(key, false);
	});
});
