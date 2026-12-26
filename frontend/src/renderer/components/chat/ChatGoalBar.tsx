import { useTranslation } from "react-i18next";
import { Target } from "@/components/app-icons";
import { apiErrorMessage } from "../../lib/api-client";
import type { useConversationGoal } from "../../hooks/useConversationGoal";
import { Button } from "../ui/button";

type Goal = ReturnType<typeof useConversationGoal>;

const statusKeys = {
	active: "chat.goal.status.active",
	paused: "chat.goal.status.paused",
	blocked: "chat.goal.status.blocked",
	usage_limited: "chat.goal.status.usageLimited",
	budget_limited: "chat.goal.status.budgetLimited",
	complete: "chat.goal.status.complete",
} as const;

/** Compact token count: 950, 12.4k, 1.2M. */
export function formatGoalTokens(tokens: number): string {
	if (tokens < 1_000) return String(tokens);
	if (tokens < 1_000_000) return `${(tokens / 1_000).toFixed(tokens < 10_000 ? 1 : 0).replace(/\.0$/, "")}k`;
	return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

/** Elapsed time as 45s, 12m or 2h 5m. */
export function formatGoalTime(seconds: number): string {
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const rest = minutes % 60;
	return rest ? `${Math.floor(minutes / 60)}h ${rest}m` : `${Math.floor(minutes / 60)}h`;
}

/**
 * The chat's goal, above the composer: what the agent is working toward, how
 * much it has spent, and the user's controls over it. The agent's own turns
 * toward the goal arrive on the timeline like any other.
 */
export function ChatGoalBar({ goal }: { goal: Goal }) {
	const { t } = useTranslation();
	const current = goal.goal;
	if (!goal.supported || !current) return null;
	const usage = current.tokenBudget
		? t("chat.goal.tokensOfBudget", { used: formatGoalTokens(current.tokensUsed), budget: formatGoalTokens(current.tokenBudget) })
		: t("chat.goal.tokens", { used: formatGoalTokens(current.tokensUsed) });
	const canPause = current.status === "active";
	// Blocked and limited goals resume like paused ones: the user decides the
	// agent should try again.
	const canResume = current.status === "paused" || current.status === "blocked" || current.status === "usage_limited";
	const error = goal.error ? apiErrorMessage(goal.error, t("chat.goal.failed")) : undefined;
	return (
		<div
			role="group"
			aria-label={t("chat.goal.dock")}
			data-chat-goal={current.status}
			className="animate-in fade-in-0 slide-in-from-bottom-1 duration-moderate mb-2 flex flex-col gap-1 rounded-[var(--radius-chat-composer)] border border-border-strong bg-surface p-3 text-sm shadow-sm"
		>
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="flex min-w-0 flex-1 items-start gap-2">
					<Target aria-hidden="true" className="mt-0.5 size-icon-sm shrink-0 text-muted-foreground" />
					<div className="flex min-w-0 flex-col gap-0.5">
						<p className="truncate font-medium text-foreground" title={current.objective}>{current.objective}</p>
						<p className="text-xs leading-snug text-muted-foreground">
							{t(statusKeys[current.status])} · {usage} · {formatGoalTime(current.timeUsedSeconds)}
						</p>
					</div>
				</div>
				<div className="flex items-center gap-2">
					{canPause ? (
						<Button type="button" variant="secondary" size="sm" disabled={goal.pending} onClick={() => { goal.reset(); goal.setStatus.mutate("paused"); }}>
							{t("chat.goal.pause")}
						</Button>
					) : null}
					{canResume ? (
						<Button type="button" variant="secondary" size="sm" disabled={goal.pending} onClick={() => { goal.reset(); goal.setStatus.mutate("active"); }}>
							{t("chat.goal.resume")}
						</Button>
					) : null}
					<Button type="button" variant="quiet" size="sm" disabled={goal.pending} onClick={() => { goal.reset(); goal.clear.mutate(); }}>
						{t(current.status === "complete" ? "chat.goal.dismiss" : "chat.goal.clear")}
					</Button>
				</div>
			</div>
			{error ? <p role="alert" className="text-xs leading-snug text-destructive">{error}</p> : null}
		</div>
	);
}
