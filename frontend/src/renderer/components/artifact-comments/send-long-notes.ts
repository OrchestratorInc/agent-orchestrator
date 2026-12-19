import { longArtifactNoteMessages, sessionArtifactNotes } from "../chat/ArtifactNotesCards";
import { useArtifactCommentsStore } from "../../stores/artifact-comments-store";

/** By note, the messages of it the agent already has: a retry goes on after them. */
const partsSent = new Map<string, readonly string[]>();

/** Sends each waiting note too long for one message as several, in order; returns the ids of those that went whole. */
export async function sendLongArtifactNotes({ held, ids, key, maxBytes, onSent, send, sessionId, hostId }: {
	held: ReadonlySet<string>;
	ids?: ReadonlySet<string>;
	key?: string;
	maxBytes?: number;
	onSent?: (ids: readonly string[]) => void;
	send: (message: string) => Promise<void>;
	sessionId: string;
	hostId?: string;
}): Promise<string[]> {
	const store = useArtifactCommentsStore.getState();
	const done: string[] = [];
	const waiting = sessionArtifactNotes(store, sessionId, hostId)
		.filter((entry) => !key || entry.key === key)
		.flatMap(({ artifact, notes }) => notes.filter((note) => !held.has(note.id) && (!ids || ids.has(note.id))).map((note) => ({ artifact, note })));
	for (const { artifact, note } of waiting) {
		// Another send may have taken it, or it was removed, while the one before went.
		const now = useArtifactCommentsStore.getState();
		if (now.sending.includes(note.id) || !Object.values(now.pending).some((entry) => entry.comments.includes(note))) continue;
		const messages = longArtifactNoteMessages(artifact, note, maxBytes);
		if (!messages) continue;
		const before = partsSent.get(note.id) ?? [];
		let next = 0;
		while (next < messages.length - 1 && messages[next] === before[next]) next += 1;
		store.markSending([note.id]);
		try {
			for (; next < messages.length; next += 1) {
				await send(messages[next]!);
				partsSent.set(note.id, messages.slice(0, next + 1));
			}
		} catch (error) {
			store.unmarkSending([note.id]);
			throw error;
		}
		partsSent.delete(note.id);
		store.settle([note.id]);
		onSent?.([note.id]);
		done.push(note.id);
	}
	return done;
}
