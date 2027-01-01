import { useSyncExternalStore } from "react";
import { forgetOnCloudAccountChange } from "./accountCaches";
import { participantBatches } from "./shared";
import type { CloudClient } from "./client";
import type { CloudSessionParticipant } from "./types";

// Who is in each shared Cloud session, for the board rows' circles and their
// "{name} working" status, as the desktop's useSessionParticipants reads them:
// one request per organization (and per hundred sessions), sessions nobody
// shared left out. Kept outside React state so a row re-renders only when its
// own people change. Reading it never marks this person present anywhere.

type Listener = () => void;
let people = new Map<string, readonly CloudSessionParticipant[]>();
/** The reader's control-plane user id: their circle reads "(you)", and their own work never shows as someone else's. */
let viewer: string | undefined;

export function setPeopleViewer(userId: string | undefined): void {
	viewer = userId;
}

export function peopleViewer(): string | undefined {
	return viewer;
}
const listeners = new Map<string, Set<Listener>>();
const pending = new Map<string, AbortController>();

export function needsLivePeople(sessionId: string): boolean {
	return people.has(sessionId) || listeners.has(sessionId);
}

const sameParticipants = (left: readonly CloudSessionParticipant[] | undefined, right: readonly CloudSessionParticipant[] | undefined) =>
	left === right || (left !== undefined && right !== undefined && left.length === right.length &&
		left.every((person, index) => {
			const other = right[index]!;
			return person.userId === other.userId && person.state === other.state && person.present === other.present && person.role === other.role && person.name === other.name && person.avatarUrl === other.avatarUrl;
		}));

/** Replaces what is known for the sessions read; a session read that nobody shares loses its people. */
export function setSessionPeople(read: readonly string[], next: ReadonlyMap<string, readonly CloudSessionParticipant[]>): void {
	const updated = new Map(people);
	const changed: string[] = [];
	for (const id of read) {
		const value = next.get(id);
		if (sameParticipants(people.get(id), value)) continue;
		if (value) updated.set(id, value);
		else updated.delete(id);
		changed.push(id);
	}
	if (!changed.length) return;
	people = updated;
	for (const id of changed) listeners.get(id)?.forEach((listener) => listener());
}

export function clearSessionPeople(): void {
	for (const controller of new Set(pending.values())) controller.abort();
	pending.clear();
	viewer = undefined;
	const ids = [...people.keys()];
	people = new Map();
	for (const id of ids) listeners.get(id)?.forEach((listener) => listener());
}
forgetOnCloudAccountChange(clearSessionPeople);

/** The people in a shared Cloud session, undefined when nobody shared it (or it isn't a Cloud session). */
export function useSessionPeople(sessionId: string | undefined): readonly CloudSessionParticipant[] | undefined {
	return useSyncExternalStore(
		(listener) => {
			if (!sessionId) return () => {};
			let set = listeners.get(sessionId);
			if (!set) listeners.set(sessionId, set = new Set());
			set.add(listener);
			return () => {
				set!.delete(listener);
				if (!set!.size) listeners.delete(sessionId);
			};
		},
		() => (sessionId ? people.get(sessionId) : undefined),
	);
}

/** Reads who is in these sessions, a request per organization and hundred sessions; a failed batch keeps what it had. */
export async function readSessionPeople(client: Pick<CloudClient, "listSessionParticipants">, byOrg: ReadonlyMap<string, readonly string[]>, options?: { skipPending?: boolean }): Promise<void> {
	await Promise.all([...byOrg].flatMap(([orgId, ids]) => {
		const unique = [...new Set(ids)];
		const wanted = options?.skipPending ? unique.filter((id) => !pending.has(id)) : unique;
		return participantBatches(wanted.sort()).map(async (batch) => {
			const controller = new AbortController();
			for (const id of batch) pending.set(id, controller);
			try {
				const { sessions } = await client.listSessionParticipants(orgId, batch, controller.signal);
				const current = batch.filter((id) => pending.get(id) === controller);
				if (current.length) setSessionPeople(current, new Map(sessions.map((entry) => [entry.sessionId, entry.participants])));
			} catch {
				// Circles are a convenience: a failed read keeps the last ones.
			} finally {
				for (const id of batch) if (pending.get(id) === controller) pending.delete(id);
			}
		});
	}));
}
