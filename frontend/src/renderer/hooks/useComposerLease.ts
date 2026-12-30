import { useCallback, useEffect, useRef, useState } from "react";
import type { CloudCpClient, CloudCpComposerAnswer, CloudCpComposerParticipant, CloudCpSessionLive } from "../lib/cloud-cp";
import { hasLiveShare } from "../lib/person-color";

/** How often a holder renews while the composer is in use. */
export const COMPOSER_RENEW_MS = 3_000;
/** At most how often a holder's draft is shared while they type. */
export const COMPOSER_DRAFT_PUBLISH_MS = 120;

export interface ComposerLeaseState {
	/**
	 * Someone else has this session open right now, so the lease applies and
	 * the holder's draft is shared, a viewer's view included.
	 */
	shared: boolean;
	/** This person holds the lease. */
	holding: boolean;
	/** Someone else holds the lease, or is ahead in line for it. */
	locked: boolean;
	/** Who holds the lease when it is not this person. */
	holder?: CloudCpComposerParticipant;
	/** This person's place in line, from 1, when waiting. */
	position?: number;
	canTakeOver: boolean;
	/** The grant to present with a send or steer, when holding. */
	epoch?: number;
	error?: string;
	/** What the holder is typing, when someone else holds the lease and has typed. */
	remoteDraft?: { holder: CloudCpComposerParticipant; text: string; cursor: number };
	/**
	 * Report a draft edit or caret move: takes the lease on the first keystroke,
	 * shares the draft live while holding it, releases when cleared.
	 */
	noteDraft: (text: string, caret?: number, hadText?: boolean) => void;
	clearDraft: () => void;
	requestTurn: () => void;
	leaveLine: () => void;
	takeOver: () => void;
	/** The send or steer that used the grant was accepted; the server released the lease. */
	sent: () => void;
}

type ComposerClient = Pick<CloudCpClient, "acquireComposer" | "renewComposer" | "releaseComposer" | "requestComposerTurn" | "leaveComposerQueue" | "takeOverComposer" | "publishComposerDraft">;

/**
 * Drives a shared cloud session's composer lease from its live state. While
 * nobody else has the session open it does nothing at all, so solo use costs
 * no extra requests: the server admits a send without a grant while the lease
 * is free and nobody waits.
 */
export function useComposerLease({ client, orgId, sessionId, userId, live, canWrite }: {
	client: ComposerClient;
	orgId: string | undefined;
	sessionId: string;
	userId: string;
	live: CloudCpSessionLive | undefined;
	/** False for a read-only participant, who never takes the lease. */
	canWrite: boolean;
}): ComposerLeaseState {
	const [granted, setGrant] = useState<{ sessionId: string; epoch: number }>();
	const grant = granted?.sessionId === sessionId ? granted.epoch : undefined;
	const [failure, setFailure] = useState<{ sessionId: string; message: string }>();
	const draftRef = useRef<string | undefined>(undefined);
	const privateDrafts = useRef(new Set<string>());
	const shownSession = useRef(sessionId);
	const caretRef = useRef<number | undefined>(undefined);
	const typedRef = useRef(false);
	const pendingSessions = useRef(new Set<string>());
	const publishTimerRef = useRef<number | undefined>(undefined);
	const publishingRef = useRef(false);
	const publishAgainRef = useRef<(() => void) | undefined>(undefined);
	const epochRef = useRef<number | undefined>(undefined);

	const composer = live?.composer;
	const liveHolder = composer?.holder ?? undefined;
	const holdingLive = Boolean(liveHolder && liveHolder.userId === userId);
	const shared = canWrite && Boolean(live && hasLiveShare(live));
	const holding = holdingLive || (grant !== undefined && !(liveHolder && !holdingLive));
	const liveEpoch = holdingLive ? composer!.epoch : undefined;
	const epoch = liveEpoch ?? grant;
	const position = composer ? composer.waitlist.findIndex((waiter) => waiter.userId === userId) + 1 : 0;
	const aheadInLine = Boolean(composer?.waitlist.length) && position !== 1;
	const locked = canWrite && !holding && (Boolean(liveHolder) || aheadInLine);
	epochRef.current = shared && holding ? epoch : undefined;
	if (shownSession.current !== sessionId) {
		shownSession.current = sessionId;
		draftRef.current = undefined;
		typedRef.current = false;
		window.clearTimeout(publishTimerRef.current);
		publishTimerRef.current = undefined;
	}

	// The live state is the authority: a grant it no longer shows (taken over,
	// lapsed) is gone, and one it shows passed to this person (from the line)
	// is theirs.
	useEffect(() => {
		if (liveEpoch !== undefined) setGrant({ sessionId, epoch: liveEpoch });
		else if (liveHolder?.userId) setGrant(undefined);
	}, [liveEpoch, liveHolder?.userId, sessionId]);

	// Automatic calls (taking the lease on a keystroke, renewing) skip while
	// another is in flight; a person's own click always goes through.
	const run = useCallback(async (call: () => Promise<CloudCpComposerAnswer>, automatic = false) => {
		if (!orgId || (automatic && pendingSessions.current.has(sessionId))) return;
		if (automatic) pendingSessions.current.add(sessionId);
		try {
			const answer = await call();
			if (shownSession.current !== sessionId) return;
			setGrant(answer.granted ? { sessionId, epoch: answer.composer.epoch } : undefined);
			setFailure(undefined);
		} catch (cause) {
			if (shownSession.current === sessionId) setFailure({ sessionId, message: cause instanceof Error ? cause.message : String(cause) });
		} finally {
			if (automatic) pendingSessions.current.delete(sessionId);
		}
	}, [orgId, sessionId]);

	const acquire = useCallback(() => {
		if (!orgId) return;
		void run(() => client.acquireComposer(orgId, sessionId), true);
	}, [client, orgId, run, sessionId]);

	// Share the newest draft with everyone else; a draft typed while the last
	// one was on its way goes next, so the others always end on the latest.
	const publishDraft = useCallback(async () => {
		const grantEpoch = epochRef.current;
		if (shownSession.current !== sessionId || privateDrafts.current.has(sessionId)) return;
		if (!orgId || grantEpoch === undefined || !draftRef.current?.trim()) return;
		if (publishingRef.current) {
			publishAgainRef.current = () => void publishDraft();
			return;
		}
		publishingRef.current = true;
		try {
			const text = draftRef.current;
			const cursor = Math.min(Math.max(caretRef.current ?? text.length, 0), text.length);
			const answer = await client.publishComposerDraft(orgId, sessionId, grantEpoch, text, cursor);
			if (shownSession.current !== sessionId) return;
			typedRef.current = false;
			if (!answer.granted) setGrant(undefined);
		} catch (cause) {
			if (shownSession.current === sessionId) setFailure({ sessionId, message: cause instanceof Error ? cause.message : String(cause) });
		} finally {
			publishingRef.current = false;
			const next = publishAgainRef.current;
			publishAgainRef.current = undefined;
			next?.();
		}
	}, [client, orgId, sessionId]);
	// Throttled, not debounced: steady typing still reaches the others every
	// COMPOSER_DRAFT_PUBLISH_MS, and the publish sends the newest draft.
	const scheduleDraft = useCallback(() => {
		if (publishTimerRef.current !== undefined) return;
		publishTimerRef.current = window.setTimeout(() => {
			publishTimerRef.current = undefined;
			void publishDraft();
		}, COMPOSER_DRAFT_PUBLISH_MS);
	}, [publishDraft]);
	useEffect(() => () => {
		if (publishTimerRef.current !== undefined) window.clearTimeout(publishTimerRef.current);
		publishAgainRef.current = undefined;
	}, []);

	const clearDraft = useCallback(() => {
		privateDrafts.current.delete(sessionId);
		if (shownSession.current === sessionId) draftRef.current = "";
	}, [sessionId]);

	const noteDraft = useCallback((text: string, caret?: number, hadText = false) => {
		if (shownSession.current !== sessionId) return;
		if (text === "") clearDraft();
		else if (!shared || (hadText && !draftRef.current) || (draftRef.current === undefined && text.length > 1)) privateDrafts.current.add(sessionId);
		const edited = text !== draftRef.current;
		draftRef.current = text;
		caretRef.current = caret;
		// Let go even once everyone else has left: the lease keeps its draft
		// until released, and whoever opens the session next would see it.
		if (text.trim() === "") {
			if (canWrite && holding && epoch !== undefined && orgId) void run(() => client.releaseComposer(orgId, sessionId, epoch));
			return;
		}
		if (!shared) return;
		if (edited) typedRef.current = true;
		if (holding) scheduleDraft();
		else if (!locked && edited) acquire();
	}, [acquire, canWrite, clearDraft, client, epoch, holding, locked, orgId, run, scheduleDraft, sessionId, shared]);

	// A grant just arrived (taken on the first keystroke, or handed over from
	// the line) for a draft already written: share it.
	useEffect(() => {
		if (shared && holding && epoch !== undefined && draftRef.current?.trim()) scheduleDraft();
	}, [epoch, holding, scheduleDraft, shared]);

	// Someone joined while this person had a draft: take the lease for it.
	useEffect(() => {
		if (shared && !holding && !locked && draftRef.current?.trim()) acquire();
	}, [acquire, holding, locked, shared]);

	// Renew while holding; report whether there was a keystroke since the last
	// renewal, so an idle holder loses the lease on the server's schedule.
	useEffect(() => {
		if (!shared || !holding || epoch === undefined || !orgId) return;
		const timer = window.setInterval(() => {
			const typing = typedRef.current;
			typedRef.current = false;
			void run(() => client.renewComposer(orgId, sessionId, epoch, typing), true);
		}, COMPOSER_RENEW_MS);
		return () => window.clearInterval(timer);
	}, [client, epoch, holding, orgId, run, sessionId, shared]);

	return {
		shared,
		holding,
		locked,
		holder: liveHolder && !holdingLive ? liveHolder : undefined,
		remoteDraft: liveHolder && !holdingLive && composer?.draft?.text
			? { holder: liveHolder, text: composer.draft.text, cursor: composer.draft.cursor }
			: undefined,
		position: position > 0 ? position : undefined,
		canTakeOver: Boolean(live?.canTakeOver),
		epoch: holding ? epoch : undefined,
		error: failure?.sessionId === sessionId ? failure.message : undefined,
		noteDraft, clearDraft,
		requestTurn: () => { if (orgId) void run(() => client.requestComposerTurn(orgId, sessionId)); },
		leaveLine: () => { if (orgId) void run(() => client.leaveComposerQueue(orgId, sessionId)); },
		takeOver: () => { if (orgId) void run(() => client.takeOverComposer(orgId, sessionId)); },
		sent: () => setGrant(undefined),
	};
}
