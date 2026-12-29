import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useId, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../../api/schema";
import { useAgentReadinessQuery, useEnsureAgentReadiness } from "../../hooks/useAgentReadinessQuery";
import { workspaceQueryKeyForHost } from "../../hooks/useWorkspaceQuery";
import { agentModelDisplayLabel } from "../../lib/agent-model-choices";
import { agentLabel } from "../../lib/agent-options";
import { apiErrorException } from "../../lib/api-error-exception";
import { openLinkInSystemBrowser } from "../../lib/external-link-policy";
import { clientForSessionHost } from "../../lib/host-clients";
import { keepStartedReviews, startedReviews, type OfferedPR, type ReviewOffer } from "../../lib/review-offer";
import { inheritedReviewerConfig, projectConfig, projectConfigQueryOptions, resolveDefaultReviewerHarness, type ReviewerModelConfig } from "../../lib/reviewer-defaults";
import { toReviewerHarnessId } from "../../lib/reviewer-harnesses";
import { sessionReviewsQueryKey } from "../../lib/session-reviews";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import type { ConversationActivity } from "../../types/conversation";
import { prStateIcon } from "../PRPills";
import { ReviewerPicker } from "../ReviewerPicker";
import { Button } from "../ui/button";
import { Pressable } from "../ui/pressable";
import { CardRow, PickBox } from "./BotQuestionCard";
import { ChatMarkdown, useChatBrowserOpen } from "./ChatMarkdown";
import { ChatHostId } from "./ChatTimelineItems";

type SetReviews = components["schemas"]["SetProjectReviewsInput"];

const NO_REVIEW = "No review";
const numbers = (prs: OfferedPR[]) => prs.map((pr) => `#${pr.number}`).join(", ");

function useSetProjectReviews(projectId: string, hostId?: string) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	return async (body: SetReviews) => {
		const { data, error } = await clientForSessionHost(hostId).PATCH("/api/v1/projects/{id}/reviews", { params: { path: { id: projectId } }, body });
		if (error) throw apiErrorException(error, t("bots.question.sendFailed"));
		const { queryKey } = projectConfigQueryOptions(projectId, hostId);
		queryClient.setQueryData(queryKey, projectConfig(data?.project));
		void queryClient.invalidateQueries({ queryKey });
		void queryClient.invalidateQueries({ queryKey: hostId ? ["project", hostId, projectId] : ["project", projectId] });
		void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
	};
}

/** An open question whether to review ready pull requests, or every one from now on, and by which agent and model. */
export function ReviewQuestionCard({ activity, offer, onResolve }: {
	activity: ConversationActivity;
	offer: ReviewOffer;
	onResolve?: (requestId: string, action: "accept", content: Record<string, unknown>) => Promise<unknown> | void;
}) {
	const { t } = useTranslation();
	const hostId = useContext(ChatHostId);
	const queryClient = useQueryClient();
	const questionId = useId();
	const agents = useAgentReadinessQuery(true, hostId);
	useEnsureAgentReadiness({ hostId });
	const project = useQuery(projectConfigQueryOptions(offer.projectId, hostId));
	const setProjectReviews = useSetProjectReviews(offer.projectId, hostId);
	const requestId = activity.requestId;
	const [restored] = useState(() => startedReviews(requestId));
	const started = useRef(restored);
	const [picked, setPicked] = useState<{ harness: string; config: ReviewerModelConfig }>(() => ({
		harness: restored?.reviewer.harness ?? offer.reviewerHarness ?? "",
		config: restored?.reviewer.agentConfig ?? offer.reviewerConfig ?? {},
	}));
	const [left, setLeft] = useState<ReadonlySet<string>>(() => new Set());
	const [sending, setSending] = useState<"yes" | "no">();
	const [error, setError] = useState<string>();

	const defaultHarness = resolveDefaultReviewerHarness(project.data, offer.harness);
	const harness = toReviewerHarnessId(picked.harness) ?? defaultHarness;
	const inherited = inheritedReviewerConfig(project.data, harness);
	const model = picked.config.model || (picked.config.mode ? undefined : inherited.model);
	const mode = picked.config.mode || (picked.config.model ? undefined : inherited.mode);
	const effort = picked.config.effort || inherited.effort;
	const agentConfig: components["schemas"]["AgentConfig"] = { ...(model ? { model } : {}), ...(mode ? { mode } : {}), ...(effort ? { effort } : {}) };
	const reviewer = { harness, agentConfig };
	const agent = [agentLabel(harness), model ? agentModelDisplayLabel(harness, model) : mode, effort].filter(Boolean).join(" · ");
	const locked = Boolean(sending) || !requestId || !onResolve;
	const several = offer.prs.length > 1;
	const isStarted = (pr: OfferedPR) => Boolean(started.current?.urls.includes(pr.url));
	const chosen = offer.prs.filter((pr) => isStarted(pr) || !left.has(pr.url));

	async function startReview(pr: OfferedPR) {
		if (!requestId || isStarted(pr)) return;
		const { error: refused } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/reviews/trigger", {
			params: { path: { sessionId: pr.sessionId } },
			body: { ...reviewer, prUrl: pr.url, rejectReviewedHead: true, enableAutoInject: true },
		});
		if (refused) {
			const { message } = apiErrorException(refused, t("inspector.unableStartReview"));
			throw new Error(several ? `#${pr.number}: ${message}` : message);
		}
		started.current = { reviewer, urls: [...(started.current?.urls ?? []), pr.url] };
		keepStartedReviews(requestId, started.current);
		void queryClient.invalidateQueries({ queryKey: sessionReviewsQueryKey(pr.sessionId, hostId) });
	}

	async function startReviews() {
		const results = await Promise.allSettled(chosen.map(startReview));
		void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
		const refused = results.flatMap((result) => (result.status === "rejected" ? [result.reason instanceof Error ? result.reason.message : t("inspector.unableStartReview")] : []));
		if (refused.length > 0) throw new Error(refused.join("\n"));
	}

	async function answer(yes: boolean): Promise<Record<string, unknown>> {
		const offered = offer.prs.map((pr) => pr.url);
		if (offer.remember) {
			await setProjectReviews(yes ? { reviewer, ask: true } : { ask: false });
			return { question_0: yes ? t("chat.reviewQuestion.rememberOn", { agent }) : t("chat.reviewQuestion.rememberOff"), prs: offered, offered, remember: yes, ...(yes ? { reviewer } : {}) };
		}
		if (yes) await startReviews();
		const reviewed = offer.prs.filter(isStarted);
		if (reviewed.length === 0) return { question_0: NO_REVIEW, prs: offered, offered };
		return { question_0: t("chat.reviewQuestion.startedFor", { agent, prs: numbers(reviewed) }), prs: reviewed.map((pr) => pr.url), offered, reviewer };
	}

	async function send(yes: boolean) {
		if (locked) return;
		setSending(yes ? "yes" : "no");
		setError(undefined);
		try {
			await onResolve(requestId, "accept", await answer(yes));
			keepStartedReviews(requestId, undefined);
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : apiErrorException(reason, t("bots.question.sendFailed")).message);
			setSending(undefined);
		}
	}

	const asked = activity.detail?.message ?? activity.summary;
	const question = offer.remember ? t("chat.reviewQuestion.remember") : several ? t("chat.reviewQuestion.several") : asked;
	const yes = offer.remember
		? t("chat.reviewQuestion.rememberAll")
		: !several ? t("chat.reviewQuestion.start")
			: chosen.length === offer.prs.length ? t("chat.reviewQuestion.startAll", { count: chosen.length }) : t("chat.reviewQuestion.startSome", { count: chosen.length });
	return (
		<div className="flex min-w-0 flex-col gap-1" data-bot-question="" data-chat-focus-id={activity.id}>
			<ReviewCard activity={activity} prs={offer.prs} labelledBy={questionId} copy={question}>
				{offer.remember ? (
					<div className="flex min-w-0 flex-col gap-0.5">
						<p id={questionId} className="m-0 text-sm font-medium text-foreground">{question}</p>
						<p className="m-0 break-words text-control text-muted-foreground">{t("chat.reviewQuestion.rememberDetail", { prs: numbers(offer.prs) })}</p>
					</div>
				) : several ? (
					<div className="flex min-w-0 flex-col gap-1">
						<p id={questionId} className="m-0 pb-1 text-sm text-foreground">{question}</p>
						{offer.prs.map((pr) => (
							<div key={pr.url} className="flex min-w-0 items-center gap-2 text-control">
								<Pressable
									role="checkbox"
									aria-checked={chosen.includes(pr)}
									disabled={locked || isStarted(pr)}
									className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-(--radius-control) focus-visible:ring-2 focus-visible:ring-ring/40"
									onClick={() => setLeft((current) => {
										const next = new Set(current);
										if (!next.delete(pr.url)) next.add(pr.url);
										return next;
									})}
								>
									<PickBox checked={chosen.includes(pr)} />
									<span className="truncate font-medium text-foreground">{pr.title || `#${pr.number}`}</span>
								</Pressable>
								<PullRequestNumber pr={pr} />
								<DiffSize pr={pr} />
							</div>
						))}
					</div>
				) : (
					<>
						<PullRequestLine pr={offer.prs[0]!} />
						<div id={questionId} className="min-w-0 pl-5.5 pt-1"><ChatMarkdown safeOrigin text={question} className="break-words text-control text-muted-foreground" /></div>
					</>
				)}
				{error ? <p role="alert" className="m-0 whitespace-pre-line pt-1 text-xs text-destructive">{error}</p> : null}
				<div className="flex min-w-0 flex-wrap items-center justify-between gap-2 pt-3">
					<div className="chat-question-option min-w-0 rounded-(--radius-control)">
						<ReviewerPicker
							ariaLabel={t("inspector.selectReviewerAgent")}
							agents={agents.data?.agents}
							defaultHarness={defaultHarness}
							value={picked.harness}
							model={picked.config.model ?? ""}
							mode={picked.config.mode ?? ""}
							effort={picked.config.effort ?? ""}
							inheritedFor={(id) => inheritedReviewerConfig(project.data, id)}
							projectId={offer.projectId}
							hostId={hostId}
							disabled={locked || Boolean(started.current)}
							menuAlign="start"
							onChange={(next, config) => setPicked({ harness: next, config })}
						/>
					</div>
					<div className="ml-auto flex shrink-0 items-center gap-1">
						<Button type="button" variant="quiet" size="sm" disabled={locked} onClick={() => void send(false)}>
							{t(offer.remember ? "chat.reviewQuestion.skip" : "chat.reviewQuestion.decline")}
						</Button>
						<Button
							type="button"
							variant="primary"
							size="sm"
							aria-describedby={questionId}
							disabled={locked || project.isPending || chosen.length === 0}
							loading={sending === "yes"}
							loadingLabel={yes}
							onClick={() => void send(true)}
						>
							{yes}
						</Button>
					</div>
				</div>
			</ReviewCard>
		</div>
	);
}

/** The same card once answered or closed: the pull requests and what came of the question. */
export function AnsweredReview({ activity, offer, content, ending }: { activity: ConversationActivity; offer: ReviewOffer; content?: Record<string, unknown>; ending: string }) {
	const { t } = useTranslation();
	const outcomeId = useId();
	const answer = content?.question_0;
	const outcome = answer === NO_REVIEW ? t("chat.reviewQuestion.decline") : typeof answer === "string" && answer ? answer : ending;
	const asked = Array.isArray(content?.prs) ? content.prs : undefined;
	const prs = asked ? offer.prs.filter((pr) => asked.includes(pr.url)) : offer.prs;
	return (
		<section aria-label={t("bots.question.history")} className="flex min-w-0 flex-col gap-1" data-answered-questions="">
			<ReviewCard activity={activity} prs={prs} labelledBy={outcomeId} copy={outcome}>
				{typeof content?.remember === "boolean" ? (
					<RememberedReview id={outcomeId} offer={offer} on={content.remember} outcome={outcome} />
				) : (
					<>
						<div className="flex min-w-0 flex-col gap-1.5">{prs.map((pr) => <PullRequestLine key={pr.url} pr={pr} />)}</div>
						<p id={outcomeId} className="m-0 break-words pl-5.5 pt-1 text-control text-muted-foreground">{outcome}</p>
					</>
				)}
			</ReviewCard>
		</section>
	);
}

function RememberedReview({ id, offer, on, outcome }: { id: string; offer: ReviewOffer; on: boolean; outcome: string }) {
	const { t } = useTranslation();
	const hostId = useContext(ChatHostId);
	const project = useQuery(projectConfigQueryOptions(offer.projectId, hostId));
	const setProjectReviews = useSetProjectReviews(offer.projectId, hostId);
	const undo = useMutation({ mutationFn: () => setProjectReviews({ ask: true }) });
	const undone = !on && project.data !== undefined && !project.data.reviewQuestionOff;
	return (
		<>
			<div className="flex min-w-0 items-center justify-between gap-3">
				<p id={id} className="m-0 min-w-0 break-words text-sm text-foreground">{undone ? t("chat.reviewQuestion.rememberUndone") : outcome}</p>
				{on ? (
					<Button type="button" variant="quiet" size="sm" className="shrink-0" onClick={() => useUiStore.getState().openProjectSettings(offer.projectId, { hostId, section: "pullRequests" })}>
						{t("chat.reviewQuestion.change")}
					</Button>
				) : project.data?.reviewQuestionOff ? (
					<Button type="button" variant="quiet" size="sm" className="shrink-0" loading={undo.isPending} loadingLabel={t("chat.reviewQuestion.undo")} onClick={() => undo.mutate()}>
						{t("chat.reviewQuestion.undo")}
					</Button>
				) : null}
			</div>
			{undo.error ? <p role="alert" className="m-0 pt-1 text-xs text-destructive">{undo.error.message}</p> : null}
		</>
	);
}

function ReviewCard({ activity, prs, labelledBy, copy, children }: { activity: ConversationActivity; prs: OfferedPR[]; labelledBy: string; copy: string; children: ReactNode }) {
	const links = prs.map((pr) => `- [${[pr.title, `#${pr.number}`].filter(Boolean).join(" ")}](${pr.url})`).join("\n");
	return (
		<CardRow copy={`${copy}\n\n${links}`} createdAt={activity.createdAt}>
			<div role="group" aria-labelledby={labelledBy} className="chat-question-card flex flex-col p-3" data-testid="review-question-card">{children}</div>
		</CardRow>
	);
}

function usePullRequestLink(pr: OfferedPR) {
	const browserOpen = useChatBrowserOpen();
	return {
		href: pr.url,
		onClick: (event: MouseEvent<HTMLAnchorElement>) => {
			event.preventDefault();
			if (browserOpen && !event.ctrlKey && !event.metaKey && !event.altKey) browserOpen(pr.url);
			else void openLinkInSystemBrowser(pr.url);
		},
	};
}

function PullRequestLine({ pr }: { pr: OfferedPR }) {
	const link = usePullRequestLink(pr);
	const { icon: Icon, className } = prStateIcon[pr.draft ? "draft" : "open"];
	return (
		<div className="flex min-w-0 items-center gap-2 text-sm">
			<Icon aria-hidden="true" className={cn("size-icon-sm shrink-0", className)} />
			<a {...link} className="flex min-w-0 items-baseline gap-1.5 text-foreground hover:underline focus-visible:underline">
				{pr.title ? <span className="truncate font-medium">{pr.title}</span> : null}
				<span className="shrink-0 text-muted-foreground tabular-nums">#{pr.number}</span>
			</a>
			<DiffSize pr={pr} />
		</div>
	);
}

function PullRequestNumber({ pr }: { pr: OfferedPR }) {
	const link = usePullRequestLink(pr);
	return <a {...link} className="shrink-0 text-muted-foreground tabular-nums hover:underline focus-visible:underline">#{pr.number}</a>;
}

function DiffSize({ pr }: { pr: OfferedPR }) {
	if (!pr.additions && !pr.deletions) return null;
	return (
		<span className="ml-auto shrink-0 text-xs tabular-nums">
			<span className="text-success">+{pr.additions}</span> <span className="text-error">−{pr.deletions}</span>
		</span>
	);
}
