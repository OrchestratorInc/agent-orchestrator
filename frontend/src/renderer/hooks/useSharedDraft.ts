import { useCallback, useEffect, useRef, useState } from "react";
import { CloudCpError, type CloudCpClient, type CloudCpSessionDraft } from "../lib/cloud-cp";
import { splitCloudAttachmentReferences } from "../lib/cloud-attachments";
import { editSharedDraft, EMPTY_SHARED_DRAFT, readableDraft, rememberPaste, type SharedDraft } from "../lib/shared-draft";

/** At most how often a draft is shared while its writer types. */
export const DRAFT_PUBLISH_MS = 1_000;
/** How long after the last keystroke someone still counts as typing. */
export const TYPING_IDLE_MS = 5_000;
/** How often an open draft is shared again; the server drops one after a minute. */
export const DRAFT_KEEP_MS = 20_000;
const RETRY_MS = 2_000;
/** A draft that did not change is asked for again after this long: a server closing its long polls answers at once. */
const READ_AGAIN_MS = 1_000;
/** The server drops a draft this long after it was last shared. */
const DRAFT_EXPIRES_MS = 60_000;
/** Typing starts with one character: a longer text this window has not seen written was restored, and may hold a paste. */
const UNSEEN_DRAFT_CHARS = 1;
const HIDDEN_KEY = "ao.shared-draft.hidden";

type DraftClient = Pick<CloudCpClient, "publishSessionDraft" | "readSessionDraft">;

// A session's draft with its pasted parts, kept while another session is on screen.
const keptDrafts = new Map<string, SharedDraft>();

/** What this window has shared in a session. `shared` stays set until the server confirms the draft is gone. */
interface Publication {
	shared: boolean;
	sharedAt: number;
	busy: boolean;
	again?: () => void;
	/** How many composers have the session open. */
	open: number;
}
const publications = new Map<string, Publication>();

function publicationOf(sessionId: string): Publication {
	const known = publications.get(sessionId) ?? { shared: false, sharedAt: 0, busy: false, open: 0 };
	publications.set(sessionId, known);
	return known;
}

function readHidden(): boolean {
	try {
		return localStorage.getItem(HIDDEN_KEY) === "1";
	} catch {
		return false;
	}
}

export interface SharedDraftState {
	/** The composer holds text of this person's. */
	writing: boolean;
	/** They keep it to themselves: others see only that they are typing. */
	hidden: boolean;
	setHidden: (hidden: boolean) => void;
	noteDraft: (text: string, caret?: number, hadText?: boolean) => void;
	notePaste: (text: string) => void;
	clear: () => void;
}

/** Shares what this person writes with everyone else in the session, while someone else is there. */
export function useSharedDraft({ client, orgId, sessionId, active }: {
	client: DraftClient;
	orgId: string | undefined;
	sessionId: string;
	/** Someone else is here, and this person can write. */
	active: boolean;
}): SharedDraftState {
	const draft = useRef<SharedDraft>(keptDrafts.get(sessionId) ?? EMPTY_SHARED_DRAFT);
	const caret = useRef(0);
	const typedAt = useRef(0);
	const publishTimer = useRef<number | undefined>(undefined);
	const idleTimer = useRef<number | undefined>(undefined);
	const [writing, setWriting] = useState(false);
	const shownSession = useRef(sessionId);
	if (shownSession.current !== sessionId) {
		shownSession.current = sessionId;
		draft.current = keptDrafts.get(sessionId) ?? EMPTY_SHARED_DRAFT;
		window.clearTimeout(publishTimer.current);
		window.clearTimeout(idleTimer.current);
		publishTimer.current = undefined;
	}
	const mounted = useRef(false);
	const [hidden, setHiddenState] = useState(readHidden);
	const now = useRef({ active, hidden });
	now.current = { active, hidden };

	const publish = useCallback(async () => {
		// The refs hold the draft on screen: for one left meanwhile only a removal is right, or nothing while another composer has it.
		const left = !mounted.current || shownSession.current !== sessionId;
		if (!left) {
			window.clearTimeout(publishTimer.current);
			publishTimer.current = undefined;
		}
		if (!orgId) return;
		const publication = publicationOf(sessionId);
		if (publication.busy) {
			publication.again = () => void publish();
			return;
		}
		if (left && publication.open > 0) return;
		const { text, cursor } = readableDraft(draft.current, caret.current);
		const has = !left && text.trim() !== "" && now.current.active;
		if (!has && !publication.shared) return;
		publication.busy = true;
		if (has) {
			publication.shared = true;
			publication.sharedAt = Date.now();
		}
		try {
			await client.publishSessionDraft(orgId, sessionId, has
				? {
					text: now.current.hidden ? "…" : text, cursor: now.current.hidden ? 0 : cursor,
					typing: Date.now() - typedAt.current < TYPING_IDLE_MS, ...(now.current.hidden ? { hidden: true } : {}),
				}
				: { text: "", cursor: 0, typing: false });
			publication.shared = has;
		} catch {
			// Shared or removed again by the next keepalive; the draft itself is safe in the composer.
			// A closed chat has no keepalive, so its removal is tried until the server has dropped the draft anyway.
			if (publication.open === 0 && Date.now() - publication.sharedAt < DRAFT_EXPIRES_MS) {
				window.setTimeout(() => { if (publication.open === 0) void publish(); }, RETRY_MS);
			}
		} finally {
			publication.busy = false;
			const next = publication.again;
			publication.again = undefined;
			next?.();
		}
	}, [client, orgId, sessionId]);
	useEffect(() => {
		const publication = publicationOf(sessionId);
		publication.open += 1;
		mounted.current = true;
		return () => {
			publication.open -= 1;
			mounted.current = false;
			window.setTimeout(() => { if (publication.open === 0) void publish(); });
		};
	}, [publish, sessionId]);

	const noteDraft = useCallback((full: string, position?: number, hadText = false) => {
		const text = splitCloudAttachmentReferences(full).text;
		const edited = text !== draft.current.text;
		const restored = (text !== "" && hadText && !draft.current.text) || (!keptDrafts.has(sessionId) && text.length > UNSEEN_DRAFT_CHARS);
		// What someone wrote while alone was not meant for whoever opens the session next.
		const writtenAlone = edited && !now.current.active && text !== "";
		draft.current = restored || writtenAlone
			? { ...editSharedDraft(draft.current, text), pasted: [[0, text.length]] }
			: editSharedDraft(draft.current, text);
		keptDrafts.set(sessionId, draft.current);
		caret.current = Math.min(position ?? text.length, text.length);
		setWriting(text.trim() !== "");
		if (text.trim() === "") {
			window.clearTimeout(idleTimer.current);
			void publish();
			return;
		}
		if (edited && !restored) {
			typedAt.current = Date.now();
			window.clearTimeout(idleTimer.current);
			idleTimer.current = window.setTimeout(() => void publish(), TYPING_IDLE_MS + 50);
		}
		publishTimer.current ??= window.setTimeout(() => void publish(), DRAFT_PUBLISH_MS);
	}, [publish, sessionId]);

	const notePaste = useCallback((text: string) => {
		draft.current = rememberPaste(draft.current, text);
	}, []);

	const clear = useCallback(() => noteDraft(""), [noteDraft]);

	useEffect(() => {
		void publish();
		if (!active) return;
		const keep = window.setInterval(() => void publish(), DRAFT_KEEP_MS);
		return () => window.clearInterval(keep);
	}, [active, hidden, publish]);
	useEffect(() => () => {
		window.clearTimeout(publishTimer.current);
		window.clearTimeout(idleTimer.current);
	}, []);

	const setHidden = useCallback((next: boolean) => {
		try {
			localStorage.setItem(HIDDEN_KEY, next ? "1" : "0");
		} catch { /* This window still keeps the choice. */ }
		setHiddenState(next);
	}, []);

	return { writing, hidden, setHidden, noteDraft, notePaste, clear };
}

/** Someone's draft as they write it, while this person looks at it. */
export function useReadDraft({ client, orgId, sessionId, userId }: {
	client: DraftClient;
	orgId: string | undefined;
	sessionId: string;
	userId: string | undefined;
}): CloudCpSessionDraft | undefined {
	const [draft, setDraft] = useState<CloudCpSessionDraft>();
	useEffect(() => {
		setDraft(undefined);
		if (!orgId || !userId) return;
		const stop = new AbortController();
		void (async () => {
			let revision: number | undefined;
			while (!stop.signal.aborted) {
				try {
					const answer = await client.readSessionDraft(orgId, sessionId, userId, revision, { signal: stop.signal });
					if (stop.signal.aborted) return;
					const unchanged = revision === answer.draft.revision;
					revision = answer.draft.revision;
					setDraft(answer.draft);
					if (unchanged) await new Promise((resolve) => setTimeout(resolve, READ_AGAIN_MS));
				} catch (error) {
					if (stop.signal.aborted || (error instanceof CloudCpError && (error.status === 403 || error.status === 404))) {
						if (!stop.signal.aborted) setDraft(undefined);
						return;
					}
					await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
				}
			}
		})();
		return () => stop.abort();
	}, [client, orgId, sessionId, userId]);
	return draft?.userId === userId ? draft : undefined;
}
