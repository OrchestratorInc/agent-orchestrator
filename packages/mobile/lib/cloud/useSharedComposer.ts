import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { editSharedDraft, EMPTY_SHARED_DRAFT, readableDraft, type SharedDraft } from "../../../shared/chat/shared-draft";
import type { CloudClient } from "./client";
import { CloudError, cloudErrorMessage } from "./errors";
import { sharedPeople, type SharedPerson } from "./sharedPeople";
import type { CloudCollaboration, CloudSessionDraft, CloudSessionLive, CloudWriteRequest } from "./types";

// This person's part in a session everyone writes in together, as the
// desktop's useSharedComposer and useSharedDraft drive it.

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
/** A phone's field never says that a paste happened, so a longer insert counts as one. */
const PASTE_CHARS = 12;
const HIDDEN_KEY = "cloud.sharedDraft.hidden";

// A session's draft with its pasted parts, kept while another session is on screen.
const keptDrafts = new Map<string, SharedDraft>();

/** What this app has shared in a session. `shared` stays set until the server confirms the draft is gone. */
type Publication = { shared: boolean; sharedAt: number; busy: boolean; again?: () => void; /** How many fields have the session open. */ open: number };
const publications = new Map<string, Publication>();

function publicationOf(sessionId: string): Publication {
	const known = publications.get(sessionId) ?? { shared: false, sharedAt: 0, busy: false, open: 0 };
	publications.set(sessionId, known);
	return known;
}

type SharedClient = Pick<CloudClient, "publishSessionDraft" | "readSessionDraft" | "askToWrite" | "decideWriteRequest">;
type Where = { client: SharedClient; orgId: string | undefined; sessionId: string };

export type SharedDraftState = {
	writing: boolean;
	/** They keep it to themselves: others see only that they are typing. */
	hidden: boolean;
	setHidden(hidden: boolean): void;
	/** `restored` is text the field put back from an earlier visit, which its writer did not type for the people here now. */
	noteDraft(text: string, caret?: number, restored?: boolean): void;
};

export function useSharedDraft({ client, orgId, sessionId, active }: Where & { active: boolean }): SharedDraftState {
	const draft = useRef<SharedDraft>(keptDrafts.get(sessionId) ?? EMPTY_SHARED_DRAFT);
	const caret = useRef(0);
	const typedAt = useRef(0);
	const publishTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const idleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const [writingIn, setWritingIn] = useState<string>();
	const opened = useRef<string | undefined>(undefined);
	// Hidden unless this person chose to share: a field that cannot report pastes may show a short password.
	const [choice, setChoice] = useState<boolean>();
	const hidden = choice ?? true;
	const now = useRef({ active, hidden });
	now.current = { active, hidden };
	// Another session's draft starts afresh, before its field can add to this one's.
	const drafting = useRef(sessionId);
	if (drafting.current !== sessionId) {
		drafting.current = sessionId;
		draft.current = keptDrafts.get(sessionId) ?? EMPTY_SHARED_DRAFT;
		caret.current = 0;
		typedAt.current = 0;
		clearTimeout(publishTimer.current);
		clearTimeout(idleTimer.current);
		publishTimer.current = undefined;
	}
	useEffect(() => {
		let gone = false;
		void AsyncStorage.getItem(HIDDEN_KEY).catch(() => null).then((stored) => { if (!gone) setChoice((current) => current ?? stored !== "0"); });
		return () => { gone = true; };
	}, []);

	const publish = useCallback(async () => {
		// Once this field is closed only a removal is right, or nothing while another one has the session open.
		const left = opened.current !== sessionId;
		if (!left) {
			clearTimeout(publishTimer.current);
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
			// Shared or removed again by the next keepalive; the draft itself is safe in the field.
			// A closed chat has no keepalive, so its removal is tried until the server has dropped the draft anyway.
			if (publication.open === 0 && Date.now() - publication.sharedAt < DRAFT_EXPIRES_MS) {
				setTimeout(() => { if (publication.open === 0) void publish(); }, RETRY_MS);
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
		opened.current = sessionId;
		return () => {
			publication.open -= 1;
			opened.current = undefined;
			setTimeout(() => { if (publication.open === 0) void publish(); });
		};
	}, [publish, sessionId]);

	const noteDraft = useCallback((text: string, position?: number, fromEarlier = false) => {
		const edited = text !== draft.current.text;
		// Text this visit has not seen written may hold a paste.
		const restored = text !== "" && (fromEarlier ? edited : !keptDrafts.has(sessionId) && text.length >= PASTE_CHARS);
		// What someone wrote while alone was not meant for whoever opens the session next.
		const writtenAlone = edited && !now.current.active && text !== "";
		draft.current = restored || writtenAlone
			? { ...editSharedDraft(draft.current, text, PASTE_CHARS), pasted: [[0, text.length]] }
			: editSharedDraft(draft.current, text, PASTE_CHARS);
		if (text !== "" || keptDrafts.has(sessionId)) keptDrafts.set(sessionId, draft.current);
		caret.current = Math.min(position ?? text.length, text.length);
		setWritingIn(text.trim() !== "" ? sessionId : undefined);
		if (text.trim() === "") {
			clearTimeout(idleTimer.current);
			void publish();
			return;
		}
		if (edited && !restored) {
			typedAt.current = Date.now();
			clearTimeout(idleTimer.current);
			idleTimer.current = setTimeout(() => void publish(), TYPING_IDLE_MS + 50);
		}
		publishTimer.current ??= setTimeout(() => void publish(), DRAFT_PUBLISH_MS);
	}, [publish, sessionId]);

	useEffect(() => {
		void publish();
		const keep = setInterval(() => void publish(), DRAFT_KEEP_MS);
		return () => clearInterval(keep);
	}, [active, hidden, publish]);
	useEffect(() => () => {
		clearTimeout(publishTimer.current);
		clearTimeout(idleTimer.current);
	}, []);

	const setHidden = useCallback((next: boolean) => {
		setChoice(next);
		void AsyncStorage.setItem(HIDDEN_KEY, next ? "1" : "0").catch(() => undefined);
	}, []);
	return { writing: writingIn === sessionId, hidden, setHidden, noteDraft };
}

/** Whether this person sent the turn, when its message is above the loaded history. */
export function useSentEarlier({ client, orgId, sessionId, me, turnId, before }: { client: Pick<CloudClient, "listChatEvents">; orgId: string | undefined; sessionId: string; me: string; turnId: string | undefined; before: number | undefined }): boolean {
	const [sent, setSent] = useState<{ turnId: string; mine: boolean }>();
	const from = useRef(before);
	from.current = before;
	useEffect(() => {
		if (!orgId || !me || !turnId) return;
		const stop = new AbortController();
		void (async () => {
			let before = from.current;
			for (;;) {
				const page = await client.listChatEvents(orgId, sessionId, { before, limit: 100, types: "chat.user_message", signal: stop.signal });
				if (stop.signal.aborted) return;
				const prompts = page.events.flatMap((event) => event.type === "chat.user_message" ? [event.payload as { turnId?: unknown; authorUserId?: unknown } | null] : []);
				const prompt = prompts.find((payload) => payload?.turnId === turnId);
				const older = page.hasOlder ? page.nextBefore ?? page.events[0]?.sequence : undefined;
				if (prompt || older === undefined || (before !== undefined && older >= before)) return setSent({ turnId, mine: prompt?.authorUserId === me });
				before = older;
			}
		})().catch(() => undefined);
		return () => stop.abort();
	}, [client, me, orgId, sessionId, turnId]);
	return sent?.turnId === turnId && Boolean(sent?.mine);
}

/** Someone's draft as they write it, while this person looks at it. */
function useReadDraft({ client, orgId, sessionId, userId }: Where & { userId: string | undefined }): CloudSessionDraft | undefined {
	const [draft, setDraft] = useState<CloudSessionDraft>();
	useEffect(() => {
		setDraft(undefined);
		if (!orgId || !userId) return;
		const stop = new AbortController();
		void (async () => {
			let revision: number | undefined;
			while (!stop.signal.aborted) {
				try {
					const answer = await client.readSessionDraft(orgId, sessionId, userId, revision, stop.signal);
					if (stop.signal.aborted) return;
					const unchanged = revision === answer.draft.revision;
					revision = answer.draft.revision;
					setDraft(answer.draft);
					if (unchanged) await new Promise((resolve) => setTimeout(resolve, READ_AGAIN_MS));
				} catch (error) {
					if (stop.signal.aborted || (error instanceof CloudError && (error.status === 403 || error.status === 404))) {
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

export type SharedComposer = {
	/** Set in a session people write in together; the last one known while its live stream reconnects. */
	collaboration?: CloudCollaboration;
	/** A guest is here with someone else: drafts are shared and messages wait in the chat. */
	shared: boolean;
	people: SharedPerson[];
	draft: SharedDraftState;
	lookingAt?: SharedPerson;
	lookAt(userId: string | undefined): void;
	readDraft?: CloudSessionDraft;
	asking: boolean;
	askToWrite(): void;
	decidingId?: string;
	decide(request: CloudWriteRequest, decision: "approve" | "decline"): void;
	error?: string;
};

export function useSharedComposer({ client, orgId, sessionId, live, canWrite, active, scheme }: Where & {
	live: CloudSessionLive | undefined;
	canWrite: boolean;
	/** The session is on screen. */
	active: boolean;
	scheme: "light" | "dark";
}): SharedComposer {
	const [known, setKnown] = useState<{ sessionId: string; collaboration?: CloudCollaboration }>({ sessionId });
	const people = useMemo(() => sharedPeople(live, scheme), [live, scheme]);
	const collaboration = live ? live.collaboration : known.sessionId === sessionId ? known.collaboration : undefined;
	useEffect(() => setKnown({ sessionId, collaboration }), [collaboration, sessionId]);

	const shared = Boolean(collaboration) && people.length > 0;
	const draft = useSharedDraft({ client, orgId, sessionId, active: active && shared && canWrite });
	const [looking, setLooking] = useState<{ sessionId: string; userId: string }>();
	const lookingAt = active && canWrite && collaboration && looking?.sessionId === sessionId ? people.find((person) => person.userId === looking.userId) : undefined;
	const lookedAtLeft = Boolean(live && looking && !people.some((person) => person.userId === looking.userId));
	useEffect(() => {
		if (lookedAtLeft) setLooking(undefined);
	}, [lookedAtLeft]);
	const readDraft = useReadDraft({ client, orgId, sessionId, userId: lookingAt?.userId });
	const lookAt = useCallback((userId: string | undefined) => setLooking(userId ? { sessionId, userId } : undefined), [sessionId]);

	const [asking, setAsking] = useState(false);
	const [decidingId, setDecidingId] = useState<string>();
	const [failure, setFailure] = useState<{ sessionId: string; message: string }>();
	const attempt = async (call: () => Promise<unknown>) => {
		setFailure(undefined);
		try {
			await call();
		} catch (error) {
			setFailure({ sessionId, message: cloudErrorMessage(error) });
		}
	};
	return {
		...(collaboration ? { collaboration } : {}), shared, people, draft, ...(lookingAt ? { lookingAt } : {}), lookAt, ...(readDraft ? { readDraft } : {}),
		asking, ...(decidingId ? { decidingId } : {}),
		askToWrite: () => {
			if (!orgId || asking) return;
			setAsking(true);
			void attempt(() => client.askToWrite(orgId, sessionId)).finally(() => setAsking(false));
		},
		decide: (request, decision) => {
			if (!orgId || decidingId) return;
			setDecidingId(request.id);
			void attempt(() => client.decideWriteRequest(orgId, request.id, decision)).finally(() => setDecidingId(undefined));
		},
		...(failure?.sessionId === sessionId ? { error: failure.message } : {}),
	};
}
