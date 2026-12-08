import type { ShareExpiry, ShareModeCap, ShareRole } from "../../../shared/share/share-access";
import { cloudErrorMessage } from "./errors";
import type { CloudShareEntry } from "./types";
import { LINK_CHANGED, LINK_EXPIRED, LINK_OFF, LinkRevokeError, MISSING_URL } from "./shareLinkErrors";

// The Share page's words: the desktop's (frontend/src/renderer/i18n/en.json,
// share.*), so a session reads the same shared from either app.

export const SHARE_COPY = {
	title: "Share",
	menuLabel: "Share",
	menuSubtitle: "People, teams and link access",
	addPlaceholder: "Add people or teams",
	peopleWithAccess: "People with access",
	generalAccess: "General access",
	owner: "Owner",
	you: "(you)",
	fullAccess: "Full access",
	workspaceEveryone: "Everyone in your workspace",
	addedByEmail: "Added by email · gets access when they sign in",
	fromProject: "from project",
	fromLink: "via link",
	changeInProject: "Change it in the project's sharing on the desktop.",
	removeAccess: "Remove access",
	modeCap: "Agent permissions",
	restricted: "Only people with access",
	anyone: "Anyone with the link",
	restrictedOption: "Only people with access can open it",
	anyoneOption: "Anyone signed in to Orchestrator.inc who has the link",
	restrictedSession: "Only members of your workspace and people added above can open this session.",
	restrictedSessionPersonal: "Only you and people added above can open this session.",
	restrictedSessionNoPeople: "Only people with access can open this session.",
	anyoneWatch: "Anyone signed in to Orchestrator.inc with the link can watch this session: the chat, terminal and files.",
	anyoneWrite: "Anyone signed in to Orchestrator.inc with the link can write to the agent, which runs in your sandbox with your repository access and its secrets.",
	projectLinkToo: "A link to the whole project opens it too.",
	neverExpires: "Never expires",
	shareLink: "Share link",
	shareNewLink: "Share new link",
	newLinkHint: "Each link is shown only on the device that made it. This makes a new link with the same access; the current one keeps working until it expires.",
	replaceTrustedHint: "A Trusted link can be shared only from the device that made it. This replaces it with a link that can write with Standard agent permissions; the current one stops working.",
	retry: "Try again",
	links: "Links",
	newLinksExpire: "New links expire",
	onThisDevice: "on this device",
	revoke: "Revoke",
	share: "Share",
	sharing: "Sharing…",
	cancel: "Cancel",
	inAppNotice: "They'll find it under Shared with you.",
	alreadyHere: "Already has access",
	workspaceMember: "Workspace member · full access",
	addEmail: (email: string) => `Add ${email}`,
	noMatches: "No people or teams match. Type a whole email to add anyone.",
	confirm: {
		offTitle: "Turn off link access?",
		offAction: "Turn off",
		revokeTitle: "Revoke this link?",
		revokeLink: "The link stops working.",
		keepJoined: "People who already opened it keep their access.",
		keepJoinedSeveral: "People who already opened them keep their access.",
		writeTitle: "Let anyone with the link write?",
		writeSession: "Anyone signed in to Orchestrator.inc with the link could send the agent instructions. It runs in your sandbox with your repository access and its secrets.",
		writeAction: "Allow writing",
		changeTitle: "Make a new link?",
		changeAction: "Make new link",
		trustedTitle: "Replace the Trusted link?",
		trustedCopy: "A Trusted link can be shared only from the device that made it, and new links can't be Trusted. To share a link, make one that can write with Standard agent permissions.",
	},
	errors: {
		load: "Couldn't load who has access.",
		loadLinks: "Couldn't load link access.",
		share: "Couldn't share",
		change: "Couldn't change access",
		remove: "Couldn't remove access",
		link: "Couldn't change link access",
		noToken: "Orchestrator Cloud didn't return the link.",
		linkExpired: "The link has expired. Turn link access on again to make a new one.",
		linkOff: "Link access was turned off on another device. Turn it on again to make a new link.",
		linkChanged: "Link access changed on another device. Check it and try again.",
	},
} as const;

export const EXPIRY_OPTIONS: readonly { value: ShareExpiry; label: string }[] = [
	{ value: "24", label: "In 1 day" },
	{ value: "168", label: "In 7 days" },
	{ value: "720", label: "In 30 days" },
	{ value: "never", label: "Never" },
];

/** "Can watch" or "Can write": what a level lets someone do in one session. */
export function roleLabel(role: ShareRole, scope: "session" | "project" = "session"): string {
	if (role === "viewer") return "Can watch";
	// Writing to a whole project means starting sessions in it, as the desktop says.
	return scope === "project" ? "Can start sessions" : "Can write";
}

export function roleDescription(role: ShareRole): string {
	return role === "viewer" ? "See the chat, terminal and files" : "Take turns writing to the agent";
}

/** The project-wide level a session's row inherits: writing to a project is starting sessions in it. */
export function projectRoleLabel(role: ShareRole): string {
	return role === "viewer" ? "Can watch" : "Can start sessions";
}

export function capLabel(cap: ShareModeCap | undefined): string {
	if (cap === "read-only") return "Read only";
	if (cap === "trusted") return "Trusted";
	return "Standard";
}

/** A row's access as its trigger says it: the level, and the agent permissions when they aren't the usual Standard. */
export function accessText(role: ShareRole, cap: ShareModeCap, scope: "session" | "project" = "session"): string {
	return role === "editor" && cap !== "standard" ? `${roleLabel(role, scope)} · ${capLabel(cap)}` : roleLabel(role, scope);
}

/** The general access sentence for "Only people with access", in words that fit the workspace. */
export function restrictedSentence({ workspaceKnown, solo, people }: { workspaceKnown: boolean; solo: boolean; people: boolean }): string {
	if (solo && people) return SHARE_COPY.restrictedSessionPersonal;
	if (!people || !workspaceKnown) return SHARE_COPY.restrictedSessionNoPeople;
	return SHARE_COPY.restrictedSession;
}

export function anyoneSentence(role: ShareRole): string {
	return role === "editor" ? SHARE_COPY.anyoneWrite : SHARE_COPY.anyoneWatch;
}

export function expiryText(expiresAt: string | undefined): string {
	if (!expiresAt) return SHARE_COPY.neverExpires;
	return `Expires ${new Date(expiresAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

export function moreLinksText(count: number): string {
	return count === 1 ? "and 1 more link" : `and ${count} more links`;
}

export function joinedText(count: number): string {
	return `${count} joined`;
}

export function peopleCount(count: number): string {
	return count === 1 ? "1 person" : `${count} people`;
}

export function workspaceMemberCount(count: number): string {
	return count === 1 ? "1 member" : `${count} members`;
}

/** "Also remove the 3 people who joined by this link", or "via link" when several links end. */
export function removeJoinedLabel(count: number, several = false): string {
	const via = several ? "via link" : "by this link";
	return count === 1 ? `Also remove the person who joined ${via}` : `Also remove the ${count} people who joined ${via}`;
}

export function offLinksText(count: number): string {
	return count === 1 ? "The link stops working." : `${count} links stop working.`;
}

export function changeLinksText(count: number): string {
	return count === 1
		? "A link keeps the access it was made with, so this makes a new link and the current one stops working."
		: `A link keeps the access it was made with, so this makes a new link and the ${count} current ones stop working.`;
}

export function turnedOffText(count: number, removed: number | undefined): string {
	if (removed !== undefined && removed > 0) {
		const by = count === 1 ? "by it" : "via link";
		return removed === 1 ? `Link access turned off, and the person who joined ${by} lost access.` : `Link access turned off, and the ${removed} people who joined ${by} lost access.`;
	}
	return count === 1 ? "Link access turned off. People who opened the link keep access." : "Link access turned off. People who opened the links keep access.";
}

/** The name a row shows for a grant's subject. */
export function subjectName(entry: Pick<CloudShareEntry, "subject">): string {
	const subject = entry.subject;
	return subject.kind === "team" ? subject.teamName ?? "" : subject.name || subject.email || "";
}

/** A link change's error in words: which links still work, or what went wrong. */
export function linkErrorMessage(error: unknown): string {
	if (error instanceof LinkRevokeError) {
		const n = error.failed;
		if (error.url) return n === 1 ? "The new link is ready, but 1 old link couldn't be turned off and still works. Revoke it under Links." : `The new link is ready, but ${n} old links couldn't be turned off and still work. Revoke them under Links.`;
		return n === 1 ? "Couldn't turn off 1 link. It still works." : `Couldn't turn off ${n} links. They still work.`;
	}
	if (error instanceof Error && error.message === MISSING_URL) return SHARE_COPY.errors.noToken;
	if (error instanceof Error && error.message === LINK_EXPIRED) return SHARE_COPY.errors.linkExpired;
	if (error instanceof Error && error.message === LINK_OFF) return SHARE_COPY.errors.linkOff;
	if (error instanceof Error && error.message === LINK_CHANGED) return SHARE_COPY.errors.linkChanged;
	return cloudErrorMessage(error);
}

// "New team…" in the people field and the page it opens: the desktop's
// teams.* words.
export const TEAM_COPY = {
	newTeam: "New team…",
	title: "New team",
	name: "Name",
	people: "People",
	addPeople: "Add by name or email",
	create: "Create",
	createLabel: "Create team",
	creating: "Creating team",
	createFailed: "Couldn't create the team",
};

/** "a@x.io gets access after signing in…", for people added by an email Cloud doesn't know yet. */
export function teamPendingText(emails: readonly string[]): string {
	if (!emails.length) return "";
	const listed = emails.length <= 3
		? emails.length === 1 ? emails[0] : `${emails.slice(0, -1).join(", ")} and ${emails[emails.length - 1]}`
		: `${emails.slice(0, 2).join(", ")} and ${emails.length - 2} more`;
	return emails.length === 1
		? `${listed} gets access after signing in to Orchestrator with that email.`
		: `${listed} get access after signing in to Orchestrator with those emails.`;
}
