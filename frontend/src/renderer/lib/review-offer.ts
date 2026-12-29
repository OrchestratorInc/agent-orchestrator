import type { ConversationActivity } from "../types/conversation";
import type { ReviewerModelConfig } from "./reviewer-defaults";

export type ReviewOffer = {
	sessionId: string;
	projectId: string;
	prUrl: string;
	prNumber: number;
	prTitle: string;
	prDraft: boolean;
	additions: number;
	deletions: number;
	harness: string;
	reviewerHarness?: string;
	reviewerConfig?: ReviewerModelConfig;
};

/** The review a question offers. Only a daemon on a computer of the user's sends one. */
export function reviewOffer(activity: ConversationActivity): ReviewOffer | undefined {
	const offer = activity.detail?.schema?._meta?.["ao/review"] as ReviewOffer | undefined;
	return offer?.sessionId && offer.projectId && offer.prUrl ? offer : undefined;
}
