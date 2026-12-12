import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSessionScmSummary } from "../../hooks/useSessionScmSummary";
import type { ReviewTarget } from "../../hooks/useSessionWorkspaceFiles";
import { openThreads, shownCommit, threadsForCommit, type DiffThread } from "../../lib/diff-threads";
import { samePRUrl } from "../../lib/pr-display";
import { ADDED_TO_CHAT_MS } from "../PRComments";
import type { WorkspaceSession } from "../../types/workspace";

/** What the reader did to threads here, kept while their cards scroll out of view. */
export type DiffThreadState = {
	resolvedHere: ReadonlySet<string>;
	/** Threads just quoted into the chat from here; each fades after a moment, as in the PR tab. */
	added: ReadonlySet<string>;
	/** Open replies and their text, by thread. */
	replies: ReadonlyMap<string, string>;
	/** Threads opened from their one-line row; the rest stay folded. */
	expanded: ReadonlySet<string>;
	expand: (key: string) => void;
	toggle: (key: string) => void;
	markResolved: (key: string) => void;
	markAdded: (key: string) => void;
	openReply: (key: string) => void;
	saveReply: (key: string, text: string) => void;
	closeReply: (key: string) => void;
};

export type DiffThreads = {
	/** Every open thread on the session's open PRs. */
	open: DiffThread[];
	/** Threads of the commit on screen, whose lines can be trusted. */
	onCommit: DiffThread[];
	/** The PRs' threads have loaded for the review on screen, so a thread missing from them won't arrive. */
	ready: boolean;
	state: DiffThreadState;
};

/** The PR's reviews have been fetched at least once; Go sends a zero time until then. */
const reviewObserved = (pr: { reviewObservedAt?: string }) => (Date.parse(pr.reviewObservedAt ?? "") || 0) > 0;

const withKey = <T,>(set: ReadonlySet<T>, value: T): ReadonlySet<T> => (set.has(value) ? set : new Set(set).add(value));

/** The session's PR review threads for the diff on screen; none without a session or the PR view. */
export function useDiffThreads({ enabled, hostId, prUrl, session, showResolved, target }: {
	enabled: boolean;
	hostId?: string;
	/** Only this PR's threads, for a review of one PR; without it, every PR of the session's. */
	prUrl?: string;
	session?: WorkspaceSession;
	showResolved: boolean;
	target: ReviewTarget;
}): DiffThreads {
	const on = enabled && session !== undefined && !session.cloud;
	const query = useSessionScmSummary(session?.id, on, undefined, false, hostId);
	const sessionPRs = on ? query.data?.prs : undefined;
	// Two PRs can share a head commit; a review of one PR shows only its own threads.
	const prs = useMemo(() => (prUrl ? sessionPRs?.filter((pr) => samePRUrl(pr.url, prUrl)) : sessionPRs), [prUrl, sessionPRs]);
	const [resolvedHere, setResolvedHere] = useState<ReadonlySet<string>>(() => new Set());
	const [added, setAdded] = useState<ReadonlySet<string>>(() => new Set());
	const [replies, setReplies] = useState<ReadonlyMap<string, string>>(() => new Map());
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
	// Resolved from here: kept on their line as a folded row after GitHub confirms.
	const [settledHere, setSettledHere] = useState<ReadonlySet<string>>(() => new Set());
	const sessionId = session?.id;
	useEffect(() => {
		setResolvedHere(new Set());
		setAdded(new Set());
		setReplies(new Map());
		setExpanded(new Set());
		setSettledHere(new Set());
	}, [hostId, sessionId]);
	// Once the summary says a thread is resolved the provider owns the state
	// again, so one reopened on GitHub later shows open.
	useEffect(() => {
		const confirmed = new Set((prs ?? []).flatMap((pr) => (pr.threads ?? []).filter((thread) => thread.resolved).map((thread) => `${pr.url}#${thread.id}`)));
		setResolvedHere((current) => ([...current].some((key) => confirmed.has(key)) ? new Set([...current].filter((key) => !confirmed.has(key))) : current));
	}, [prs]);

	const markResolved = useCallback((key: string) => {
		setResolvedHere((current) => withKey(current, key));
		setSettledHere((current) => withKey(current, key));
		setExpanded((current) => {
			if (!current.has(key)) return current;
			const next = new Set(current);
			next.delete(key);
			return next;
		});
	}, []);
	const expand = useCallback((key: string) => setExpanded((current) => withKey(current, key)), []);
	const toggle = useCallback((key: string) => setExpanded((current) => {
		const next = new Set(current);
		if (!next.delete(key)) next.add(key);
		return next;
	}), []);
	const addedTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
	useEffect(() => () => {
		for (const timer of addedTimers.current.values()) clearTimeout(timer);
		addedTimers.current.clear();
		// A hidden <Activity> runs effect cleanups while keeping state; clear pending
		// confirmations too so returning never leaves "Added to chat" stuck.
		setAdded((current) => (current.size > 0 ? new Set() : current));
	}, []);
	const markAdded = useCallback((key: string) => {
		setAdded((current) => withKey(current, key));
		clearTimeout(addedTimers.current.get(key));
		addedTimers.current.set(key, setTimeout(() => {
			addedTimers.current.delete(key);
			setAdded((current) => { const next = new Set(current); next.delete(key); return next; });
		}, ADDED_TO_CHAT_MS));
	}, []);
	const saveReply = useCallback((key: string, text: string) => setReplies((current) => (!current.has(key) || current.get(key) === text ? current : new Map(current).set(key, text))), []);
	const openReply = useCallback((key: string) => setReplies((current) => (current.has(key) ? current : new Map(current).set(key, ""))), []);
	const closeReply = useCallback((key: string) => setReplies((current) => {
		if (!current.has(key)) return current;
		const next = new Map(current);
		next.delete(key);
		return next;
	}), []);
	const state = useMemo(
		() => ({ resolvedHere, added, replies, expanded, expand, toggle, markResolved, markAdded, openReply, saveReply, closeReply }),
		[added, closeReply, expand, expanded, markAdded, markResolved, openReply, replies, resolvedHere, saveReply, toggle],
	);

	const commit = shownCommit(target, session?.branchState?.head);
	const open = useMemo(() => openThreads(prs ?? []).filter((entry) => !resolvedHere.has(entry.key)), [prs, resolvedHere]);
	const onCommit = useMemo(
		() => threadsForCommit(prs ?? [], commit).filter((entry) => showResolved || settledHere.has(entry.key) || !entry.thread.resolved),
		[commit, prs, settledHere, showResolved],
	);
	// Off (no PR view, a Cloud session) there is nothing to wait for. A PR whose
	// reviews were never fetched lists no threads yet, so its threads may still come.
	const ready = !on || (query.isFetched && target.state !== "pending" && (prs ?? []).every(reviewObserved));
	return { open, onCommit, ready, state };
}
