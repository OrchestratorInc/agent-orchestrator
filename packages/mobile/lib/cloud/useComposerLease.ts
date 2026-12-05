import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import type { CloudClient } from "./client";
import { cloudErrorMessage } from "./errors";
import type { CloudComposerAnswer, CloudComposerParticipant, CloudSessionLive } from "./types";

// A shared Cloud session's composer lease, as the desktop drives it
// (frontend/src/renderer/hooks/useComposerLease.ts): the lock on talking to
// the agent while someone else has the session open. Solo use costs nothing:
// the server takes a send without a grant while the lease is free and nobody
// waits. The phone also lets go when it leaves the session or goes to the
// background, so the others don't wait out the server's idle release.

/** How often a holder renews while the composer is in use. */
export const COMPOSER_RENEW_MS = 3_000;
/** At most how often a holder's draft is shared while they type. */
export const COMPOSER_DRAFT_PUBLISH_MS = 120;

export type ComposerLeaseView = {
	/** Someone else has the session open, so the lease applies and the holder's draft is shared. */
	shared: boolean;
	/** This person holds the lease. */
	holding: boolean;
	/** Someone else holds the lease, or is ahead in line for it. */
	locked: boolean;
	/** Who holds the lease when it isn't this person. */
	holder?: CloudComposerParticipant;
	/** This person's place in line, from 1, when waiting. */
	position?: number;
	canTakeOver: boolean;
	/** The grant to present with a send or steer, when holding. */
	epoch?: number;
	/** What the holder is typing, when someone else holds the lease and has typed. */
	remoteDraft?: { holder: CloudComposerParticipant; text: string; cursor: number };
};

export type ComposerLeaseState = ComposerLeaseView & {
	error?: string;
	/** Report a draft edit or caret move: takes the lease on the first keystroke, shares the draft while holding, releases when cleared. */
	noteDraft(text: string, caret?: number): void;
	/**
	 * A send or steer is starting: the field it clears is not the person letting
	 * go, since the server releases the lease when it accepts the send. Until the
	 * person types again, clearing the field releases nothing.
	 */
	beginSend(): void;
	requestTurn(): void;
	leaveLine(): void;
	takeOver(): void;
	/** The send or steer that used the grant was accepted; the server released the lease. */
	sent(): void;
};

/** The lease as this person sees it, from the session's live state and the grant they last got. */
export function composerLeaseView(live: CloudSessionLive | undefined, userId: string, canWrite: boolean, grant: number | undefined): ComposerLeaseView {
	const composer = live?.composer;
	const liveHolder = composer?.holder ?? undefined;
	const holdingLive = Boolean(liveHolder && liveHolder.userId === userId);
	// Anyone else here, a viewer too, watches the holder's draft, so the lease
	// (which carries the draft) applies as soon as someone else has it open.
	const othersHere = (live?.viewers ?? []).some((viewer) => viewer.userId !== userId);
	const shared = canWrite && Boolean(live) && (othersHere || Boolean(liveHolder && !holdingLive) || (composer?.waitlist.length ?? 0) > 0);
	const holding = holdingLive || (grant !== undefined && !(liveHolder && !holdingLive));
	const epoch = holdingLive ? composer!.epoch : grant;
	const position = composer ? composer.waitlist.findIndex((waiter) => waiter.userId === userId) + 1 : 0;
	const aheadInLine = Boolean(composer?.waitlist.length) && position !== 1;
	const locked = shared && !holding && (Boolean(liveHolder) || aheadInLine);
	const holder = liveHolder && !holdingLive ? liveHolder : undefined;
	return {
		shared,
		holding,
		locked,
		...(holder ? { holder } : {}),
		...(position > 0 ? { position } : {}),
		canTakeOver: Boolean(live?.canTakeOver),
		...(holding && epoch !== undefined ? { epoch } : {}),
		...(holder && composer?.draft?.text ? { remoteDraft: { holder, text: composer.draft.text, cursor: composer.draft.cursor } } : {}),
	};
}

type ComposerClient = Pick<CloudClient, "acquireComposer" | "renewComposer" | "releaseComposer" | "requestComposerTurn" | "leaveComposerQueue" | "takeOverComposer" | "publishComposerDraft">;

/** Drives a shared Cloud session's composer lease from its live state; does nothing while nobody else has it open. */
export function useComposerLease({ client, orgId, sessionId, userId, live, canWrite }: {
	client: ComposerClient;
	orgId: string | undefined;
	sessionId: string;
	userId: string;
	live: CloudSessionLive | undefined;
	/** False for a read-only participant, who never takes the lease. */
	canWrite: boolean;
}): ComposerLeaseState {
	const [grant, setGrant] = useState<number>();
	const [error, setError] = useState<string>();
	const draftRef = useRef("");
	const caretRef = useRef<number | undefined>(undefined);
	const typedRef = useRef(false);
	const pendingRef = useRef(false);
	const publishTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const publishingRef = useRef(false);
	const publishAgainRef = useRef(false);
	const epochRef = useRef<number | undefined>(undefined);
	const sendingRef = useRef(false);

	const view = composerLeaseView(live, userId, canWrite, grant);
	const { shared, holding, locked, epoch } = view;
	const composer = live?.composer;
	const holdingLive = Boolean(composer?.holder && composer.holder.userId === userId);
	const liveHolder = composer?.holder ?? undefined;
	epochRef.current = shared && holding ? epoch : undefined;

	// The grant the live state last showed this person holding. A frame without
	// it then means the grant is gone (released, lapsed); one without it before
	// that is only older than the grant just taken, which stays.
	const confirmedRef = useRef<number | undefined>(undefined);

	// A new session starts with no grant.
	useEffect(() => { setGrant(undefined); setError(undefined); confirmedRef.current = undefined; }, [orgId, sessionId]);

	// The live state is the authority: a grant it no longer shows (taken over,
	// lapsed) is gone, and one it shows passed to this person is theirs.
	useEffect(() => {
		if (!composer) return;
		if (holdingLive) {
			confirmedRef.current = composer.epoch;
			setGrant(composer.epoch);
			return;
		}
		const confirmed = confirmedRef.current;
		confirmedRef.current = undefined;
		if (liveHolder) setGrant(undefined);
		else if (confirmed !== undefined) setGrant((current) => (current === confirmed ? undefined : current));
	}, [composer, holdingLive, liveHolder]);

	// Automatic calls (taking the lease on a keystroke, renewing) skip while
	// another is in flight; a person's own tap always goes through.
	const run = useCallback(async (call: () => Promise<CloudComposerAnswer>, automatic = false) => {
		if (!orgId || (automatic && pendingRef.current)) return;
		if (automatic) pendingRef.current = true;
		try {
			const answer = await call();
			setGrant(answer.granted ? answer.composer.epoch : undefined);
			setError(undefined);
		} catch (cause) {
			setError(cloudErrorMessage(cause));
		} finally {
			if (automatic) pendingRef.current = false;
		}
	}, [orgId]);

	const acquire = useCallback(() => {
		if (!orgId) return;
		void run(() => client.acquireComposer(orgId, sessionId), true);
	}, [client, orgId, run, sessionId]);

	// Share the newest draft; one typed while the last was on its way goes next.
	const publishDraft = useCallback(async () => {
		const grantEpoch = epochRef.current;
		if (!orgId || grantEpoch === undefined || draftRef.current.trim() === "") return;
		if (publishingRef.current) {
			publishAgainRef.current = true;
			return;
		}
		publishingRef.current = true;
		try {
			const text = draftRef.current;
			const cursor = Math.min(Math.max(caretRef.current ?? text.length, 0), text.length);
			const answer = await client.publishComposerDraft(orgId, sessionId, grantEpoch, text, cursor);
			typedRef.current = false;
			if (!answer.granted) setGrant(undefined);
		} catch (cause) {
			setError(cloudErrorMessage(cause));
		} finally {
			publishingRef.current = false;
			if (publishAgainRef.current) {
				publishAgainRef.current = false;
				void publishDraft();
			}
		}
	}, [client, orgId, sessionId]);
	// Throttled, not debounced: steady typing still reaches the others.
	const scheduleDraft = useCallback(() => {
		if (publishTimerRef.current !== undefined) return;
		publishTimerRef.current = setTimeout(() => {
			publishTimerRef.current = undefined;
			void publishDraft();
		}, COMPOSER_DRAFT_PUBLISH_MS);
	}, [publishDraft]);
	useEffect(() => () => {
		if (publishTimerRef.current !== undefined) clearTimeout(publishTimerRef.current);
	}, []);

	const noteDraft = useCallback((text: string, caret?: number) => {
		const edited = text !== draftRef.current;
		draftRef.current = text;
		caretRef.current = caret;
		// Let go even once everyone else has left: the lease keeps its draft
		// until released, and whoever opens the session next would see it.
		if (text.trim() === "") {
			// Released here, it could pass to the next in line before the send
			// lands, which the server would then refuse as from a stale grant.
			if (!sendingRef.current && holding && epoch !== undefined && orgId) void run(() => client.releaseComposer(orgId, sessionId, epoch));
			return;
		}
		if (!shared) return;
		sendingRef.current = false;
		if (edited) typedRef.current = true;
		if (holding) scheduleDraft();
		else if (!locked && edited) acquire();
	}, [acquire, client, epoch, holding, locked, orgId, run, scheduleDraft, sessionId, shared]);

	// A grant just arrived for a draft already written: share it.
	useEffect(() => {
		if (shared && holding && epoch !== undefined && draftRef.current.trim() !== "") scheduleDraft();
	}, [epoch, holding, scheduleDraft, shared]);

	// Someone joined while this person had a draft: take the lease for it.
	useEffect(() => {
		if (shared && !holding && !locked && draftRef.current.trim() !== "") acquire();
	}, [acquire, holding, locked, shared]);

	// Renew while holding, saying whether there was a keystroke since the last
	// renewal, so an idle holder loses the lease on the server's schedule.
	useEffect(() => {
		if (!shared || !holding || epoch === undefined || !orgId) return;
		const timer = setInterval(() => {
			const typing = typedRef.current;
			typedRef.current = false;
			void run(() => client.renewComposer(orgId, sessionId, epoch, typing), true);
		}, COMPOSER_RENEW_MS);
		return () => clearInterval(timer);
	}, [client, epoch, holding, orgId, run, sessionId, shared]);

	// Let go on leaving the session or going to the background: a phone put
	// away mid-draft shouldn't hold everyone else off until the idle release.
	const releaseRef = useRef<() => void>(() => {});
	releaseRef.current = () => {
		if (shared && holding && epoch !== undefined && orgId) void client.releaseComposer(orgId, sessionId, epoch).catch(() => undefined);
	};
	useEffect(() => {
		const subscription = AppState.addEventListener("change", (state) => {
			if (state === "background") {
				releaseRef.current();
				setGrant(undefined);
			}
		});
		return () => subscription.remove();
	}, []);
	useEffect(() => () => releaseRef.current(), [orgId, sessionId]);

	return {
		...view,
		...(error ? { error } : {}),
		noteDraft,
		beginSend: () => { sendingRef.current = true; },
		requestTurn: () => { if (orgId) void run(() => client.requestComposerTurn(orgId, sessionId)); },
		leaveLine: () => { if (orgId) void run(() => client.leaveComposerQueue(orgId, sessionId)); },
		takeOver: () => { if (orgId) void run(() => client.takeOverComposer(orgId, sessionId)); },
		sent: () => setGrant(undefined),
	};
}
