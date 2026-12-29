import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../../api/schema";
import { useAgentReadinessQuery, useEnsureAgentReadiness } from "../../hooks/useAgentReadinessQuery";
import { workspaceQueryKeyForHost } from "../../hooks/useWorkspaceQuery";
import { agentModelDisplayLabel } from "../../lib/agent-model-choices";
import { agentLabel } from "../../lib/agent-options";
import { apiErrorException } from "../../lib/api-error-exception";
import { openLinkInSystemBrowser } from "../../lib/external-link-policy";
import { clientForSessionHost } from "../../lib/host-clients";
import type { ReviewOffer } from "../../lib/review-offer";
import { inheritedReviewerConfig, projectConfigQueryOptions, resolveDefaultReviewerHarness, type ReviewerModelConfig } from "../../lib/reviewer-defaults";
import { toReviewerHarnessId } from "../../lib/reviewer-harnesses";
import { sessionReviewsQueryKey } from "../../lib/session-reviews";
import { cn } from "../../lib/utils";
import type { ConversationActivity } from "../../types/conversation";
import { prStateIcon } from "../PRPills";
import { ReviewerPicker } from "../ReviewerPicker";
import { Button } from "../ui/button";
import { CardRow } from "./BotQuestionCard";
import { ChatMarkdown, useChatBrowserOpen } from "./ChatMarkdown";

const NO_REVIEW = "No review";

/** An open question whether to review a pull request, and by which agent and model. Its Review button starts that review. */
export function ReviewQuestionCard({ activity, offer, hostId, onResolve }: {
	activity: ConversationActivity;
	offer: ReviewOffer;
	hostId?: string;
	onResolve?: (requestId: string, action: "accept", content: Record<string, unknown>) => Promise<unknown> | void;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const questionId = useId();
	const agents = useAgentReadinessQuery(true, hostId);
	useEnsureAgentReadiness({ hostId });
	const project = useQuery(projectConfigQueryOptions(offer.projectId, hostId));
	const [picked, setPicked] = useState<{ harness: string; config: ReviewerModelConfig }>({
		harness: offer.reviewerHarness ?? "",
		config: offer.reviewerConfig ?? {},
	});
	const [sending, setSending] = useState<"review" | "decline">();
	const [error, setError] = useState<string>();
	const started = useRef<string>(undefined);

	const defaultHarness = resolveDefaultReviewerHarness(project.data, offer.harness);
	const harness = toReviewerHarnessId(picked.harness) ?? defaultHarness;
	const inherited = inheritedReviewerConfig(project.data, harness);
	const model = picked.config.model || (picked.config.mode ? undefined : inherited.model);
	const mode = picked.config.mode || (picked.config.model ? undefined : inherited.mode);
	const effort = picked.config.effort || inherited.effort;
	const requestId = activity.requestId;
	const locked = Boolean(sending) || !requestId || !onResolve;

	async function startReview() {
		if (started.current) return started.current;
		const agentConfig: components["schemas"]["AgentConfig"] = { ...(model ? { model } : {}), ...(mode ? { mode } : {}), ...(effort ? { effort } : {}) };
		const { error: refused } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/reviews/trigger", {
			params: { path: { sessionId: offer.sessionId } },
			body: { harness, agentConfig, prUrl: offer.prUrl, rejectReviewedHead: true, enableAutoInject: true },
		});
		if (refused) throw apiErrorException(refused, t("inspector.unableStartReview"));
		const shownModel = model ? agentModelDisplayLabel(harness, model) : mode;
		started.current = t("chat.reviewQuestion.started", { agent: [agentLabel(harness), shownModel, effort].filter(Boolean).join(" · ") });
		void queryClient.invalidateQueries({ queryKey: sessionReviewsQueryKey(offer.sessionId, hostId) });
		void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
		return started.current;
	}

	async function answer(choice: "review" | "decline") {
		if (locked) return;
		setSending(choice);
		setError(undefined);
		try {
			await onResolve(requestId, "accept", { question_0: choice === "review" ? await startReview() : NO_REVIEW });
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : t(choice === "review" ? "inspector.unableStartReview" : "bots.question.sendFailed"));
			setSending(undefined);
		}
	}

	const question = activity.detail?.message ?? activity.summary;
	return (
		<div className="flex min-w-0 flex-col gap-1" data-bot-question="" data-chat-focus-id={activity.id}>
			<PullRequestQuestion
				activity={activity}
				offer={offer}
				labelledBy={questionId}
				copy={question}
				actions={(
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
								inheritedFor={(agent) => inheritedReviewerConfig(project.data, agent)}
								projectId={offer.projectId}
								hostId={hostId}
								disabled={locked}
								menuAlign="start"
								onChange={(next, config) => setPicked({ harness: next, config })}
							/>
						</div>
						<div className="ml-auto flex shrink-0 items-center gap-1">
							<Button type="button" variant="quiet" size="sm" disabled={locked} onClick={() => void answer("decline")}>
								{t("chat.reviewQuestion.decline")}
							</Button>
							<Button
								type="button"
								variant="primary"
								size="sm"
								aria-describedby={questionId}
								disabled={locked || project.isPending}
								loading={sending === "review"}
								loadingLabel={t("chat.reviewQuestion.start")}
								onClick={() => void answer("review")}
							>
								{t("chat.reviewQuestion.start")}
							</Button>
						</div>
					</div>
				)}
			>
				<div id={questionId}><ChatMarkdown safeOrigin text={question} className="break-words text-control text-muted-foreground" /></div>
				{error ? <p role="alert" className="m-0 pt-1 text-xs text-destructive">{error}</p> : null}
			</PullRequestQuestion>
		</div>
	);
}

/** The same card once answered or closed: the pull request and what came of the question. */
export function AnsweredReview({ activity, offer, answer, ending }: { activity: ConversationActivity; offer: ReviewOffer; answer: unknown; ending: string }) {
	const { t } = useTranslation();
	const outcomeId = useId();
	const outcome = answer === NO_REVIEW ? t("chat.reviewQuestion.decline") : typeof answer === "string" && answer ? answer : ending;
	return (
		<section aria-label={t("bots.question.history")} className="flex min-w-0 flex-col gap-1" data-answered-questions="">
			<PullRequestQuestion activity={activity} offer={offer} labelledBy={outcomeId} copy={outcome}>
				<p id={outcomeId} className="m-0 break-words text-control text-muted-foreground">{outcome}</p>
			</PullRequestQuestion>
		</section>
	);
}

function PullRequestQuestion({ activity, offer, labelledBy, copy, actions, children }: { activity: ConversationActivity; offer: ReviewOffer; labelledBy: string; copy: string; actions?: ReactNode; children: ReactNode }) {
	const browserOpen = useChatBrowserOpen();
	const { icon: Icon, className } = prStateIcon[offer.prDraft ? "draft" : "open"];
	const open = (event: MouseEvent<HTMLAnchorElement>) => {
		event.preventDefault();
		if (browserOpen && !event.ctrlKey && !event.metaKey && !event.altKey) browserOpen(offer.prUrl);
		else void openLinkInSystemBrowser(offer.prUrl);
	};
	const name = [offer.prTitle, `#${offer.prNumber}`].filter(Boolean).join(" ");
	return (
		<CardRow copy={`[${name}](${offer.prUrl})\n\n${copy}`} createdAt={activity.createdAt}>
			<div role="group" aria-labelledby={labelledBy} className="chat-question-card flex flex-col p-3" data-testid="review-question-card">
				<div className="flex min-w-0 items-center gap-2 text-sm">
					<Icon aria-hidden="true" className={cn("size-icon-sm shrink-0", className)} />
					<a href={offer.prUrl} onClick={open} className="flex min-w-0 items-baseline gap-1.5 text-foreground hover:underline focus-visible:underline">
						{offer.prTitle ? <span className="truncate font-medium">{offer.prTitle}</span> : null}
						<span className="shrink-0 text-muted-foreground tabular-nums">#{offer.prNumber}</span>
					</a>
					{offer.additions || offer.deletions ? (
						<span className="ml-auto shrink-0 text-xs tabular-nums">
							<span className="text-success">+{offer.additions}</span> <span className="text-error">−{offer.deletions}</span>
						</span>
					) : null}
				</div>
				<div className="min-w-0 pl-5.5 pt-1">{children}</div>
				{actions}
			</div>
		</CardRow>
	);
}
