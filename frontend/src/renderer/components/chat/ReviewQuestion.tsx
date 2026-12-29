import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { components } from "../../../api/schema";
import { useAgentReadinessQuery, useEnsureAgentReadiness } from "../../hooks/useAgentReadinessQuery";
import { workspaceQueryKeyForHost } from "../../hooks/useWorkspaceQuery";
import { agentModelDisplayLabel } from "../../lib/agent-model-choices";
import { agentLabel } from "../../lib/agent-options";
import { apiErrorException } from "../../lib/api-error-exception";
import { clientForSessionHost } from "../../lib/host-clients";
import { inheritedReviewerConfig, projectConfigQueryOptions, resolveDefaultReviewerHarness, type ReviewerModelConfig } from "../../lib/reviewer-defaults";
import { toReviewerHarnessId } from "../../lib/reviewer-harnesses";
import { sessionReviewsQueryKey } from "../../lib/session-reviews";
import type { ConversationActivity } from "../../types/conversation";
import { ReviewerPicker } from "../ReviewerPicker";
import { Button } from "../ui/button";
import { DockFooter, DockHeader, type InputAction } from "./ElicitationDock";

type ReviewOffer = {
	sessionId: string;
	projectId: string;
	prUrl: string;
	harness: string;
	reviewerHarness?: string;
	reviewerConfig?: ReviewerModelConfig;
};

/** The review a pending question offers. Only a daemon on a computer of the user's sends one. */
export function reviewOffer(activity: ConversationActivity): ReviewOffer | undefined {
	const offer = activity.detail?.schema?._meta?.["ao/review"] as ReviewOffer | undefined;
	return offer?.sessionId && offer.projectId && offer.prUrl ? offer : undefined;
}

/** Offers a review of one pull request by the agent and model shown, and starts exactly that. */
export function ReviewQuestion({ activity, offer, hostId, disabled, onResolve }: {
	activity: ConversationActivity;
	offer: ReviewOffer;
	hostId?: string;
	disabled: boolean;
	onResolve: (action: InputAction, content?: Record<string, unknown>) => Promise<void>;
}) {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const headerId = useId();
	const agents = useAgentReadinessQuery(true, hostId);
	useEnsureAgentReadiness({ hostId });
	const project = useQuery(projectConfigQueryOptions(offer.projectId, hostId));
	const [picked, setPicked] = useState<{ harness: string; config: ReviewerModelConfig }>({
		harness: offer.reviewerHarness ?? "",
		config: offer.reviewerConfig ?? {},
	});
	const [starting, setStarting] = useState(false);
	const [error, setError] = useState<string>();
	const started = useRef<string>(undefined);

	const defaultHarness = resolveDefaultReviewerHarness(project.data, offer.harness);
	const harness = toReviewerHarnessId(picked.harness) ?? defaultHarness;
	const inherited = inheritedReviewerConfig(project.data, harness);
	const model = picked.config.model || (picked.config.mode ? undefined : inherited.model);
	const mode = picked.config.mode || (picked.config.model ? undefined : inherited.mode);
	const effort = picked.config.effort || inherited.effort;
	const locked = disabled || starting;

	async function start() {
		setStarting(true);
		setError(undefined);
		try {
			if (!started.current) {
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
			}
			await onResolve("accept", { question_0: started.current });
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : t("inspector.unableStartReview"));
		} finally {
			setStarting(false);
		}
	}

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<DockHeader id={headerId} title={activity.detail?.message ?? activity.summary} disabled={locked} onDismiss={() => void onResolve("cancel")} />
			<div className="flex min-h-8 min-w-0 items-center justify-between gap-3 px-4 py-1">
				<span className="shrink-0 text-sm text-settings-label">{t("inspector.agent")}</span>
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
					onChange={(next, config) => setPicked({ harness: next, config })}
				/>
			</div>
			{error ? <p role="alert" className="m-0 px-4 py-1 text-xs leading-snug text-destructive">{error}</p> : null}
			<DockFooter>
				<Button type="button" variant="quiet" size="sm" shape="pill" disabled={locked} onClick={() => void onResolve("accept", { question_0: "No review" })}>
					{t("chat.reviewQuestion.decline")}
				</Button>
				<Button
					type="button"
					variant="primary"
					size="sm"
					shape="pill"
					className="min-w-20"
					aria-describedby={headerId}
					disabled={locked || project.isPending}
					loading={starting} loadingLabel={t("inspector.review.reviewNow")}
					onClick={() => void start()}
				>
					{t("inspector.review.reviewNow")}
				</Button>
			</DockFooter>
		</div>
	);
}
