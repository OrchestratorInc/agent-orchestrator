import { heldArtifactNoteIds, releaseCarriedArtifactComments, settleCarriedArtifactComments, takeSessionArtifactComments } from "../chat/ArtifactNotesCards";
import { useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { DAEMON_SEND_MAX_BYTES, daemonSessionSender, type SessionMessageSender } from "./ArtifactChatDock";

/** Notes in `held` ride an earlier message and are skipped; a failed send puts its notes back and throws. */
export async function sendFileNotes(key: string, owner: { sessionId: string; hostId?: string }, send: SessionMessageSender | undefined, fallbackError: string, ids: ReadonlySet<string>): Promise<{ sent: number; left: number; held: number }> {
	const { sessionId, hostId } = owner;
	const { sending } = useArtifactCommentsStore.getState();
	const earlier = heldArtifactNoteIds(sessionId, hostId);
	const held = [...ids].filter((id) => earlier.has(id) || sending.includes(id)).length;
	const left = new Set([...ids].filter((id) => !earlier.has(id) && !sending.includes(id)));
	let sent = 0;
	for (;;) {
		const carried = takeSessionArtifactComments(sessionId, hostId, "", send ? undefined : DAEMON_SEND_MAX_BYTES, heldArtifactNoteIds(sessionId, hostId), key, left);
		if (!carried) break;
		try {
			await (send ?? daemonSessionSender(sessionId, hostId, fallbackError))(carried.text);
		} catch (error) {
			releaseCarriedArtifactComments(carried);
			throw error;
		}
		settleCarriedArtifactComments(carried);
		for (const id of carried.ids) left.delete(id);
		sent += carried.ids.length;
	}
	const waiting = new Set((useArtifactCommentsStore.getState().pending[key]?.comments ?? []).map((note) => note.id));
	return { sent, left: [...left].filter((id) => waiting.has(id)).length, held };
}
