import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import type { CloudClient } from "./client";
import { cloudErrorMessage } from "./errors";
import { hasLiveShare } from "./sessionPeople";
import type { CloudComposerAnswer, CloudComposerParticipant, CloudSessionLive } from "./types";

// A shared Cloud session's composer lease, as the desktop drives it
// (frontend/src/renderer/hooks/useComposerLease.ts): the lock on talking to
// the agent while a guest and someone else have the session open. Solo use costs nothing:
// the server takes a send without a grant while the lease is free and nobody
// waits. The phone also lets go when it leaves the session or goes to the
// background, so the others don't wait out the server's idle release.

/** How often a holder renews while the composer is in use. */
export const COMPOSER_RENEW_MS = 3_000;
/** At most how often a holder's draft is shared while they type. */
export const COMPOSER_DRAFT_PUBLISH_MS = 120;

export type ComposerLeaseView = {
	/** A guest and someone else have the session open, so the lease applies and the holder's draft is shared. */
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
	/** Report a draft edit or caret move: takes the lease on the first keystroke, shares the draft while holding, releases when cleared. Text written while nobody shared the session, or `restored` by the field, stays private until cleared. */
	noteDraft(text: string, caret?: number, restored?: boolean): void;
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
	const liveShare = Boolean(live && hasLiveShare(live));
	const shared = canWrite && liveShare;
	const holding = holdingLive || (grant !== undefined && !(liveHolder && !holdingLive));
	const epoch = holdingLive ? composer!.epoch : grant;
	const position = composer ? composer.waitlist.findIndex((waiter) => waiter.userId === userId) + 1 : 0;
	const aheadInLine = Boolean(composer?.waitlist.length) && position !== 1;
	const locked = canWrite && !holding && (Boolean(liveHolder) || aheadInLine);
	const holder = liveHolder && !holdingLive ? liveHolder : undefined;
	return {
		shared,
		holding,
		locked,
		...(holder ? { holder } : {}),
		...(position > 0 ? { position } : {}),
		canTakeOver: Boolean(live?.canTakeOver),
		...(holding && epoch !== undefined ? { epoch } : {}),
		...(liveShare && holder && composer?.draft?.text ? { remoteDraft: { holder, text: composer.draft.text, cursor: composer.draft.cursor } } : {}),
	};
}

type ComposerClient = Pick<CloudClient, "acquireComposer" | "renewComposer" | "releaseComposer" | "requestComposerTurn" | "leaveComposerQueue" | "takeOverComposer" | "publishComposerDraft">;

/** Drives a shared Cloud session's composer lease from its live state; does nothing while it is not shared live. */
export function useComposerLease({ client, orgId, sessionId, userId, live, canWrite }: {
	client: ComposerClient;
	orgId: string | undefined;
	sessionId: string;
	userId: string;
	live: CloudSessionLive | undefined;
	/** False for a read-only participant, who never takes the lease. */
	canWrite: boolean;
}): ComposerLeaseState {
	const [granted, setGrant] = useState<{ sessionId: string; epoch: number }>();
	const grant = granted?.sessionId === sessionId ? granted.epoch : undefined;
	const [failure, setFailure] = useState<{ sessionId: string; message: string }>();
	const draftRef = useRef("");
	const caretRef = useRef<number | undefined>(undefined);
	const privateRef = useRef(false);
	const typedRef = useRef(false);
	const pendingRef = useRef(new Set<string>());
	const publishTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const publishingRef = useRef(false);
	const publishAgainRef = useRef<(() => void) | undefined>(undefined);
	const epochRef = useRef<number | undefined>(undefined);
	const sendingRef = useRef(false);
	const shownRef = useRef(sessionId);
	if (shownRef.current !== sessionId) {
		shownRef.current = sessionId;
		draftRef.current = "";
		caretRef.current = undefined;
		privateRef.current = false;
		typedRef.current = false;
		sendingRef.current = false;
		clearTimeout(publishTimerRef.current);
		publishTimerRef.current = undefined;
	}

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
	useEffect(() => { setGrant(undefined); setFailure(undefined); confirmedRef.current = undefined; }, [orgId, sessionId]);

	// The live state is the authority: a grant it no longer shows (taken over,
	// lapsed) is gone, and one it shows passed to this person is theirs.
	useEffect(() => {
		if (!composer) return;
		if (holdingLive) {
			confirmedRef.current = composer.epoch;
			setGrant({ sessionId, epoch: composer.epoch });
			return;
		}
		const confirmed = confirmedRef.current;
		confirmedRef.current = undefined;
		if (liveHolder) setGrant(undefined);
		else if (confirmed !== undefined) setGrant((current) => (current?.epoch === confirmed ? undefined : current));
	}, [composer, holdingLive, liveHolder, sessionId]);

	// Automatic calls (taking the lease on a keystroke, renewing) skip while
	// another is in flight; a person's own tap always goes through.
	const run = useCallback(async (call: () => Promise<CloudComposerAnswer>, automatic = false) => {
		if (!orgId || (automatic && pendingRef.current.has(sessionId))) return;
		if (automatic) pendingRef.current.add(sessionId);
		try {
			const answer = await call();
			if (shownRef.current !== sessionId) return;
			setGrant(answer.granted ? { sessionId, epoch: answer.composer.epoch } : undefined);
			setFailure(undefined);
		} catch (cause) {
			if (shownRef.current === sessionId) setFailure({ sessionId, message: cloudErrorMessage(cause) });
		} finally {
			if (automatic) pendingRef.current.delete(sessionId);
		}
	}, [orgId, sessionId]);

	const acquire = useCallback(() => {
		if (!orgId) return;
		void run(() => client.acquireComposer(orgId, sessionId), true);
	}, [client, orgId, run, sessionId]);

	// Share the newest draft; one typed while the last was on its way goes next.
	const publishDraft = useCallback(async () => {
		const grantEpoch = epochRef.current;
		if (shownRef.current !== sessionId || privateRef.current) return;
		if (!orgId || grantEpoch === undefined || draftRef.current.trim() === "") return;
		if (publishingRef.current) {
			publishAgainRef.current = () => void publishDraft();
			return;
		}
		publishingRef.current = true;
		try {
			const text = draftRef.current;
			const cursor = Math.min(Math.max(caretRef.current ?? text.length, 0), text.length);
			const answer = await client.publishComposerDraft(orgId, sessionId, grantEpoch, text, cursor);
			if (shownRef.current !== sessionId) return;
			typedRef.current = false;
			if (!answer.granted) setGrant(undefined);
		} catch (cause) {
			if (shownRef.current === sessionId) setFailure({ sessionId, message: cloudErrorMessage(cause) });
		} finally {
			publishingRef.current = false;
			const next = publishAgainRef.current;
			publishAgainRef.current = undefined;
			next?.();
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
		publishAgainRef.current = undefined;
	}, []);

	const noteDraft = useCallback((text: string, caret?: number, restored = false) => {
		const edited = text !== draftRef.current;
		if (text === "") privateRef.current = false;
		else if (edited && (restored || !shared)) privateRef.current = true;
		draftRef.current = text;
		caretRef.current = caret;
		// Let go even once everyone else has left: the lease keeps its draft
		// until released, and whoever opens the session next would see it.
		if (text.trim() === "") {
			// Released here, it could pass to the next in line before the send
			// lands, which the server would then refuse as from a stale grant.
			if (!sendingRef.current && canWrite && holding && epoch !== undefined && orgId) void run(() => client.releaseComposer(orgId, sessionId, epoch));
			return;
		}
		if (!shared) return;
		sendingRef.current = false;
		if (edited) typedRef.current = true;
		if (holding) scheduleDraft();
		else if (!locked && edited) acquire();
	}, [acquire, canWrite, client, epoch, holding, locked, orgId, run, scheduleDraft, sessionId, shared]);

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
	// Set in an effect, so that changing session still lets go of the one left.
	useEffect(() => {
		releaseRef.current = () => {
			if (canWrite && holding && epoch !== undefined && orgId) void client.releaseComposer(orgId, sessionId, epoch).catch(() => undefined);
		};
	});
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
		...(failure?.sessionId === sessionId ? { error: failure.message } : {}),
		noteDraft,
		beginSend: () => { sendingRef.current = true; },
		requestTurn: () => { if (orgId) void run(() => client.requestComposerTurn(orgId, sessionId)); },
		leaveLine: () => { if (orgId) void run(() => client.leaveComposerQueue(orgId, sessionId)); },
		takeOver: () => { if (orgId) void run(() => client.takeOverComposer(orgId, sessionId)); },
		sent: () => setGrant(undefined),
	};
}
