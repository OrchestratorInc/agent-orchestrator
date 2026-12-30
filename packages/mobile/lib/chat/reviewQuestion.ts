import { createContext } from "react";
import type { ReviewerAgentConfig } from "../api";
import type { InputAnswers } from "./orchestratorQuestion";
import type { ConversationActivity } from "./types";

export type OfferedPR = { sessionId: string; url: string; number: number; title?: string; draft?: boolean; additions?: number; deletions?: number };

export type ReviewOffer = { projectId: string; harness: string; reviewerHarness?: string; reviewerConfig?: ReviewerAgentConfig; prs: OfferedPR[] };

export type OfferedReviewer = { harness: string; agentConfig: ReviewerAgentConfig };

/** The review a question offers. Only a computer's daemon asks one, never Cloud. */
export function reviewOffer(activity: ConversationActivity): ReviewOffer | undefined {
	const offer = activity.detail?.schema?._meta?.["ao/review"] as ReviewOffer | undefined;
	return offer?.projectId && offer.prs?.length ? offer : undefined;
}

export type ReviewQuestionActions = {
	reviewerFor(offer: ReviewOffer): Promise<OfferedReviewer>;
	start(pr: OfferedPR, reviewer: OfferedReviewer): Promise<void>;
};

/** How this chat's machine reviews; absent while it has no connection. */
export const ReviewQuestionContext = createContext<ReviewQuestionActions | undefined>(undefined);

/** The reviews an open question already started, so a second try does not start them again. */
const started = new Map<string, { reviewer: OfferedReviewer; urls: string[] }>();

export function startedReviewer(requestId: string): OfferedReviewer | undefined {
	return started.get(requestId)?.reviewer;
}

export function forgetStartedReviews(requestId: string): void {
	started.delete(requestId);
}

/** Starts what is not started yet. Throws with every refusal, keeping the ones that did start. */
export async function startOfferedReviews(requestId: string, offer: ReviewOffer, reviewer: OfferedReviewer, start: ReviewQuestionActions["start"], problemOf: (cause: unknown) => string): Promise<void> {
	const left = offer.prs.filter((pr) => !started.get(requestId)?.urls.includes(pr.url));
	const results = await Promise.allSettled(left.map(async (pr) => {
		await start(pr, reviewer);
		started.set(requestId, { reviewer, urls: [...(started.get(requestId)?.urls ?? []), pr.url] });
	}));
	const problems = results.flatMap((result, index) => result.status === "rejected" ? [offer.prs.length > 1 ? `#${left[index].number}: ${problemOf(result.reason)}` : problemOf(result.reason)] : []);
	if (problems.length) throw new Error(problems.join("\n"));
}

/** The answer the machine takes, in the desktop's words. A review already started is never answered as "No review". */
export function reviewAnswer(requestId: string, offer: ReviewOffer, reviewerName: string): InputAnswers {
	const offered = offer.prs.map((pr) => pr.url);
	const done = started.get(requestId);
	const reviewed = offer.prs.filter((pr) => done?.urls.includes(pr.url));
	if (!done || !reviewed.length) return { question_0: "No review", prs: offered, offered };
	return { question_0: `Review started with ${reviewerName} for ${reviewed.map((pr) => `#${pr.number}`).join(", ")}`, prs: reviewed.map((pr) => pr.url), offered, reviewer: done.reviewer };
}
