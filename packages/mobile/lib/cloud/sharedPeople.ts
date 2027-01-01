import { botColorHex, isBotColor, type BotScheme } from "../../../shared/orchestrator/bot-look";
import { hasLiveShare, SOMEONE } from "./sessionPeople";
import type { CloudCollaboration, CloudSessionLive } from "./types";

// The people in a session everyone writes in together, as the desktop's
// frontend/src/renderer/lib/person-color.ts reads them.

export type SharedPerson = {
	userId: string;
	name: string;
	avatarUrl?: string;
	/** Undefined for a colour this app does not know. */
	color?: string;
	canWrite: boolean;
	typing: boolean;
	draft?: "visible" | "hidden";
};

/** Everyone else here while the session is shared live, whoever is typing first. */
export function sharedPeople(live: CloudSessionLive | undefined, scheme: BotScheme): SharedPerson[] {
	if (!live || !hasLiveShare(live)) return [];
	const people = new Map(live.collaboration?.people.map((person) => [person.userId, person]));
	return live.viewers
		.filter((viewer) => viewer.userId && viewer.userId !== live.you)
		.map((viewer) => {
			const person = people.get(viewer.userId);
			return {
				userId: viewer.userId, name: viewer.name || SOMEONE, ...(viewer.avatarUrl ? { avatarUrl: viewer.avatarUrl } : {}),
				...(person && isBotColor(person.color) ? { color: botColorHex(person.color, scheme) } : {}),
				canWrite: person?.canWrite ?? viewer.role !== "viewer", typing: person?.typing ?? false, ...(person?.draft ? { draft: person.draft } : {}),
			};
		})
		.sort((left, right) => Number(right.typing) - Number(left.typing));
}

export function nameList(names: readonly string[], word = "and"): string {
	if (names.length < 2) return names[0] ?? "";
	return `${names.slice(0, -1).join(", ")}${names.length > 2 ? "," : ""} ${word} ${names.at(-1)}`;
}

/** Who is typing and who is here, as a screen reader says it. */
export function presenceLabel(people: readonly SharedPerson[]): string {
	const say = (group: readonly SharedPerson[], what: string) => group.length ? [`${nameList(group.map((person) => person.name))} ${group.length === 1 ? "is" : "are"} ${what}.`] : [];
	return [...say(people.filter((person) => person.typing), "typing"), ...say(people.filter((person) => !person.typing), "here")].join(" ");
}

/** The strip shows while someone else is here, while the reader can only watch, or with something to answer. */
export function sharedStripShows({ people, collaboration, canWrite, waitingFor }: { people: readonly SharedPerson[]; collaboration: CloudCollaboration; canWrite: boolean; waitingFor?: string }): boolean {
	return people.length > 0 || !canWrite || Boolean(waitingFor) || Boolean(collaboration.writeRequests?.length);
}
