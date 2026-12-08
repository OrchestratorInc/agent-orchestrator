import { describe, expect, it } from "vitest";
import { isLastTeamOwner, teamImpactSentence, teamLeave, teamMemberActions, teamRenameValue, teamRoleChoices, teamsMissingFromCloud, TEAM_NAME_MAX, withTeamRole } from "../../../shared/teams/team-rules";
import { CloudError } from "./errors";
import { confirmBody, confirmHead, elsewhereSubtitle, workspaceOf, listNames, lostText, memberName, memberSubtitle, roleBlockText, shareRowText, shortName, stoppedSharing, teamErrorText, teamSubtitle } from "./teamsModel";
import type { CloudTeamDetail, CloudTeamMember } from "./types";
import { teamsElsewhere, teamsReadFailure, withoutMember, withTeamAnswer } from "./useTeams";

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

	it("offers a member menu for everyone but you, with Remove off for the last owner", () => {
		const owner = member("o", { role: "owner" });
		const you = member("y", { you: true });
		const other = member("m");
		const members = [owner, you, other];
		expect(isLastTeamOwner(owner, members)).toBe(true);
		expect(teamMemberActions(owner, members, true)).toEqual({ menu: true, canRemove: false });
		expect(teamMemberActions(you, members, true)).toEqual({ menu: false, canRemove: false });
		expect(teamMemberActions(other, members, true)).toEqual({ menu: true, canRemove: true });
		expect(teamMemberActions(other, members, false)).toEqual({ menu: false, canRemove: false });
		// With a second owner, either can go.
		expect(teamMemberActions(owner, [...members, member("o2", { role: "owner" })], true).canRemove).toBe(true);
	});

	it("offers Owner only to workspace people, and keeps the last owner an owner", () => {
		const owner = member("o", { role: "owner", workspaceMember: true });
		const guest = member("g");
		const colleague = member("c", { workspaceMember: true });
		const members = [owner, guest, colleague];
		expect(teamRoleChoices(guest, members)).toEqual([
			{ role: "owner", disabled: true, reason: "ownerNeedsWorkspace" },
			{ role: "member", disabled: false },
		]);
		expect(teamRoleChoices(colleague, members)).toEqual([{ role: "owner", disabled: false }, { role: "member", disabled: false }]);
		expect(teamRoleChoices(owner, members)).toEqual([
			{ role: "owner", disabled: false },
			{ role: "member", disabled: true, reason: "lastOwnerStays" },
		]);
		// An owner from outside the workspace (made before the rule) can still be demoted once there's another owner.
		const outsideOwner = member("x", { role: "owner" });
		expect(teamRoleChoices(outsideOwner, [owner, outsideOwner]).every((choice) => !choice.disabled)).toBe(true);
		expect(withTeamRole(members, "c", "owner").map((m) => m.role)).toEqual(["owner", "member", "owner"]);
	});

	it("lets you leave a team you're in, unless you're its only owner", () => {
		const members = [member("o", { role: "owner" }), member("m")];
		expect(teamLeave(undefined, members)).toBe("none");
		expect(teamLeave("member", members)).toBe("allowed");
		expect(teamLeave("owner", members)).toBe("lastOwner");
		expect(teamLeave("owner", [...members, member("o2", { role: "owner" })])).toBe("allowed");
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

	it("asks before leaving, with what you lose", () => {
		expect(confirmHead({ kind: "leave" }, "Core")).toEqual({ title: "Leave Core?", action: "Leave team" });
		expect(confirmBody({ kind: "leave" }, "Core", impact({ sessions: 1, projects: 1 }))).toBe("You lose 1 session and 1 project shared with Core. An owner can add you back.");
		expect(confirmBody({ kind: "leave" }, "Core", impact())).toBe("You don't lose anything shared with Core. An owner can add you back.");
		// Without an impact answer it says nothing, and the change can still be made.
		expect(confirmBody({ kind: "leave" }, "Core", undefined)).toBe("");
	});

	it("says why a role can't be picked, and a change's error as the desktop does", () => {
		expect(roleBlockText("ownerNeedsWorkspace")).toBe("Only people in this workspace can be owners");
		expect(roleBlockText("lastOwnerStays")).toBe("A team needs an owner. Make someone else an owner first.");
		expect(teamErrorText(new CloudError("A team with that name already exists.", { status: 409 }), "fallback")).toBe("A team with that name already exists.");
		expect(teamErrorText("nope", "fallback")).toBe("fallback");
	});

	it("asks before deleting a team, with who loses what", () => {
		expect(confirmHead({ kind: "delete" }, "Core")).toEqual({ title: "Delete Core?", action: "Delete team" });
		expect(confirmBody({ kind: "delete" }, "Core", impact({ people: 3, sessions: 1, projects: 2 })))
			.toBe("3 people lose what was shared with Core: 1 session and 2 projects. Anything shared with them another way stays. This can't be undone.");
		expect(confirmBody({ kind: "delete" }, "Core", impact({ people: 1, sessions: 1 }))).toMatch(/^1 person loses/);
		expect(confirmBody({ kind: "delete" }, "Core", impact())).toBe("Nothing is shared with Core, so nobody loses access. This can't be undone.");
	});
});

describe("teams elsewhere and shares", () => {
	it("keeps only other workspaces' teams, each with its workspace", () => {
		const mine = [{ id: "a", name: "A", memberCount: 2, orgId: "o1" }, { id: "b", name: "B", memberCount: 1, orgId: "o2", orgName: "Acme" }, { id: "c", name: "C", memberCount: 1 }];
		expect(teamsElsewhere(mine, "o1").map((team) => team.id)).toEqual(["b"]);
		expect(elsewhereSubtitle(mine[1]!)).toBe("Acme · 1\u00a0person");
		expect(elsewhereSubtitle({ memberCount: 3 })).toBe("3\u00a0people");
	});

	it("names a personal workspace after its owner rather than spelling out their email", () => {
		// Each part stays whole, so a wrapped row breaks at the separator.
		expect(elsewhereSubtitle({ orgName: "asha.k2004@example.com", memberCount: 4 })).toBe("asha.k2004's\u00a0workspace · 4\u00a0people");
		expect(workspaceOf("asha.k2004@example.com")).toBe("asha.k2004's workspace");
		expect(workspaceOf("Acme")).toBe("Acme workspace");
		// Not an address: kept as named.
		expect(elsewhereSubtitle({ orgName: "R&D @ Acme", memberCount: 2 })).toBe("R&D\u00a0@\u00a0Acme · 2\u00a0people");
		expect(workspaceOf("@acme")).toBe("@acme workspace");
		expect(workspaceOf("R&D @ acme.io")).toBe("R&D @ acme.io workspace");
	});

	it("names a share the way the desktop's rows do", () => {
		expect(shareRowText({ scope: "session", sessionName: "Fix login", projectName: "web", sharedByName: "Asha" })).toEqual({ title: "Fix login", subtitle: "web · shared by Asha" });
		expect(shareRowText({ scope: "session", projectName: "web" })).toEqual({ title: "web", subtitle: "Shared by Someone" });
		expect(shareRowText({ scope: "project", projectName: "web", sharedByName: "Ben" })).toEqual({ title: "web", subtitle: "Whole project · shared by Ben" });
		expect(stoppedSharing({ projectName: "web" }, "Core")).toBe("Stopped sharing web with Core");
	});

	it("says Standalone for a standalone agent's session, and drops a project name that only repeats its title", () => {
		const fifa = { scope: "session" as const, sessionName: "Plan the FIFA night with two evenly matched teams", projectName: "Plan the FIFA night with tw…", sharedByName: "Asha" };
		expect(shareRowText(fifa, true)).toEqual({ title: fifa.sessionName, subtitle: "Standalone · shared by Asha" });
		expect(shareRowText(fifa)).toEqual({ title: fifa.sessionName, subtitle: "Shared by Asha" });
		expect(shareRowText({ ...fifa, projectName: "Plan the FIFA night..." }).subtitle).toBe("Shared by Asha");
		// A real project whose name merely starts differently keeps it.
		expect(shareRowText({ ...fifa, projectName: "party-planner" }).subtitle).toBe("party-planner · shared by Asha");
	});

	it("keeps the stopped message short by cutting a long name at a word", () => {
		expect(shortName("Fix login")).toBe("Fix login");
		expect(shortName("we are trying to play FIFA 1 so just some good we are trying to play FIFA 1 so j")).toBe("we are trying to play FIFA 1 so just\u2026");
		expect(shortName("averyveryveryverylongsinglewordwithoutanyspacesatall1234")).toBe("averyveryveryverylongsinglewordwithoutan\u2026");
		expect(stoppedSharing({ sessionName: "we are trying to play FIFA 1 so just some good we are trying to play FIFA 1 so j", projectName: "x" }, "AO Teams Test - Delete me"))
			.toBe("Stopped sharing we are trying to play FIFA 1 so just\u2026 with AO Teams Test - Delete me");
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
