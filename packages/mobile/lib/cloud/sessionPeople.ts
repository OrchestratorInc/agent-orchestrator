import type { CloudSessionLive, CloudSessionParticipant } from "./types";
import type { ComposerLeaseView } from "./useComposerLease";

// The people in a shared Cloud session, as the desktop shows them
// (frontend/src/renderer/lib/session-people.ts and SharedComposerNotice.tsx):
// circles on its board row and in its header, whoever is writing to the agent
// first, then whoever is in line, then whoever has it open; and the strip
// above the composer saying who is here and who is writing.

export type SessionPerson = Pick<CloudSessionParticipant, "userId" | "name" | "avatarUrl" | "present" | "state">;

/** At most this many circles show; the rest fold into "+N". */
export const SESSION_PEOPLE_SHOWN = 2;
const NAMES_SHOWN = 3;
export const SOMEONE = "Someone";

const STATE_ORDER: Record<SessionPerson["state"], number> = { working: 0, waiting: 1, idle: 2 };

/** People in the order the circles show them. Stable within each group. */
export function orderSessionPeople<T extends SessionPerson>(people: readonly T[]): T[] {
	return people
		.map((person, index) => ({ person, index }))
		.sort((left, right) =>
			STATE_ORDER[left.person.state] - STATE_ORDER[right.person.state] ||
			Number(right.person.present) - Number(left.person.present) ||
			left.index - right.index)
		.map(({ person }) => person);
}

/**
 * Everyone with the session open, from the participants the lists last read:
 * what the session shows while its live state is on its way, so the people
 * the board showed are there the moment the session opens.
 */
export function sessionPeopleFromParticipants(participants: readonly CloudSessionParticipant[]): SessionPerson[] {
	return participants.filter((person) => person.present).map((person) => ({
		userId: person.userId,
		name: person.name,
		...(person.avatarUrl ? { avatarUrl: person.avatarUrl } : {}),
		present: true,
		state: person.state,
	}));
}

/**
 * What a writer's locked field says while the session's live state is on its
 * way: whoever else the lists last read as writing to the agent holds the turn,
 * so nobody types into a turn that isn't theirs. The live state then names
 * them in the strip above, and takes over the lock.
 */
export function listedWriterPlaceholder(people: readonly SessionPerson[], me: string | undefined): string | undefined {
	const writer = people.find((person) => person.state === "working" && person.userId !== me);
	return writer ? `${writer.name || SOMEONE} is writing…` : undefined;
}

/** A guest has the session open with someone else, as the desktop's hasLiveShare: teammates alone write on their own. */
export function hasLiveShare(live: CloudSessionLive): boolean {
	return Boolean(live.you && live.viewers.some((viewer) => viewer.userId === live.you)
		&& live.viewers.some((viewer) => viewer.userId && viewer.userId !== live.you)
		&& live.viewers.some((viewer) => viewer.userId && (viewer.role === "editor" || viewer.role === "viewer")));
}

/** Everyone with the session open, from its live state, with what they are doing. */
export function sessionPeopleFromLive(live: CloudSessionLive): SessionPerson[] {
	const waiting = new Set(live.composer.waitlist.map((waiter) => waiter.userId));
	const typing = new Set(live.collaboration?.people.flatMap((person) => person.typing ? [person.userId] : []));
	return live.viewers.map((viewer) => ({
		userId: viewer.userId,
		name: viewer.name,
		...(viewer.avatarUrl ? { avatarUrl: viewer.avatarUrl } : {}),
		present: true,
		state: live.composer.holder?.userId === viewer.userId || typing.has(viewer.userId) ? "working" : waiting.has(viewer.userId) ? "waiting" : "idle",
	}));
}

/** Initials for a person's circle: up to two letters from their name. */
export function personInitials(name: string): string {
	const letters = name.trim().split(/[\s._-]+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase() ?? "");
	return letters.join("") || "?";
}

/** What a person is doing, as the desktop's people list says it. */
export function personStateLabel(state: SessionPerson["state"]): string {
	return state === "working" ? "working" : state === "waiting" ? "in line" : "idle";
}

/** A person's name in a list, "(you)" after the reader's own. */
export function personName(person: Pick<SessionPerson, "userId" | "name">, me: string | undefined): string {
	const name = person.name || SOMEONE;
	return person.userId === me ? `${name} (you)` : name;
}

/** The circles' accessibility label: everyone in the session. */
export function sessionPeopleLabel(people: readonly SessionPerson[], me: string | undefined): string {
	return `People in this session: ${orderSessionPeople(people).map((person) => personName(person, me)).join(", ")}`;
}

function nameList(names: string[]): string {
	const shown = names.slice(0, NAMES_SHOWN).join(", ");
	return names.length > NAMES_SHOWN ? `${shown} +${names.length - NAMES_SHOWN}` : shown;
}

export type SharedNoticeModel = {
	status: string;
	detail?: string;
	/** The actions the strip offers, in the desktop's order. */
	actions: ("requestTurn" | "leaveLine" | "takeOver")[];
};

/**
 * The strip above a shared session's composer: who is writing to the agent,
 * the reader's place in line, and the actions that change it. Undefined while
 * nobody holds the turn to write: who else is here is the people chip's to show.
 */
export function sharedNoticeModel(live: CloudSessionLive, lease: Pick<ComposerLeaseView, "holding" | "holder" | "position" | "canTakeOver">, me: string): SharedNoticeModel | undefined {
	const waiting = live.composer.waitlist.filter((waiter) => waiter.userId !== me);
	const readOnly = live.viewers.find((viewer) => viewer.userId === me)?.role === "viewer";
	if (!lease.holding && !lease.holder) return undefined;
	// Writing alone needs no strip: the turn matters once a guest is here.
	if (lease.holding && !hasLiveShare(live) && waiting.length === 0) return undefined;
	const status = lease.holding ? "Your turn to write to the agent" : `${lease.holder!.name || SOMEONE} is writing to the agent`;
	const detail = lease.position ? `You're number ${lease.position} in line`
		: waiting.length > 0 ? `Waiting: ${nameList(waiting.map((waiter) => waiter.name || SOMEONE))}`
			: undefined;
	const actions: SharedNoticeModel["actions"] = [];
	if (!readOnly && !lease.holding && lease.holder && !lease.position) actions.push("requestTurn");
	if (lease.position) actions.push("leaveLine");
	if (lease.holder && lease.canTakeOver) actions.push("takeOver");
	return { status, ...(detail ? { detail } : {}), actions };
}
