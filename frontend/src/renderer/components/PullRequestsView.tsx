import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { GitPullRequest, Loader2 } from "@/components/app-icons";
import { useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { formatTimeCompact } from "../lib/format-time";
import { LOCAL_HOST } from "../lib/hosts";
import { handleTabListKeyDown } from "../lib/terminal-tabs";
import { useNavigateToSession } from "../lib/navigate-to-session";
import { collectPullRequests, countPullRequestsByState, PULL_REQUEST_STATES, type PullRequestListRow } from "../lib/pull-requests-list";
import { cn } from "../lib/utils";
import type { PRState } from "../types/workspace";
import { PageTopbar, PageTopbarTitle } from "./PageTopbar";
import { prStateIcon } from "./PRPills";
import { Pressable } from "./ui/pressable";

// The Pull requests page: every pull request the sessions own, across
// projects, one row each. Open, Draft, Merged and Closed tabs with counts,
// newest activity first. A row opens the session that owns the PR, where its
// Pull request panel has the checks, reviews and actions.

export function PullRequestsView() {
	const { t } = useTranslation();
	const [status, setStatus] = useState<PRState>("open");
	const workspaceQuery = useWorkspaceQuery();
	const rows = useMemo(() => collectPullRequests(workspaceQuery.data), [workspaceQuery.data]);
	const counts = useMemo(() => countPullRequestsByState(rows), [rows]);
	const shown = useMemo(() => rows.filter((row) => row.pr.state === status), [rows, status]);
	const openSession = useNavigateToSession();
	const tabsId = useId();
	const tabId = (state: PRState) => `${tabsId}-tab-${state}`;
	const panelId = `${tabsId}-panel`;
	const tabLabels: Record<PRState, string> = {
		open: t("pullRequests.tab.open"),
		draft: t("pullRequests.tab.draft"),
		merged: t("pullRequests.tab.merged"),
		closed: t("pullRequests.tab.closed"),
	};
	const empty: Record<PRState, string> = {
		open: t("pullRequests.empty.open"),
		draft: t("pullRequests.empty.draft"),
		merged: t("pullRequests.empty.merged"),
		closed: t("pullRequests.empty.closed"),
	};
	return (
		<div className="flex min-h-0 flex-1 flex-col bg-background" data-testid="pull-requests-view">
			<PageTopbar lead={<PageTopbarTitle as="h1" icon={<GitPullRequest className="size-icon-sm" aria-hidden="true" />}>{t("pullRequests.title")}</PageTopbarTitle>} />
			<section aria-label={t("pullRequests.list")} className="flex min-h-0 min-w-0 flex-1 flex-col">
				<div className="flex min-h-control-md shrink-0 items-center gap-1 pt-3 pr-4 pl-(--space-4_5)">
					{/* Arrow keys, Home and End move between the tabs; only the selected one is a Tab stop. */}
					<div aria-label={t("pullRequests.tabs")} className="flex items-center gap-1" onKeyDown={handleTabListKeyDown} role="tablist">
						{PULL_REQUEST_STATES.map((state) => (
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
				<div aria-labelledby={tabId(status)} className="min-h-0 flex-1 overflow-y-auto px-2 pt-2 pb-4" id={panelId} role="tabpanel">
					{workspaceQuery.isLoading && rows.length === 0 ? (
						<p className="flex items-center gap-2 px-3 py-6 text-xs text-muted-foreground" role="status">
							<Loader2 aria-hidden="true" className="size-icon-sm animate-spin" />
							{t("pullRequests.loading")}
						</p>
					) : shown.length === 0 ? (
						<p className="mx-auto mt-16 max-w-72 text-center text-xs text-muted-foreground" data-pull-requests-empty="">{empty[status]}</p>
					) : (
						<ul className="flex flex-col gap-0.5" role="list">
							{shown.map((row) => (
								<li key={row.key}>
									<PullRequestRow onOpen={() => openSession(row.projectId, row.sessionId, row.hostId ?? LOCAL_HOST)} row={row} />
								</li>
							))}
						</ul>
					)}
				</div>
			</section>
		</div>
	);
}

/**
 * One pull request: its state icon, the session that owns it and that
 * session's project, the repository and number, when it last moved, and what
 * stands in an open PR's way (failing checks, a conflict, requested changes).
 */
function PullRequestRow({ row, onOpen }: { row: PullRequestListRow; onOpen: () => void }) {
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
	return (
		<Pressable
			aria-label={t("pullRequests.rowLabel", { number: pr.number, session: row.sessionTitle })}
			className="group grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-0.5 rounded-lg px-3 py-2.5 transition-none hover:bg-interactive-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60"
			data-pull-request-row={row.key}
			data-pr-state={pr.state}
			onClick={onOpen}
		>
			<Icon aria-hidden="true" className={cn("mt-0.5 size-icon-md shrink-0", state.className)} />
			<span className="flex min-w-0 items-baseline gap-1.5">
				<span className="truncate text-control text-foreground">{row.sessionTitle}</span>
				{/* A standalone session's project carries the session's own name: said once. */}
				{row.projectName && row.projectName !== row.sessionTitle ? <span className="shrink-0 truncate text-caption text-muted-foreground" data-pull-request-project="">{row.projectName}</span> : null}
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
