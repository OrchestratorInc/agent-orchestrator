import { teamImpactSentence, type TeamImpactFacts, type TeamRoleBlock } from "../../../shared/teams/team-rules";
import { peopleCount } from "./shareCopy";
import type { CloudShareEntry, CloudTeam, CloudTeamMember } from "./types";

// The Teams pages' words: the desktop's (frontend/src/renderer/i18n/en.json,
// teams.*), so a team reads the same managed from either app.

export const TEAMS_COPY = {
	title: "Teams",
	yourTeams: "Your teams",
	newTeam: "New team",
	emptyTitle: "No teams yet",
	emptyBody: "Share sessions and projects with a group in one step.",
	loadFailed: "Couldn't load teams. Check your connection and try again.",
	unavailable: "Teams aren't available on this Orchestrator Cloud yet. Share links still work.",
	retry: "Try again",
	name: "Name",
	people: "People",
	addByNameOrEmail: "Add by name or email",
	addFailed: "Couldn't add them. Check the emails and try again.",
	alreadyIn: "In the team",
	addedByEmail: "Added by email · gets access when they sign in",
	invitedPerson: "Someone added by email",
	someone: "Someone",
	roleOwner: "Owner",
	roleMember: "Member",
	you: "(you)",
	saveFailed: "Couldn't save the change. Try again.",
	removeFromTeam: "Remove from team",
	remove: "Remove",
	deleteTeam: "Delete team",
	cancel: "Cancel",
	checkingImpact: "Checking what this changes…",
	leave: "Leave team",
	leaveLastOwner: "You're its only owner. Make someone else an owner first, or delete the team.",
	ownerNeedsWorkspace: "Only people in this workspace can be owners",
	lastOwnerStays: "A team needs an owner. Make someone else an owner first.",
	teamGone: "This team was deleted.",
	teamsYoureIn: "Teams you're in · other workspaces",
	noneHere: "No teams in this workspace yet.",
	nothingShared: "Nothing is shared with this team yet.",
	nothingSharedManage: "Nothing is shared with this team yet. Share a session from its Share button.",
	undo: "Undo",
	undoFailed: "Couldn't restore access. Check your connection and share again.",
} as const;

/**
 * The person a personal workspace is named after, when Cloud names it by its
 * owner's email: the part before the @, which reads as a handle and keeps the
 * row from running out of room on the address.
 */
function personalOwner(name: string): string | undefined {
	return /^([^\s@]+)@[^\s@]+\.[^\s@]+$/.exec(name.trim())?.[1];
}

export function workspaceOf(name: string): string {
	const owner = personalOwner(name);
	return owner ? `${owner}'s workspace` : `${name} workspace`;
}

/** Non-breaking spaces, so a wrapped line breaks between parts and never inside one ("4 / people"). */
function keepTogether(text: string): string {
	return text.replace(/ /g, "\u00a0");
}

/**
 * A team from another workspace in the list: its workspace and size. Each
 * part stays whole, so when the row wraps it breaks at the separator.
 */
export function elsewhereSubtitle(team: Pick<CloudTeam, "orgName" | "memberCount">): string {
	const people = keepTogether(peopleCount(team.memberCount));
	if (!team.orgName) return people;
	return `${keepTogether(personalOwner(team.orgName) ? workspaceOf(team.orgName) : team.orgName)} · ${people}`;
}

export function sharedWithTitle(team: string): string {
	return `Shared with ${team}`;
}

/**
 * True when a project's name only repeats the session's title: a standalone
 * agent's hidden project is named after the opening prompt, often cut short.
 */
function repeatsTitle(project: string, title: string): boolean {
	const head = project.replace(/(\u2026|\.\.\.)$/, "").trim().toLowerCase();
	return head.length > 0 && title.trim().toLowerCase().startsWith(head);
}

/**
 * A share's row: the session (or project) and who shared it. A standalone
 * agent's session reads "Standalone", as it does in Workers; a project name
 * that only repeats the title is left out.
 */
export function shareRowText(entry: Pick<CloudShareEntry, "scope" | "sessionName" | "projectName" | "sharedByName">, standalone = false): { title: string; subtitle: string } {
	const by = entry.sharedByName || TEAMS_COPY.someone;
	if (entry.scope !== "session") return { title: entry.projectName, subtitle: `Whole project · shared by ${by}` };
	const title = entry.sessionName || entry.projectName;
	if (standalone) return { title, subtitle: `Standalone · shared by ${by}` };
	if (repeatsTitle(entry.projectName, title)) return { title, subtitle: `Shared by ${by}` };
	return { title, subtitle: `${entry.projectName} · shared by ${by}` };
}

/** A name short enough for a one-line message: cut at a word near `max` characters. */
export function shortName(name: string, max = 40): string {
	const text = name.trim().replace(/\s+/g, " ");
	if (text.length <= max) return text;
	const cut = text.slice(0, max);
	const space = cut.lastIndexOf(" ");
	return `${(space >= max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s.,;:·-]+$/, "")}\u2026`;
}

/** The same session (or whole project) shared, whichever grant carries it. */
export function sameShare(a: Pick<CloudShareEntry, "projectId" | "scope" | "sessionId">, b: Pick<CloudShareEntry, "projectId" | "scope" | "sessionId">): boolean {
	return a.projectId === b.projectId && a.scope === b.scope && (a.sessionId ?? "") === (b.sessionId ?? "");
}

export function stopSharingWith(team: string): string {
	return `Stop sharing with ${team}`;
}

/** The message after stopping a share; long names are cut so it stays short. */
export function stoppedSharing(entry: Pick<CloudShareEntry, "sessionName" | "projectName">, team: string): string {
	return `Stopped sharing ${shortName(entry.sessionName || entry.projectName)} with ${shortName(team, 30)}`;
}

export function memberActionsLabel(name: string): string {
	return `Actions for ${name}`;
}

export function roleForLabel(name: string): string {
	return `Role for ${name}`;
}

/** Why a role can't be picked, shown over the role menu's choices. */
export function roleBlockText(reason: TeamRoleBlock): string {
	return reason === "ownerNeedsWorkspace" ? TEAMS_COPY.ownerNeedsWorkspace : TEAMS_COPY.lastOwnerStays;
}

/** A change's error as the desktop says it: Cloud's own message, or the page's fallback. */
export function teamErrorText(error: unknown, fallback: string): string {
	return error instanceof Error && error.message ? error.message : fallback;
}

function countOf(count: number, one: string, other: string): string {
	return `${count} ${count === 1 ? one : other}`;
}

/**
 * Names joined as English lists them, at most three and "N more": the
 * desktop's listNames without Intl.ListFormat, which Hermes doesn't have.
 */
export function listNames(names: readonly string[]): string {
	const shown = names.slice(0, 3);
	const rest = names.length - shown.length;
	const parts = rest > 0 ? [...shown, `${rest} more`] : shown;
	if (parts.length <= 1) return parts[0] ?? "";
	if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
	return `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
}

/** "4 sessions and 1 project": what a change takes away. */
export function lostText(impact: Pick<TeamImpactFacts, "sessions" | "projects">): string {
	const parts: string[] = [];
	if (impact.sessions) parts.push(countOf(impact.sessions, "session", "sessions"));
	if (impact.projects) parts.push(countOf(impact.projects, "project", "projects"));
	return listNames(parts);
}

/** A team's line in the list: its size, and what's shared with it. */
export function teamSubtitle(team: Pick<CloudTeam, "memberCount" | "sharedSessions" | "sharedProjects">): string {
	const people = peopleCount(team.memberCount);
	const shared = lostText({ sessions: team.sharedSessions ?? 0, projects: team.sharedProjects ?? 0 });
	return shared ? `${people} · ${shared} shared` : people;
}

export function roleText(role: CloudTeamMember["role"] | undefined): string | undefined {
	if (role === "owner") return TEAMS_COPY.roleOwner;
	if (role === "member") return TEAMS_COPY.roleMember;
	return undefined;
}

export function peopleTitle(count: number): string {
	return `${TEAMS_COPY.people} · ${count}`;
}

/** Who a member row names: their name, their email, or someone invited by an email this caller can't see. */
export function memberName(member: Pick<CloudTeamMember, "name" | "email">, fallback: string = TEAMS_COPY.invitedPerson): string {
	return member.name || member.email || fallback;
}

/** A member row's second line. */
export function memberSubtitle(member: Pick<CloudTeamMember, "name" | "email" | "invited">): string | undefined {
	if (member.invited) return TEAMS_COPY.addedByEmail;
	return member.name && member.email ? member.email : undefined;
}

export type TeamConfirm =
	| { kind: "remove"; member: CloudTeamMember }
	| { kind: "leave" }
	| { kind: "delete" };

/** A confirmation's title and action. */
export function confirmHead(change: TeamConfirm, team: string): { title: string; action: string } {
	if (change.kind === "remove") return { title: `Remove ${memberName(change.member, TEAMS_COPY.someone)} from ${team}?`, action: TEAMS_COPY.remove };
	if (change.kind === "leave") return { title: `Leave ${team}?`, action: TEAMS_COPY.leave };
	return { title: `Delete ${team}?`, action: TEAMS_COPY.deleteTeam };
}

/**
 * What a confirmation says people lose, from Cloud's impact check; the rule
 * is the desktop's (packages/shared/teams). Without an answer it says
 * nothing, and the change can still be made, as on the desktop.
 */
export function confirmBody(change: TeamConfirm, team: string, impact: TeamImpactFacts | undefined): string {
	if (!impact) return "";
	const lost = lostText(impact);
	const name = change.kind === "remove" ? memberName(change.member, TEAMS_COPY.someone) : "";
	const sentence = teamImpactSentence(change, impact);
	switch (sentence.kind) {
		case "removeWorkspaceMember":
			return `${name} is in the workspace, so they keep full access.`;
		case "removeLoses":
		case "removeLosesNothing": {
			const base = sentence.kind === "removeLoses" ? `${name} loses ${lost} shared with ${team}.` : `${name} doesn't lose anything shared with ${team}.`;
			return sentence.keeps ? `${base} ${name} keeps ${listNames(impact.keeps)}, shared with them another way.` : base;
		}
		case "deleteLosesNothing":
			return `Nothing is shared with ${team}, so nobody loses access. This can't be undone.`;
		case "deleteWorkspaceOnly":
			return `Everyone in ${team} is in the workspace, so nobody loses access. This can't be undone.`;
		case "deleteLoses":
			return `${sentence.people === 1 ? "1 person loses" : `${sentence.people} people lose`} what was shared with ${team}: ${lost}. Anything shared with them another way stays. This can't be undone.`;
		case "leaveLoses":
			return `You lose ${lost} shared with ${team}. An owner can add you back.`;
		case "leaveLosesNothing":
			return `You don't lose anything shared with ${team}. An owner can add you back.`;
	}
}
