// A Cloud workspace's teams, as the desktop's Settings › Teams and the
// phone's Teams pages both read them: who can be removed, what a rename
// saves, and which sentence a removal, leave or delete confirmation says
// about what people lose.
//
// The control plane stays authoritative. Nothing here calls the network or
// carries copy: each app maps these values to its own words.

export type TeamRole = "owner" | "member";

/** The longest name Cloud takes for a team. */
export const TEAM_NAME_MAX = 80;

/** The fields of a team member (the contract's TeamMember) these rules read. */
export type TeamMemberFacts = {
	id: string;
	role: TeamRole;
	you: boolean;
	/** Already in the team's workspace, so a team's shares don't change what they can do. */
	workspaceMember: boolean;
};

/** What removing someone, leaving, or deleting a team takes away (the contract's TeamImpact). */
export type TeamImpactFacts = {
	people: number;
	sessions: number;
	projects: number;
	/** What a removed person still reaches another way. */
	keeps: readonly string[];
};

/** A change a team page asks about first. */
export type TeamConfirmKind = "remove" | "leave" | "delete";

/**
 * Which sentence a confirmation says, once the impact is known:
 * - removeWorkspaceMember: they're in the workspace, so they keep full access.
 * - removeLoses / removeLosesNothing: what they lose; `keeps` adds what they still reach.
 * - leaveLoses / leaveLosesNothing: what the caller loses.
 * - deleteLosesNothing: nothing is shared with the team.
 * - deleteWorkspaceOnly: something is shared, but everyone is in the workspace.
 * - deleteLoses: `people` lose what was shared.
 */
export type TeamImpactSentence =
	| { kind: "removeWorkspaceMember" }
	| { kind: "removeLoses"; keeps: boolean }
	| { kind: "removeLosesNothing"; keeps: boolean }
	| { kind: "leaveLoses" }
	| { kind: "leaveLosesNothing" }
	| { kind: "deleteLosesNothing" }
	| { kind: "deleteWorkspaceOnly" }
	| { kind: "deleteLoses"; people: number };

/** Something shared with the team that a change takes away. */
export function teamImpactLoses(impact: Pick<TeamImpactFacts, "sessions" | "projects">): boolean {
	return impact.sessions > 0 || impact.projects > 0;
}

export function teamImpactSentence(
	change: { kind: "remove"; member: Pick<TeamMemberFacts, "workspaceMember"> } | { kind: "leave" } | { kind: "delete" },
	impact: TeamImpactFacts,
): TeamImpactSentence {
	const loses = teamImpactLoses(impact);
	if (change.kind === "remove") {
		if (change.member.workspaceMember || impact.people === 0) return { kind: "removeWorkspaceMember" };
		const keeps = impact.keeps.length > 0;
		return loses ? { kind: "removeLoses", keeps } : { kind: "removeLosesNothing", keeps };
	}
	if (change.kind === "leave") return loses ? { kind: "leaveLoses" } : { kind: "leaveLosesNothing" };
	if (!loses) return { kind: "deleteLosesNothing" };
	if (impact.people === 0) return { kind: "deleteWorkspaceOnly" };
	return { kind: "deleteLoses", people: impact.people };
}

export function teamOwnerCount(members: readonly Pick<TeamMemberFacts, "role">[]): number {
	return members.filter((member) => member.role === "owner").length;
}

/** The team's only owner: a team needs one, so they can't be removed, demoted or leave. */
export function isLastTeamOwner(member: Pick<TeamMemberFacts, "role">, members: readonly Pick<TeamMemberFacts, "role">[]): boolean {
	return member.role === "owner" && teamOwnerCount(members) <= 1;
}

/**
 * A member row's actions menu: a manager gets one for everyone but
 * themselves (they leave instead), with Remove disabled for the last owner.
 */
export function teamMemberActions(member: TeamMemberFacts, members: readonly Pick<TeamMemberFacts, "role">[], manage: boolean): { menu: boolean; canRemove: boolean } {
	const menu = manage && !member.you;
	return { menu, canRemove: menu && !isLastTeamOwner(member, members) };
}

/** Why a role can't be picked for someone: only workspace members own a team, and a team keeps an owner. */
export type TeamRoleBlock = "ownerNeedsWorkspace" | "lastOwnerStays";

export type TeamRoleChoice = { role: TeamRole; disabled: boolean; reason?: TeamRoleBlock };

/**
 * The roles a manager's menu offers for a member, as the desktop's: Owner
 * only for someone in the workspace (or already an owner), Member for anyone
 * but the team's only owner.
 */
export function teamRoleChoices(member: Pick<TeamMemberFacts, "role" | "workspaceMember">, members: readonly Pick<TeamMemberFacts, "role">[]): TeamRoleChoice[] {
	const ownerBlocked = !member.workspaceMember && member.role !== "owner";
	const memberBlocked = isLastTeamOwner(member, members);
	return [
		{ role: "owner", disabled: ownerBlocked, ...(ownerBlocked ? { reason: "ownerNeedsWorkspace" as const } : {}) },
		{ role: "member", disabled: memberBlocked, ...(memberBlocked ? { reason: "lastOwnerStays" as const } : {}) },
	];
}

/** The caller's members with a role changed, for showing a change before Cloud answers. */
export function withTeamRole<T extends Pick<TeamMemberFacts, "id" | "role">>(members: readonly T[], memberId: string, role: TeamRole): T[] {
	return members.map((member) => (member.id === memberId ? { ...member, role } : member));
}

/**
 * Whether the caller can leave: only from a team they're in, and not as its
 * only owner (a team needs one), who is told why instead.
 */
export function teamLeave(yourRole: TeamRole | undefined, members: readonly Pick<TeamMemberFacts, "role">[]): "none" | "allowed" | "lastOwner" {
	if (!yourRole) return "none";
	return yourRole === "owner" && teamOwnerCount(members) <= 1 ? "lastOwner" : "allowed";
}

/** The name a rename saves, or undefined when there's nothing to save (blank, or unchanged). */
export function teamRenameValue(typed: string, current: string): string | undefined {
	const name = typed.trim().slice(0, TEAM_NAME_MAX);
	return name && name !== current ? name : undefined;
}

/** Emails a team is already holding, lowercased, so the people field can mark them. */
export function teamMemberEmails(members: readonly { email?: string }[]): Set<string> {
	return new Set(members.flatMap((member) => (member.email ? [member.email.toLowerCase()] : [])));
}

/**
 * A control plane from before teams answers their routes with a bare 404 (no
 * error code): nothing to show, and nothing wrong. A 404 with a code is a
 * team that's gone.
 */
export function teamsMissingFromCloud(error: { status?: number; code?: string } | null | undefined): boolean {
	return Boolean(error) && error?.status === 404 && !error.code;
}
