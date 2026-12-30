import type { ConversationActivity } from "../types/conversation";
import type { ReviewerModelConfig } from "./reviewer-defaults";

export type OfferedPR = {
	sessionId: string;
	url: string;
	number: number;
	title: string;
	draft: boolean;
	additions: number;
	deletions: number;
};

export type ReviewOffer = {
	projectId: string;
	/** Asks whether to review every pull request, not only these. */
	remember: boolean;
	harness: string;
	reviewerHarness?: string;
	reviewerConfig?: ReviewerModelConfig;
	prs: OfferedPR[];
};

/** The review a question offers. Only a daemon on a computer of the user's sends one. */
export function reviewOffer(activity: ConversationActivity): ReviewOffer | undefined {
	const offer = activity.detail?.schema?._meta?.["ao/review"] as ReviewOffer | undefined;
	return offer?.projectId && offer.prs?.length ? offer : undefined;
}

/** Reviews a card has started so far, and the reviewer they run on, until the whole question is answered. */
export type StartedReviews = { reviewer: { harness: string; agentConfig: ReviewerModelConfig }; urls: string[] };

const STARTED_KEY = "ao.reviewQuestion.started.v1";
const KEPT = 20;

function savedStarts(): [string, StartedReviews][] {
	try {
		const saved: unknown = JSON.parse(window.localStorage.getItem(STARTED_KEY) ?? "[]");
		return Array.isArray(saved) ? saved : [];
	} catch {
		return [];
	}
}

export function startedReviews(requestId: string | undefined): StartedReviews | undefined {
	return savedStarts().find(([id]) => id === requestId)?.[1];
}

export function keepStartedReviews(requestId: string, started: StartedReviews | undefined) {
	const others = savedStarts().filter(([id]) => id !== requestId);
	try {
		window.localStorage.setItem(STARTED_KEY, JSON.stringify(started ? [...others, [requestId, started]].slice(-KEPT) : others));
	} catch {
		// Without storage, a card drawn again only forgets what it started.
	}
}
