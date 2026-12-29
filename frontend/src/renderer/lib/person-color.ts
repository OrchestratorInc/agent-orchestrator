import type { CloudCpArtifactSelection, CloudCpSessionLive } from "./cloud-cp";

const PERSON_COLORS = new Set(["orange", "amber", "green", "teal", "blue", "violet", "pink"]);

/** The colour that stands for a person in a shared session, or a neutral one for a name this app does not know. */
export function personColor(color: string | undefined): string {
	return color && PERSON_COLORS.has(color) ? `var(--account-color-${color})` : "var(--muted-foreground)";
}

export interface SharedPerson {
	userId: string;
	name: string;
	avatarUrl?: string;
	color: string;
	canWrite: boolean;
	typing: boolean;
	draft?: "visible" | "hidden";
	/** What they have selected in one of the session's artifacts. */
	selection?: CloudCpArtifactSelection;
}

export function hasLiveShare(live: CloudCpSessionLive): boolean {
	return Boolean(live.you && live.viewers.some((viewer) => viewer.userId === live.you)
		&& live.viewers.some((viewer) => viewer.userId && viewer.userId !== live.you)
		&& live.viewers.some((viewer) => viewer.userId && (viewer.role === "editor" || viewer.role === "viewer")));
}

/** Everyone else in a session people write in together, whoever is typing first. */
export function sharedPeople(live: CloudCpSessionLive | undefined, someone: string): SharedPerson[] {
	if (!live || !hasLiveShare(live)) return [];
	const people = new Map(live.collaboration?.people.map((person) => [person.userId, person]));
	return live.viewers
		.filter((viewer) => viewer.userId && viewer.userId !== live.you)
		.map((viewer) => {
			const person = people.get(viewer.userId);
			return {
				userId: viewer.userId, name: viewer.name || someone, avatarUrl: viewer.avatarUrl, color: personColor(person?.color),
				canWrite: person?.canWrite ?? viewer.role !== "viewer", typing: person?.typing ?? false, draft: person?.draft, selection: person?.selection,
			};
		})
		.sort((left, right) => Number(right.typing) - Number(left.typing));
}
