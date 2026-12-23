import { useWorkerLabels } from "./WorkerLabelContext";
import { memo, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { branchTopic, limitBoardPullRequests } from "@aoagents/product-ui";
import { RotateCcw, Trash2 } from "@/components/app-icons";
import { cachedSessionPRSummaries, type SessionPRSummary } from "../hooks/useSessionScmSummary";
import { formatTimeCompact } from "../lib/format-time";
import { prBrowserUrl, sessionPRDisplaySummaries } from "../lib/pr-display";
import { sessionBranchPresentation } from "../lib/session-branch";
import { cn } from "../lib/utils";
import { useSessionContentExpired } from "../stores/content-expired-sessions-store";
import type { WorkspaceSession } from "../types/workspace";
import { AgentAvatar } from "./AgentAvatar";
import { MovedHereNote } from "./MovedHereNote";
import { MovedToCloudNote } from "./MovedToCloudNote";
import { ProductExternalLink } from "./ProductExternalLink";
import { SessionOwnerTag } from "./SessionOwnerTag";
import { prIcons } from "./SessionQuickDetails";
import { Button } from "./ui/button";
import { commandRowClassName } from "./ui/command";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

const ROW_PR_LIMIT = 2;

export type ArchiveRowActions = {
	open: (session: WorkspaceSession) => void;
	restore: (session: WorkspaceSession) => void;
	requestDelete: (session: WorkspaceSession) => void;
	select: (session: WorkspaceSession) => void;
};

export const ArchiveSessionRow = memo(function ArchiveSessionRow({
	actions,
	active,
	deletable,
	id,
	restoreDisabled,
	restoreError,
	restoring,
	session,
	showProject,
}: {
	actions: ArchiveRowActions;
	active: boolean;
	deletable: boolean;
	id: string;
	restoreDisabled: boolean;
	restoreError?: string;
	restoring: boolean;
	session: WorkspaceSession;
	showProject: boolean;
}) {
	const { t } = useTranslation();
	const workerLabels = useWorkerLabels(session);
	const queryClient = useQueryClient();
	const contentExpired = useSessionContentExpired(session.cloud ? session.id : undefined);
	const branch = sessionBranchPresentation(session).branch;
	const context = [showProject ? session.workspaceName : undefined, branch ? branchTopic(branch) : undefined].filter(Boolean).join(" · ");
	// Cache only: an archive of hundreds must not watch or fetch one summary per row.
	const prs = limitBoardPullRequests(sessionPRDisplaySummaries(session, cachedSessionPRSummaries(queryClient, session)), {
		mergedLimit: ROW_PR_LIMIT,
		totalLimit: ROW_PR_LIMIT,
	});
	const message = contentExpired ? t("restoreUnavailable.contentExpired") : restoreError;
	const restorable = !contentExpired && !session.movedTo && !session.cloud?.movedAway;
	const hasActions = restorable || !session.cloud;
	return (
		// A grid of one column, not a listbox: a row holds its own links and buttons.
		<div className="min-w-0" role="row">
			<div
				aria-label={session.title}
				aria-selected={active}
				className={cn(commandRowClassName, "flex-wrap gap-y-0.5")}
				data-archive-session={session.id}
				data-pointer-control=""
				data-selected={active}
				data-telemetry-id="board.card"
				data-testid="session-archive-row"
				id={id}
				onClick={() => actions.open(session)}
				onFocus={() => actions.select(session)}
				role="gridcell"
			>
				<AgentAvatar className="size-icon-md!" provider={session.provider} />
				<span className="flex min-w-0 flex-1 items-baseline gap-2">
					<span className="max-w-full shrink-0 truncate" title={session.title}>{session.title}</span>
					{context ? <span className="min-w-0 truncate text-muted-foreground" title={branch}>{context}</span> : null}
				</span>
				<SessionOwnerTag session={session} />
				{prs.visible.map((pr) => <RowPullRequest key={pr.url || pr.number} pr={pr} />)}
				{prs.hiddenCount > 0 ? (
					<span className="shrink-0 text-caption tabular-nums text-muted-foreground">{t("pr.checks.more", { count: prs.hiddenCount })}</span>
				) : null}
				{/* Fixed width, so the row does not shift as it is selected. */}
				<span className="flex h-control-sm min-w-12 shrink-0 items-center justify-end">
					{hasActions && (active || restoring) ? (
						<>
							{restorable ? (
								<RowButton
									disabled={restoreDisabled}
									label={t("shell.restoreNamed", { title: session.title })}
									loading={restoring}
									onClick={() => actions.restore(session)}
									tooltip={restoring ? t(workerLabels ? "artifacts.history.restoring" : "shell.restoringSession") : t(workerLabels ? "archiveModal.restore" : "shell.restoreSession")}
								>
									<RotateCcw className="size-icon-sm" aria-hidden="true" />
								</RowButton>
							) : null}
							{/* The control plane owns a cloud session's record; this daemon cannot delete it. */}
							{session.cloud ? null : (
								<RowButton
									destructive
									disabled={restoreDisabled || !deletable}
									label={t("shell.deleteSessionNamed", { title: session.title })}
									onClick={() => actions.requestDelete(session)}
									tooltip={t("shell.deleteSession")}
								>
									<Trash2 className="size-icon-sm" aria-hidden="true" />
								</RowButton>
							)}
						</>
					) : (
						<span
							className="text-caption tabular-nums text-muted-foreground"
							title={t("shell.updatedAt", { time: formatTimeCompact(session.updatedAt) })}
						>
							{formatTimeCompact(session.updatedAt)}
						</span>
					)}
				</span>
				{session.movedTo ? (
					<MovedToCloudNote className="basis-full pb-1 pl-6.5" session={session} />
				) : session.cloud?.movedAway ? (
					<MovedHereNote className="basis-full pb-1 pl-6.5" session={session} />
				) : message ? (
					<span className="basis-full pb-1 pl-6.5 text-xs text-destructive" role="alert">{message}</span>
				) : null}
			</div>
		</div>
	);
});

function RowPullRequest({ pr }: { pr: SessionPRSummary }) {
	const { t } = useTranslation();
	const { className, icon: Icon } = prIcons[pr.state];
	return (
		<ProductExternalLink
			ariaLabel={`${t("pr.short")} #${pr.number} ${t(`pr.state.${pr.state}`)}`}
			className="inline-flex shrink-0 items-center gap-1 hover:underline"
			href={prBrowserUrl(pr)}
			stopPropagation
			telemetryId="board.pr_link"
		>
			<Icon aria-hidden="true" className={cn("size-icon-sm shrink-0", className)} />
			<span className="text-xs font-medium tabular-nums text-foreground">#{pr.number}</span>
		</ProductExternalLink>
	);
}

function RowButton({
	children,
	destructive = false,
	disabled,
	label,
	loading,
	onClick,
	tooltip,
}: {
	children: ReactNode;
	destructive?: boolean;
	disabled: boolean;
	label: string;
	loading?: boolean;
	onClick: () => void;
	tooltip: string;
}) {
	return (
		<Tooltip>
			{/* The span keeps the tooltip on a disabled button, and keeps its click off the row. */}
			<TooltipTrigger asChild>
				<span className="inline-flex" onClick={(event) => event.stopPropagation()}>
					<Button
						aria-label={label}
						disabled={disabled}
						loading={loading}
						onClick={onClick}
						size="icon-xs"
						type="button"
						variant={destructive ? "destructive-ghost" : "quiet"}
					>
						{children}
					</Button>
				</span>
			</TooltipTrigger>
			<TooltipContent side="top">{tooltip}</TooltipContent>
		</Tooltip>
	);
}
