import { createContext } from "react";
import type { ReviewerAgentConfig, ReviewRun } from "../api";
import { getSyncItem, removeSyncItem, setSyncItem } from "../syncStorage";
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

type StartedReviews = { reviewer: OfferedReviewer; urls: string[] };

const STARTED_KEY = "ao.reviewQuestion.started.v1";
const KEPT_STARTED = 20;
let started: Map<string, StartedReviews> | undefined;

/** The reviews open questions already started, kept over a restart, so a second try does not start them again. */
function startedReviews(): Map<string, StartedReviews> {
	if (started) return started;
	try {
		started = new Map(JSON.parse(getSyncItem(STARTED_KEY) ?? "[]") as [string, StartedReviews][]);
	} catch {
		started = new Map();
	}
	return started;
}

function keepStartedReviews(requestId: string, reviews?: StartedReviews): void {
	const others = [...startedReviews()].filter(([id]) => id !== requestId);
	started = new Map((reviews ? [...others, [requestId, reviews] as const] : others).slice(-KEPT_STARTED));
	setSyncItem(STARTED_KEY, JSON.stringify([...started]));
}

export function startedReviewer(requestId: string): OfferedReviewer | undefined {
	return startedReviews().get(requestId)?.reviewer;
}

export function forgetStartedReviews(requestId: string): void {
	keepStartedReviews(requestId);
}

/** For a forgotten machine: the links name its repositories. */
export function forgetEveryStartedReview(): void {
	started = undefined;
	removeSyncItem(STARTED_KEY);
}

export type PendingReviewAnswer = { choice: "yes" | "no"; done: Promise<void> };

const answering = new Map<string, PendingReviewAnswer>();

export function pendingReviewAnswer(requestId: string): PendingReviewAnswer | undefined {
	return answering.get(requestId);
}

/** One answer at a time for a question, whichever drawing of its card sends it. */
export function answerReviewOnce(requestId: string, choice: PendingReviewAnswer["choice"], send: () => Promise<void>): PendingReviewAnswer {
	const pending = answering.get(requestId);
	if (pending) return pending;
	const next = { choice, done: send().finally(() => answering.delete(requestId)) };
	answering.set(requestId, next);
	return next;
}

const UNDER_WAY: readonly ReviewRun["status"][] = ["queued", "launching", "running"];

/** Whether this reviewer is on this pull request now. The machine refuses a review with the same code while the reviewer is stopping or busy elsewhere. */
export function reviewUnderWay(runs: readonly ReviewRun[], pr: OfferedPR, reviewer: OfferedReviewer): boolean {
	return runs.some((run) => run.prUrl === pr.url && run.harness === reviewer.harness && UNDER_WAY.includes(run.status));
}

/** Starts what is not started yet. Throws with every refusal, keeping the ones that did start. */
export async function startOfferedReviews(requestId: string, offer: ReviewOffer, reviewer: OfferedReviewer, start: ReviewQuestionActions["start"], problemOf: (cause: unknown) => string): Promise<void> {
	const left = offer.prs.filter((pr) => !startedReviews().get(requestId)?.urls.includes(pr.url));
	const results = await Promise.allSettled(left.map(async (pr) => {
		await start(pr, reviewer);
		keepStartedReviews(requestId, { reviewer, urls: [...(startedReviews().get(requestId)?.urls ?? []), pr.url] });
	}));
	const problems = results.flatMap((result, index) => result.status === "rejected" ? [offer.prs.length > 1 ? `#${left[index].number}: ${problemOf(result.reason)}` : problemOf(result.reason)] : []);
	if (problems.length) throw new Error(problems.join("\n"));
}

/** The answer the machine takes, in the desktop's words. A review already started is never answered as "No review". */
export function reviewAnswer(requestId: string, offer: ReviewOffer, reviewerName: string): InputAnswers {
	const offered = offer.prs.map((pr) => pr.url);
	const done = startedReviews().get(requestId);
	const reviewed = offer.prs.filter((pr) => done?.urls.includes(pr.url));
	if (!done || !reviewed.length) return { question_0: "No review", prs: offered, offered };
	return { question_0: `Review started with ${reviewerName} for ${reviewed.map((pr) => `#${pr.number}`).join(", ")}`, prs: reviewed.map((pr) => pr.url), offered, reviewer: done.reviewer };
}
