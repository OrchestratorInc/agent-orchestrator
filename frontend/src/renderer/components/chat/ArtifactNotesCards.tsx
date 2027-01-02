import { useArtifactName } from "../../hooks/useMoreArtifacts";
import { useMemo } from "react";
import { create } from "zustand";
import { useTranslation } from "react-i18next";
import { formatArtifactBatchesWithMessage } from "../../../shared/artifact-comment-batch";
import { CLOUD_CHAT_MESSAGE_BYTES } from "../../../shared/chat-excerpt";
import { useCommentPlaceLabel } from "../artifact-comments/comment-place-label";
import {
	artifactCommentsHost,
	useArtifactCommentsStore,
	type PendingArtifact,
	type PendingArtifactComment,
} from "../../stores/artifact-comments-store";
import { useUiStore } from "../../stores/ui-store";
import { ChatAnnotationSummary, type ChatAnnotationSummaryItem } from "./ChatAnnotationSummary";

/** One artifact of the session with notes waiting for the next message, and its key in the store. */
export type SessionArtifactNotes = { key: string; artifact: PendingArtifact; notes: PendingArtifactComment[] };

/** In the order each file's first note was added, leaving out notes already on their way. */
export function sessionArtifactNotes(state: Pick<ReturnType<typeof useArtifactCommentsStore.getState>, "pending" | "sending">, sessionId: string, hostId?: string): SessionArtifactNotes[] {
	const host = artifactCommentsHost(hostId);
	return Object.entries(state.pending)
		.filter(([, artifact]) => artifact.sessionId === sessionId && artifact.hostId === host)
		.map(([key, artifact]) => ({ key, artifact, notes: artifact.comments.filter((comment) => !state.sending.includes(comment.id)) }))
		.filter((entry) => entry.notes.length > 0)
		.sort((a, b) => a.notes[0]!.createdAt.localeCompare(b.notes[0]!.createdAt) || a.key.localeCompare(b.key));
}

/** The session's waiting notes, for the chat box: one entry per artifact. */
export function useSessionArtifactNotes(sessionId: string, hostId?: string): SessionArtifactNotes[] {
	const pending = useArtifactCommentsStore((state) => state.pending);
	const sending = useArtifactCommentsStore((state) => state.sending);
	return useMemo(() => sessionArtifactNotes({ pending, sending }, sessionId, hostId), [hostId, pending, sending, sessionId]);
}

/** The notes travelling inside one chat message, and that message's text. */
export type CarriedArtifactComments = { ids: readonly string[]; text: string };

/** Notes that do not fit with `typed` in one message wait for the next; `held` notes wait for their retry. */
export function takeSessionArtifactComments(sessionId: string, hostId: string | undefined, typed: string, maxBytes = CLOUD_CHAT_MESSAGE_BYTES, held: ReadonlySet<string> = new Set(), onlyKey?: string, onlyIds?: ReadonlySet<string>): CarriedArtifactComments | null {
	// A slash command must stay first in its message.
	if (typed.trimStart().startsWith("/")) return null;
	const state = useArtifactCommentsStore.getState();
	// A note too long for any message on its own (a whole thread) stays in the chat box; the rest still go.
	const entries = sessionArtifactNotes(state, sessionId, hostId)
		.filter((entry) => !onlyKey || entry.key === onlyKey)
		.map((entry) => ({ ...entry, notes: entry.notes.filter((note) => !held.has(note.id) && (!onlyIds || onlyIds.has(note.id)) && fitsOneMessage(entry.artifact, note, maxBytes)) }))
		.filter((entry) => entry.notes.length > 0);
	if (entries.length === 0) return null;
	// A note longer than a message's comment takes (a whole thread) goes as several, and only whole.
	const parts = entries.map(({ notes }) => notes.map((note) => feedbackParts(note.feedback, undefined, note.shared)));
	const format = (chosen: readonly number[]) => formatArtifactBatchesWithMessage(
		entries.flatMap(({ artifact, notes }, index) => (chosen[index] ? [{
			path: artifact.path,
			name: artifact.name,
			comments: notes.slice(0, chosen[index]).flatMap(({ place, shared }, at) => parts[index]![at]!.map((feedback) => ({ place, feedback, shared }))),
		}] : [])),
		typed,
		maxBytes,
	);
	const first = format(entries.map(({ notes }) => notes.length));
	if (!first) return null;
	// How many of each file's notes fit with every part, and how many parts those are.
	const whole = parts.map((noteParts, index) => {
		let left = first.counts[index] ?? 0;
		let count = 0;
		for (const part of noteParts) {
			if (left < part.length) break;
			left -= part.length;
			count += 1;
		}
		return count;
	});
	if (whole.every((count) => count === 0)) return null;
	const cut = whole.some((count, index) => parts[index]!.slice(0, count).reduce((sum, part) => sum + part.length, 0) !== (first.counts[index] ?? 0));
	const formatted = cut ? format(whole) : first;
	if (!formatted) return null;
	const ids = entries.flatMap(({ notes }, index) => notes.slice(0, whole[index]).map((note) => note.id));
	state.markSending(ids);
	return { ids, text: formatted.message };
}

function noteMessage(artifact: PendingArtifact, note: PendingArtifactComment, parts: readonly string[], maxBytes: number) {
	return formatArtifactBatchesWithMessage([{ path: artifact.path, name: artifact.name, comments: parts.map((feedback) => ({ place: note.place, feedback, shared: note.shared })) }], "", maxBytes);
}

function fitsOneMessage(artifact: PendingArtifact, note: PendingArtifactComment, maxBytes: number): boolean {
	const parts = feedbackParts(note.feedback, undefined, note.shared);
	return noteMessage(artifact, note, parts, maxBytes)?.counts[0] === parts.length;
}

/** Less room than this for a message's comment, beside its file and place, is not worth sending in. */
const MIN_PART_BYTES = 200;

/** The messages that carry a note too long for one; null when it fits one, or its file and place leave no room. */
export function longArtifactNoteMessages(artifact: PendingArtifact, note: PendingArtifactComment, maxBytes = CLOUD_CHAT_MESSAGE_BYTES): string[] | null {
	if (fitsOneMessage(artifact, note, maxBytes)) return null;
	const room = maxBytes - byteLength(noteMessage(artifact, note, [""], Number.POSITIVE_INFINITY)!.message);
	if (room < MIN_PART_BYTES) return null;
	const messages: string[] = [];
	for (let rest = feedbackParts(note.feedback, room, note.shared); rest.length > 0;) {
		const next = noteMessage(artifact, note, rest, maxBytes);
		if (!next) return null;
		messages.push(next.message);
		rest = rest.slice(next.counts[0]);
	}
	return messages;
}

const utf8 = new TextEncoder();
const byteLength = (text: string) => utf8.encode(text).length;

/** The most of a note one comment in a message carries; the rest follows as more comments on the same place. */
const FEEDBACK_MAX_LENGTH = 1800;
const CONTINUED = "(continued) ";
const FEEDBACK_PART_LENGTH = FEEDBACK_MAX_LENGTH - CONTINUED.length;

/** The most of an author's name the rest of their cut comment repeats: a part always has room for some of the comment. */
const CONTINUED_AUTHOR_LENGTH = 30;

/** What the rest of a published comment starts with: its author's name again, which its line starts with (threadNoteText). */
function continuedBy(line: string): string {
	const end = line.indexOf(": ");
	if (end < 0) return CONTINUED;
	const name = [...line.slice(0, end)];
	return `${name.length > CONTINUED_AUTHOR_LENGTH ? `${name.slice(0, CONTINUED_AUTHOR_LENGTH).join("")}…` : name.join("")}: ${CONTINUED}`;
}

/** A note's feedback in parts that each fit one comment: whole paragraphs where they fit, a long one cut. With `shared`, every part starts with the name of whoever wrote it. */
export function feedbackParts(feedback: string, maxBytes = Number.POSITIVE_INFINITY, shared = false): string[] {
	const text = feedback.trim();
	if (text.length <= FEEDBACK_MAX_LENGTH && byteLength(text) <= maxBytes) return [text];
	const partBytes = maxBytes - CONTINUED.length;
	const parts: string[] = [];
	let current = "";
	for (const block of text.split("\n\n")) {
		let piece = block;
		while (piece) {
			const joined = current ? `${current}\n\n${piece}` : piece;
			if (joined.length <= FEEDBACK_PART_LENGTH && byteLength(joined) <= partBytes) {
				current = joined;
				piece = "";
			} else if (current) {
				parts.push(current);
				current = "";
			} else {
				const start = startWithin(piece, partBytes);
				parts.push(start);
				// Without its author's name, the rest could pass for a line by whoever it names.
				piece = (shared ? continuedBy(piece) : "") + piece.slice(start.length);
			}
		}
	}
	if (current) parts.push(current);
	return parts.map((part, index) => (index === 0 || shared ? part : CONTINUED + part));
}

/** As much of the start of `text` as one part takes, never half a character. */
function startWithin(text: string, maxBytes: number): string {
	let length = 0;
	let bytes = 0;
	for (const character of text) {
		bytes += byteLength(character);
		if (length > 0 && (length + character.length > FEEDBACK_PART_LENGTH || bytes > maxBytes)) break;
		length += character.length;
	}
	return text.slice(0, length);
}

/** With `sent`, a note edited since it was carried stays in the chat box: the agent has its old text. */
export function settleCarriedArtifactComments(carried: CarriedArtifactComments, sent?: Readonly<Record<string, string>>): void {
	const state = useArtifactCommentsStore.getState();
	if (!sent) {
		state.settle(carried.ids);
		return;
	}
	const now = artifactNoteSignatures(carried.ids);
	const edited = new Set(carried.ids.filter((id) => sent[id] !== undefined && now.has(id) && now.get(id) !== sent[id]));
	state.settle(carried.ids.filter((id) => !edited.has(id)));
	if (edited.size > 0) state.unmarkSending([...edited]);
}

/** A chat message's notes, kept until its outcome is known; `sent` holds each note's signature then. */
export type CarriedByMessage = { carried: CarriedArtifactComments; typed: string; sessionId: string; hostId?: string; sent?: Record<string, string> };

const CARRIED_STORAGE_KEY = "ao.artifactComments.carried";
// Where localStorage is unavailable: this run only.
let carriedFallback: Record<string, CarriedByMessage> | undefined;

function isCarriedEntry(value: unknown): value is CarriedByMessage {
	if (!value || typeof value !== "object") return false;
	const entry = value as Partial<CarriedByMessage>;
	return typeof entry.typed === "string" && typeof entry.sessionId === "string" && (entry.hostId === undefined || typeof entry.hostId === "string") &&
		Boolean(entry.carried) && typeof entry.carried?.text === "string" && Array.isArray(entry.carried?.ids) && entry.carried.ids.every((id) => typeof id === "string") &&
		(entry.sent === undefined || (typeof entry.sent === "object" && entry.sent !== null && Object.values(entry.sent).every((value) => typeof value === "string")));
}

/** Saved so a retry after a restart resolves the same notes and none reaches the agent twice. */
export function readCarriedByMessage(): Record<string, CarriedByMessage> {
	if (carriedFallback) return carriedFallback;
	try {
		const raw = window.localStorage.getItem(CARRIED_STORAGE_KEY);
		const parsed: unknown = raw ? JSON.parse(raw) : {};
		if (!parsed || typeof parsed !== "object") return {};
		return Object.fromEntries(Object.entries(parsed).filter(([, entry]) => isCarriedEntry(entry))) as Record<string, CarriedByMessage>;
	} catch {
		return {};
	}
}

export const useCarriedMessageVersion = create(() => 0);

function writeCarriedByMessage(next: Record<string, CarriedByMessage>): void {
	try {
		if (Object.keys(next).length === 0) window.localStorage.removeItem(CARRIED_STORAGE_KEY);
		else window.localStorage.setItem(CARRIED_STORAGE_KEY, JSON.stringify(next));
		carriedFallback = undefined;
	} catch {
		carriedFallback = next;
	}
	useCarriedMessageVersion.setState((version) => version + 1);
}

export function setCarriedByMessage(messageId: string, entry: CarriedByMessage): void {
	writeCarriedByMessage({ ...readCarriedByMessage(), [messageId]: entry });
}

/** An open chat's composer tells which messages it still keeps: only they hold their notes. */
const liveMessageSources = new Map<string, () => ReadonlySet<string> | undefined>();
const liveSourceKey = (sessionId: string, hostId: string | undefined) => `${artifactCommentsHost(hostId) ?? ""}\u0000${sessionId}`;

export function provideLiveArtifactMessages(sessionId: string, hostId: string | undefined, live: () => ReadonlySet<string> | undefined): () => void {
	const key = liveSourceKey(sessionId, hostId);
	liveMessageSources.set(key, live);
	return () => {
		if (liveMessageSources.get(key) === live) liveMessageSources.delete(key);
	};
}

/** Notes carried by a message of unknown outcome wait for its retry; with `live`, only kept messages hold. */
export function heldArtifactNoteIds(sessionId: string, hostId: string | undefined, live: ReadonlySet<string> | undefined = liveMessageSources.get(liveSourceKey(sessionId, hostId))?.()): Set<string> {
	const host = artifactCommentsHost(hostId) ?? "";
	return new Set(Object.entries(readCarriedByMessage())
		.filter(([id, entry]) => entry.sessionId === sessionId && (artifactCommentsHost(entry.hostId) ?? "") === host && (!live || live.has(id)))
		.flatMap(([, entry]) => entry.carried.ids));
}

/** Each saved note's place and comment, by id, to tell later whether it changed. */
export function artifactNoteSignatures(ids: readonly string[]): Map<string, string> {
	const wanted = new Set(ids);
	const signatures = new Map<string, string>();
	for (const artifact of Object.values(useArtifactCommentsStore.getState().pending)) {
		for (const comment of artifact.comments) {
			if (wanted.has(comment.id)) signatures.set(comment.id, JSON.stringify([comment.place, comment.feedback]));
		}
	}
	return signatures;
}

/** Notes still saved exactly as in `signatures`, and not on their way unless `includeSending`. */
export function unchangedArtifactNoteIds(signatures: ReadonlyMap<string, string>, includeSending = false): string[] {
	const { sending } = useArtifactCommentsStore.getState();
	const now = artifactNoteSignatures([...signatures.keys()]);
	return [...signatures.keys()].filter((id) => (includeSending || !sending.includes(id)) && now.get(id) === signatures.get(id));
}

export function forgetCarriedByMessage(messageIds: readonly string[]): void {
	const saved = readCarriedByMessage();
	if (!messageIds.some((id) => id in saved)) return;
	const next = { ...saved };
	for (const id of messageIds) delete next[id];
	writeCarriedByMessage(next);
}

/** The message carrying them did not go: they are back in the chat box. */
export function releaseCarriedArtifactComments(carried: CarriedArtifactComments): void {
	useArtifactCommentsStore.getState().unmarkSending(carried.ids);
}

/** A retry of the message that carried them: on their way again, if still saved. */
export function remarkCarriedArtifactComments(carried: CarriedArtifactComments): void {
	const state = useArtifactCommentsStore.getState();
	// Wherever they are kept now: a rename can have moved their list.
	const saved = new Set(Object.values(state.pending).flatMap((artifact) => artifact.comments.map((comment) => comment.id)));
	state.markSending(carried.ids.filter((id) => saved.has(id)));
}

/** An artifact's waiting notes as one chat annotation card, its popover paging through them. */
function ArtifactNotesCard({ entry, onOpen }: { entry: SessionArtifactNotes; onOpen?: (entry: SessionArtifactNotes, noteId: string) => void }) {
	const nameOf = useArtifactName();
	const placeLabel = useCommentPlaceLabel();
	const { key, artifact, notes } = entry;
	const items = useMemo(() => notes.map((note, index): ChatAnnotationSummaryItem => {
		const quote = note.place.kind === "selection" ? note.place.quote : undefined;
		return {
			id: note.id,
			order: index,
			// A point or box of an image has no words for its place: the file names it.
			text: quote ?? placeLabel(note.place) ?? nameOf(artifact.name),
			plain: quote === undefined,
			comment: note.feedback || undefined,
			source: nameOf(artifact.name),
		};
	}), [artifact.name, nameOf, notes, placeLabel]);
	const remove = useArtifactCommentsStore((state) => state.remove);
	const clear = useArtifactCommentsStore((state) => state.clear);
	return (
		<ChatAnnotationSummary
			annotations={items}
			appearance="card"
			testId="artifact-notes-card"
			onRemove={(item) => item.id && remove(key, item.id)}
			onRemoveAll={() => clear(key)}
			onSelect={onOpen ? (item) => item.id && onOpen(entry, item.id) : undefined}
		/>
	);
}

/** The session's waiting artifact notes, one card per file, first in the chat box's attachment row. */
export function ArtifactNotesCards({ entries, onOpen }: { entries: readonly SessionArtifactNotes[]; onOpen?: (entry: SessionArtifactNotes, noteId: string) => void }) {
	const { t } = useTranslation();
	if (entries.length === 0) return null;
	return (
		<div aria-label={t("artifactComments.local.listLabel")} className="contents" role="group">
			{entries.map((entry) => <ArtifactNotesCard entry={entry} key={entry.key} onOpen={onOpen} />)}
		</div>
	);
}

/** Opens a note's artifact in its session's viewer, with the note shown. */
export function openArtifactNote(entry: SessionArtifactNotes, noteId: string): void {
	useUiStore.getState().requestWorkspaceFileOpen(entry.artifact.sessionId, entry.artifact.path, entry.artifact.hostId, "artifact");
	// A note is shown as the thread it came from, on the file.
	const threadId = entry.artifact.comments.find((note) => note.id === noteId)?.threadId;
	if (!threadId) return;
	const store = useArtifactCommentsStore.getState();
	// A resolved thread has no card on the file: the thread list shows it.
	if (store.pending[entry.key]?.threads?.find((thread) => thread.id === threadId)?.resolvedAt) store.setListed({ key: entry.key, id: threadId });
	else store.setShown({ key: entry.key, id: threadId });
}
