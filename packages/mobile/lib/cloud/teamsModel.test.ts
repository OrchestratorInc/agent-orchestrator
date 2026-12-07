import { describe, expect, it } from "vitest";
import { canRemoveTeamMember, isLastTeamOwner, teamImpactSentence, teamRenameValue, teamsMissingFromCloud, TEAM_NAME_MAX } from "../../../shared/teams/team-rules";
import { CloudError } from "./errors";
import { confirmBody, confirmHead, listNames, lostText, memberName, memberSubtitle, teamSubtitle } from "./teamsModel";
import type { CloudTeamDetail, CloudTeamMember } from "./types";
import { teamsReadFailure, withoutMember, withTeamAnswer } from "./useTeams";

const member = (id: string, extra: Partial<CloudTeamMember> = {}): CloudTeamMember => ({
	id, teamId: "t1", role: "member", invited: false, you: false, workspaceMember: false, addedAt: "2026-12-01T00:00:00Z", ...extra,
});
const impact = (extra: Partial<{ people: number; sessions: number; projects: number; keeps: string[] }> = {}) => ({ people: 0, sessions: 0, projects: 0, keeps: [], ...extra });

describe("team rules (shared with the desktop)", () => {
	it("picks the removal sentence the desktop does", () => {
		const guest = member("m1");
		expect(teamImpactSentence({ kind: "remove", member: member("m1", { workspaceMember: true }) }, impact({ people: 1, sessions: 2 }))).toEqual({ kind: "removeWorkspaceMember" });
		expect(teamImpactSentence({ kind: "remove", member: guest }, impact({ people: 0, sessions: 2 }))).toEqual({ kind: "removeWorkspaceMember" });
		expect(teamImpactSentence({ kind: "remove", member: guest }, impact({ people: 1, sessions: 2 }))).toEqual({ kind: "removeLoses", keeps: false });
		expect(teamImpactSentence({ kind: "remove", member: guest }, impact({ people: 1, keeps: ["Docs"] }))).toEqual({ kind: "removeLosesNothing", keeps: true });
	});

	it("picks the delete sentence the desktop does", () => {
		expect(teamImpactSentence({ kind: "delete" }, impact({ people: 3 }))).toEqual({ kind: "deleteLosesNothing" });
		expect(teamImpactSentence({ kind: "delete" }, impact({ people: 0, projects: 1 }))).toEqual({ kind: "deleteWorkspaceOnly" });
		expect(teamImpactSentence({ kind: "delete" }, impact({ people: 2, sessions: 1 }))).toEqual({ kind: "deleteLoses", people: 2 });
		expect(teamImpactSentence({ kind: "leave" }, impact({ sessions: 1 }))).toEqual({ kind: "leaveLoses" });
		expect(teamImpactSentence({ kind: "leave" }, impact())).toEqual({ kind: "leaveLosesNothing" });
	});

	it("never offers to remove yourself or the last owner", () => {
		const owner = member("o", { role: "owner" });
		const you = member("y", { you: true });
		const other = member("m");
		const members = [owner, you, other];
		expect(isLastTeamOwner(owner, members)).toBe(true);
		expect(canRemoveTeamMember(owner, members, true)).toBe(false);
		expect(canRemoveTeamMember(you, members, true)).toBe(false);
		expect(canRemoveTeamMember(other, members, true)).toBe(true);
		expect(canRemoveTeamMember(other, members, false)).toBe(false);
		// With a second owner, either can go.
		expect(canRemoveTeamMember(owner, [...members, member("o2", { role: "owner" })], true)).toBe(true);
	});

	it("saves a rename only when it changes the name", () => {
		expect(teamRenameValue("  Platform ", "Core")).toBe("Platform");
		expect(teamRenameValue("Core", "Core")).toBeUndefined();
		expect(teamRenameValue("   ", "Core")).toBeUndefined();
		expect(teamRenameValue("x".repeat(100), "Core")).toHaveLength(TEAM_NAME_MAX);
	});

	it("tells a control plane without teams from a team that's gone", () => {
		expect(teamsMissingFromCloud({ status: 404 })).toBe(true);
		expect(teamsMissingFromCloud({ status: 404, code: "not_found" })).toBe(false);
		expect(teamsMissingFromCloud(undefined)).toBe(false);
		expect(teamsReadFailure(new CloudError("Not Found", { status: 404 }))).toBe("unavailable");
		expect(teamsReadFailure(new CloudError("No team", { status: 404, code: "not_found" }))).toBe("gone");
		expect(teamsReadFailure(new CloudError("Down", { status: 503 }))).toBe("failed");
	});
});

describe("teams copy", () => {
	it("lists names as English does, without Intl.ListFormat", () => {
		expect(listNames([])).toBe("");
		expect(listNames(["a"])).toBe("a");
		expect(listNames(["a", "b"])).toBe("a and b");
		expect(listNames(["a", "b", "c"])).toBe("a, b, and c");
		expect(listNames(["a", "b", "c", "d", "e"])).toBe("a, b, c, and 2 more");
	});

	it("says what a team holds and what a change loses", () => {
		expect(teamSubtitle({ memberCount: 1 })).toBe("1 person");
		expect(teamSubtitle({ memberCount: 4, sharedSessions: 2, sharedProjects: 1 })).toBe("4 people · 2 sessions and 1 project shared");
		expect(lostText({ sessions: 1, projects: 0 })).toBe("1 session");
	});

	it("names people the way the desktop's rows do", () => {
		expect(memberName(member("m", { name: "Ann", email: "ann@x.io" }))).toBe("Ann");
		expect(memberName(member("m", { email: "ann@x.io" }))).toBe("ann@x.io");
		expect(memberName(member("m"))).toBe("Someone added by email");
		expect(memberSubtitle(member("m", { name: "Ann", email: "ann@x.io" }))).toBe("ann@x.io");
		expect(memberSubtitle(member("m", { email: "ann@x.io", invited: true }))).toBe("Added by email · gets access when they sign in");
	});

	it("asks before removing someone, with what they lose and keep", () => {
		const change = { kind: "remove" as const, member: member("m", { name: "Ann" }) };
		expect(confirmHead(change, "Core")).toEqual({ title: "Remove Ann from Core?", action: "Remove" });
		expect(confirmBody(change, "Core", impact({ people: 1, sessions: 2, keeps: ["Docs", "API"] })))
			.toBe("Ann loses 2 sessions shared with Core. Ann keeps Docs and API, shared with them another way.");
		expect(confirmBody({ kind: "remove", member: member("m", { name: "Ann", workspaceMember: true }) }, "Core", impact({ people: 1 })))
			.toBe("Ann is in the workspace, so they keep full access.");
	});

	it("asks before deleting a team, with who loses what", () => {
		expect(confirmHead({ kind: "delete" }, "Core")).toEqual({ title: "Delete Core?", action: "Delete team" });
		expect(confirmBody({ kind: "delete" }, "Core", impact({ people: 3, sessions: 1, projects: 2 })))
			.toBe("3 people lose what was shared with Core: 1 session and 2 projects. Anything shared with them another way stays. This can't be undone.");
		expect(confirmBody({ kind: "delete" }, "Core", impact({ people: 1, sessions: 1 }))).toMatch(/^1 person loses/);
		expect(confirmBody({ kind: "delete" }, "Core", impact())).toBe("Nothing is shared with Core, so nobody loses access. This can't be undone.");
	});
});

describe("team page state", () => {
	const detail: CloudTeamDetail = { team: { id: "t1", name: "Core", memberCount: 2, canManage: true }, members: [member("a"), member("b")] };

	it("takes Cloud's answer to a change, keeping what it left out", () => {
		expect(withTeamAnswer(detail, { team: { id: "t1", name: "Platform", memberCount: 2 } })).toMatchObject({ team: { name: "Platform", canManage: true }, members: detail.members });
		expect(withTeamAnswer(detail, { team: { id: "t1", name: "Core", memberCount: 3 }, members: [member("a"), member("b"), member("c")] }).members).toHaveLength(3);
		expect(withTeamAnswer(detail, undefined)).toBe(detail);
	});

	it("drops a removed member and counts one fewer", () => {
		const next = withoutMember(detail, "a");
		expect(next.members?.map((m) => m.id)).toEqual(["b"]);
		expect(next.team.memberCount).toBe(1);
		expect(withoutMember(detail, "zz").team.memberCount).toBe(2);
	});
});
