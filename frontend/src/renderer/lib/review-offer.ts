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
