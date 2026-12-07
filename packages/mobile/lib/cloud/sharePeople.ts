import { looksLikeEmail } from "../../../shared/share/share-access";
import type { CloudShareCandidate, CloudShareEntry, CloudShareSubject } from "./types";

/** Someone picked to share with: a team, or a person by email. */
export type ShareRecipient =
	| { kind: "team"; teamId: string; name: string; memberCount: number }
	| { kind: "person"; email: string; name?: string };

export function recipientKey(recipient: ShareRecipient): string {
	return recipient.kind === "team" ? `team:${recipient.teamId}` : `email:${recipient.email.toLowerCase()}`;
}

/**
 * One suggestion under the people field: a team or a person Cloud knows, or
 * the whole email typed. `blocked` says why it can't be picked: it already
 * has access (picked, listed, the owner, a workspace member) or it is you.
 */
export type ShareOption = {
	key: string;
	recipient: ShareRecipient;
	title: string;
	subtitle?: string;
	blocked?: "you" | "listed" | "workspace";
};

/** The keys of everyone already listed or picked, so they aren't offered again. */
export function takenKeys({ entries, staged, owner }: { entries: readonly CloudShareEntry[]; staged: readonly ShareRecipient[]; owner?: CloudShareSubject }): Set<string> {
	const keys = new Set(staged.map(recipientKey));
	for (const entry of entries) {
		// The whole project's grants don't stop sharing this session more.
		if (entry.scope !== "session") continue;
		if (entry.subject.kind === "team" && entry.subject.teamId) keys.add(`team:${entry.subject.teamId}`);
		else if (entry.subject.email) keys.add(`email:${entry.subject.email.toLowerCase()}`);
	}
	if (owner?.email) keys.add(`email:${owner.email.toLowerCase()}`);
	return keys;
}

/**
 * The suggestions for what was typed, as the desktop's people field offers
 * them: teams first, then people, then the email itself when it is a whole
 * address no suggestion already names.
 */
export function shareOptions({ query, candidates, taken, myEmail, peopleLabel }: {
	query: string;
	candidates: readonly CloudShareCandidate[];
	taken: ReadonlySet<string>;
	myEmail: string | undefined;
	/** "3 people", for a team's second line. */
	peopleLabel: (count: number) => string;
}): ShareOption[] {
	const me = myEmail?.toLowerCase();
	const teams: ShareOption[] = [];
	const people: ShareOption[] = [];
	for (const candidate of candidates) {
		if (candidate.kind === "team" && candidate.teamId) {
			const recipient: ShareRecipient = { kind: "team", teamId: candidate.teamId, name: candidate.name, memberCount: candidate.memberCount ?? 0 };
			const key = recipientKey(recipient);
			teams.push({
				key,
				recipient,
				title: candidate.name,
				subtitle: [peopleLabel(candidate.memberCount ?? 0), candidate.memberNames?.slice(0, 3).join(", ")].filter(Boolean).join(" · "),
				...(taken.has(key) ? { blocked: "listed" as const } : {}),
			});
		} else if (candidate.kind === "user" && candidate.email) {
			const recipient: ShareRecipient = { kind: "person", email: candidate.email, ...(candidate.name ? { name: candidate.name } : {}) };
			const key = recipientKey(recipient);
			const blocked = candidate.email.toLowerCase() === me ? "you" as const
				: taken.has(key) ? "listed" as const
					: candidate.workspaceMember ? "workspace" as const
						: undefined;
			people.push({ key, recipient, title: candidate.name || candidate.email, ...(candidate.name ? { subtitle: candidate.email } : {}), ...(blocked ? { blocked } : {}) });
		}
	}
	const typed = query.trim();
	const options = [...teams, ...people];
	if (looksLikeEmail(typed) && !people.some((option) => option.recipient.kind === "person" && option.recipient.email.toLowerCase() === typed.toLowerCase())) {
		const recipient: ShareRecipient = { kind: "person", email: typed };
		const key = recipientKey(recipient);
		const blocked = typed.toLowerCase() === me ? "you" as const : taken.has(key) ? "listed" as const : undefined;
		options.push({ key, recipient, title: typed, ...(blocked ? { blocked } : {}) });
	}
	return options;
}

/** The name a picked recipient shows. */
export function recipientName(recipient: ShareRecipient): string {
	return recipient.kind === "team" ? recipient.name : recipient.name || recipient.email;
}
