import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { GitPullRequest, Loader2 } from "@/components/app-icons";
import { useCloudOrg } from "../hooks/useCloudOrg";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import { useCloudProjectsQuery, useCloudSessionsQuery, useSharedCloudWorkspacesQuery, useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { formatTimeCompact } from "../lib/format-time";
import { LOCAL_HOST } from "../lib/hosts";
import { handleTabListKeyDown } from "../lib/terminal-tabs";
import { useNavigateToSession } from "../lib/navigate-to-session";
import { collectPullRequests, countPullRequestsByState, PULL_REQUEST_STATES, type PullRequestListRow, sessionPullRequestRows } from "../lib/pull-requests-list";
import { cn } from "../lib/utils";
import type { PRState, WorkspaceSession } from "../types/workspace";
import { PageTopbar, PageTopbarTitle } from "./PageTopbar";
import { prStateIcon } from "./PRPills";
import { EmptyState } from "./EmptyState";
import { Button } from "./ui/button";
import { Pressable } from "./ui/pressable";

type PullRequestFilter = PRState | "all";

const PULL_REQUEST_FILTERS: readonly PullRequestFilter[] = ["all", ...PULL_REQUEST_STATES];

export function PullRequestsView() {
	const { t } = useTranslation();
	return (
		<div className="flex min-h-0 flex-1 flex-col bg-background" data-testid="pull-requests-view">
			<PageTopbar lead={<PageTopbarTitle as="h1" icon={<GitPullRequest className="size-icon-sm" aria-hidden="true" />}>{t("pullRequests.title")}</PageTopbarTitle>} />
			<PullRequestsList />
		</div>
	);
}

export function PullRequestsList() {
	const workspaceQuery = useWorkspaceQuery();
	const cloudProjects = useCloudProjectsQuery();
	const cloudSessions = useCloudSessionsQuery();
	const sharedWorkspaces = useSharedCloudWorkspacesQuery();
	const cloudOrg = useCloudOrg();
	const orgQuery = { isError: cloudOrg.org === undefined && Boolean(cloudOrg.error), isLoading: cloudOrg.org === undefined && cloudOrg.isLoading, refetch: cloudOrg.refetch };
	const cloudQueries = cloudOrg.ready ? (cloudOrg.org !== undefined ? [cloudProjects, cloudSessions, sharedWorkspaces] : [orgQuery, sharedWorkspaces]) : [];
	const failed = [workspaceQuery, ...cloudQueries].filter((query) => query.isError);
	const loading = workspaceQuery.isLoading || cloudQueries.some((query) => query.isLoading);
	const rows = useMemo(() => collectPullRequests(workspaceQuery.data), [workspaceQuery.data]);
	const openSession = useNavigateToSession();
	return (
		<PullRequestsTabs
			loading={loading}
			onOpen={(row) => openSession(row.projectId, row.sessionId, row.hostId ?? LOCAL_HOST)}
			onRetry={failed.length > 0 ? () => {
				for (const query of failed) void query.refetch();
			} : undefined}
			rows={rows}
		/>
	);
}

export function SessionPullRequestsList({ session, prs, onOpen }: { session: WorkspaceSession; prs: readonly SessionPRSummary[]; onOpen: (url: string) => void }) {
	const rows = useMemo(() => sessionPullRequestRows(session, prs), [prs, session]);
	return <PullRequestsTabs compact onOpen={(row) => onOpen(row.pr.url)} rows={rows} />;
}

function PullRequestsTabs({ rows, compact = false, loading = false, onRetry, onOpen }: { rows: readonly PullRequestListRow[]; compact?: boolean; loading?: boolean; onRetry?: () => void; onOpen: (row: PullRequestListRow) => void }) {
	const { t } = useTranslation();
	const counts = useMemo(() => ({ all: rows.length, ...countPullRequestsByState(rows) }), [rows]);
	const [status, setStatus] = useState<PullRequestFilter>("all");
	const shown = useMemo(() => (status === "all" ? rows : rows.filter((row) => row.pr.state === status)), [rows, status]);
	const tabsId = useId();
	const tabId = (state: PullRequestFilter) => `${tabsId}-tab-${state}`;
	const panelId = `${tabsId}-panel`;
	const tabLabels: Record<PullRequestFilter, string> = {
		all: t("pullRequests.tab.all"),
		open: t("pullRequests.tab.open"),
		draft: t("pullRequests.tab.draft"),
		merged: t("pullRequests.tab.merged"),
		closed: t("pullRequests.tab.closed"),
	};
	const empty: Partial<Record<PullRequestFilter, string>> = {
		open: t("pullRequests.empty.open"),
		draft: t("pullRequests.empty.draft"),
		merged: t("pullRequests.empty.merged"),
		closed: t("pullRequests.empty.closed"),
	};
	return (
		<section aria-label={t("pullRequests.list")} className="flex h-full min-h-0 min-w-0 flex-1 flex-col" data-pull-requests-compact={compact || undefined}>
			<div className={cn("flex min-h-control-md shrink-0 items-center gap-1", compact ? "px-2 pt-2" : "pt-3 pr-4 pl-(--space-4_5)")}>
				<div aria-label={t("pullRequests.tabs")} className="flex flex-wrap items-center gap-1" onKeyDown={handleTabListKeyDown} role="tablist">
					{PULL_REQUEST_FILTERS.map((state) => (
						<Pressable
							aria-controls={panelId}
							aria-selected={status === state}
							className="inline-flex h-control-md items-center gap-1.5 rounded-md px-2.5 text-xs text-muted-foreground transition-none hover:bg-interactive-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 data-[active=true]:bg-interactive-active data-[active=true]:text-foreground"
							data-active={status === state}
							data-pull-requests-tab={state}
							id={tabId(state)}
							key={state}
							onClick={() => setStatus(state)}
							role="tab"
							tabIndex={status === state ? 0 : -1}
						>
							{tabLabels[state]}
							{counts[state] > 0 ? <span className="tabular-nums text-muted-foreground">{counts[state]}</span> : null}
						</Pressable>
					))}
				</div>
			</div>
			<div aria-labelledby={tabId(status)} className={cn("flex min-h-0 flex-1 flex-col overflow-y-auto pt-2 pb-4", compact ? "px-1.5" : "px-2")} id={panelId} role="tabpanel">
				{onRetry ? (
					<div className="flex flex-col items-start gap-2 px-3 py-3" data-pull-requests-error="">
						<p className="text-xs text-muted-foreground" role="alert">{t("pullRequests.loadFailed")}</p>
						<Button onClick={onRetry} size="sm" type="button" variant="secondary">{t("pullRequests.retry")}</Button>
					</div>
				) : null}
				{loading && shown.length === 0 ? (
					<p className="flex items-center gap-2 px-3 py-6 text-xs text-muted-foreground" role="status">
						<Loader2 aria-hidden="true" className="size-icon-sm animate-spin" />
						{t("pullRequests.loading")}
					</p>
				) : shown.length === 0 ? (
					onRetry ? null : rows.length === 0 && (status === "all" || status === "open") ? (
						// No pull requests at all gets Ruto; a filter that hides some keeps the plain line.
						<EmptyState
							className="flex-1 justify-center px-3 pb-empty-offset-y"
							data-pull-requests-empty=""
							description={t("pullRequests.emptyState.description")}
							scene="pullRequests"
							size={compact ? "panel" : "page"}
							title={t("pullRequests.emptyState.title")}
						/>
					) : (
						<p className="mx-auto flex max-w-xs flex-1 items-center justify-center px-3 pb-empty-offset-y text-center text-control text-muted-foreground" data-pull-requests-empty="">{empty[status]}</p>
					)
				) : (
					<ul className="flex flex-col gap-0.5" role="list">
						{shown.map((row) => (
							<li key={row.key}>
								<PullRequestRow compact={compact} onOpen={() => onOpen(row)} row={row} />
							</li>
						))}
					</ul>
				)}
			</div>
		</section>
	);
}

function PullRequestRow({ row, compact, onOpen }: { row: PullRequestListRow; compact: boolean; onOpen: () => void }) {
	const { t } = useTranslation();
	const { pr } = row;
	const state = prStateIcon[pr.state];
	const Icon = state.icon;
	const inFlight = pr.state === "open" || pr.state === "draft";
	const blockers = inFlight
		? [
			pr.ci === "failing" ? t("pr.card.checksFailing") : undefined,
			pr.mergeability === "conflicting" ? t("pr.card.mergeConflict") : undefined,
			pr.review === "changes_requested" ? t("pr.review.changesRequested") : undefined,
		].filter((label): label is string => label !== undefined)
		: [];
	const number = t("pr.others.short", { number: pr.number });
	const stateLabel: Record<PRState, string> = {
		open: t("pullRequests.tab.open"),
		draft: t("pullRequests.tab.draft"),
		merged: t("pullRequests.tab.merged"),
		closed: t("pullRequests.tab.closed"),
	};
	return (
		<Pressable
			className={cn(
				"group grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-y-0.5 rounded-lg transition-none hover:bg-interactive-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60",
				compact ? "gap-x-2 px-2 py-2" : "gap-x-3 px-3 py-2.5",
			)}
			data-pull-request-row={row.key}
			data-testid="pull-request-list-row"
			data-pr-state={pr.state}
			onClick={onOpen}
		>
			<Icon aria-hidden="true" className={cn("mt-0.5 size-icon-md shrink-0", state.className)} />
			<span className="sr-only" data-pull-request-state-label="">{stateLabel[pr.state]}</span>
			<span className="flex min-w-0 items-baseline gap-1.5">
				<span className="truncate text-control text-foreground">{row.title}</span>
				{!compact && row.projectName && row.projectName !== row.title ? <span className="shrink-0 truncate text-caption text-muted-foreground" data-pull-request-project="">{row.projectName}</span> : null}
			</span>
			<time className="text-caption tabular-nums text-muted-foreground" dateTime={pr.updatedAt}>{formatTimeCompact(pr.updatedAt)}</time>
			<span className="col-start-2 col-span-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
				<span className="truncate tabular-nums" data-pull-request-ref="">{row.repository ? `${row.repository} ${number}` : number}</span>
				{blockers.map((label) => (
					<span className="rounded-full bg-raised px-1.5 py-px text-foreground" data-pull-request-blocker="" key={label}>{label}</span>
				))}
				{row.otherSessions > 0 ? <span data-pull-request-others="">{t("pullRequests.otherSessions", { count: row.otherSessions })}</span> : null}
			</span>
		</Pressable>
	);
}
