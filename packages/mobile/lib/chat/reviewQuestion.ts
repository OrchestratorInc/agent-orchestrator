import { createContext } from "react";
import type { RankedAgent } from "../agentPicker";
import type { AgentModelCatalog, ProjectDetail, ReviewerAgentConfig, ReviewRun } from "../api";
import type { PickedReviewer } from "../reviewerControls";
import { getSyncItem, removeSyncItem, setSyncItem } from "../syncStorage";
import type { InputAnswers } from "./orchestratorQuestion";
import type { ConversationActivity } from "./types";

export type { PickedReviewer } from "../reviewerControls";

export type OfferedPR = { sessionId: string; url: string; number: number; title?: string; draft?: boolean; additions?: number; deletions?: number };

export type ReviewOffer = { projectId: string; harness: string; reviewerHarness?: string; reviewerConfig?: ReviewerAgentConfig; prs: OfferedPR[] };

export type OfferedReviewer = { harness: string; agentConfig: ReviewerAgentConfig };

/** The review a question offers. Only a computer's daemon asks one, never Cloud. */
export function reviewOffer(activity: ConversationActivity): ReviewOffer | undefined {
	const offer = activity.detail?.schema?._meta?.["ao/review"] as ReviewOffer | undefined;
	return offer?.projectId && offer.prs?.length ? offer : undefined;
}

/** The offer of a question that is over. One that settled every later pull request too keeps its plain record. */
export function settledReview(activity: ConversationActivity): ReviewOffer | undefined {
	return activity.status === "pending" || typeof activity.inputResponse?.content?.remember === "boolean" ? undefined : reviewOffer(activity);
}

export type ReviewQuestionActions = {
	/** The computer it asks; what it started is forgotten with it. */
	hostId: string;
	projectConfig(projectId: string): Promise<NonNullable<ProjectDetail["config"]>>;
	modelName(projectId: string, harness: string, model: string): Promise<string>;
	reviewers(): Promise<RankedAgent[]>;
	models(projectId: string, harness: string, signal: AbortSignal): Promise<AgentModelCatalog>;
	start(pr: OfferedPR, reviewer: OfferedReviewer): Promise<void>;
};

/** How this chat's machine reviews; absent while it has no connection. */
export const ReviewQuestionContext = createContext<ReviewQuestionActions | undefined>(undefined);

export type StartedReviews = { hostId: string; reviewer: OfferedReviewer; urls: string[] };

const STARTED_KEY = "ao.reviewQuestion.started.v1";
const KEPT_STARTED = 20;
let started: Map<string, StartedReviews> | undefined;
const timesForgotten = new Map<string, number>();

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

function writeStartedReviews(next: [string, StartedReviews][]): void {
	started = new Map(next.slice(-KEPT_STARTED));
	if (started.size) setSyncItem(STARTED_KEY, JSON.stringify([...started]));
	else removeSyncItem(STARTED_KEY);
}

function withoutRequest(requestId: string): [string, StartedReviews][] {
	return [...startedReviews()].filter(([id]) => id !== requestId);
}

export function startedReviewsOf(requestId: string): StartedReviews | undefined {
	return startedReviews().get(requestId);
}

/** What is chosen on an open question, kept while its card is off screen: the pull requests left out, so one that joins is in, and the reviewer. */
export type ReviewDraft = { left: readonly string[]; picked?: PickedReviewer };

const drafts = new Map<string, ReviewDraft>();
const KEPT_DRAFTS = 20;

export function reviewDraft(requestId: string): ReviewDraft {
	return drafts.get(requestId) ?? { left: [] };
}

export function keepReviewDraft(requestId: string, change: Partial<ReviewDraft>): ReviewDraft {
	const next = { ...reviewDraft(requestId), ...change };
	drafts.delete(requestId);
	drafts.set(requestId, next);
	if (drafts.size > KEPT_DRAFTS) drafts.delete(drafts.keys().next().value!);
	return next;
}

export function forgetReviewDraft(requestId: string): void {
	drafts.delete(requestId);
}

export function forgetStartedReviews(requestId: string): void {
	writeStartedReviews(withoutRequest(requestId));
}

/** For a forgotten machine: the links name its repositories, and a start still under way must not bring them back. */
export function forgetStartedReviewsOf(hostId: string): void {
	timesForgotten.set(hostId, (timesForgotten.get(hostId) ?? 0) + 1);
	const kept = [...startedReviews()].filter(([, reviews]) => reviews.hostId !== hostId);
	// A write that fails can leave the old list on disk; a removal that fails throws.
	removeSyncItem(STARTED_KEY);
	writeStartedReviews(kept);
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

/** Whether a reviewer is on this pull request now. The machine refuses a review with the same code while the reviewer is stopping or busy elsewhere. */
export function reviewUnderWay(runs: readonly ReviewRun[], pr: OfferedPR): boolean {
	return runs.some((run) => run.prUrl === pr.url && UNDER_WAY.includes(run.status));
}

/** Starts the chosen pull requests that are not started yet. Throws with every refusal, keeping the ones that did start, and when the machine was forgotten meanwhile. */
export async function startOfferedReviews(requestId: string, offer: ReviewOffer, chosen: readonly OfferedPR[], reviewer: OfferedReviewer, { hostId, start }: Pick<ReviewQuestionActions, "hostId" | "start">, problemOf: (cause: unknown) => string): Promise<void> {
	const forgotten = timesForgotten.get(hostId);
	const waiting = chosen.filter((pr) => !startedReviews().get(requestId)?.urls.includes(pr.url));
	const results = await Promise.allSettled(waiting.map(async (pr) => {
		await start(pr, reviewer);
		if (timesForgotten.get(hostId) !== forgotten) return;
		writeStartedReviews([...withoutRequest(requestId), [requestId, { hostId, reviewer, urls: [...(startedReviews().get(requestId)?.urls ?? []), pr.url] }]]);
	}));
	if (timesForgotten.get(hostId) !== forgotten) throw new Error("This computer was removed from the phone.");
	const problems = results.flatMap((result, index) => result.status === "rejected" ? [offer.prs.length > 1 ? `#${waiting[index].number}: ${problemOf(result.reason)}` : problemOf(result.reason)] : []);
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
